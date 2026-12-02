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
    case 'RATE_LIMIT':
      return {
        action: 'switch',
        cooldownMs: retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS,
        reason: error.code,
        scope: MODEL_SCOPED_QUOTA_PROVIDERS.has(provider) ? 'member' : 'account',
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

/** Options for {@link PoolHealthRegistry}. */
export interface PoolHealthOptions {
  /**
   * Whether failures are remembered at all (default `true`). A disabled
   * registry never parks anything: the pool still fails over inside one
   * request, but it stops refusing the account on the NEXT request, so a
   * transient failure reaches the caller — and the host's own LLM retry
   * policy — instead of being turned into a self-inflicted outage. Meant for
   * single-account users whose retry loop lives above this plugin.
   */
  enabled?: boolean
}

/**
 * Cooldown registry keyed by {@link memberKey}. A member whose cooldown has
 * expired is simply available again — recovery is proven by the next real
 * request, not by a background probe.
 */
export class PoolHealthRegistry {
  private readonly records = new Map<string, HealthRecord>()
  private enabled: boolean

  constructor(options: PoolHealthOptions = {}) {
    this.enabled = options.enabled !== false
  }

  /**
   * Turn recording on or off at runtime (the Settings toggle). Disabling
   * clears what was already parked, so the switch takes effect for the very
   * next request instead of waiting out the longest existing cooldown.
   */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    if (!enabled) this.records.clear()
  }

  /** Whether a member may serve: neither it nor its whole account is cooling. */
  isMemberAvailable(provider: ProviderId, account: string, model: string, now = Date.now()): boolean {
    return this.isAvailable(accountKey(provider, account), now)
      && this.isAvailable(memberKey(provider, account, model), now)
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
    // A disabled registry records nothing, so no member is ever skipped on a
    // later request. Failover inside the current request is unaffected: the
    // caller walks its candidate list regardless of what is recorded here.
    if (!this.enabled) return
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
}
