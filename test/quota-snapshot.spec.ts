import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS,
  QUOTA_SNAPSHOT_SCHEMA_VERSION,
  QUOTA_SNAPSHOT_TTL_MS,
  QuotaSnapshotTracker,
  quotaAccountKey,
} from '../src/usage/quota-snapshot.js'
import { observeUsageFetchers, type UsageFetchers } from '../src/usage/snapshot-hook.js'
import type { ProviderId } from '../src/auth/store.js'
import type { ProviderUsage } from '../src/providers/common.js'

const NOW = 1_700_000_000_000
const PROVIDER: ProviderId = 'codex'

function usage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    supported: true,
    windows: [
      { kind: 'session', usedPercent: 25, durationMs: 18_000_000, resetsAt: NOW + 3600_000 },
      { kind: 'weekly', usedPercent: 40 },
    ],
    ...overrides,
  }
}

test('observed usage becomes an available, exact snapshot with a stable opaque account key', () => {
  const tracker = new QuotaSnapshotTracker()
  tracker.observe(PROVIDER, 'account-1', usage(), NOW)
  const snapshot = tracker.getSnapshot({ now: NOW + 10 })
  assert.equal(snapshot.schemaVersion, QUOTA_SNAPSHOT_SCHEMA_VERSION)
  assert.equal(snapshot.generatedAt, NOW + 10)
  assert.equal(snapshot.maxFutureSkewMs, QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS)
  assert.equal(snapshot.entries.length, 1)
  const [entry] = snapshot.entries
  assert.equal(entry.provider, PROVIDER)
  assert.equal(entry.accountKey, quotaAccountKey(PROVIDER, 'account-1'))
  assert.equal(entry.status, 'available')
  assert.equal(entry.exact, true)
  assert.equal(entry.stale, false)
  assert.equal(entry.refreshFailed, false)
  assert.equal(entry.fetchedAt, NOW)
  assert.equal(entry.staleAt, NOW + QUOTA_SNAPSHOT_TTL_MS)
  assert.equal(entry.validUntil, NOW + QUOTA_SNAPSHOT_TTL_MS)
  assert.deepEqual(entry.windows.map(window => window.kind), ['session', 'weekly'])
})

test('explicitly exhausted windows become unavailable; unknown shapes stay unknown', () => {
  const tracker = new QuotaSnapshotTracker()
  tracker.observe('claude', 'a', usage({ windows: [{ kind: 'session', usedPercent: 100 }] }), NOW)
  tracker.observe('claude', 'b', usage({ windows: [{ kind: 'weekly', usedPercent: 120 }] }), NOW)
  tracker.observe('claude', 'c', usage({ supported: false }), NOW)
  tracker.observe('claude', 'd', usage({ windows: [] }), NOW)
  tracker.observe('claude', 'e', usage({ windows: [{ kind: 'session', usedPercent: Number.NaN }] }), NOW)
  const entries = tracker.getProviderSnapshot('claude', { now: NOW }).entries
  const byAccount = new Map(entries.map(entry => [entry.accountKey, entry]))
  const expected = [
    ['a', 'unavailable', true], ['b', 'unavailable', true], ['c', 'unknown', false],
    ['d', 'unknown', false], ['e', 'unknown', false],
  ] as const
  for (const [account, status, exact] of expected) {
    const entry = byAccount.get(quotaAccountKey('claude', account))
    assert.equal(entry?.status, status)
    assert.equal(entry?.exact, exact)
  }
})

test('missing, non-finite or future fetchedAt is stale and unknown', () => {
  const tracker = new QuotaSnapshotTracker()
  tracker.observe('glm', 'missing', usage({ fetchedAt: Number.NaN }), Number.NaN)
  tracker.observe('glm', 'future', usage({ fetchedAt: NOW + QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS + 1 }), NOW)
  tracker.observe('glm', 'boundary', usage({ fetchedAt: NOW + QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS }), NOW)
  const entries = tracker.getSnapshot({ now: NOW }).entries
  const byStatus = Object.fromEntries(entries.map(entry => [entry.accountKey, entry]))
  const missing = byStatus[quotaAccountKey('glm', 'missing')]
  const future = byStatus[quotaAccountKey('glm', 'future')]
  const boundary = byStatus[quotaAccountKey('glm', 'boundary')]
  assert.equal(missing.status, 'unknown')
  assert.equal(missing.stale, true)
  assert.equal(missing.exact, false)
  assert.equal(missing.fetchedAt, undefined)
  assert.equal(future.status, 'unknown')
  assert.equal(future.stale, true)
  assert.equal(future.exact, false)
  assert.equal(boundary.status, 'available')
  assert.equal(boundary.stale, false)
})

test('expired validUntil keeps the last observed windows but is stale and unknown', () => {
  const tracker = new QuotaSnapshotTracker({ ttlMs: 1000 })
  tracker.observe(PROVIDER, 'a', usage(), NOW)
  const fresh = tracker.getSnapshot({ now: NOW + 999 }).entries[0]
  assert.equal(fresh.status, 'available')
  assert.equal(fresh.stale, false)
  const expired = tracker.getSnapshot({ now: NOW + 1000 }).entries[0]
  assert.equal(expired.status, 'unknown')
  assert.equal(expired.stale, true)
  assert.equal(expired.exact, false)
  assert.equal(expired.validUntil, NOW + 1000)
  assert.equal(expired.windows.length, 2)
  assert.equal(expired.windows[0]?.usedPercent, 25)
})

test('refresh failure preserves fetchedAt and windows, sets retryAt, and never clears stale', () => {
  const tracker = new QuotaSnapshotTracker({ ttlMs: 1000 })
  tracker.observe(PROVIDER, 'a', usage(), NOW)
  tracker.recordFailure(PROVIDER, 'a', NOW + 400)
  const failed = tracker.getSnapshot({ now: NOW + 500 }).entries[0]
  assert.equal(failed.refreshFailed, true)
  assert.equal(failed.status, 'unknown')
  assert.equal(failed.exact, false)
  assert.equal(failed.fetchedAt, NOW)
  assert.equal(failed.validUntil, NOW + 1000)
  assert.equal(failed.retryAt, NOW + 1400)
  assert.equal(failed.windows.length, 2)
  assert.equal(tracker.getSnapshot({ now: NOW + 1000 }).entries[0]?.stale, true)
  assert.equal(tracker.getSnapshot({ now: NOW + 1000 }).entries[0]?.fetchedAt, NOW)
  tracker.recordFailure(PROVIDER, 'never-observed', NOW, NOW + 50)
  const unknown = tracker.getProviderSnapshot(PROVIDER, { now: NOW }).entries
    .find(entry => entry.accountKey === quotaAccountKey(PROVIDER, 'never-observed'))
  assert.equal(unknown?.status, 'unknown')
  assert.equal(unknown?.stale, true)
  assert.equal(unknown?.refreshFailed, true)
  assert.equal(unknown?.retryAt, NOW + 50)
  assert.equal(unknown?.fetchedAt, undefined)
})

test('callers cannot mutate internal state through a returned snapshot', () => {
  const tracker = new QuotaSnapshotTracker()
  tracker.observe(PROVIDER, 'a', usage(), NOW)
  const first = tracker.getSnapshot({ now: NOW })
  first.entries.length = 0
  first.generatedAt = 0
  const second = tracker.getSnapshot({ now: NOW })
  assert.equal(second.entries.length, 1)
  second.entries[0]!.status = 'unavailable'
  second.entries[0]!.windows[0]!.usedPercent = 100
  second.entries[0]!.windows.push({ kind: 'other', usedPercent: 100 })
  const third = tracker.getSnapshot({ now: NOW })
  assert.equal(third.entries[0]?.status, 'available')
  assert.equal(third.entries[0]?.windows.length, 2)
  assert.equal(third.entries[0]?.windows[0]?.usedPercent, 25)
})

test('snapshots whitelist fields and never expose raw account identifiers or secrets', () => {
  const secret = 'refresh-token-SECRET'
  const email = 'person@example.com'
  const raw = {
    supported: true,
    windows: [{
      kind: 'session',
      usedPercent: 10,
      resetsAt: NOW + 1,
      token: secret,
      cookie: 'session-cookie',
      email,
    }],
    plan: 'private-plan',
    accessToken: secret,
    cookie: 'session-cookie',
    email,
    credentials: { refreshToken: secret },
    credits: { hasCredits: true, unlimited: false, balance: secret },
  } as unknown as ProviderUsage
  const tracker = new QuotaSnapshotTracker()
  tracker.observe('claude', email, raw, NOW)
  tracker.recordFailure('claude', email, NOW + 1)
  const serialized = JSON.stringify(tracker.getSnapshot({ now: NOW + 2 }))
  for (const forbidden of [email, secret, 'session-cookie', 'private-plan']) {
    assert.equal(serialized.includes(forbidden), false)
  }
  const entry = tracker.getSnapshot({ now: NOW + 2 }).entries[0]
  assert.match(entry?.accountKey ?? '', /^acct_[0-9a-f]{24}$/)
  assert.deepEqual(Object.keys(entry?.windows[0] ?? {}).sort(), ['kind', 'resetsAt', 'usedPercent'])
})

test('observing and reading use no extra upstream fetch, and fetch failures are reported without leaking old freshness', async () => {
  let calls = 0
  const observed: string[] = []
  const failures: Array<{ error: unknown; at: number }> = []
  const fetchers: UsageFetchers = {
    codex: async () => {
      calls++
      return usage()
    },
    claude: async () => {
      calls++
      throw new Error('upstream failed')
    },
  }
  const tracker = new QuotaSnapshotTracker({ ttlMs: 1000 })
  observeUsageFetchers(
    fetchers,
    (provider, account, snapshot, at) => {
      observed.push(`${provider}:${account}`)
      tracker.observe(provider, account, snapshot, at)
    },
    () => undefined,
    () => NOW,
    (provider, account, error, at) => {
      failures.push({ error, at })
      tracker.recordFailure(provider, account, at)
    },
  )
  const result = await fetchers.codex!('a', new AbortController().signal)
  assert.equal(result.supported, true)
  await assert.rejects(() => fetchers.claude!('b', new AbortController().signal), /upstream failed/)
  assert.equal(calls, 2)
  for (let index = 0; index < 5; index++) {
    tracker.getSnapshot({ now: NOW + index })
    tracker.getProviderSnapshot('codex', { now: NOW + index })
  }
  assert.equal(calls, 2)
  assert.deepEqual(observed, ['codex:a'])
  assert.equal(failures.length, 1)
  assert.equal(tracker.getSnapshot({ now: NOW }).entries.length, 2)
  const claude = tracker.getProviderSnapshot('claude', { now: NOW }).entries[0]
  assert.equal(claude?.refreshFailed, true)
  assert.equal(claude?.fetchedAt, undefined)
  assert.equal(claude?.status, 'unknown')
})
