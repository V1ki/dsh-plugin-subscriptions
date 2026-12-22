import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fetchGoogleAiUltraUsage } from '../src/providers/google-ai-ultra-usage.js'

const session = async () => ({ accessToken: 'test-access' })
const read = (wire: unknown) => fetchGoogleAiUltraUsage(session, AbortSignal.timeout(1000), async () => Response.json(wire))

test('Ultra quota distinguishes exhausted, unknown and fractional balances', async () => {
  for (const [remainingPercentage, expected] of [[0, 100], [100, 0], [0.1, 99.9], [0.01, 99.99]]) {
    const data = await read({ remainingPercentage, resetTime: 'not a timestamp' })
    assert.deepEqual(data.windows, [{ kind: 'monthly', usedPercent: expected }])
  }
  for (const wire of [{}, null, { remainingPercentage: '0' }, { remainingPercentage: -1 }, { remainingPercentage: 101 }]) {
    await assert.rejects(read(wire), /no valid remaining quota/)
  }
})

test('Ultra reports shares of used quota without introducing per-model limits', async () => {
  const data = await read({ remainingPercentage: 80, modelUsages: [
    null, {}, { modelId: 'broken', usedPercentage: -4 }, { modelId: 'other', usedPercentage: '20' },
    { modelId: 'neon', usedPercentage: 25 }, { modelId: 'carbon', usedPercentage: 75 },
  ] })
  assert.equal(data.windows?.length, 1)
  assert.deepEqual(data.googleModelUsages, [
    { modelId: 'carbon', shareOfUsed: 75, poolPercent: 15 },
    { modelId: 'neon', shareOfUsed: 25, poolPercent: 5 },
  ])
})

test('Ultra respects retry-after, does not expose upstream errors, and refreshes at most once', async () => {
  for (const status of [429, 401]) {
    const calls: boolean[] = []
    await assert.rejects(fetchGoogleAiUltraUsage(async force => {
      calls.push(force)
      return session()
    }, AbortSignal.timeout(1000), async () => new Response('test-access', { status, headers: { 'Retry-After': '120' } })),
    { status, retryAfterMs: 120000, message: `Google AI Ultra quota query failed (HTTP ${status})` })
    assert.deepEqual(calls, status === 401 ? [false, true] : [false])
  }
})
