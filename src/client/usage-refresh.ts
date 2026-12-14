/**
 * Refresh scheduling for the composer usage badge: decides whether a request
 * starts a round, joins the one in flight, or queues one forced round, and
 * whether a click may bypass the server's shared usage cache.
 *
 * Kept free of React and RPC so the policy is testable with a fake clock; the
 * badge owns the round itself (what a "refresh" fetches and renders).
 */
import { BADGE_FORCE_MIN_INTERVAL_MS } from '../usage/refresh-policy.js'
import { messageOf } from './subscriptions-rpc.js'

/** Feature constants for click-to-refresh. */
export const USAGE_REFRESH = {
  /**
   * Least time between two forced (cache-bypassing) rounds, measured from
   * the start of the previous forced round. A forced round asks every
   * logged-in account's provider for a fresh snapshot, so repeated clicks
   * inside this interval re-read the shared cache that the previous forced
   * round just refreshed instead of hitting the providers again. Claude's
   * usage endpoint rate-limits progressively (each hit in the window pushes
   * `retry-after` further out, see pool-usage.ts), so the floor stays well
   * above a double-click; it is far below the server's 5-minute TTL, which
   * keeps a click useful. Revisit if a provider documents its own limit.
   */
  MIN_FORCED_INTERVAL_MS: BADGE_FORCE_MIN_INTERVAL_MS,
} as const

/** One refresh round; `force` true bypasses the server's fresh cache. */
export type UsageRefreshRun = (force: boolean) => Promise<void>

/** The round currently running. */
interface Round {
  force: boolean
  promise: Promise<void>
}

/** Swallow a settled round's outcome when only its completion matters. */
const ignore = (): void => {}

/**
 * Serializes refresh rounds. At most one round runs; requests made while it
 * runs join it, except that a click arriving during a plain (poll) round,
 * when forcing is allowed, queues exactly one forced round after it, which
 * later clicks join. A rejected round rejects only its own callers.
 */
export class UsageRefreshGate {
  private current: Round | undefined
  private queued: Promise<void> | undefined
  private lastForcedAt: number | undefined

  /**
   * @param run - performs one round.
   * @param now - clock in epoch ms (injected for tests).
   * @param minForcedIntervalMs - least time between forced round starts.
   */
  constructor(
    private readonly run: UsageRefreshRun,
    private readonly now: () => number = Date.now,
    private readonly minForcedIntervalMs: number = USAGE_REFRESH.MIN_FORCED_INTERVAL_MS,
  ) {}

  /**
   * Request a refresh.
   * @param wantForce - true for a user click, false for polls and reads.
   * @returns resolves when the round this request started or joined completes.
   */
  request(wantForce: boolean): Promise<void> {
    if (this.queued !== undefined) return this.queued
    const force = wantForce && this.forceAllowed()
    if (this.current === undefined) return this.start(force)
    if (!force || this.current.force) return this.current.promise
    this.queued = this.current.promise.then(ignore, ignore).then(() => {
      this.queued = undefined
      return this.start(true)
    })
    return this.queued
  }

  /** Whether a forced round is queued behind the currently running plain round. */
  get hasQueued(): boolean {
    return this.queued !== undefined
  }

  private forceAllowed(): boolean {
    return this.lastForcedAt === undefined || this.now() - this.lastForcedAt >= this.minForcedIntervalMs
  }

  private start(force: boolean): Promise<void> {
    if (force) this.lastForcedAt = this.now()
    const promise = this.run(force).finally(() => { this.current = undefined })
    this.current = { force, promise }
    return promise
  }
}

/** Subscriber notified of shared RPC refresh lifecycle events without retaining unmounted closures. */
export interface SharedRefreshListener<Outcome> {
  onStart: () => void
  onOutcome: (outcome: Outcome) => void
  onSettled: () => void
}

/**
 * Coordinates badge refreshes across all mounted and remounted badges sharing
 * one RPC connection. Wraps a single {@link UsageRefreshGate} so concurrent
 * mounts join one round and clicks across sibling or remounted badges share
 * the 60 s forced-refresh floor, while listeners attach/detach with component
 * lifecycle so unmounted closures are never retained.
 */
export class SharedUsageRefresh<Outcome> {
  private readonly gate: UsageRefreshGate
  private readonly listeners = new Set<SharedRefreshListener<Outcome>>()
  private running = false

  constructor(
    run: (force: boolean) => Promise<Outcome>,
    now: () => number = Date.now,
    minForcedIntervalMs: number = USAGE_REFRESH.MIN_FORCED_INTERVAL_MS,
  ) {
    this.gate = new UsageRefreshGate(async (force) => {
      this.running = true
      for (const listener of [...this.listeners]) listener.onStart()
      try {
        const outcome = await run(force)
        for (const listener of [...this.listeners]) listener.onOutcome(outcome)
      } finally {
        this.running = false
        if (!this.gate.hasQueued) {
          for (const listener of [...this.listeners]) listener.onSettled()
        }
      }
    }, now, minForcedIntervalMs)
  }

  subscribe(listener: SharedRefreshListener<Outcome>): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** True while a round is in flight or a forced round is queued behind it. */
  isBusy(): boolean {
    return this.running || this.gate.hasQueued
  }

  request(wantForce: boolean): Promise<void> {
    return this.gate.request(wantForce)
  }
}

/** One per-account failure recorded by a badge refresh or cache reconciliation. */
export type UsageAccountFailure =
  | { kind: 'message'; message: string }
  | { kind: 'unavailable' }

/** Complete error state of one badge across network rounds and cache-only updates. */
export interface UsageRefreshErrorState {
  statusError: string | undefined
  /** Keyed by `${provider}:${accountKey}`, in roster order. */
  accountErrors: Map<string, UsageAccountFailure>
}

/** Empty initial error state. */
export function emptyUsageRefreshErrors(): UsageRefreshErrorState {
  return { statusError: undefined, accountErrors: new Map() }
}

/** Record a failed `status` RPC: replaces prior round failures with the latest status failure. */
export function recordStatusRefreshError(error: unknown): UsageRefreshErrorState {
  return { statusError: messageOf(error), accountErrors: new Map() }
}

/** Record settled per-account usage results after a successful `status` RPC. */
export function recordAccountRefreshResults(
  keys: readonly string[],
  results: readonly PromiseSettledResult<{ usage: { refreshFailed?: boolean } }>[],
): UsageRefreshErrorState {
  const accountErrors = new Map<string, UsageAccountFailure>()
  for (let i = 0; i < results.length; i++) {
    const key = keys[i]
    const result = results[i]!
    if (key === undefined) continue
    if (result.status === 'rejected') {
      accountErrors.set(key, { kind: 'message', message: messageOf(result.reason) })
    } else if (result.value.usage.refreshFailed === true) {
      accountErrors.set(key, { kind: 'unavailable' })
    }
  }
  return { statusError: undefined, accountErrors }
}

/**
 * Reconcile existing per-account errors against the client usage cache
 * without issuing any RPC. Preserves `statusError` and any account whose
 * cache entry is absent or still marked `refreshFailed: true`; clears an
 * account's error only when the cache holds a recovered snapshot or the
 * account is no longer in `liveKeys`.
 */
export function reconcileUsageRefreshErrors(
  state: UsageRefreshErrorState,
  liveKeys: ReadonlySet<string>,
  readCached: (key: string) => { refreshFailed?: boolean } | undefined,
): UsageRefreshErrorState {
  const accountErrors = new Map<string, UsageAccountFailure>()
  for (const [key, failure] of state.accountErrors) {
    if (!liveKeys.has(key)) continue
    const cached = readCached(key)
    if (cached !== undefined && cached.refreshFailed !== true) continue
    accountErrors.set(key, failure)
  }
  return { statusError: state.statusError, accountErrors }
}

/** Resolve the highest-priority failure to display on the badge pill and dialog. */
export function resolveUsageRefreshFailure(state: UsageRefreshErrorState): UsageAccountFailure | undefined {
  if (state.statusError !== undefined) return { kind: 'message', message: state.statusError }
  let unavailable: UsageAccountFailure | undefined
  for (const failure of state.accountErrors.values()) {
    if (failure.kind === 'message') return failure
    unavailable ??= failure
  }
  return unavailable
}
