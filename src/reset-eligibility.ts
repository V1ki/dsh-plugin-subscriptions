/** Weekly usage at or above this percentage always permits a manual reset. */
export const RESET_MIN_WEEKLY_PERCENT = 80
/** An exhausted 5-hour window permits a reset when a credit expires within this horizon. */
export const RESET_EXPIRING_CREDIT_HORIZON_MS = 3 * 24 * 60 * 60_000

interface EligibilityWindow { kind: string; scope?: string; usedPercent: number; resetsAt?: number }
interface EligibilityCredit { id?: string; expiresAt?: number }

/**
 * Shared manual-reset rule for the client hint and the server recheck:
 * weekly usage of at least 80%, or an exhausted 5-hour window while a
 * credit expires within three days (otherwise that credit would be lost).
 * `stale` means a qualifying window's data is missing or already past its reset.
 */
export function resetEligibility(usage: {
  windows?: EligibilityWindow[]
  resetCredits?: EligibilityCredit[]
}, now = Date.now()): 'weekly' | 'sessionExhausted' | 'guard' | 'stale' {
  const weekly = usage.windows?.find(w => w.kind === 'weekly' && w.scope === undefined)
  const session = usage.windows?.find(w => w.kind === 'session' && w.scope === undefined)
  const known = (w?: EligibilityWindow): w is EligibilityWindow => w !== undefined && Number.isFinite(w.usedPercent)
  const fresh = (w: EligibilityWindow) => w.resetsAt !== undefined && w.resetsAt > now
  if (!known(weekly) && !known(session)) return 'stale'
  const weeklyQualifies = known(weekly) && weekly.usedPercent >= RESET_MIN_WEEKLY_PERCENT
  if (weeklyQualifies && fresh(weekly)) return 'weekly'
  const expiringSoon = usage.resetCredits?.some(c => c.expiresAt !== undefined && c.expiresAt > now
    && c.expiresAt - now <= RESET_EXPIRING_CREDIT_HORIZON_MS) === true
  const sessionQualifies = known(session) && session.usedPercent >= 100 && expiringSoon
  if (sessionQualifies && fresh(session)) return 'sessionExhausted'
  return weeklyQualifies || sessionQualifies ? 'stale' : 'guard'
}
