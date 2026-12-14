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

import { ACCOUNT_SUSPENDED_CODE } from './common.js'
import { GOOGLE_ALLOWANCE_LIMIT_CODE } from './google-ai-ultra-errors.js'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import type { ProviderId } from '../auth/store.js'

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
  | {
    action: 'switch'
    cooldownMs: number
    /** Genuine upstream retry delay when longer than the capped internal cooldown. */
    retryAfterMs?: number
    reason: string
    scope: PoolFailureScope
  }
  | { action: 'switch' }
  | { action: 'throw' }

/**
 * Providers whose quota windows are model-scoped, so a quota failure on one
 * model says nothing about its siblings (for example, Claude’s Opus/Sonnet lanes).
 */
const MODEL_SCOPED_QUOTA_PROVIDERS: ReadonlySet<ProviderId> = new Set(['claude'])

/** Whether a provider's quota cooldowns are model-scoped rather than account-wide. */
export function isModelScopedQuotaProvider(provider: ProviderId): boolean {
  return MODEL_SCOPED_QUOTA_PROVIDERS.has(provider)
}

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
    case GOOGLE_ALLOWANCE_LIMIT_CODE: {
      const cooldownMs = retryAfterMs(error)
      return cooldownMs === undefined ? { action: 'switch' }
        : { action: 'switch', cooldownMs, reason: error.code, scope: 'account' }
    }
    case QUOTA_EXCEEDED_CODE:
    case 'RATE_LIMIT': {
      const modelScoped = isModelScopedQuotaProvider(provider)
      const disclosed = retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS
      const cooldownMs = modelScoped ? disclosed : Math.min(disclosed, MAX_QUOTA_COOLDOWN_MS)
      return {
        action: 'switch',
        // A model-scoped lane's disclosed reset really is about that lane, so it
        // is honoured as sent. An account-wide park is capped at
        // MAX_QUOTA_COOLDOWN_MS for internal re-probing, while preserving the
        // genuine upstream reset in `retryAfterMs` so an exhausted pool still
        // reports the true wait to dsh-llm-retry (respecting rateLimit.maxWaitMs).
        cooldownMs,
        ...disclosed > cooldownMs ? { retryAfterMs: disclosed } : {},
        reason: error.code,
        scope: modelScoped ? 'member' : 'account',
      }
    }
    case ACCOUNT_SUSPENDED_CODE:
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
  id: number
  recordedAt: number
  unavailableUntil: number
  retryUntil: number
  /** Concurrent short rate limits still apply even if a longer quota hint is disproved. */
  backoffUntil: number
  reason: string
}

/** Options for {@link PoolHealthRegistry.markUnavailable}. */
export interface MarkUnavailableOptions {
  /** Genuine upstream retry delay when longer than the capped internal cooldown. */
  retryAfterMs?: number
}

/** One cooling record, named by its registry key (feeds the exhausted-pool diagnosis). */
export interface CoolingRecord {
  key: string
  unavailableUntil: number
  /** Genuine upstream retry instant when longer than `unavailableUntil`. */
  retryUntil?: number
  /** The failure code that parked the member (`RATE_LIMIT`, `AUTH`, `SERVER`, …). */
  reason: string
}

/** A captured long account-wide quota park eligible for usage reconciliation. */
export interface ReconcilableQuotaRecord {
  key: string
  id: number
  recordedAt: number
}

/** The recovery instant an exhausted pool should advertise upstream. */
export function recoveryHintUntil(record: Pick<CoolingRecord, 'unavailableUntil' | 'retryUntil'>): number {
  return record.retryUntil ?? record.unavailableUntil
}

function toCoolingRecord(key: string, record: HealthRecord): CoolingRecord {
  return {
    key,
    unavailableUntil: record.unavailableUntil,
    ...record.retryUntil > record.unavailableUntil ? { retryUntil: record.retryUntil } : {},
    reason: record.reason,
  }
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
  private nextId = 0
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
      const record = this.activeRecord(key, now)
      if (record === undefined) continue
      blocking.push(toCoolingRecord(key, record))
    }
    return blocking.sort((a, b) => a.unavailableUntil - b.unavailableUntil)
  }

  /**
   * Return the captured long account-wide quota park blocking this member, if
   * and only if it is eligible for usage reconciliation:
   * - not a model-scoped quota provider (Claude per-model resets stay respected)
   * - no member-level blocker (transient, availability, or model-scoped)
   * - the account-wide blocker is a quota/rate-limit park whose genuine wait
   *   exceeded {@link MAX_QUOTA_COOLDOWN_MS} (short Retry-After and default
   *   burst backoffs are never defeated by remaining weekly quota)
   */
  reconcilableQuotaRecord(
    provider: ProviderId,
    account: string,
    model: string,
    now = Date.now(),
  ): ReconcilableQuotaRecord | undefined {
    if (isModelScopedQuotaProvider(provider)) return undefined
    if (this.activeRecord(memberKey(provider, account, model), now) !== undefined) return undefined
    const key = accountKey(provider, account)
    const record = this.activeRecord(key, now)
    if (record === undefined || !isQuotaCooldownReason(record.reason)) return undefined
    if (record.backoffUntil > now) return undefined
    return { key, id: record.id, recordedAt: record.recordedAt }
  }

  /** Latest `recordedAt` across live blocking records for one member, if any. */
  latestBlockingRecordedAt(provider: ProviderId, account: string, model: string, now = Date.now()): number | undefined {
    let latest: number | undefined
    for (const key of [accountKey(provider, account), memberKey(provider, account, model)]) {
      const record = this.activeRecord(key, now)
      if (record === undefined) continue
      if (latest === undefined || record.recordedAt > latest) latest = record.recordedAt
    }
    return latest
  }

  /** Whether one registry key is clear right now. */
  isAvailable(key: string, now = Date.now()): boolean {
    return this.activeRecord(key, now) === undefined
  }

  /** The reason and recovery time for one key, while its cooldown is active. */
  coolingRecord(key: string, now = Date.now()): CoolingRecord | undefined {
    const record = this.activeRecord(key, now)
    return record === undefined ? undefined : toCoolingRecord(key, record)
  }

  private activeRecord(key: string, now: number): HealthRecord | undefined {
    const record = this.records.get(key)
    if (record !== undefined && record.unavailableUntil <= now) {
      this.records.delete(key)
      return undefined
    }
    return record
  }

  /** Park a member for `cooldownMs`; a longer existing cooldown wins. */
  markUnavailable(
    key: string,
    cooldownMs: number,
    reason: string,
    now = Date.now(),
    options?: MarkUnavailableOptions,
  ): void {
    // A disabled registry records nothing, so no member is ever skipped on a
    // later request. Failover inside the current request is unaffected: the
    // caller walks its candidate list regardless of what is recorded here.
    if (!this.enabled) return
    const until = now + cooldownMs
    const retryUntil = now + Math.max(cooldownMs, options?.retryAfterMs ?? cooldownMs)
    const existing = this.activeRecord(key, now)
    const accountQuota = key.endsWith('/*') && isQuotaCooldownReason(reason)
    const priorQuota = existing && key.endsWith('/*') && isQuotaCooldownReason(existing.reason)
      ? existing : undefined
    // Account verdicts take precedence over generic quota hints in either arrival order.
    if (existing && !priorQuota && (accountQuota || existing.unavailableUntil > until)) return
    // A shorter concurrent 429 must still invalidate an in-flight reconciliation.
    // Keep its mandatory backoff alongside the longer, potentially misleading reset.
    const prior = accountQuota ? priorQuota : undefined
    this.records.set(key, {
      id: ++this.nextId,
      recordedAt: now,
      unavailableUntil: Math.max(until, prior?.unavailableUntil ?? 0),
      retryUntil: Math.max(retryUntil, prior?.retryUntil ?? 0),
      backoffUntil: Math.max(prior?.backoffUntil ?? 0, retryUntil - now <= MAX_QUOTA_COOLDOWN_MS ? until : 0),
      reason,
    })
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
    const record = this.earliestRecoveryRecord(keys, now)
    return record === undefined ? undefined : recoveryHintUntil(record)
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
      const candidate = toCoolingRecord(key, record)
      if (earliest === undefined || recoveryHintUntil(candidate) < recoveryHintUntil(earliest)) {
        earliest = candidate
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
   * Release one specific quota-cooldown record only if it is still the exact
   * record captured earlier. Prevents a slow usage check from erasing a newer
   * block written during an await.
   */
  releaseQuotaRecord(key: string, id: number): boolean {
    const record = this.records.get(key)
    if (record === undefined || record.id !== id || !isQuotaCooldownReason(record.reason)) return false
    this.records.delete(key)
    return true
  }

  /**
   * Drop only quota-derived parks for an account (and, when given, one specific
   * model), keeping every non-quota record (auth, suspension, allowance limit,
   * server) and never touching sibling models on the same account.
   *
   * When `model` is omitted, only the account-wide quota record is considered;
   * per-model lanes (such as Claude Opus/Sonnet) remain isolated.
   * @param provider - the account's provider.
   * @param account - the account key.
   * @param model - optional model whose member-scoped quota record may also be cleared.
   * @returns how many records were released.
   */
  clearQuotaCooldowns(provider: ProviderId, account: string, model?: string): number {
    const keys = model === undefined
      ? [accountKey(provider, account)]
      : [accountKey(provider, account), memberKey(provider, account, model)]
    let released = 0
    for (const key of keys) {
      const record = this.records.get(key)
      if (record === undefined || !isQuotaCooldownReason(record.reason)) continue
      this.records.delete(key)
      released += 1
    }
    return released
  }
}
