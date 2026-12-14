import type { ResetCredit } from '../providers/common.js'
import type { ResetConfirmation } from '../providers/reset-redemption.js'
import {
  classifyResetPlan,
  hasValidCreditId,
  isCreditUnexpired,
  resetEligibility,
  selectResetCredit,
  type EligibilityUsage,
} from '../reset-eligibility.js'

type ResetActionBlockKey =
  | 'resetUseGuard'
  | 'resetUseGuardPro'
  | 'resetUseGuardGo'
  | 'resetUsePlanUnknown'
  | 'resetUseRefresh'
  | 'resetUseRestart'

export type ResetConfirmationDetails = Partial<Omit<ResetConfirmation, 'ticket' | 'expiresAt' | 'creditExpiresAt'>>

/** Pick the credit row that carries the manual-reset button, matching server selection. */
export function resetActionTarget<T extends ResetCredit>(
  credits: readonly T[] | undefined,
  now = Date.now(),
): T | undefined {
  const selected = selectResetCredit(credits, now)
  if (selected !== undefined) return selected
  if (!credits?.length || credits.some(hasValidCreditId)) return undefined
  let fallback: T | undefined
  for (const credit of credits) {
    if (!isCreditUnexpired(credit, now)) continue
    if (fallback === undefined || (credit.expiresAt ?? Infinity) < (fallback.expiresAt ?? Infinity)) {
      fallback = credit
    }
  }
  return fallback
}

/** Explain client-side gating; the server independently revalidates before spending. */
export function resetActionBlock(
  usage: EligibilityUsage,
  now = Date.now(),
): ResetActionBlockKey | undefined {
  if (usage.resetCreditsError) return 'resetUseRefresh'
  const selected = selectResetCredit(usage.resetCredits, now)
  const eligibility = resetEligibility(usage, now, selected)
  if (eligibility === 'stale') return 'resetUseRefresh'
  if (eligibility === 'unknownPlan') return 'resetUsePlanUnknown'
  if (eligibility === 'guard') {
    const plan = classifyResetPlan(usage.plan)
    if (plan === 'pro') return 'resetUseGuardPro'
    if (plan === 'go') return 'resetUseGuardGo'
    return 'resetUseGuard'
  }
  if (selected === undefined) {
    return usage.resetCredits?.length && !usage.resetCredits.some(hasValidCreditId)
      ? 'resetUseRestart'
      : 'resetUseRefresh'
  }
  return undefined
}

/** Plan-specific warning key for the confirmation dialog. */
export function resetConfirmationWarningKey(
  confirmation: Pick<ResetConfirmationDetails, 'planGroup' | 'basis'>,
): 'resetUseWarning' | 'resetUseWarningPro' | 'resetUseWarningGo' {
  if (confirmation.planGroup === 'pro') return 'resetUseWarningPro'
  if (confirmation.planGroup === 'go' || confirmation.basis === 'monthly') return 'resetUseWarningGo'
  return 'resetUseWarning'
}

interface ConfirmationRow {
  labelKey: 'usageWeekly' | 'usageSession' | 'usageMonthly'
  usedPercent: number
}

export function resetConfirmationPercents(confirmation: ResetConfirmationDetails): ConfirmationRow[] {
  const rows: ConfirmationRow[] = []
  const add = (labelKey: ConfirmationRow['labelKey'], usedPercent?: number) => {
    if (usedPercent !== undefined && Number.isFinite(usedPercent)) rows.push({ labelKey, usedPercent })
  }
  const group = confirmation.planGroup ?? (confirmation.basis === 'monthly' ? 'go' : 'plusBusiness')
  if (group !== 'go') add('usageWeekly', confirmation.weeklyUsedPercent)
  if (group === 'plusBusiness') add('usageSession', confirmation.sessionUsedPercent)
  if (group === 'go') add('usageMonthly', confirmation.monthlyUsedPercent)
  return rows
}

/** Map a `consumeReset` RPC outcome to its localized status message key. */
export function resetConsumeMessageKey(
  result: { ok?: boolean; outcome?: string } | undefined,
): 'resetUseSuccess' | 'resetUseNoop' | 'resetUseUnconfirmed' {
  if (result?.outcome === 'nothing_to_reset') return 'resetUseNoop'
  // Older servers only return { ok: true } after a confirmed reset.
  if (result?.outcome === 'reset' || (result?.outcome === undefined && result?.ok === true)) return 'resetUseSuccess'
  return 'resetUseUnconfirmed'
}
