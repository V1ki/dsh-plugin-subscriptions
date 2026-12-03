import { randomUUID } from 'node:crypto'
import type { ProviderUsage } from './common.js'
import { resetEligibility } from '../reset-eligibility.js'

export interface ResetConfirmation {
  ticket: string
  expiresAt: number
  creditExpiresAt?: number
  /** Which rule permitted the reset. */
  basis: 'weekly' | 'sessionExhausted'
  weeklyUsedPercent?: number
  sessionUsedPercent?: number
}

/** Manual-only redemption. Tickets are single-use; uncertain submissions park the account. */
export class ResetRedemption {
  private tickets = new Map<string, { account: string; creditId: string; expiresAt: number }>()
  private busy = new Set<string>()
  private uncertain = new Set<string>()
  constructor(
    private readonly read: (account: string, signal: AbortSignal) => Promise<ProviderUsage>,
    private readonly consume: (account: string, creditId: string, requestId: string, signal: AbortSignal) => Promise<void>,
    private readonly invalidate: (account: string) => void,
    /**
     * Told the exact instant a redemption is confirmed, so the usage window
     * tracker can split the account's windows there. Never
     * called for a rejected or uncertain outcome: those are left to the
     * tracker's early-reset detection. The caller reports its own
     * errors; any that escape are swallowed, since the credit is already
     * spent and the redemption must still succeed.
     */
    private readonly onRedeemed?: (account: string, at: number) => void,
  ) {}

  private eligible(usage: ProviderUsage): Pick<ResetConfirmation, 'basis' | 'weeklyUsedPercent' | 'sessionUsedPercent'> {
    if (usage.resetCreditsError) throw new Error('Reset credits could not be verified.')
    const basis = resetEligibility(usage)
    if (basis !== 'weekly' && basis !== 'sessionExhausted') {
      throw new Error('Reset blocked: fresh weekly usage must be at least 80%, or the 5-hour window must be exhausted with a reset credit expiring within 3 days.')
    }
    const percent = (kind: string) => usage.windows?.find(w => w.kind === kind && w.scope === undefined && Number.isFinite(w.usedPercent))?.usedPercent
    const weeklyUsedPercent = percent('weekly')
    const sessionUsedPercent = percent('session')
    return {
      basis,
      ...(weeklyUsedPercent === undefined ? {} : { weeklyUsedPercent }),
      ...(sessionUsedPercent === undefined ? {} : { sessionUsedPercent }),
    }
  }

  async prepare(account: string, signal: AbortSignal): Promise<ResetConfirmation> {
    if (this.busy.has(account) || this.uncertain.has(account)) throw new Error('Reset blocked: an operation is pending or its outcome is uncertain. Check Codex before retrying.')
    const usage = await this.read(account, signal)
    const eligibility = this.eligible(usage)
    const credit = usage.resetCredits?.filter(c => c.id && (c.expiresAt === undefined || c.expiresAt > Date.now()))
      .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0]
    if (!credit?.id) throw new Error('No available reset credit.')
    for (const [key, value] of this.tickets) if (value.account === account || value.expiresAt <= Date.now()) this.tickets.delete(key)
    const ticket = randomUUID()
    const expiresAt = Date.now() + 60_000
    this.tickets.set(ticket, { account, creditId: credit.id, expiresAt })
    return { ticket, expiresAt, ...eligibility, ...(credit.expiresAt === undefined ? {} : { creditExpiresAt: credit.expiresAt }) }
  }

  async redeem(account: string, ticket: string, signal: AbortSignal): Promise<void> {
    const pending = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    if (!pending || pending.account !== account || pending.expiresAt <= Date.now()) throw new Error('Confirmation expired. Start again.')
    if (this.busy.has(account) || this.uncertain.has(account)) throw new Error('Reset blocked: operation pending or uncertain.')
    this.busy.add(account)
    try {
      const usage = await this.read(account, signal)
      this.eligible(usage)
      if (!usage.resetCredits?.some(c => c.id === pending.creditId && (c.expiresAt === undefined || c.expiresAt > Date.now()))) throw new Error('The selected reset is no longer available.')
      // Mark before submission: no blind retry after transport or response ambiguity.
      this.uncertain.add(account)
      try {
        await this.consume(account, pending.creditId, randomUUID(), signal)
      } catch {
        throw new Error('Reset outcome could not be confirmed. Do not retry or restart to bypass this block; verify credits and limits in Codex first.')
      }
      this.uncertain.delete(account)
      try {
        this.onRedeemed?.(account, Date.now())
      } catch {
        // Tracking is best effort; see the constructor.
      }
    } finally {
      this.invalidate(account)
      this.busy.delete(account)
    }
  }
}
