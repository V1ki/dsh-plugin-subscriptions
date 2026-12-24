/**
 * PoolUsageTracker's negative cache: a fetch failure must gate retries the
 * same way a success does, or a progressively rate-limited usage endpoint
 * (Anthropic's `/oauth/usage`: 429 with a `retry-after` that grows on every
 * hit inside the window) never gets a chance to recover — see upstream
 * issue #46. Credential failures are the one exception: they cost no
 * network round trip and must stay live so a fixed login rejoins instantly.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { OAuthEndpointError } from '../src/providers/common.js'
import type { ProviderUsage } from '../src/providers/common.js'
import { BADGE_FORCE_MIN_INTERVAL_MS } from '../src/usage/refresh-policy.js'
import { normalizedWindowUrgency, PoolUsageTracker } from '../src/providers/pool-usage.js'
import type { ProviderId } from '../src/auth/store.js'

const MEMBER = { provider: 'claude' as const, account: 'a1', model: 'claude-opus-5' }
const CODEX_MEMBER = { provider: 'codex' as const, account: 'a1', model: 'gpt-5.4' }

const OK_USAGE: ProviderUsage = { supported: true, windows: [{ kind: 'session', usedPercent: 10 }] }

/** A tracker whose sole fetcher counts calls and answers from a script. */
function trackerOf(
  fetcher: () => Promise<ProviderUsage>,
  ttlMs?: number,
): { tracker: PoolUsageTracker; calls: { count: number } } {
  const calls = { count: 0 }
  const tracker = new PoolUsageTracker(
    (provider: ProviderId, account: string) =>
      (provider === MEMBER.provider || provider === CODEX_MEMBER.provider) && account === MEMBER.account
        ? () => { calls.count += 1; return fetcher() }
        : undefined,
    ttlMs,
  )
  return { tracker, calls }
}

test('quotaFor: a 429 with retry-after is cached — the second call within the window skips the network', async () => {
  const error = new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000)
  const { tracker, calls } = trackerOf(() => Promise.reject(error))
  const first = await tracker.quotaFor(MEMBER)
  assert.deepEqual(first, { available: true, urgency: 0, fetchedAt: 0 })
  const second = await tracker.quotaFor(MEMBER)
  assert.deepEqual(second, { available: true, urgency: 0, fetchedAt: 0 })
  assert.equal(calls.count, 1, 'the cooling-down failure must not be retried')
})

test('quotaFor: a failure with no retry-after falls back to the default TTL', async () => {
  const { tracker, calls } = trackerOf(() => Promise.reject(new Error('network blip')), 50)
  await tracker.quotaFor(MEMBER)
  await tracker.quotaFor(MEMBER)
  assert.equal(calls.count, 1, 'still within the default TTL')
  await new Promise(resolve => setTimeout(resolve, 60))
  await tracker.quotaFor(MEMBER)
  assert.equal(calls.count, 2, 'the TTL expired, so this call retries')
})

test('quotaFor: a missing/invalid credential is never negative-cached, so recovery is immediate', async () => {
  let broken = true
  const { tracker, calls } = trackerOf(() =>
    broken ? Promise.reject(new LlmError('logged out', 'MISSING_CREDENTIAL')) : Promise.resolve(OK_USAGE))
  const first = await tracker.quotaFor(MEMBER)
  assert.deepEqual(first, { available: false, urgency: 0, fetchedAt: 0 })
  broken = false
  const second = await tracker.quotaFor(MEMBER)
  assert.equal(second.available, true)
  assert.equal(calls.count, 2, 'every call re-checks credentials live, no cooldown')
})

test('quotaFor: a stale success still serves cached data while a background refresh runs', async () => {
  const { tracker, calls } = trackerOf(() => Promise.resolve(OK_USAGE), 10)
  await tracker.quotaFor(MEMBER)
  await new Promise(resolve => setTimeout(resolve, 20))
  const stale = await tracker.quotaFor(MEMBER)
  assert.equal(stale.available, true)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls.count, 2, 'the stale read triggered exactly one background refresh')
})

test('snapshotFor: a live failure cooldown is never bypassed, even by a forced (manual refresh) call', async () => {
  const error = new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000)
  const { tracker, calls } = trackerOf(() => Promise.reject(error))
  await assert.rejects(tracker.snapshotFor('claude', 'a1'), error)
  await assert.rejects(tracker.snapshotFor('claude', 'a1', true), error)
  assert.equal(calls.count, 1, 'force must not punch through an active cooldown')
})

test('snapshotFor: force bypasses a fresh SUCCESS cache for an honest re-check', async () => {
  const { tracker, calls } = trackerOf(() => Promise.resolve(OK_USAGE))
  await tracker.snapshotFor('claude', 'a1')
  await tracker.snapshotFor('claude', 'a1')
  assert.equal(calls.count, 1, 'plain calls reuse the fresh cache')
  await tracker.snapshotFor('claude', 'a1', true)
  assert.equal(calls.count, 2, 'a forced call re-fetches regardless of freshness')
})

test('snapshotFor: a provider without a usage fetcher answers supported:false', async () => {
  const tracker = new PoolUsageTracker(() => undefined)
  const usage = await tracker.snapshotFor('grok', 'a1')
  assert.deepEqual(usage, { supported: false })
})

test('snapshotFor: a rate limit after a prior success serves the stale snapshot instead of throwing', async () => {
  let rateLimited = false
  const { tracker, calls } = trackerOf(() => {
    if (rateLimited) {
      return Promise.reject(new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000))
    }
    return Promise.resolve(OK_USAGE)
  }, 10)

  const first = await tracker.snapshotFor('claude', 'a1')
  assert.deepEqual(first, OK_USAGE)

  // Past the 10ms TTL, so the next call re-fetches instead of serving the
  // fresh-cache fast path.
  await new Promise(resolve => setTimeout(resolve, 20))
  rateLimited = true
  const second = await tracker.snapshotFor('claude', 'a1')
  assert.deepEqual(second, OK_USAGE, 'a rate-limited refresh should serve the last-known snapshot, not throw')
  assert.equal(calls.count, 2)

  // Still cooling down: repeat calls (forced or not) keep serving the
  // stale snapshot rather than re-hitting the endpoint or throwing.
  const third = await tracker.snapshotFor('claude', 'a1')
  const forced = await tracker.snapshotFor('claude', 'a1', true)
  assert.deepEqual(third, OK_USAGE)
  assert.deepEqual(forced, OK_USAGE)
  assert.equal(calls.count, 2, 'the live cooldown must not be bypassed even by a forced call')
})

test('snapshotFor: the stale snapshot is carried across consecutive failure cooldowns', async () => {
  const FRESH_USAGE: ProviderUsage = { supported: true, windows: [{ kind: 'session', usedPercent: 42 }] }
  let answer: ProviderUsage | 'rate-limited' = OK_USAGE
  const { tracker, calls } = trackerOf(() => {
    if (answer === 'rate-limited') {
      // A short retry-after so the cooldown expires within the test.
      return Promise.reject(new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 10))
    }
    return Promise.resolve(answer)
  }, 10)

  assert.deepEqual(await tracker.snapshotFor('claude', 'a1'), OK_USAGE)
  await new Promise(resolve => setTimeout(resolve, 20))
  answer = 'rate-limited'

  // First failure: the snapshot on record is carried onto the failure entry.
  assert.deepEqual(await tracker.snapshotFor('claude', 'a1'), OK_USAGE)
  assert.equal(calls.count, 2)

  // The cooldown expires and the retry fails AGAIN. The entry being replaced
  // is now a failure entry, not a snapshot — its carried snapshot must be
  // carried forward once more rather than dropped.
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(await tracker.snapshotFor('claude', 'a1'), OK_USAGE, 'a second consecutive failure must not lose the stale snapshot')
  assert.equal(calls.count, 3, 'the expired cooldown allowed one retry')
  assert.deepEqual(await tracker.snapshotFor('claude', 'a1'), OK_USAGE, 'and the new cooldown keeps serving it')
  assert.equal(calls.count, 3)

  // A later success replaces the stale snapshot for real.
  await new Promise(resolve => setTimeout(resolve, 20))
  answer = FRESH_USAGE
  assert.deepEqual(await tracker.snapshotFor('claude', 'a1'), FRESH_USAGE)
  assert.equal(calls.count, 4)
})

test('quotaFor: remaining Codex credits keep an exhausted window selectable', async () => {
  const funded = { hasCredits: true, unlimited: false, balance: '13677.11' }
  const { tracker } = trackerOf(async () => ({ supported: true, windows: [{ kind: 'weekly', usedPercent: 100 }], credits: funded }))
  const quota = await tracker.quotaFor(CODEX_MEMBER)
  assert.equal(quota.exhausted, undefined)
  assert.equal(quota.creditFunded, true)
  assert.equal(quota.available, false)
  assert.equal(quota.urgency, 0)
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true, 'the same balance does not fund a non-Codex account')
})

test('quotaFor: a positive balance funds an exhausted window even if hasCredits is false', async () => {
  const { tracker } = trackerOf(async () => ({
    supported: true,
    windows: [{ kind: 'weekly', usedPercent: 100 }],
    credits: { hasCredits: false, unlimited: false, balance: '10' },
  }))
  assert.equal((await tracker.quotaFor(CODEX_MEMBER)).creditFunded, true)
})

test('quotaFor: a zero balance, overage block, or missing balance flag does not fund an exhausted window', async () => {
  for (const credits of [
    { hasCredits: true, unlimited: false, balance: '0' },
    { hasCredits: true, unlimited: false, overageLimitReached: true },
    { hasCredits: false, unlimited: false },
  ]) {
    const { tracker } = trackerOf(async () => ({ supported: true, windows: [{ kind: 'weekly', usedPercent: 100 }], credits }))
    assert.equal((await tracker.quotaFor(CODEX_MEMBER)).exhausted, true, JSON.stringify(credits))
  }
})

test('quotaFor: a confirmed credit balance survives a usage-endpoint failure', async () => {
  let fail = false
  const { tracker } = trackerOf(async () => {
    if (fail) throw new Error('offline')
    return { supported: true, windows: [{ kind: 'weekly', usedPercent: 100 }], credits: { hasCredits: true, unlimited: true } }
  }, 0)
  await tracker.quotaFor(CODEX_MEMBER)
  fail = true
  const failed = await tracker.quotaFor(CODEX_MEMBER)
  assert.equal(failed.creditFunded, true)
  assert.equal(failed.exhausted, undefined)
  assert.equal(failed.available, false)
})

for (const used of [94.99, 95, 99.99, 100, 105]) {
  test(`quotaFor: raw ${used}% distinguishes near-full from exhausted`, async () => {
    const { tracker } = trackerOf(async () => ({ supported: true, windows: [{ kind: 'weekly', usedPercent: used }] }))
    const quota = await tracker.quotaFor(MEMBER)
    assert.equal(quota.available, used < 95)
    assert.equal(quota.exhausted === true, used >= 100)
  })
}

test('quotaFor: exhaustion applies only to the requested model, even after a fetch failure', async () => {
  let fail = false
  const { tracker } = trackerOf(async () => {
    if (fail) throw new Error('offline')
    return { supported: true, windows: [
      { kind: 'weekly', scope: 'opus', usedPercent: 100, resetsAt: Date.now() - 1000 },
      { kind: 'weekly', scope: 'sonnet', usedPercent: 20 },
    ] }
  })
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true, 'reset timestamp alone does not confirm a reset')
  assert.equal((await tracker.quotaFor({ ...MEMBER, model: 'claude-sonnet-5' })).exhausted, undefined)
  fail = true
  await tracker.snapshotFor(MEMBER.provider, MEMBER.account, true)
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true)
  assert.equal((await tracker.quotaFor({ ...MEMBER, model: 'claude-sonnet-5' })).exhausted, undefined)
})

test('quotaFor: exhausted snapshot awaits expired refresh and restores routing on the same call', async () => {
  let finish: ((usage: ProviderUsage) => void) | undefined
  let reads = 0
  const { tracker, calls } = trackerOf(async () => {
    if (++reads === 1) return { supported: true, windows: [{ kind: 'weekly', usedPercent: 100 }] }
    return new Promise<ProviderUsage>(resolve => { finish = resolve })
  }, 0)
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true)
  const pending = tracker.quotaFor(MEMBER)
  const duplicate = tracker.quotaFor(MEMBER)
  assert.equal(calls.count, 2, 'concurrent reads share the recovery fetch')
  assert.ok(finish)
  finish(OK_USAGE)
  assert.equal((await pending).available, true)
  assert.equal((await duplicate).exhausted, undefined)
})

test('quotaFor: exhausted status survives consecutive usage failures and their cooldowns', async () => {
  let fail = false
  const { tracker, calls } = trackerOf(async () => {
    if (fail) throw new OAuthEndpointError('limited', 429, undefined, 60_000)
    return { supported: true, windows: [{ kind: 'weekly', usedPercent: 100 }] }
  }, 0)
  await tracker.quotaFor(MEMBER)
  fail = true
  const failed = await tracker.quotaFor(MEMBER)
  assert.equal(failed.exhausted, true)
  assert.equal(failed.urgency, 0)
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true)
  assert.equal(calls.count, 2, 'live cooldown is respected')
})

test('quotaFor: inference invalidation preserves exhausted model lanes through failed refresh', async () => {
  let fail = false
  const { tracker, calls } = trackerOf(async () => {
    if (fail) throw new Error('offline')
    return { supported: true, windows: [{ kind: 'weekly', scope: 'opus', usedPercent: 100 }] }
  })
  await tracker.quotaFor(MEMBER)
  tracker.expire(MEMBER.provider, MEMBER.account)
  fail = true
  assert.equal((await tracker.quotaFor({ ...MEMBER, model: 'claude-sonnet-5' })).exhausted, undefined)
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true)
  tracker.expire(MEMBER.provider, MEMBER.account)
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true)
  assert.equal(calls.count, 2, 'inference expiration does not bypass the usage-endpoint cooldown')
})

test('quotaFor: repeated failed recovery attempts retain exhaustion until a successful lookup', async () => {
  let used = 100
  let fail = false
  const { tracker } = trackerOf(async () => {
    if (fail) throw new Error('offline')
    return { supported: true, windows: [{ kind: 'weekly', usedPercent: used }] }
  }, 0)
  await tracker.quotaFor(MEMBER)
  fail = true
  for (let i = 0; i < 3; i++) assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true)
  fail = false
  used = 0
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, undefined)
})

test('snapshotFor: a rate limit with no prior success still throws (nothing to fall back to)', async () => {
  const error = new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000)
  const { tracker } = trackerOf(() => Promise.reject(error))
  await assert.rejects(tracker.snapshotFor('claude', 'a1'), error)
})

test('normalized urgency uses total duration, never guesses from time to reset', () => {
  const hour = 3600000
  const now = 1_800_000_000_000
  const score = (duration: number | undefined, left: number, used = 0) => normalizedWindowUrgency({
    kind: 'other', usedPercent: used, resetsAt: now + left,
    ...(duration === undefined ? {} : { durationMs: duration }),
  }, now)
  for (const length of [3, 5, 7 * 24]) {
    assert.equal(score(length * hour, length * hour), 1)
    assert.equal(score(length * hour, length * hour / 2), 2)
  }
  const scores = [-1, 0, 1].map(ms => score(24 * hour, 6 * hour + ms))
  assert.equal(scores[1], 4)
  assert.ok(scores[0] > scores[1] && scores[1] > scores[2] && scores[0] - scores[2] < 0.000001)
  for (const duration of [undefined, 0, NaN, Infinity]) {
    for (const left of [-1, 6 * hour - 1, 6 * hour + 1]) assert.equal(score(duration, left, 25), 0.75)
  }
  assert.equal(normalizedWindowUrgency({kind: 'other', usedPercent: 25, durationMs: hour}, now), 0.75)
  assert.equal(score(hour, -1), 1000)
  assert.equal(score(hour, -1, 100), 0)
})

test('display snapshots preserve timestamps across failure/expiry and leave routing snapshots untouched', async () => {
  let failed = false
  const raw: ProviderUsage = { supported: true, windows: [{ kind: 'weekly', usedPercent: 100 }] }
  const { tracker, calls } = trackerOf(async () => {
    if (failed) throw new OAuthEndpointError('synthetic private error', 429, undefined, 10)
    return raw
  }, 10)
  const first = await tracker.displaySnapshotFor(MEMBER.provider, MEMBER.account)
  assert.equal(first.stale, false)
  assert.ok(first.fetchedAt! > 0)
  assert.equal(first.staleAt, first.fetchedAt! + 10)
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true)
  assert.equal(await tracker.snapshotFor(MEMBER.provider, MEMBER.account), raw)
  failed = true
  tracker.expire(MEMBER.provider, MEMBER.account)
  const second = await tracker.displaySnapshotFor(MEMBER.provider, MEMBER.account)
  assert.equal(second.fetchedAt, first.fetchedAt)
  assert.equal(second.stale, true)
  assert.equal(second.refreshFailed, true)
  assert.ok(second.retryAt! >= second.fetchedAt!)
  assert.equal('error' in second, false)
  assert.equal((await tracker.quotaFor(MEMBER)).exhausted, true)
  assert.deepEqual(await tracker.displaySnapshotFor(MEMBER.provider, MEMBER.account, true), second)
  assert.equal(calls.count, 2)
  await new Promise(resolve => setTimeout(resolve, 20))
  const third = await tracker.displaySnapshotFor(MEMBER.provider, MEMBER.account)
  assert.equal(third.fetchedAt, first.fetchedAt)
  assert.equal(third.stale, true)
  await new Promise(resolve => setTimeout(resolve, 20))
  failed = false
  const recovered = await tracker.displaySnapshotFor(MEMBER.provider, MEMBER.account)
  assert.equal(recovered.stale, false)
  assert.equal(recovered.refreshFailed, false)
  assert.equal(recovered.retryAt, undefined)
  assert.ok(recovered.fetchedAt! > first.fetchedAt!)
  assert.deepEqual(raw, { supported: true, windows: [{ kind: 'weekly', usedPercent: 100 }] })
})

test('quotaFor: freshEvidence requires a fresh, successful snapshot with an applicable window', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  // Unsupported provider (no fetcher)
  const noFetcher = new PoolUsageTracker(() => undefined)
  assert.equal((await noFetcher.quotaFor(CODEX_MEMBER)).freshEvidence, undefined)

  // supported: false, empty windows, and non-applicable scoped windows produce no freshEvidence
  for (const snapshot of [
    { supported: false },
    { supported: true, windows: [] },
    { supported: true, windows: [{ kind: 'weekly' as const, scope: 'opus', usedPercent: 10 }] },
  ]) {
    const { tracker } = trackerOf(() => Promise.resolve(snapshot))
    assert.equal(
      (await tracker.quotaFor({ ...MEMBER, model: 'claude-sonnet-5' })).freshEvidence,
      undefined,
      JSON.stringify(snapshot),
    )
  }

  // Fresh applicable window sets freshEvidence (including creditFunded and exhausted)
  const { tracker: fundedTracker } = trackerOf(() => Promise.resolve({
    supported: true,
    windows: [{ kind: 'weekly', usedPercent: 100 }],
    credits: { hasCredits: true, unlimited: false, balance: '25' },
  }))
  const funded = await fundedTracker.quotaFor(CODEX_MEMBER)
  assert.equal(funded.creditFunded, true)
  assert.equal(funded.freshEvidence, true)

  // Stale SWR read omits freshEvidence; { fresh: true } awaits refresh; failures omit freshEvidence
  let fail = false
  const { tracker, calls } = trackerOf(async () => {
    if (fail) throw new OAuthEndpointError('limited', 429, undefined, 60_000)
    return OK_USAGE
  }, 15)
  assert.equal((await tracker.quotaFor(MEMBER)).freshEvidence, true)
  t.mock.timers.tick(25)
  const swr = await tracker.quotaFor(MEMBER)
  assert.equal(swr.freshEvidence, undefined, 'stale SWR response must not claim freshEvidence')
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(25)
  fail = true
  const afterFail = await tracker.quotaFor(MEMBER, false, { fresh: true })
  assert.equal(afterFail.freshEvidence, undefined)
  const callCountAfterFail = calls.count
  // Live negative-cache cooldown is still respected even when { fresh: true, minFetchedAt } is requested.
  const cachedFail = await tracker.quotaFor(MEMBER, false, { fresh: true, minFetchedAt: Date.now() })
  assert.equal(cachedFail.freshEvidence, undefined)
  assert.equal(calls.count, callCountAfterFail)
})

test('quotaFor: a lookup started before an inference failure cannot release its cooldown', async () => {
  const pending = Promise.withResolvers<ProviderUsage>()
  const { tracker, calls } = trackerOf(() => pending.promise)
  const lookup = tracker.quotaFor(CODEX_MEMBER)
  tracker.expire('codex', CODEX_MEMBER.account)
  pending.resolve(OK_USAGE)
  assert.equal((await lookup).freshEvidence, undefined)
  assert.equal((await tracker.quotaFor(CODEX_MEMBER, false, { fresh: true })).freshEvidence, true)
  assert.equal(calls.count, 2)
})

test('snapshotFor: minForceIntervalMs paces per-account forced badge refreshes without affecting manual force or expire', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  let callsA = 0
  let callsB = 0
  let usedA = 10
  let usedB = 20
  const tracker = new PoolUsageTracker((provider, account) => {
    if (provider !== 'claude') return undefined
    if (account === 'a1') return async () => { callsA += 1; return { supported: true, windows: [{ kind: 'session', usedPercent: usedA }] } }
    if (account === 'a2') return async () => { callsB += 1; return { supported: true, windows: [{ kind: 'session', usedPercent: usedB }] } }
    return undefined
  })

  // Plain poll does not consume the forced badge slot.
  assert.equal((await tracker.snapshotFor('claude', 'a1')).windows?.[0]?.usedPercent, 10)
  assert.equal(callsA, 1)

  // First forced badge click bypasses the fresh cache.
  usedA = 30
  assert.equal((await tracker.snapshotFor('claude', 'a1', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })).windows?.[0]?.usedPercent, 30)
  assert.equal(callsA, 2)

  // Second forced badge click (e.g. another tab) inside 60s reuses the fresh cache.
  usedA = 40
  t.mock.timers.tick(BADGE_FORCE_MIN_INTERVAL_MS - 1)
  assert.equal((await tracker.snapshotFor('claude', 'a1', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })).windows?.[0]?.usedPercent, 30)
  assert.equal(callsA, 2)

  // Per-account isolation: account a2 is unaffected by a1's forced interval.
  await tracker.snapshotFor('claude', 'a2')
  usedB = 55
  assert.equal((await tracker.snapshotFor('claude', 'a2', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })).windows?.[0]?.usedPercent, 55)
  assert.equal(callsB, 2)

  // Settings manual force (no minForceIntervalMs) bypasses the fresh cache immediately.
  assert.equal((await tracker.snapshotFor('claude', 'a1', true)).windows?.[0]?.usedPercent, 40)
  assert.equal(callsA, 3)

  // At exactly 60s after a1's first forced badge click, another forced badge click bypasses again.
  usedA = 50
  t.mock.timers.tick(1)
  assert.equal((await tracker.snapshotFor('claude', 'a1', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })).windows?.[0]?.usedPercent, 50)
  assert.equal(callsA, 4)

  // Inference cache invalidation (`expire`) is never suppressed by the badge interval.
  usedA = 60
  tracker.expire('claude', 'a1')
  assert.equal((await tracker.snapshotFor('claude', 'a1', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })).windows?.[0]?.usedPercent, 60)
  assert.equal(callsA, 5)

  // Auth/reset invalidation clears the entry and resets the forced interval.
  usedA = 70
  tracker.invalidate('claude', 'a1')
  assert.equal((await tracker.snapshotFor('claude', 'a1')).windows?.[0]?.usedPercent, 70)
  usedA = 80
  assert.equal((await tracker.snapshotFor('claude', 'a1', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })).windows?.[0]?.usedPercent, 80)
  assert.equal(callsA, 7)
})

test('snapshotFor: concurrent forced badge refreshes join the single in-flight fetch', async () => {
  const pending = Promise.withResolvers<ProviderUsage>()
  let count = 0
  const tracker = new PoolUsageTracker((provider, account) =>
    provider === 'claude' && account === 'a1'
      ? () => (++count === 1 ? Promise.resolve(OK_USAGE) : pending.promise)
      : undefined)
  await tracker.snapshotFor('claude', 'a1')
  const updated: ProviderUsage = { supported: true, windows: [{ kind: 'session', usedPercent: 44 }] }
  const tab1 = tracker.snapshotFor('claude', 'a1', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })
  const tab2 = tracker.snapshotFor('claude', 'a1', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })
  assert.equal(count, 2, 'two concurrent tabs share one forced provider fetch')
  pending.resolve(updated)
  assert.deepEqual(await tab1, updated)
  assert.deepEqual(await tab2, updated)
})

test('snapshotFor: a missing login does not consume the next forced badge refresh', async () => {
  let calls = 0
  const tracker = new PoolUsageTracker(() => async () => {
    if (++calls === 1) throw new LlmError('logged out', 'MISSING_CREDENTIAL')
    return OK_USAGE
  })
  const badge = () => tracker.snapshotFor('claude', 'a1', true, { minForceIntervalMs: BADGE_FORCE_MIN_INTERVAL_MS })
  await assert.rejects(badge(), /logged out/)
  await tracker.snapshotFor('claude', 'a1')
  await badge()
  assert.equal(calls, 3)
})


test('invalidate detaches in-flight fetches so relogin starts fresh and late settlement never corrupts cache', async () => {
  const pending: Array<{ resolve: (value: ProviderUsage) => void; reject: (error: unknown) => void }> = []
  let calls = 0
  const tracker = new PoolUsageTracker(() => () => {
    calls += 1
    return new Promise<ProviderUsage>((resolve, reject) => { pending.push({ resolve, reject }) })
  })
  const first = tracker.snapshotFor('codex', 'acct-1')
  assert.equal(calls, 1)
  tracker.invalidate('codex', 'acct-1')
  const second = tracker.snapshotFor('codex', 'acct-1')
  assert.equal(calls, 2, 'relogin query must not join the invalidated in-flight fetch')

  pending[1]!.resolve({ supported: true, windows: [{ kind: 'session', usedPercent: 10 }] })
  const fresh = await second
  assert.equal(fresh.windows?.[0]?.usedPercent, 10)

  // Late old success must not overwrite the new cache entry or clear a newer inflight slot
  pending[0]!.resolve({ supported: true, windows: [{ kind: 'session', usedPercent: 95 }] })
  await first
  const cached = await tracker.snapshotFor('codex', 'acct-1')
  assert.equal(cached.windows?.[0]?.usedPercent, 10)

  // Provider-wide invalidate also detaches in-flight fetches
  const third = tracker.snapshotFor('codex', 'acct-1', true)
  assert.equal(calls, 3)
  tracker.invalidate('codex')
  const fourth = tracker.snapshotFor('codex', 'acct-1')
  assert.equal(calls, 4)
  pending[3]!.resolve({ supported: true, windows: [{ kind: 'session', usedPercent: 5 }] })
  await fourth
  pending[2]!.reject(new Error('stale upstream 500'))
  await assert.rejects(() => third, /stale upstream 500/)
  const stillFresh = await tracker.snapshotFor('codex', 'acct-1')
  assert.equal(stillFresh.windows?.[0]?.usedPercent, 5)
})
