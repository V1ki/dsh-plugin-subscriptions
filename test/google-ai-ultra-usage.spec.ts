import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fetchGoogleAiUltraUsage, googleUsageQuotaUrl } from '../src/providers/google-ai-ultra-usage.js'

const session = async () => ({ accessToken: 'test-access' })
const read = (wire: unknown, baseURL?: string) =>
  fetchGoogleAiUltraUsage(session, AbortSignal.timeout(1000), async () => Response.json(wire), baseURL)

test('Ultra quota URL follows googleAiUltra.baseURL and strips version / trailing slash', () => {
  assert.equal(googleUsageQuotaUrl(), 'https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota')
  assert.equal(googleUsageQuotaUrl('https://generativelanguage.googleapis.com/v1beta'),
    'https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota')
  assert.equal(googleUsageQuotaUrl('https://generativelanguage.googleapis.com/v1beta/'),
    'https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota')
  assert.equal(googleUsageQuotaUrl('http://127.0.0.1:8811/gateway/v1alpha/'),
    'http://127.0.0.1:8811/gateway/v1alpha:getUsagePerUserQuota')
})

test('Ultra quota fetch uses a custom baseURL for the request', async () => {
  const seen: string[] = []
  await fetchGoogleAiUltraUsage(session, AbortSignal.timeout(1000), async url => {
    seen.push(String(url))
    return Response.json({ remainingPercentage: 50 })
  }, 'https://proxy.example.test/gateway/v1beta/')
  assert.deepEqual(seen, ['https://proxy.example.test/gateway/v1alpha:getUsagePerUserQuota'])
})

test('Ultra quota distinguishes exhausted, unknown and fractional balances', async () => {
  for (const [remainingPercentage, expected] of [[0, 100], [100, 0], [0.1, 99.9], [0.01, 99.99]]) {
    const data = await read({ remainingPercentage, resetTime: 'not a timestamp' })
    assert.deepEqual(data.windows, [{ kind: 'monthly', usedPercent: expected }])
  }
  for (const wire of [{}, null, { remainingPercentage: '0' }, { remainingPercentage: -1 }, { remainingPercentage: 101 }]) {
    await assert.rejects(read(wire), /no valid remaining quota/)
  }
})

test('Ultra treats proto3-omitted remainingPercentage as exhausted when other quota fields exist', async () => {
  const withReset = await read({ resetTime: '2030-01-01T00:00:00Z' })
  assert.deepEqual(withReset.windows, [{ kind: 'monthly', usedPercent: 100, resetsAt: Date.parse('2030-01-01T00:00:00Z') }])

  const withModels = await read({ modelUsages: [{ modelId: 'neon', usedPercentage: 100 }] })
  assert.deepEqual(withModels.windows, [{ kind: 'monthly', usedPercent: 100 }])
  assert.deepEqual(withModels.googleModelUsages, [{ modelId: 'neon', shareOfUsed: 100, poolPercent: 100 }])

  await assert.rejects(read({}), /no valid remaining quota/)
  await assert.rejects(read({ remainingPercentage: -1, resetTime: '2030-01-01T00:00:00Z' }), /no valid remaining quota/)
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

test('Ultra merges duplicate modelId shares before sorting', async () => {
  const data = await read({ remainingPercentage: 50, modelUsages: [
    { modelId: 'neon', usedPercentage: 20 },
    { modelId: 'carbon', usedPercentage: 30 },
    { modelId: 'neon', usedPercentage: 10 },
    { modelId: '  neon  ', usedPercentage: 5 },
  ] })
  assert.deepEqual(data.googleModelUsages, [
    { modelId: 'neon', shareOfUsed: 35, poolPercent: 17.5 },
    { modelId: 'carbon', shareOfUsed: 30, poolPercent: 15 },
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
