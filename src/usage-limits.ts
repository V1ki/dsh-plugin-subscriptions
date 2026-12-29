/**
 * Per-account usage limits: how much of a subscription window the account pool
 * may consume before it leaves an account alone until the window resets.
 * Shared by routing and Settings, so it stays free of server-only imports.
 */
import type { UsageWindow } from './providers/common.js'
import { WINDOW_LENGTH_MS } from './usage/window-length.js'

export const USAGE_LIMIT_KINDS = ['session', 'weekly', 'monthly'] as const
export type UsageLimitKind = typeof USAGE_LIMIT_KINDS[number]
/** Percent used (1-100) per window; an absent window has no limit. */
export type UsageLimits = Partial<Record<UsageLimitKind, number>>

/** Which limit governs a window; `undefined` when none does. */
export function usageLimitKind(window: Pick<UsageWindow, 'kind' | 'durationMs'>): UsageLimitKind | undefined {
  if (window.kind !== 'other') return window.kind
  // Some providers report their monthly window as `other` with its length.
  const { durationMs } = window
  return durationMs !== undefined && durationMs >= WINDOW_LENGTH_MS.monthlyMin && durationMs <= WINDOW_LENGTH_MS.monthlyMax
    ? 'monthly'
    : undefined
}

/** Windows that are at or over their limit and have not reset yet. */
export function reachedUsageLimits<W extends UsageWindow>(windows: readonly W[], limits: UsageLimits, now: number): W[] {
  return windows.filter((window) => {
    const kind = usageLimitKind(window)
    const limit = kind === undefined ? undefined : limits[kind]
    return limit !== undefined && window.usedPercent >= limit
      && !(window.resetsAt !== undefined && window.resetsAt <= now)
  })
}

/** When every reached window will have reset; `undefined` if any does not say. */
export function usageLimitsResetAt(reached: readonly Pick<UsageWindow, 'resetsAt'>[]): number | undefined {
  const resets = reached.map(window => window.resetsAt)
  return resets.length === 0 || resets.includes(undefined) ? undefined : Math.max(...resets as number[])
}
