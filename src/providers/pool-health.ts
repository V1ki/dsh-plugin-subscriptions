/**
 * Health bookkeeping for pool members: which `(provider, account, model)`
 * member is cooling down after a failure, and for how long. Purely in-memory
 * — a restart re-probes members naturally, so nothing here is persisted.
 *
 * The failure classifier maps the adapters' stable `LlmError` codes (see
 * `httpLlmError`/`mapFetchFailure` in `common.ts`) to one of three actions:
 * switch to another member with a cooldown, switch without recording a
 * cooldown (transport blips and empty completions say nothing about the
 * account), or rethrow
 * (the request itself is at fault and another account would fail alike).
 */

import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import type { ProviderId } from '../auth/store.js'
import { ACCOUNT_SUSPENDED_CODE } from './common.js'

/** Registry key for one pool member. */
export function memberKey(provider: ProviderId, account: string, model: string): string {
  return `${provider}/${account}/${model}`
}

/** Registry key parking EVERY member of one account (account-level failures). */
export function accountKey(provider: ProviderId, account: string): string {
  return `${provider}/${account}/*`
}

/** Default cooldown when a quota/rate failure carries no `retry-after`. */
export const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60_000
/**
 * Ceiling on a quota park, whatever `retry-after` the provider disclosed.
 *
 * A subscription window that reopens hours out is not something one request's
 * cooldown can represent: the authoritative usage snapshot already models
 * exhaustion (`QUOTA_EXHAUSTED_PERCENT`) and its TTL, and `select()` consults
 * it on every call. Trusting a single 429 for the whole window instead turns
 * one response into a multi-day outage for every model on the account — the
 * reported case parked all Codex accounts for 40–56 h on a weekly rollover
 * while the usage endpoint still showed 0–35 % used. Past this ceiling the
 * pool re-probes; a still-exhausted account is caught by the usage snapshot
 * before any request goes out, and a stale one recovers immediately.
 */
export const MAX_QUOTA_COOLDOWN_MS = 60 * 60_000
/** Auth failures recheck after a day; a re-login clears the record immediately. */
export const AUTH_COOLDOWN_MS = 24 * 60 * 60_000
/** Transient server-side failures cool down briefly. */
export const TRANSIENT_COOLDOWN_MS = 60_000

/** Whether a failure parks one member or the account's whole quota. */
export type PoolFailureScope = 'member' | 'account'

/** What the pool should do with a member that just failed. */
export type PoolFailureAction =
  | { action: 'switch'; cooldownMs: number; reason: string; scope: PoolFailureScope }
  | { action: 'switch' }
  | { action: 'throw' }

/**
 * Providers whose quota windows are model-scoped, so a quota failure on one
 * model says nothing about its siblings (Claude's Opus/Sonnet lanes;
 * Antigravity's per-model quotas, whose 429 names the exhausted model and
 * can disclose a reset 35 hours out that must not park its Gemini siblings).
 * Every other provider meters the account as a whole: one member hitting the
 * wall means its siblings on the SAME account would too, so the cooldown
 * parks the account (other accounts of the provider are unaffected).
 */
const MODEL_SCOPED_QUOTA_PROVIDERS: ReadonlySet<ProviderId> = new Set(['claude', 'antigravity'])

/**
 * Failure codes that describe an exhausted quota WINDOW rather than a broken
 * account. A window reopens on the provider's own schedule, so a park derived
 * from one is a retry hint that the authoritative usage snapshot may overrule;
 * every other code (auth, plan availability, transport) says something about
 * the account or the login that a usage lookup cannot contradict.
 */
export function isQuotaCooldownReason(reason: string): boolean {
  return reason === QUOTA_EXCEEDED_CODE || reason === 'RATE_LIMIT'
}

/** The `retry-after` an adapter propagated through `httpLlmError`, when any. */
function retryAfterMs(error: LlmError): number | undefined {
  return error.failure.providerRetryAfterMs
}

/**
 * Classify a member failure. Quota and rate-limit failures cool down (using
 * the provider's own `retry-after` when sent, which is more accurate than
 * any fixed guess) — account-wide for account-metered providers, per-member
 * for model-scoped ones; auth failures park the account until re-login
 * (credentials are account-level); server/timeout failures get a short
 * per-member cooldown; transport failures and empty completions switch
 * without a record (an empty completion can follow from the request, and a
 * shared cooldown would stall other sessions that never sent it);
 * everything else — most importantly CONTEXT_WINDOW_EXCEEDED and ABORTED —
 * is the request's own fault and is rethrown untouched.
 * @param error - the failure thrown by a member adapter's stream.
 * @param provider - the failing member's provider (decides the quota scope).
 * @returns the action the pool should take.
 */
export function classifyPoolFailure(error: unknown, provider: ProviderId): PoolFailureAction {
  if (!(error instanceof LlmError)) return { action: 'throw' }
  switch (error.code) {
    case QUOTA_EXCEEDED_CODE:
    case 'RATE_LIMIT': {
      const modelScoped = MODEL_SCOPED_QUOTA_PROVIDERS.has(provider)
      const disclosed = retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS
      return {
        action: 'switch',
        // A model-scoped lane's disclosed reset really is about that lane, so it
        // is honoured as sent. An account-wide park is not: the 429 names one of
        // several windows (session, weekly, per-model) and cannot speak for every
        // model on the account — a weekly rollover once parked every Codex
        // account for 40–56 h. The usage snapshot models exhaustion per window;
        // the park is only the failover hint, so it is capped.
        cooldownMs: modelScoped ? disclosed : Math.min(disclosed, MAX_QUOTA_COOLDOWN_MS),
        reason: error.code,
        scope: modelScoped ? 'member' : 'account',
      }
    }
    case ACCOUNT_SUSPENDED_CODE:
      // A ToS ban is a permanent state of the account, not a credential fault
      // that a re-login clears, and retrying the same account can never succeed:
      // only a Google appeal lifts it. The pool therefore has to park it exactly
      // as it parks a rejected credential — switch away from every member of the
      // account — while the surfaced code keeps the real reason visible. The
      // cooldown deliberately stays AUTH_COOLDOWN_MS rather than something
      // longer: nothing here can tell a banned account from one whose appeal
      // succeeded, and a day-long park is already long enough that the member is
      // not retried within a session.
      return { action: 'switch', cooldownMs: AUTH_COOLDOWN_MS, reason: error.code, scope: 'account' }
    case 'AUTH':
    case 'INVALID_CREDENTIAL':
    case 'MISSING_CREDENTIAL':
      return { action: 'switch', cooldownMs: AUTH_COOLDOWN_MS, reason: error.code, scope: 'account' }
    case 'SERVER':
      // Codex Responses may disclose a member-local overload wait inside an SSE error.
      return { action: 'switch', cooldownMs: (provider === 'codex' ? retryAfterMs(error) : undefined) ?? TRANSIENT_COOLDOWN_MS, reason: error.code, scope: 'member' }
    case 'TIMEOUT':
      return { action: 'switch', cooldownMs: TRANSIENT_COOLDOWN_MS, reason: error.code, scope: 'member' }
    case 'EMPTY_RESPONSE':
    case 'TRANSPORT':
      return { action: 'switch' }
    case 'HTTP_402':
    case 'HTTP_404':
      // Plan/model availability is account-shaped: another account of the
      // same subscription may still serve. A 400 that is not a context-window
      // error stays HTTP_400 and throws (the request itself is at fault).
      return { action: 'switch', cooldownMs: TRANSIENT_COOLDOWN_MS, reason: error.code, scope: 'member' }
    case CONTEXT_WINDOW_EXCEEDED_CODE:
    case 'ABORTED':
    default:
      return { action: 'throw' }
  }
}

interface HealthRecord {
  unavailableUntil: number
  reason: string
}

/** One cooling record, named by its registry key (feeds the exhausted-pool diagnosis). */
export interface CoolingRecord {
  key: string
  unavailableUntil: number
  /** The failure code that parked the member (`RATE_LIMIT`, `AUTH`, `SERVER`, …). */
  reason: string
}

/**
 * Cooldown registry keyed by {@link memberKey}. A member whose cooldown has
 * expired is simply available again — recovery is proven by the next real
 * request, not by a background probe.
 */
export class PoolHealthRegistry {
  private readonly records = new Map<string, HealthRecord>()

  /** Whether a member may serve: neither it nor its whole account is cooling. */
  isMemberAvailable(provider: ProviderId, account: string, model: string, now = Date.now()): boolean {
    return this.isAvailable(accountKey(provider, account), now)
      && this.isAvailable(memberKey(provider, account, model), now)
  }

  /**
   * The records currently blocking one member — the account-wide one and the
   * member-level one, whichever exist and have not expired.
   *
   * Lets a caller distinguish "parked because a request was rejected" from
   * "parked because the provider says this account cannot serve", which is the
   * difference between a hint an authoritative snapshot may overrule and a
   * verdict it cannot.
   * @param provider - the member's provider.
   * @param account - the member's account key.
   * @param model - the member's model.
   * @param now - the instant to evaluate at.
   * @returns every live blocking record, oldest expiry first; empty when clear.
   */
  blockingRecords(provider: ProviderId, account: string, model: string, now = Date.now()): CoolingRecord[] {
    const blocking: CoolingRecord[] = []
    for (const key of [accountKey(provider, account), memberKey(provider, account, model)]) {
      const record = this.records.get(key)
      if (record === undefined) continue
      if (record.unavailableUntil <= now) {
        this.records.delete(key)
        continue
      }
      blocking.push({ key, unavailableUntil: record.unavailableUntil, reason: record.reason })
    }
    return blocking.sort((a, b) => a.unavailableUntil - b.unavailableUntil)
  }

  /** Whether one registry key is clear right now. */
  isAvailable(key: string, now = Date.now()): boolean {
    const record = this.records.get(key)
    if (record === undefined) return true
    if (record.unavailableUntil <= now) {
      this.records.delete(key)
      return true
    }
    return false
  }

  /** Park a member for `cooldownMs`; a longer existing cooldown wins. */
  markUnavailable(key: string, cooldownMs: number, reason: string, now = Date.now()): void {
    const until = now + cooldownMs
    const existing = this.records.get(key)
    if (existing !== undefined && existing.unavailableUntil > until) return
    this.records.set(key, { unavailableUntil: until, reason })
  }

  /**
   * Epoch ms at which the earliest cooling record among `keys` recovers;
   * `undefined` when none of them is cooling. The registry is shared by
   * every pool, so the caller passes the keys of ITS members (member and
   * account keys alike) — an unrelated pool's cooldown must not shape this
   * pool's retry hint. Feeds the pool-exhausted error's
   * `providerRetryAfterMs`.
   */
  earliestRecovery(keys: ReadonlySet<string>, now = Date.now()): number | undefined {
    return this.earliestRecoveryRecord(keys, now)?.unavailableUntil
  }

  /**
   * The earliest-recovering cooling record among `keys` (with the failure
   * code that parked it), or `undefined` when none of them is cooling. Lets
   * an exhausted pool say WHY its members are parked, instead of assuming a
   * rate limit.
   */
  earliestRecoveryRecord(keys: ReadonlySet<string>, now = Date.now()): CoolingRecord | undefined {
    let earliest: CoolingRecord | undefined
    for (const [key, record] of this.records) {
      if (record.unavailableUntil <= now) {
        this.records.delete(key)
        continue
      }
      if (!keys.has(key)) continue
      if (earliest === undefined || record.unavailableUntil < earliest.unavailableUntil) {
        earliest = { key, unavailableUntil: record.unavailableUntil, reason: record.reason }
      }
    }
    return earliest
  }

  /** Drop records of one provider, or of a single account when given (auth changes). */
  clear(provider: ProviderId, account?: string): void {
    const prefix = account === undefined ? `${provider}/` : `${provider}/${account}/`
    for (const key of [...this.records.keys()]) {
      if (key.startsWith(prefix)) this.records.delete(key)
    }
  }

  /**
   * Drop only the quota-derived parks of one account, keeping every record that
   * describes the account itself (auth, suspension, plan availability).
   *
   * Called when an authoritative usage snapshot contradicts a quota park: the
   * snapshot says the subscription still has quota, so the park was a stale
   * reading of a window that has since reopened (or was never this account's
   * to lose). Returning the count lets the caller decide whether re-polling is
   * worth the extra work.
   * @param provider - the account's provider.
   * @param account - the account key.
   * @returns how many records were released.
   */
  clearQuotaCooldowns(provider: ProviderId, account: string): number {
    const prefix = `${provider}/${account}/`
    let released = 0
    for (const [key, record] of [...this.records]) {
      if (!key.startsWith(prefix) || !isQuotaCooldownReason(record.reason)) continue
      this.records.delete(key)
      released += 1
    }
    return released
  }
}
