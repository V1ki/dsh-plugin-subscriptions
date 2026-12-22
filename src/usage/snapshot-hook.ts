/**
 * The single snapshot hook of the usage window tracker.
 *
 * Settings, the usage badge and pool routing use the same fetcher table.
 * Observe each completed fetch once, regardless of how many callers joined it.
 */
import type { ProviderId } from '../auth/store.js'
import { errorMessage } from '../http.js'
import type { ProviderUsage } from '../providers/common.js'

export type UsageFetcher = (account: string, signal: AbortSignal) => Promise<ProviderUsage>
/** Per-provider per-account usage lookup; providers without a usage endpoint (copilot) are absent. */
export type UsageFetchers = Partial<Record<ProviderId, UsageFetcher>>
export type SnapshotObserver = (provider: ProviderId, account: string, snapshot: ProviderUsage, completedAt: number) => void
export type SnapshotFailureObserver = (provider: ProviderId, account: string, error: unknown, failedAt: number) => void

/**
 * Wrap every present fetcher of `fetchers` in place so each successful fetch
 * is reported to `observe` after it completes. A failed fetch is not
 * reported to `observe`; when supplied, `onFailure` hears about the failure
 * and its exception is contained the same way. An observer exception goes to
 * `onWarn` and never reaches the fetch caller, which always receives the
 * fetcher's own snapshot or error.
 * Call it once per table: a second call wraps the wrappers, and every fetch
 * would then be observed twice.
 * @returns the same `fetchers` object.
 */
export function observeUsageFetchers(
  fetchers: UsageFetchers,
  observe: SnapshotObserver,
  onWarn: (message: string) => void = () => undefined,
  now: () => number = Date.now,
  onFailure: SnapshotFailureObserver = () => undefined,
): UsageFetchers {
  for (const provider of Object.keys(fetchers) as ProviderId[]) {
    const fetcher = fetchers[provider]
    if (fetcher === undefined) continue
    fetchers[provider] = async (account, signal) => {
      let snapshot: ProviderUsage
      try {
        snapshot = await fetcher(account, signal)
      } catch (error) {
        try {
          onFailure(provider, account, error, now())
        } catch (observerError) {
          onWarn(`usage failure tracking failed for ${provider}: ${errorMessage(observerError)}`)
        }
        throw error
      }
      try {
        observe(provider, account, snapshot, now())
      } catch (error) {
        onWarn(`usage window tracking failed for ${provider}: ${errorMessage(error)}`)
      }
      return snapshot
    }
  }
  return fetchers
}
