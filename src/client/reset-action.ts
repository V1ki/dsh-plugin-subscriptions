import { resetEligibility } from '../reset-eligibility.js'

/** Explain client-side gating; the server independently revalidates before spending. */
export function resetActionBlock(usage: {
  windows?: { kind: string; scope?: string; usedPercent: number; resetsAt?: number }[]
  resetCredits?: { id?: string; expiresAt?: number }[]
  resetCreditsError?: string
}, now = Date.now()): 'resetUseGuard' | 'resetUseRefresh' | 'resetUseRestart' | undefined {
  const eligibility = resetEligibility(usage, now)
  if (eligibility === 'stale') return 'resetUseRefresh'
  if (eligibility === 'guard') return usage.resetCreditsError ? 'resetUseRefresh' : 'resetUseGuard'
  if (usage.resetCreditsError) return 'resetUseRefresh'
  if (!usage.resetCredits?.some(c => c.id)) return 'resetUseRestart'
  if (!usage.resetCredits.some(c => c.id && (c.expiresAt === undefined || c.expiresAt > now))) return 'resetUseRefresh'
  return undefined
}
