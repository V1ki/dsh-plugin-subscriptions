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

test('Google AI Ultra monthly-only usage yields an exact snapshot', () => {
  const tracker = new QuotaSnapshotTracker()
  const windows = [{ kind: 'monthly' as const, usedPercent: 35, resetsAt: NOW + 86_400_000 }]
  tracker.observe('google-ai-ultra', 'account-1', usage({ windows }), NOW)
  const [entry] = tracker.getProviderSnapshot('google-ai-ultra', { now: NOW }).entries
  assert.deepEqual(entry.windows, windows)
  assert.equal(entry.status, 'available')
  assert.equal(entry.exact, true)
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

test('exact is a single-account window summary, not a model-route proof', () => {
  const tracker = new QuotaSnapshotTracker()
  tracker.observe('claude', 'mixed-scopes', usage({
    windows: [
      { kind: 'session', scope: 'opus', usedPercent: 100 },
      { kind: 'session', scope: 'sonnet', usedPercent: 20 },
    ],
  }), NOW)
  const [entry] = tracker.getProviderSnapshot('claude', { now: NOW }).entries
  // Any window at 100% makes the aggregated summary unavailable, even though
  // the sonnet window is still below capacity. No per-model verdict is exposed.
  assert.equal(entry?.status, 'unavailable')
  assert.equal(entry?.exact, true)
  assert.equal(entry?.windows.find(window => window.scope === 'opus')?.usedPercent, 100)
  assert.equal(entry?.windows.find(window => window.scope === 'sonnet')?.usedPercent, 20)
  assert.equal('route' in (entry ?? {}), false)
})

test('plain scope and label text is preserved', () => {
  const tracker = new QuotaSnapshotTracker()
  tracker.observe('claude', 'a', usage({
    windows: [
      { kind: 'session', scope: 'opus', label: '5h', usedPercent: 10 },
      { kind: 'other', scope: 'gpt-5.1', label: 'Code review', usedPercent: 20 },
      { kind: 'weekly', scope: 'team:primary', label: 'weekly', usedPercent: 30 },
    ],
  }), NOW)
  const windows = tracker.getProviderSnapshot('claude', { now: NOW }).entries[0]?.windows ?? []
  assert.deepEqual(windows.map(window => [window.scope, window.label]), [
    ['opus', '5h'],
    ['gpt-5.1', 'Code review'],
    ['team:primary', 'weekly'],
  ])
})

test('unsafe or secret-shaped scope and label are omitted without dropping the window', () => {
  const unsafe = [
    'ops\nnext',
    'ops\u0007bell',
    'a'.repeat(65),
    'sk-proj-SECRET1234567890',
    'Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature',
    'person@example.com',
    'https://example.com/path?token=SECRET',
    '0123456789abcdef0123456789abcdef',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature',
    ' leading',
    'trailing ',
  ]
  const windows = unsafe.flatMap((value, index) => [
    { kind: 'session' as const, scope: value, usedPercent: index },
    { kind: 'session' as const, label: value, usedPercent: index + 0.5 },
  ])
  const tracker = new QuotaSnapshotTracker()
  tracker.observe('claude', 'unsafe-text', usage({ windows }), NOW)
  const snapshot = tracker.getProviderSnapshot('claude', { now: NOW })
  const entry = snapshot.entries[0]
  assert.equal(entry?.windows.length, windows.length)
  for (const window of entry?.windows ?? []) {
    assert.equal(window.scope, undefined)
    assert.equal(window.label, undefined)
  }
  assert.deepEqual(entry?.windows.map(window => window.usedPercent), windows.map(window => window.usedPercent))
  assert.equal(JSON.stringify(snapshot).includes('SECRET'), false)
  assert.equal(JSON.stringify(snapshot).includes('person@example.com'), false)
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

test('remove forgets only the named account and ignores settlements captured before it', () => {
  const tracker = new QuotaSnapshotTracker()
  tracker.observe(PROVIDER, 'removed', usage(), NOW)
  tracker.observe(PROVIDER, 'kept', usage(), NOW)
  tracker.observe('claude', 'removed', usage(), NOW)
  const generation = tracker.generationOf(PROVIDER, 'removed')
  tracker.remove(PROVIDER, 'removed')
  const remaining = tracker.getSnapshot({ now: NOW }).entries
    .map(entry => `${entry.provider}:${entry.accountKey}`)
  assert.deepEqual(remaining.sort(), [
    `${PROVIDER}:${quotaAccountKey(PROVIDER, 'kept')}`,
    `claude:${quotaAccountKey('claude', 'removed')}`,
  ].sort())
  assert.equal(tracker.getProviderSnapshot(PROVIDER, { now: NOW }).entries.length, 1)
  // Late success and late failure from the fetch that started before remove.
  tracker.observe(PROVIDER, 'removed', usage(), NOW + 1, generation)
  tracker.recordFailure(PROVIDER, 'removed', NOW + 2, NOW + 3, generation)
  assert.equal(tracker.getProviderSnapshot(PROVIDER, { now: NOW + 4 }).entries.length, 1)
  assert.equal(
    tracker.getProviderSnapshot(PROVIDER, { now: NOW + 4 }).entries[0]?.accountKey,
    quotaAccountKey(PROVIDER, 'kept'),
  )
  // A fresh fetch after remove/late re-login captures the new generation and records.
  const fresh = tracker.generationOf(PROVIDER, 'removed')
  assert.notEqual(fresh, generation)
  tracker.observe(PROVIDER, 'removed', usage(), NOW + 5, fresh)
  const revived = tracker.getProviderSnapshot(PROVIDER, { now: NOW + 5 }).entries
    .find(entry => entry.accountKey === quotaAccountKey(PROVIDER, 'removed'))
  assert.equal(revived?.status, 'available')
  assert.equal(revived?.exact, true)
  assert.equal(revived?.stale, false)
  assert.equal(tracker.getProviderSnapshot(PROVIDER, { now: NOW + 5 }).entries.length, 2)
})

test('generation tombstones are released so account churn keeps the map bounded', () => {
  const tracker = new QuotaSnapshotTracker()
  for (let index = 0; index < 2_000; index++) {
    const account = `churn-${index}`
    tracker.observe(PROVIDER, account, usage(), NOW)
    const generation = tracker.generationOf(PROVIDER, account)
    tracker.remove(PROVIDER, account)
    tracker.observe(PROVIDER, account, usage(), NOW + index, generation)
    assert.equal(tracker.trackedGenerationCount, 0)
  }
  assert.deepEqual(tracker.getSnapshot({ now: NOW }).entries, [])
})

test('a removed account settlement stays rejected after unrelated generations compact the map', () => {
  const tracker = new QuotaSnapshotTracker()
  const account = 'removed'
  tracker.observe(PROVIDER, account, usage(), NOW)
  const removedGeneration = tracker.generationOf(PROVIDER, account)
  tracker.remove(PROVIDER, account)

  for (let index = 0; index < 1_000; index++) {
    const other = `transient-${index}`
    const generation = tracker.generationOf(PROVIDER, other)
    tracker.remove(PROVIDER, other)
    tracker.observe(PROVIDER, other, usage(), NOW, generation)
  }
  assert.equal(tracker.trackedGenerationCount, 1)

  tracker.observe(PROVIDER, account, usage(), NOW + 1, removedGeneration)
  tracker.recordFailure(PROVIDER, account, NOW + 2, undefined, removedGeneration)
  assert.deepEqual(tracker.getProviderSnapshot(PROVIDER, { now: NOW + 3 }).entries, [])
  assert.equal(tracker.trackedGenerationCount, 0)

  const fresh = tracker.generationOf(PROVIDER, account)
  assert.notEqual(fresh, removedGeneration)
  tracker.observe(PROVIDER, account, usage(), NOW + 4, fresh)
  assert.equal(tracker.getProviderSnapshot(PROVIDER, { now: NOW + 4 }).entries.length, 1)
})

test('guarded remove only acts on a currently captured generation', () => {
  const tracker = new QuotaSnapshotTracker()
  const account = 'guarded'
  tracker.observe(PROVIDER, account, usage(), NOW)

  const current = tracker.generationOf(PROVIDER, account)
  tracker.remove(PROVIDER, account, current)
  assert.equal(tracker.getProviderSnapshot(PROVIDER, { now: NOW }).entries.length, 0)

  tracker.observe(PROVIDER, account, usage(), NOW + 1)
  const stale = tracker.generationOf(PROVIDER, account)
  tracker.remove(PROVIDER, account)
  tracker.observe(PROVIDER, account, usage(), NOW + 2)
  tracker.remove(PROVIDER, account, stale)
  assert.equal(tracker.getProviderSnapshot(PROVIDER, { now: NOW + 3 }).entries.length, 1)
})

test('a fetch that settles after remove cannot revive the account through the observing hook', async () => {
  const tracker = new QuotaSnapshotTracker()
  const pending: Array<{ resolve: (value: ProviderUsage) => void; reject: (error: unknown) => void }> = []
  const fetchers: UsageFetchers = {
    codex: () => new Promise<ProviderUsage>((resolve, reject) => { pending.push({ resolve, reject }) }),
  }
  observeUsageFetchers(
    fetchers,
    (provider, account, snapshot, at, generation) => tracker.observe(provider, account, snapshot, at, generation),
    () => undefined,
    () => NOW,
    (provider, account, _error, at, generation) => tracker.recordFailure(provider, account, at, undefined, generation),
    (provider, account) => tracker.generationOf(provider, account),
  )
  const first = fetchers.codex!('a', new AbortController().signal)
  tracker.remove(PROVIDER, 'a')
  pending[0]!.resolve(usage())
  await first
  assert.equal(tracker.getProviderSnapshot(PROVIDER, { now: NOW }).entries.length, 0)

  const second = fetchers.codex!('a', new AbortController().signal)
  tracker.remove(PROVIDER, 'a')
  pending[1]!.reject(new Error('upstream failed after logout'))
  await assert.rejects(() => second, /upstream failed after logout/)
  assert.equal(tracker.getProviderSnapshot(PROVIDER, { now: NOW }).entries.length, 0)

  const third = fetchers.codex!('a', new AbortController().signal)
  pending[2]!.resolve(usage())
  await third
  const [entry] = tracker.getProviderSnapshot(PROVIDER, { now: NOW }).entries
  assert.equal(entry?.accountKey, quotaAccountKey(PROVIDER, 'a'))
  assert.equal(entry?.status, 'available')
  assert.equal(entry?.exact, true)
})


test('new fetch succeeding first is not clobbered by late old fetch, and capture errors fail closed', async () => {
  const tracker = new QuotaSnapshotTracker()
  const pending: Array<{ resolve: (value: ProviderUsage) => void; reject: (error: unknown) => void }> = []
  const fetchers: UsageFetchers = {
    codex: () => new Promise<ProviderUsage>((resolve, reject) => { pending.push({ resolve, reject }) }),
  }
  observeUsageFetchers(
    fetchers,
    (provider, account, snapshot, at, generation) => tracker.observe(provider, account, snapshot, at, generation),
    () => { throw new Error('broken warn sink') },
    () => NOW,
    (provider, account, _error, at, generation) => tracker.recordFailure(provider, account, at, undefined, generation),
    (provider, account) => tracker.generationOf(provider, account),
  )
  const oldFetch = fetchers.codex!('a', new AbortController().signal)
  tracker.remove(PROVIDER, 'a')
  tracker.remove(PROVIDER, 'a') // consecutive remove keeps bumping generation
  const freshFetch = fetchers.codex!('a', new AbortController().signal)
  pending[1]!.resolve(usage({ windows: [{ kind: 'session', usedPercent: 12 }] }))
  await freshFetch
  pending[0]!.resolve(usage({ windows: [{ kind: 'session', usedPercent: 99 }] }))
  await oldFetch
  const [entry] = tracker.getProviderSnapshot(PROVIDER, { now: NOW }).entries
  assert.equal(entry?.windows[0]?.usedPercent, 12)
  assert.equal(entry?.exact, true)

  // When captureGeneration throws, the hook skips guarded snapshot updates and contains throwing onWarn
  const guarded: UsageFetchers = { codex: async () => usage({ windows: [{ kind: 'session', usedPercent: 55 }] }) }
  let observed = 0
  let failed = 0
  observeUsageFetchers(
    guarded,
    () => { observed += 1 },
    () => { throw new Error('warn sink exploded') },
    () => NOW,
    () => { failed += 1 },
    () => { throw new Error('capture failed') },
  )
  const returned = await guarded.codex!('a', new AbortController().signal)
  assert.equal(returned.supported, true)
  assert.equal(observed, 0)
  assert.equal(failed, 0)
})

test('legacy observe/recordFailure without generation remains compatible', () => {
  const tracker = new QuotaSnapshotTracker()
  tracker.observe(PROVIDER, 'legacy', usage({ windows: [{ kind: 'weekly', usedPercent: 40 }] }), NOW)
  tracker.remove(PROVIDER, 'legacy')
  tracker.observe(PROVIDER, 'legacy', usage({ windows: [{ kind: 'weekly', usedPercent: 25 }] }), NOW + 1)
  const [entry] = tracker.getProviderSnapshot(PROVIDER, { now: NOW + 1 }).entries
  assert.equal(entry?.windows[0]?.usedPercent, 25)
})
