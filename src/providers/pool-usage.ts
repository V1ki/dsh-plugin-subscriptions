/**
 * Quota tracking for pool members: polls the providers' usage endpoints
 * (the same normalized `ProviderUsage` shape the Settings page consumes) and
 * turns the windows into a scheduling score.
 *
 * The score is a REQUIRED BURN RATE: the fraction of the window that must be
 * consumed per millisecond for the quota to be exactly used up at reset time
 * (`remaining / timeUntilReset`). Subscription quota does not roll over, so a
 * window about to reset with plenty left is the most urgent to spend — the
 * `quota_aware` strategy therefore prefers the highest-urgency member, which
 * over time converges on every window hitting zero right at its reset.
 */

import { isMissingOrInvalidCredential, OAuthEndpointError } from './common.js'
import type { ProviderUsage, UsageWindow } from './common.js'
import type { ProviderId } from '../auth/store.js'
import type { ConcretePoolMember } from './pool-family.js'
import { accountKey, isModelScopedQuotaProvider, memberKey } from './pool-health.js'

/** Near-full members are tried only after members below this fill level. */
export const QUOTA_FULL_PERCENT = 95
/**
 * Exhausted subscription windows stop routing unless Codex reports remaining
 * purchased credits. A missing or zero balance is not permission to spend.
 */
export const QUOTA_EXHAUSTED_PERCENT = 100
/** How long a usage snapshot is trusted before a background refresh. */
export const USAGE_TTL_MS = 5 * 60_000
/**
 * Shortest time between two usage lookups of one account that are made to end
 * a cooldown. Each rejected request restarts its cooldown and so asks for a
 * newer lookup; without a spacing, sessions rejected one after another would
 * each send one, and Claude's usage endpoint limits its callers quickly.
 */
export const RECHECK_SPACING_MS = 15_000
/** How soon to look again if usage still shows a window as exhausted after its reset time. */
const RESET_CONFIRM_MS = 60_000

/** Claude model families, as model ids and usage scopes both spell them. */
const CLAUDE_MODEL_FAMILIES: readonly string[] = ['opus', 'sonnet', 'haiku', 'fable', 'mythos']

/** Assumed window length when the provider discloses no `resetsAt`. */
const FALLBACK_HORIZON_MS: Record<UsageWindow['kind'], number> = {
  session: 5 * 60 * 60_000,
  weekly: 7 * 24 * 60 * 60_000,
  other: 30 * 24 * 60 * 60_000,
}

/** The scheduling view of one member's quota. */
export interface MemberQuota {
  /** False when a window is near-full or the login is gone. */
  available: boolean
  /** A known exhausted window with no remaining Codex credits. */
  exhausted?: true
  /**
   * Epoch ms at which the last of the exhausted windows resets. Absent when
   * the member is not exhausted, or when one of them names no reset time.
   */
  recoversAt?: number
  /**
   * Epoch ms at which to look again. Set when {@link recoversAt} has passed but
   * usage still reports the windows as exhausted, so only a lookup can tell.
   */
  recheckAt?: number
  /**
   * Included windows are exhausted, but Codex still reports spendable credits.
   * Ranked after every account that still has included quota.
   */
  creditFunded?: true
  /** Burn rate in strategy-specific units; 0 when unmeasured. */
  urgency: number
  /** Epoch ms of the snapshot this was computed from; 0 when none. */
  fetchedAt: number
  /**
   * True only when scored from a fresh, successful, supported snapshot that
   * contained at least one window applicable to this member. Absent for
   * unsupported providers, fetch errors, negative-cache fallbacks, stale SWR
   * reads, and snapshots without an applicable window.
   */
  freshEvidence?: true
  /**
   * True only when {@link freshEvidence} also shows quota left in every limit
   * that can apply to this member, so a quota cooldown may end on it. The two
   * differ for Claude: one applicable window proves nothing about a
   * model-specific limit the snapshot leaves out or names unclearly.
   */
  quotaConfirmed?: true
}

/** Options controlling freshness requirements for {@link PoolUsageTracker.quotaFor}. */
export interface QuotaLookupOptions {
  /** Await a live refresh when the cached snapshot is stale instead of serving SWR. */
  fresh?: boolean
  /**
   * Require a lookup that can answer for a cooldown of this member that began
   * at this epoch ms: one started since, and after the rejection last reported
   * through {@link PoolUsageTracker.expire} (still respects failure cooldowns).
   */
  minFetchedAt?: number
}

/** Options controlling cache-bypass pacing for {@link PoolUsageTracker.snapshotFor}. */
export interface UsageSnapshotOptions {
  /**
   * Minimum interval in ms between forced cache bypasses for one account
   * (used by status-bar badge clicks with `resetPoolHealth: false`).
   * Omitted by Settings' manual Refresh, which always bypasses a fresh snapshot.
   */
  minForceIntervalMs?: number
}

/** One usage lookup. The number orders it among rejections, which can fall into the same millisecond. */
interface Lookup {
  number: number
  startedAt: number
}

/** A successful snapshot, cached until `ttlMs` (or the entry's own `cooldownMs`) elapses. */
interface SnapshotEntry {
  snapshot: ProviderUsage
  /** The lookup that brought it. */
  lookup?: Lookup
  fetchedAt?: number
  /** When a lookup first showed a window as exhausted after its reset, if all since then did. */
  lateSince?: number
  error?: undefined
  at: number
  cooldownMs?: undefined
}

/**
 * A cached fetch failure — the negative-cache counterpart of {@link SnapshotEntry}.
 * Without this, a failing endpoint (a 429, a timeout) is retried on every
 * single `quotaFor`/`snapshotFor` call, since nothing about a rejected
 * promise ever reached `entries`. For an endpoint that rate-limits
 * progressively (each hit within the window pushes the next one further
 * out), that retry storm is a permanent lockout, not a transient blip.
 *
 * `lastSnapshot` carries forward the most recent successful fetch, when one
 * exists, so a member/display that was showing real data before this
 * failure keeps showing it (stale, but not blank) through the cooldown
 * instead of falling back to the zero-urgency/no-data degraded state.
 */
interface FailureEntry {
  snapshot?: undefined
  error: unknown
  at: number
  /** Overrides `ttlMs` — the endpoint's own `retry-after` when it sent one. */
  cooldownMs: number
  /** The last successful snapshot before this failure, when one exists. */
  lastSnapshot?: ProviderUsage
  lastSnapshotAt?: number
  /** See {@link SnapshotEntry.lateSince}. */
  lateSince?: number
}

type CacheEntry = SnapshotEntry | FailureEntry

/**
 * Per-ACCOUNT usage snapshots with in-flight dedupe and
 * stale-while-revalidate refresh. Providers without a usage endpoint
 * (copilot) resolve no fetcher and score a constant zero urgency — which
 * naturally ranks them behind every measured member. Fetchers are resolved
 * lazily per (provider, account) so accounts added after startup join
 * tracking on their first score.
 */
export class PoolUsageTracker {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<ProviderUsage>>()
  private readonly expiredFetches = new WeakSet<Promise<ProviderUsage>>()
  /** The last lookup started per `provider/account`, whatever asked for it. */
  private readonly lastLookup = new Map<string, Lookup>()
  private lookupCount = 0
  /** Per health registry key, how many lookups had started when it was last rejected. None of them can answer for it. */
  private readonly rejections = new Map<string, number>()
  /** Start timestamp of the last rate-limited forced refresh per `provider/account`. */
  private readonly lastLimitedForceAt = new Map<string, number>()

  constructor(
    private readonly fetcherFor: (provider: ProviderId, account: string) => (() => Promise<ProviderUsage>) | undefined,
    private readonly ttlMs = USAGE_TTL_MS,
  ) {}

  /**
   * The quota view of one member. A cold cache awaits the first fetch; a
   * stale non-exhausted snapshot answers immediately while refreshing in the
   * background. Exhausted snapshots, and Codex accounts already known to be
   * spending credits, await their expired-cache refresh so a reset or a
   * depleted balance can change routing on this call. A live failure cooldown
   * never triggers another fetch.
   *
   * Failures discard stale urgency but preserve known exhaustion and a known
   * credit-funded fallback. An outage must not turn a blocked subscription
   * into permission to spend credits, and must not hide a balance that was
   * already confirmed. Only a successful usage lookup (or explicit
   * invalidation) clears either state.
   * @param member - the pool member to score (account resolved).
   * @returns availability plus the urgency score.
   */
  async quotaFor(member: ConcretePoolMember, normalized = false, options?: QuotaLookupOptions): Promise<MemberQuota> {
    const quota = await this.lookUpQuota(member, normalized, options)
    if (quota.recoversAt === undefined || quota.recoversAt > Date.now()) return quota
    const entry = this.entries.get(`${member.provider}/${member.account}`)
    return entry === undefined ? quota : { ...quota, recheckAt: contradictedUntil(quota.recoversAt, entry) }
  }

  private async lookUpQuota(member: ConcretePoolMember, normalized: boolean, options?: QuotaLookupOptions): Promise<MemberQuota> {
    const key = `${member.provider}/${member.account}`
    const fetcher = this.fetcherFor(member.provider, member.account)
    if (fetcher === undefined) return { available: true, urgency: 0, fetchedAt: 0 }
    const entry = this.entries.get(key)
    const minFetchedAt = options?.minFetchedAt
    if (entry !== undefined) {
      const fresh = this.answers(entry, member, minFetchedAt)
      if (entry.snapshot !== undefined) {
        const quota = this.score(member, entry, normalized, fresh)
        if (fresh) return quota
        if (options?.fresh !== true && !quota.exhausted && !quota.creditFunded && entry.at !== Number.NEGATIVE_INFINITY) {
          void this.refresh(key, fetcher).catch(() => undefined)
          return quota
        }
        // A reset may have restored the subscription since the last lookup.
      } else if (fresh) {
        return this.failedQuota(member, entry.error, entry)
      }
      // The cooldown expired: fall through to a fresh, blocking attempt.
    }
    try {
      const snapshot = await this.refresh(key, fetcher)
      const stored = this.entries.get(key)
      const current = stored?.snapshot === snapshot ? stored : undefined
      const fresh = current !== undefined
        && (minFetchedAt === undefined ? Number.isFinite(current.at) : this.answersFor(member, current.lookup, minFetchedAt))
      return this.score(member, { snapshot, at: current?.fetchedAt ?? Date.now() }, normalized, fresh)
    } catch (error: unknown) {
      return this.failedQuota(member, error, entry)
    }
  }

  /** Whether a cached outcome still stands, and answers for a cooldown that began at `minFetchedAt` if one is given. */
  private answers(entry: CacheEntry, member: ConcretePoolMember, minFetchedAt?: number): boolean {
    // Another model's rejection expires the entry, but not what it says about this one.
    const forCooldown = entry.snapshot !== undefined && minFetchedAt !== undefined
    const at = forCooldown ? entry.fetchedAt ?? entry.at : entry.at
    // Its age is unknown, and negative, after the system clock was set back.
    return at <= Date.now() && Date.now() < this.standsUntil(entry, at)
      && (!forCooldown || this.answersFor(member, entry.lookup, minFetchedAt))
  }

  /** Whether a lookup began late enough to say something about a cooldown of this member that began at `since`. */
  private answersFor({ provider, account, model }: ConcretePoolMember, lookup: Lookup | undefined, since: number): boolean {
    return lookup !== undefined && lookup.startedAt >= since
      && [accountKey(provider, account), memberKey(provider, account, model)]
        .every(key => lookup.number > (this.rejections.get(key) ?? 0))
  }

  /**
   * How long an outcome cached at `at` stands: a failure through its cooldown, a
   * snapshot through its TTL. An exhausted window ends that when it resets, and
   * a snapshot taken later that still shows it exhausted is soon checked again.
   */
  private standsUntil(entry: CacheEntry, at = entry.at): number {
    if (entry.snapshot === undefined) return at + entry.cooldownMs
    const passed = lastPassedReset(entry.snapshot, Date.now())
    if (passed === undefined) return at + this.ttlMs
    return passed > at ? at : at + Math.min(this.ttlMs, RESET_CONFIRM_MS)
  }

  /**
   * Space out the lookups that check whether a cooldown can end. Call it right
   * before {@link quotaFor}, which then reads the cache, joins the pending
   * lookup, or starts the one lookup that all waiting callers share.
   * @param minFetchedAt - when the cooldown began; an older answer is no use.
   * @param wait - hold the caller until a lookup is due, instead of declining.
   * @returns false when a lookup is not due yet and the caller did not wait, or
   *   when the member was rejected again while it waited. One caller never
   *   waits longer than {@link RECHECK_SPACING_MS}.
   */
  async recheckTurn(member: ConcretePoolMember, minFetchedAt: number, wait: boolean): Promise<boolean> {
    const key = `${member.provider}/${member.account}`
    const waitMs = (): number => {
      const entry = this.entries.get(key)
      if (entry !== undefined && this.answers(entry, member, minFetchedAt)) return 0
      const last = this.lastLookup.get(key)
      // A pending lookup that began before the latest rejection cannot answer for it.
      if (last === undefined || this.inflight.has(key) && this.answersFor(member, last, minFetchedAt)) return 0
      const sinceMs = Date.now() - last.startedAt
      // Negative after the system clock was set back, which says nothing about the spacing.
      return sinceMs < 0 ? 0 : Math.max(0, RECHECK_SPACING_MS - sinceMs)
    }
    const untilDue = waitMs()
    if (untilDue === 0) return true
    if (!wait) return false
    await new Promise(resolve => setTimeout(resolve, untilDue))
    return waitMs() === 0
  }

  /**
   * Keep a known blocked or credit-funded state through usage-endpoint failures.
   * A blocked one ends with the reset, or the account would stay out for as
   * long as the lookups fail: a request then finds out.
   */
  private failedQuota(member: ConcretePoolMember, error: unknown, entry?: CacheEntry): MemberQuota {
    const degraded = degradedQuota(error)
    const snapshot = entry?.snapshot ?? entry?.lastSnapshot
    const previous = snapshot === undefined ? undefined : this.score(member, { snapshot, at: 0 })
    if (previous?.exhausted) {
      const { recoversAt } = previous
      if (entry !== undefined && recoversAt !== undefined && Date.now() >= contradictedUntil(recoversAt, entry)) return degraded
      return { ...degraded, available: false, exhausted: true, ...recoversAt === undefined ? {} : { recoversAt } }
    }
    if (previous?.creditFunded) return { ...degraded, available: false, urgency: 0, creditFunded: true }
    return degraded
  }

  /**
   * Same cache as {@link quotaFor}, for direct display (the Settings page):
   * the raw snapshot, or the original fetch error, instead of a routing
   * score.
   * @param provider - the account's provider.
   * @param account - the account key.
   * @param force - bypass a fresh cached SNAPSHOT for an honest re-check (the
   *   manual Refresh button). A live failure cooldown is never bypassed —
   *   retrying through it is exactly what turns a 429 into a permanent
   *   lockout, so even a forced call still answers from the negative cache.
   * @param options - optionally limit repeated cache bypasses for a badge.
   * @returns `{ supported: false }` when the provider has no usage fetcher.
   */
  async snapshotFor(
    provider: ProviderId,
    account: string,
    force = false,
    options?: UsageSnapshotOptions,
  ): Promise<ProviderUsage> {
    const fetcher = this.fetcherFor(provider, account)
    if (fetcher === undefined) return { supported: false }
    const key = `${provider}/${account}`
    const now = Date.now()
    const entry = this.entries.get(key)
    const interval = force ? options?.minForceIntervalMs : undefined
    const last = this.lastLimitedForceAt.get(key)
    const limited = interval !== undefined && last !== undefined && now - last < interval
    if (entry !== undefined && now - entry.at < (entry.cooldownMs ?? this.ttlMs)) {
      if (entry.snapshot !== undefined) {
        // A second tab joins the first tab's pending refresh, even when it
        // cannot initiate a new one. Expired snapshots always fall through.
        if (!force || (limited && !this.inflight.has(key))) return entry.snapshot
      } else if (entry.lastSnapshot !== undefined) {
        // A stale-but-real snapshot beats surfacing the cooldown error to
        // every display surface — this is what was previously showing, so
        // keep showing it (even through a forced refresh: retrying past the
        // cooldown is exactly the retry storm `cooldownMs` exists to avoid).
        return entry.lastSnapshot
      } else {
        throw entry.error
      }
    }
    if (interval !== undefined && !limited) this.lastLimitedForceAt.set(key, now)
    try {
      return await this.refresh(key, fetcher)
    } catch (error: unknown) {
      // Same fallback as the already-cooling-down branch above, for the
      // fetch that just failed on THIS call: `refresh` recorded whatever
      // snapshot was on record before it ran onto the new failure entry.
      const failed = this.entries.get(key)
      if (failed?.snapshot === undefined && failed?.lastSnapshot !== undefined) return failed.lastSnapshot
      throw error
    }
  }

  /** Decorate a copy for UI consumers; raw snapshots and routing stay unchanged. */
  async displaySnapshotFor(
    provider: ProviderId,
    account: string,
    force = false,
    options?: UsageSnapshotOptions,
  ): Promise<ProviderUsage> {
    const snapshot = await this.snapshotFor(provider, account, force, options)
    const entry = this.entries.get(`${provider}/${account}`)
    if (!entry) return snapshot
    const fetchedAt = entry.snapshot !== undefined ? (entry.fetchedAt ?? entry.at) : entry.lastSnapshotAt
    return {
      ...snapshot,
      ...(fetchedAt === undefined || !Number.isFinite(fetchedAt) ? {} : { fetchedAt, staleAt: fetchedAt + this.ttlMs }),
      stale: entry.snapshot === undefined || Date.now() - entry.at >= this.ttlMs,
      refreshFailed: entry.snapshot === undefined,
      ...(entry.snapshot === undefined ? { retryAt: entry.at + entry.cooldownMs } : {}),
    }
  }

  /**
   * Recheck after an inference quota failure without erasing another model lane's exhaustion.
   * @param rejected - the health registry key the failure put a cooldown on.
   */
  expire(provider: ProviderId, account: string, rejected = accountKey(provider, account)): void {
    const key = `${provider}/${account}`
    this.rejections.set(rejected, this.lookupCount)
    const entry = this.entries.get(key)
    // A background lookup started before this failure can finish after it.
    // Preserve its result for display, but never use it to lift the new cooldown.
    const pending = this.inflight.get(key)
    if (pending) this.expiredFetches.add(pending)
    // Respect a usage-endpoint cooldown; inference errors do not lift it.
    if (entry?.snapshot !== undefined) this.entries.set(key, { ...entry, at: Number.NEGATIVE_INFINITY })
  }

  /** Drop cached snapshots: one account, or a whole provider when `account` is omitted. */
  invalidate(provider: ProviderId, account?: string): void {
    if (account !== undefined) {
      const key = `${provider}/${account}`
      for (const state of [this.entries, this.lastLimitedForceAt, this.lastLookup]) state.delete(key)
      return
    }
    for (const state of [this.entries, this.lastLimitedForceAt, this.lastLookup]) {
      for (const key of [...state.keys()]) {
        if (key.startsWith(`${provider}/`)) state.delete(key)
      }
    }
  }

  /**
   * Run (or join) the single in-flight fetch for one account key, caching
   * either outcome. A missing/invalid credential is deliberately NOT
   * negative-cached: it costs no network round trip (the session lookup
   * fails before the request goes out) and re-checking live means the
   * member rejoins routing the instant its login is fixed, rather than
   * waiting out a stale cooldown.
   */
  private refresh(key: string, fetcher: () => Promise<ProviderUsage>): Promise<ProviderUsage> {
    let pending = this.inflight.get(key)
    if (pending === undefined) {
      // Captured before the fetch starts: whichever real snapshot is on
      // record right now is what a failure below should fall back to. A
      // failure entry's own `lastSnapshot` counts too — otherwise the stale
      // snapshot would survive exactly one cooldown and vanish on the next
      // consecutive failure, even though nothing newer ever replaced it.
      const prior = this.entries.get(key)
      const lastSnapshot = prior?.snapshot ?? prior?.lastSnapshot
      const lastSnapshotAt = prior?.snapshot !== undefined ? (prior.fetchedAt ?? prior.at) : prior?.lastSnapshotAt
      const lookup: Lookup = { number: ++this.lookupCount, startedAt: Date.now() }
      this.lastLookup.set(key, lookup)
      pending = fetcher().then(
        (snapshot) => {
          const fetchedAt = Date.now()
          const at = pending && this.expiredFetches.has(pending) ? Number.NEGATIVE_INFINITY : fetchedAt
          const passed = lastPassedReset(snapshot, fetchedAt)
          // A reset later than the first late look belongs to another window.
          const lateSince = passed === undefined ? undefined
            : prior?.lateSince !== undefined && passed <= prior.lateSince ? prior.lateSince : fetchedAt
          this.entries.set(key, { snapshot, lookup, at, fetchedAt, ...lateSince === undefined ? {} : { lateSince } })
          return snapshot
        },
        (error: unknown) => {
          if (isMissingOrInvalidCredential(error)) {
            // A missing login never reaches the provider and must not consume
            // the next badge refresh after the credentials become available.
            this.lastLimitedForceAt.delete(key)
          } else {
            this.entries.set(key, {
              error,
              at: Date.now(),
              cooldownMs: cooldownFor(error, this.ttlMs),
              ...lastSnapshot === undefined ? {} : { lastSnapshot },
              ...lastSnapshotAt === undefined ? {} : { lastSnapshotAt },
              ...prior?.lateSince === undefined ? {} : { lateSince: prior.lateSince },
            })
          }
          throw error
        },
      ).finally(() => {
        this.inflight.delete(key)
      })
      this.inflight.set(key, pending)
    }
    return pending
  }

  /** Score one member against a snapshot's windows. */
  private score(member: ConcretePoolMember, entry: SnapshotEntry, normalized = false, fresh = false): MemberQuota {
    const windows = entry.snapshot.supported
      ? (entry.snapshot.windows ?? []).filter(window =>
        Number.isFinite(window.usedPercent) && windowApplies(window, member.model, member.provider))
      : []
    let available = true
    let urgency = 0
    for (const window of windows) {
      if (window.usedPercent >= QUOTA_FULL_PERCENT) available = false
      urgency = Math.max(urgency, normalized ? normalizedWindowUrgency(window, Date.now()) : windowUrgency(window))
    }
    const usedUp = windows.filter(isUsedUp)
    const windowExhausted = usedUp.length > 0
    const creditFunded = windowExhausted && codexCreditsFunded(entry.snapshot, member.provider)
    const exhausted = windowExhausted && !creditFunded
    const resets = usedUp.map(window => window.resetsAt).filter(at => at !== undefined && Number.isFinite(at)) as number[]
    const freshEvidence = fresh && windows.length > 0
    const quotaConfirmed = freshEvidence && !exhausted
      && (!isModelScopedQuotaProvider(member.provider) || modelLimitsClear(entry.snapshot, member.model))
    return {
      available: available && !creditFunded,
      urgency: creditFunded ? 0 : urgency,
      fetchedAt: entry.at,
      ...freshEvidence ? { freshEvidence: true as const } : {},
      ...quotaConfirmed ? { quotaConfirmed: true as const } : {},
      ...exhausted ? { exhausted: true as const } : {},
      ...exhausted && resets.length === usedUp.length ? { recoversAt: Math.max(...resets) } : {},
      ...creditFunded ? { creditFunded: true as const } : {},
    }
  }
}

/**
 * Whether a Codex account may keep serving after its included windows are
 * exhausted. Only an unlimited flag or a positive reported balance counts;
 * a missing snapshot, a zero balance, or an overage block does not.
 */
export function codexCreditsFunded(snapshot: ProviderUsage, provider: ProviderId): boolean {
  if (provider !== 'codex') return false
  const credits = snapshot.credits
  if (credits === undefined || credits.overageLimitReached === true) return false
  if (credits.unlimited) return true
  if (credits.balance !== undefined) {
    const balance = Number(credits.balance)
    return Number.isFinite(balance) && balance > 0
  }
  return credits.hasCredits
}

/**
 * The routing view of a fetch failure. Logged out: the member cannot serve
 * at all. Any other failure (network, endpoint rate limit) must not block
 * routing — the member stays available with a zero score, degrading the
 * strategy to plain priority order for it.
 */
function degradedQuota(error: unknown): MemberQuota {
  return isMissingOrInvalidCredential(error)
    ? { available: false, urgency: 0, fetchedAt: 0 }
    : { available: true, urgency: 0, fetchedAt: 0 }
}

/** How long to hold a failure in the negative cache: the endpoint's own `retry-after`, or the default TTL. */
function cooldownFor(error: unknown, defaultTtlMs: number): number {
  return error instanceof OAuthEndpointError && error.retryAfterMs !== undefined ? error.retryAfterMs : defaultTtlMs
}

/**
 * Whether a window constrains this model: unscoped windows always do; a
 * model-scoped window (Claude's Opus/Sonnet lanes) applies when its scope
 * names the model family. Exported for the usage window tracker, which
 * places request counts by the same rule routing scores quota by.
 */
export function windowApplies(window: Pick<UsageWindow, 'scope'>, model: string, provider: ProviderId): boolean {
  if (window.scope === undefined) return true
  return model.toLowerCase().includes(window.scope.toLowerCase())
}

/** The latest reset, up to `now`, of a window that a snapshot shows as exhausted. */
function lastPassedReset(snapshot: ProviderUsage, now: number): number | undefined {
  const passed = (snapshot.windows ?? []).filter(isUsedUp).map(window => window.resetsAt ?? Number.NaN).filter(reset => reset <= now)
  return passed.length === 0 ? undefined : Math.max(...passed)
}

/**
 * Until when a snapshot that shows a window as exhausted outweighs its reset
 * time: until the reset itself, unless the snapshot is newer. Then the usage
 * numbers are late, by an unknown time, so each look waits twice as long as
 * they have been seen to be. At even steps a session would spend its retries within
 * minutes and miss the known reset of another account; at these, they last
 * beyond the longest wait a session accepts by default.
 */
function contradictedUntil(resetsAt: number, entry: CacheEntry): number {
  const seenAt = (entry.snapshot === undefined ? entry.lastSnapshotAt : entry.fetchedAt) ?? entry.at
  return seenAt < resetsAt ? resetsAt : seenAt + Math.max(RESET_CONFIRM_MS, 2 * (seenAt - (entry.lateSince ?? seenAt)))
}

/** Whether a window has nothing left, by the provider's own figure. */
function isUsedUp(window: UsageWindow): boolean {
  return window.usedPercent >= QUOTA_EXHAUSTED_PERCENT
}

/**
 * Whether a Claude snapshot rules out every limit that could reject `model`:
 * it read all reported limits, includes the account-wide ones that apply to
 * every model, and every exhausted window clearly belongs to another model.
 */
function modelLimitsClear(snapshot: ProviderUsage, model: string): boolean {
  const windows = snapshot.windows ?? []
  return snapshot.partial !== true
    && windows.some(window => window.scope === undefined)
    && windows.every(window => !isUsedUp(window)
      || (window.scope !== undefined && namesOtherModel(window.scope, model)))
}

/** Whether a scope names a known Claude family and none of its names is this model's. */
function namesOtherModel(scope: string, model: string): boolean {
  const named = CLAUDE_MODEL_FAMILIES.filter(family => scope.toLowerCase().includes(family))
  return named.length > 0 && !named.some(family => model.toLowerCase().includes(family))
}

/** Dimensionless urgency for the opt-in strategy. Missing timing adds no reset bonus. */
export function normalizedWindowUrgency(window: UsageWindow, now: number): number {
  const remaining = Math.max(0, Math.min(1, 1 - window.usedPercent / 100))
  const { durationMs, resetsAt } = window
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0
    || resetsAt === undefined || !Number.isFinite(resetsAt)) return remaining
  const timeFraction = Math.min(1, Math.max(0.001, (resetsAt - now) / durationMs))
  return remaining / timeFraction
}

/** The required burn rate of one window (fraction per ms). */
function windowUrgency(window: UsageWindow, now = Date.now()): number {
  const remaining = Math.max(0, 1 - window.usedPercent / 100)
  const horizon = window.resetsAt !== undefined
    ? Math.max(window.resetsAt - now, 1)
    : FALLBACK_HORIZON_MS[window.kind]
  return remaining / horizon
}
