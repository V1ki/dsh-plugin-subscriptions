import test from 'node:test'
import assert from 'node:assert/strict'
import { resetActionBlock } from '../src/client/reset-action.js'

const now = 1000
function usage(percent: number, id: string | undefined = 'credit') {
  return { windows: [{ kind: 'weekly', usedPercent: percent, resetsAt: 2000 }], resetCredits: [{ ...(id ? { id } : {}), expiresAt: 3000 }] }
}
test('reset action allows 80% and 92%, explains disabled lower usage', () => {
  assert.equal(resetActionBlock(usage(54), now), 'resetUseGuard')
  assert.equal(resetActionBlock(usage(79.99), now), 'resetUseGuard')
  assert.equal(resetActionBlock(usage(80), now), undefined)
  assert.equal(resetActionBlock(usage(92), now), undefined)
})
const DAY = 24 * 60 * 60_000
function exhausted(sessionPercent: number, creditExpiresIn: number, weeklyPercent = 30) {
  return {
    windows: [
      { kind: 'session', usedPercent: sessionPercent, resetsAt: now + 90 * 60_000 },
      { kind: 'weekly', usedPercent: weeklyPercent, resetsAt: now + 5 * DAY },
    ],
    resetCredits: [{ id: 'credit', expiresAt: now + creditExpiresIn }],
  }
}
test('exhausted 5-hour window allows a reset that expires within 3 days', () => {
  assert.equal(resetActionBlock(exhausted(100, 90 * 60_000), now), undefined)
  assert.equal(resetActionBlock(exhausted(100, 3 * DAY), now), undefined)
  assert.equal(resetActionBlock(exhausted(100, 3 * DAY + 1), now), 'resetUseGuard')
  assert.equal(resetActionBlock(exhausted(99, 90 * 60_000), now), 'resetUseGuard')
  const stale = exhausted(100, 90 * 60_000)
  stale.windows[0]!.resetsAt = now - 1
  assert.equal(resetActionBlock(stale, now), 'resetUseRefresh')
})
test('old server without credit IDs has a distinct restart hint at 92%', () => {
  assert.equal(resetActionBlock(usage(92, ''), now), 'resetUseRestart')
})
test('expired or unknown weekly data cannot enable consumption', () => {
  assert.equal(resetActionBlock(usage(92), 4000), 'resetUseRefresh')
  assert.equal(resetActionBlock(usage(NaN), now), 'resetUseRefresh')
  assert.equal(resetActionBlock({}, now), 'resetUseRefresh')
})
