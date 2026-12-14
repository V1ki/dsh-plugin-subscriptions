import test from 'node:test'
import assert from 'node:assert/strict'
import {
  resetActionBlock,
  resetActionTarget,
  resetConfirmationPercents,
  resetConfirmationWarningKey,
  resetConsumeMessageKey,
} from '../src/client/reset-action.js'
import { en, zh } from '../src/client/locales.js'
import type { EligibilityUsage } from '../src/reset-eligibility.js'
import { WINDOW_LENGTH_MS } from '../src/usage/window-length.js'

const now = 1000
const DAY = 24 * 60 * 60_000

function usage(percent: number, id: string | undefined = 'credit', plan = 'plus'): EligibilityUsage {
  return {
    plan,
    windows: [{ kind: 'weekly', usedPercent: percent, resetsAt: 2000 }],
    resetCredits: [{ ...(id ? { id } : {}), expiresAt: 3000 }],
  }
}

function exhausted(sessionPercent: number, creditExpiresIn: number, weeklyPercent = 30, plan = 'plus'): EligibilityUsage {
  return {
    plan,
    windows: [
      { kind: 'session', usedPercent: sessionPercent, resetsAt: now + 90 * 60_000 },
      { kind: 'weekly', usedPercent: weeklyPercent, resetsAt: now + 5 * DAY },
    ],
    resetCredits: [{ id: 'credit', expiresAt: now + creditExpiresIn }],
  }
}

test('reset action allows 80% and 92%, explains disabled lower usage', () => {
  assert.equal(resetActionBlock(usage(54), now), 'resetUseGuard')
  assert.equal(resetActionBlock(usage(79.99), now), 'resetUseGuard')
  assert.equal(resetActionBlock(usage(80), now), undefined)
  assert.equal(resetActionBlock(usage(92), now), undefined)
})

test('exhausted 5-hour window allows a reset that expires within 3 days', () => {
  assert.equal(resetActionBlock(exhausted(100, 90 * 60_000), now), undefined)
  assert.equal(resetActionBlock(exhausted(100, 3 * DAY), now), undefined)
  assert.equal(resetActionBlock(exhausted(100, 3 * DAY + 1), now), 'resetUseGuard')
  assert.equal(resetActionBlock(exhausted(99, 90 * 60_000), now), 'resetUseGuard')
  const stale = exhausted(100, 90 * 60_000)
  stale.windows![0]!.resetsAt = now - 1
  assert.equal(resetActionBlock(stale, now), 'resetUseRefresh')
})

test('old server without credit IDs has a distinct restart hint at 92%', () => {
  assert.equal(resetActionBlock(usage(92, ''), now), 'resetUseRestart')
  assert.equal(resetActionBlock({ ...usage(92), resetCredits: [{ id: '   ', expiresAt: 3000 }] }, now), 'resetUseRestart')
})

test('expired or unknown weekly data cannot enable consumption', () => {
  assert.equal(resetActionBlock(usage(92), 4000), 'resetUseRefresh')
  assert.equal(resetActionBlock(usage(NaN), now), 'resetUseRefresh')
  assert.equal(resetActionBlock({ plan: 'plus' }, now), 'resetUseRefresh')
})

test('ID-less or blank-ID card tomorrow plus valid card in 20d selects the valid card and blocks exception', () => {
  const idLess = { expiresAt: now + DAY }
  const blankId = { id: '   ', expiresAt: now + DAY }
  const valid20d = { id: 'valid-20d', expiresAt: now + 20 * DAY }
  const mixed: EligibilityUsage = {
    plan: 'plus',
    windows: [
      { kind: 'session', usedPercent: 100, resetsAt: now + 90 * 60_000 },
      { kind: 'weekly', usedPercent: 30, resetsAt: now + 5 * DAY },
    ],
    resetCredits: [idLess, blankId, valid20d],
  }
  assert.equal(resetActionTarget(mixed.resetCredits, now), valid20d)
  assert.equal(resetActionBlock(mixed, now), 'resetUseGuard')

  const unknownExpiry: EligibilityUsage = {
    plan: 'plus',
    windows: mixed.windows!,
    resetCredits: [{ id: 'unknown-exp' }],
  }
  assert.equal(resetActionBlock(unknownExpiry, now), 'resetUseGuard')

  // Old server without any valid ID still attaches the disabled restart-hint button to earliest unexpired row.
  const noIds = [{ expiresAt: now + 3 * DAY }, { expiresAt: now + DAY }]
  assert.equal(resetActionTarget(noIds, now), noIds[1])
})

test('plan coverage: Plus/Business Standard, Pro variants, Go monthly, and unknown fail closed', () => {
  // Plus / Business Standard (including team/business wire values)
  for (const plan of ['plus', 'Plus', 'team', 'business', 'business_standard', 'Business Standard']) {
    assert.equal(resetActionBlock(usage(80, 'c', plan), now), undefined, plan)
    assert.equal(resetActionBlock(exhausted(100, 2 * DAY, 30, plan), now), undefined, `${plan} 5h`)
  }

  // Pro variants (including prolite, promax, pro 100/200/500): weekly >= 80% only
  for (const plan of ['pro', 'Pro', 'prolite', 'pro_lite', 'promax', 'pro_max', 'pro100', 'pro_200', 'Pro 500']) {
    assert.equal(resetActionBlock(usage(80, 'c', plan), now), undefined, plan)
    assert.equal(resetActionBlock(usage(79, 'c', plan), now), 'resetUseGuardPro', `${plan} <80`)
    assert.equal(resetActionBlock(exhausted(100, DAY, 40, plan), now), 'resetUseGuardPro', `${plan} 5h excluded`)
  }

  // Go: monthly >= 80% only (other window with 28-31d duration)
  const goUsage = (usedPercent: number, durationMs: number = WINDOW_LENGTH_MS.monthlyMin): EligibilityUsage => ({
    plan: 'go',
    windows: [{ kind: 'other', durationMs, usedPercent, resetsAt: now + 10 * DAY }],
    resetCredits: [{ id: 'c', expiresAt: now + DAY }],
  })
  assert.equal(resetActionBlock(goUsage(80, WINDOW_LENGTH_MS.monthlyMin), now), undefined)
  assert.equal(resetActionBlock(goUsage(85, WINDOW_LENGTH_MS.monthlyMax), now), undefined)
  assert.equal(resetActionBlock(goUsage(79, 30 * DAY), now), 'resetUseGuardGo')
  assert.equal(resetActionBlock(goUsage(95, 14 * DAY), now), 'resetUseRefresh')
  assert.equal(resetActionBlock(usage(95, 'c', 'go'), now), 'resetUseRefresh')
  assert.equal(resetActionBlock(exhausted(100, DAY, 95, 'go'), now), 'resetUseRefresh')

  // Unknown or missing plan fails closed
  for (const plan of [undefined, '', '  ', 'free', 'enterprise', 'edu', 'self_serve_business_usage_based']) {
    const u: EligibilityUsage = {
      ...(plan === undefined ? {} : { plan }),
      windows: [{ kind: 'weekly', usedPercent: 95, resetsAt: 2000 }],
      resetCredits: [{ id: 'c', expiresAt: 3000 }],
    }
    assert.equal(resetActionBlock(u, now), 'resetUsePlanUnknown', String(plan))
  }
})

test('scoped or stale data is rejected; independent fresh qualifying window is allowed', () => {
  const scoped: EligibilityUsage = {
    plan: 'plus',
    windows: [{ kind: 'weekly', scope: 'Spark', usedPercent: 95, resetsAt: 2000 }],
    resetCredits: [{ id: 'c', expiresAt: 3000 }],
  }
  assert.equal(resetActionBlock(scoped, now), 'resetUseRefresh')

  assert.equal(resetActionBlock({ ...usage(95), stale: true }, now), 'resetUseRefresh')
  assert.equal(resetActionBlock({ ...usage(95), refreshFailed: true }, now), 'resetUseRefresh')
  assert.equal(resetActionBlock({ ...usage(95), staleAt: now }, now), 'resetUseRefresh')

  // Fresh weekly >= 80% qualifies independently even if 5h is stale.
  const freshWeeklyStaleSession: EligibilityUsage = {
    plan: 'plus',
    windows: [
      { kind: 'weekly', usedPercent: 85, resetsAt: now + 5 * DAY },
      { kind: 'session', usedPercent: 100, resetsAt: now - 1 },
    ],
    resetCredits: [{ id: 'c', expiresAt: now + 20 * DAY }],
  }
  assert.equal(resetActionBlock(freshWeeklyStaleSession, now), undefined)

  // Fresh exhausted 5h (+ credit <= 3d) qualifies independently even if weekly is stale.
  const staleWeeklyFreshSession: EligibilityUsage = {
    plan: 'plus',
    windows: [
      { kind: 'weekly', usedPercent: 40, resetsAt: now - 1 },
      { kind: 'session', usedPercent: 100, resetsAt: now + 60_000 },
    ],
    resetCredits: [{ id: 'c', expiresAt: now + 2 * DAY }],
  }
  assert.equal(resetActionBlock(staleWeeklyFreshSession, now), undefined)
})

test('confirmation helpers hide uncovered/non-finite percentages, choose plan warnings, and map no-op copy', () => {
  assert.deepEqual(resetConfirmationPercents({
    planGroup: 'plusBusiness', weeklyUsedPercent: 85, sessionUsedPercent: 40, monthlyUsedPercent: 99,
  }), [
    { labelKey: 'usageWeekly', usedPercent: 85 },
    { labelKey: 'usageSession', usedPercent: 40 },
  ])
  assert.deepEqual(resetConfirmationPercents({
    planGroup: 'pro', weeklyUsedPercent: 85, sessionUsedPercent: 100,
  }), [{ labelKey: 'usageWeekly', usedPercent: 85 }])
  assert.deepEqual(resetConfirmationPercents({
    planGroup: 'go', weeklyUsedPercent: 95, sessionUsedPercent: 100, monthlyUsedPercent: 82,
  }), [{ labelKey: 'usageMonthly', usedPercent: 82 }])
  assert.deepEqual(resetConfirmationPercents({
    planGroup: 'plusBusiness', weeklyUsedPercent: NaN, sessionUsedPercent: 100,
  }), [{ labelKey: 'usageSession', usedPercent: 100 }])

  assert.equal(resetConfirmationWarningKey({ planGroup: 'plusBusiness' }), 'resetUseWarning')
  assert.equal(resetConfirmationWarningKey({ planGroup: 'pro' }), 'resetUseWarningPro')
  assert.equal(resetConfirmationWarningKey({ planGroup: 'go' }), 'resetUseWarningGo')

  assert.equal(resetConsumeMessageKey({ outcome: 'nothing_to_reset' }), 'resetUseNoop')
  assert.equal(resetConsumeMessageKey({ outcome: 'reset' }), 'resetUseSuccess')
  assert.equal(resetConsumeMessageKey({ ok: true }), 'resetUseSuccess')
  assert.equal(resetConsumeMessageKey(undefined), 'resetUseUnconfirmed')
  assert.equal(resetConsumeMessageKey({ outcome: 'unknown' }), 'resetUseUnconfirmed')

  for (const key of ['resetUseGuard', 'resetUseGuardPro', 'resetUseGuardGo', 'resetUsePlanUnknown', 'resetUseWarning', 'resetUseWarningPro', 'resetUseWarningGo', 'resetUseNoop'] as const) {
    assert.ok(en[key].length > 0, `en.${key}`)
    assert.ok(zh[key].length > 0, `zh.${key}`)
  }
})
