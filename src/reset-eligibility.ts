import type { ProviderUsage, ResetCredit, UsageWindow } from './providers/common.js'
import { WINDOW_LENGTH_MS } from './usage/window-length.js'

/** Covered window usage at or above this percentage permits a manual reset. */
const RESET_MIN_USAGE_PERCENT = 80
/** On Plus/Business Standard, an exhausted 5-hour window permits a reset when the selected credit expires within this horizon (inclusive). */
export const RESET_EXPIRING_CREDIT_HORIZON_MS = 3 * 24 * 60 * 60_000

type EligibilityWindow = Omit<UsageWindow, 'kind'> & { kind: string }
export type EligibilityUsage = Pick<ProviderUsage, 'plan' | 'stale' | 'refreshFailed' | 'staleAt' | 'resetCredits' | 'resetCreditsError'> & {
  windows?: EligibilityWindow[]
}

export type ResetPlanGroup = 'plusBusiness' | 'pro' | 'go' | 'unknown'
export type ResetEligibilityBasis = 'weekly' | 'sessionExhausted' | 'monthly'
export type ResetEligibilityResult = ResetEligibilityBasis | 'guard' | 'stale' | 'unknownPlan'

/** Map a `usage.plan` wire value to its reset coverage group; unknown plans fail closed. */
export function classifyResetPlan(plan: string | undefined): ResetPlanGroup {
  if (typeof plan !== 'string') return 'unknown'
  const compact = plan.trim().toLowerCase().replace(/[\s_-]+/g, '')
  if (compact === 'plus' || compact === 'team' || compact === 'business' || compact === 'businessstandard') {
    return 'plusBusiness'
  }
  if (compact === 'pro' || compact === 'prolite' || compact === 'promax'
    || compact === 'pro100' || compact === 'pro200' || compact === 'pro500') {
    return 'pro'
  }
  if (compact === 'go') return 'go'
  return 'unknown'
}

/** Whether an `other` window has a disclosed monthly length (28–31 days inclusive). */
function isMonthlyWindow(window: EligibilityWindow): boolean {
  return window.kind === 'other'
    && window.durationMs !== undefined
    && Number.isFinite(window.durationMs)
    && window.durationMs >= WINDOW_LENGTH_MS.monthlyMin
    && window.durationMs <= WINDOW_LENGTH_MS.monthlyMax
}

/** Whether a credit carries a valid nonblank id. */
export function hasValidCreditId(credit: ResetCredit): credit is ResetCredit & { id: string } {
  return typeof credit.id === 'string' && credit.id.trim().length > 0
}

/** Whether a credit has not expired (`expiresAt` absent or strictly in the future). */
export function isCreditUnexpired(credit: ResetCredit, now = Date.now()): boolean {
  return credit.expiresAt === undefined || (Number.isFinite(credit.expiresAt) && credit.expiresAt > now)
}

/** Whether a credit has a known future expiry within the 3-day inclusive horizon; unknown expiry never qualifies. */
function isCreditExpiringSoon(credit: ResetCredit | undefined, now = Date.now()): boolean {
  return credit !== undefined
    && credit.expiresAt !== undefined
    && Number.isFinite(credit.expiresAt)
    && credit.expiresAt > now
    && credit.expiresAt - now <= RESET_EXPIRING_CREDIT_HORIZON_MS
}

/** Select the earliest-expiring usable credit (valid nonblank id and unexpired expiry). */
export function selectResetCredit<T extends ResetCredit>(
  credits: readonly T[] | undefined,
  now = Date.now(),
): (T & { id: string }) | undefined {
  if (!credits?.length) return undefined
  let best: (T & { id: string }) | undefined
  for (const credit of credits) {
    if (!hasValidCreditId(credit) || !isCreditUnexpired(credit, now)) continue
    if (best === undefined || (credit.expiresAt ?? Infinity) < (best.expiresAt ?? Infinity)) {
      best = credit
    }
  }
  return best
}

/** Whether the usage snapshot itself is stale or reflects a failed refresh. */
function isSnapshotStale(
  usage: Pick<EligibilityUsage, 'stale' | 'refreshFailed' | 'staleAt'>,
  now = Date.now(),
): boolean {
  return usage.stale === true
    || usage.refreshFailed === true
    || (typeof usage.staleAt === 'number' && Number.isFinite(usage.staleAt) && now >= usage.staleAt)
}

/** Use the same fresh readings for the eligibility check, confirmation and tracking. */
export function freshCoveredPercents(
  usage: EligibilityUsage,
  planGroup: Exclude<ResetPlanGroup, 'unknown'>,
  now = Date.now(),
): { weeklyUsedPercent?: number; sessionUsedPercent?: number; monthlyUsedPercent?: number } {
  if (isSnapshotStale(usage, now)) return {}
  const percent = (matches: (window: EligibilityWindow) => boolean) =>
    usage.windows?.find(w => w.scope === undefined && matches(w)
      && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100
      && w.resetsAt !== undefined && Number.isFinite(w.resetsAt) && w.resetsAt > now)?.usedPercent
  const weekly = planGroup !== 'go' ? percent(w => w.kind === 'weekly') : undefined
  const session = planGroup === 'plusBusiness' ? percent(w => w.kind === 'session') : undefined
  const monthly = planGroup === 'go' ? percent(isMonthlyWindow) : undefined
  return {
    ...(weekly === undefined ? {} : { weeklyUsedPercent: weekly }),
    ...(session === undefined ? {} : { sessionUsedPercent: session }),
    ...(monthly === undefined ? {} : { monthlyUsedPercent: monthly }),
  }
}

/**
 * The local 80% guard is deliberately stricter than Codex's >20% minimum.
 * The 5-hour exception applies only to the exact credit selected for spending.
 */
export function resetEligibility(
  usage: EligibilityUsage,
  now = Date.now(),
  credit: ResetCredit | undefined = selectResetCredit(usage.resetCredits, now),
): ResetEligibilityResult {
  if (isSnapshotStale(usage, now) || !usage.windows?.length) return 'stale'
  const plan = classifyResetPlan(usage.plan)
  if (plan === 'unknown') return 'unknownPlan'
  const { weeklyUsedPercent: weekly, sessionUsedPercent: session, monthlyUsedPercent: monthly } =
    freshCoveredPercents(usage, plan, now)
  if (monthly !== undefined && monthly >= RESET_MIN_USAGE_PERCENT) return 'monthly'
  if (weekly !== undefined && weekly >= RESET_MIN_USAGE_PERCENT) return 'weekly'
  if (plan === 'plusBusiness' && credit && hasValidCreditId(credit) && isCreditExpiringSoon(credit, now)) {
    if (session === 100) return 'sessionExhausted'
    if (session === undefined && usage.windows?.some(w => w.kind === 'session' && w.scope === undefined)) return 'stale'
  }
  return weekly === undefined && monthly === undefined ? 'stale' : 'guard'
}
