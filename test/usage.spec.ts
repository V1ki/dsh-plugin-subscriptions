/**
 * Subscription usage lookups: fetchCodexUsage / fetchClaudeUsage payload
 * mapping (via an injected fetch, no network) and the `/subscriptions-auth`
 * `usage` endpoint answering `{ supported: false }` for providers without a
 * usage fetcher and an error result for a logged-out provider.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { SubscriptionsRpcHandler as ConnectionRpcHandler } from '../src/auth/rpc.js'
import { createFakeConnection } from './fake-connection.js'
import type { RpcResult } from '../src/compat.js'

process.env.DSH_HOME ??= mkdtempSync(join(tmpdir(), 'router-usage-test-'))

// Imports after the env override so the store path resolves under the temp home.
const { fetchCodexUsage, fetchCodexResetCredits } = await import('../src/providers/codex.js')
const { fetchClaudeUsage } = await import('../src/providers/claude.js')
const { fetchGrokUsage, grokTierName } = await import('../src/providers/grok.js')
const plugin = await import('../src/index.js')
const { SubscriptionsAuthController } = plugin
const { OAuthFlowManager } = await import('../src/auth/oauth-flow.js')
const { DeviceFlowManager } = await import('../src/auth/device-flow.js')
const { BADGE_FORCE_MIN_INTERVAL_MS } = await import('../src/usage/refresh-policy.js')
const { PoolUsageTracker } = await import('../src/providers/pool-usage.js')
const { PoolHealthRegistry, accountKey, memberKey } = await import('../src/providers/pool-health.js')
const { recordAccountRefreshResults, resolveUsageRefreshFailure } = await import('../src/client/usage-refresh.js')
const { WindowStore } = await import('../src/usage/window-store.js')
const { saveAccountSession } = await import('../src/auth/store.js')

import { OAuthEndpointError } from '../src/providers/common.js'
import type { FetchFn, ProviderUsage } from '../src/providers/common.js'
import type { ClaudeSession, CodexSession, GrokSession, ProviderId } from '../src/auth/store.js'

const codexSession: CodexSession = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: Date.now() + 3_600_000,
  accountId: 'acct-1',
}
const claudeSession: ClaudeSession = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: Date.now() + 3_600_000,
  scopes: 'scope',
}
const grokSession: GrokSession = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: Date.now() + 3_600_000,
  tokenEndpoint: 'https://auth.x.ai/token',
}

/** A fetch implementation answering one JSON payload; records the request. */
function fakeFetch(payload: unknown, status = 200): {
  fetchFn: FetchFn
  requests: { url: string; headers: Record<string, string> }[]
} {
  const requests: { url: string; headers: Record<string, string> }[] = []
  const fetchFn: FetchFn = ((url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value })
    requests.push({ url: String(url), headers })
    return Promise.resolve(new Response(JSON.stringify(payload), { status }))
  }) as FetchFn
  return { fetchFn, requests }
}

test('fetchCodexUsage maps purchased credits separately from reset cards', async () => {
  const { fetchFn } = fakeFetch({
    plan_type: 'pro',
    rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: 1_794_553_515 } },
    credits: { has_credits: true, unlimited: false, balance: '13677.1121360000', overage_limit_reached: false },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage.credits, { hasCredits: true, unlimited: false, balance: '13677.1121360000' })
  assert.equal(usage.windows?.[0]?.usedPercent, 100)
})

test('fetchCodexUsage keeps a missing or unusable credits object undisclosed', async () => {
  const { fetchFn } = fakeFetch({ plan_type: 'plus', credits: { balance: 'not-a-number' } })
  assert.equal((await fetchCodexUsage(codexSession, fetchFn)).credits, undefined)
  const { fetchFn: absent } = fakeFetch({ plan_type: 'plus' })
  assert.equal((await fetchCodexUsage(codexSession, absent)).credits, undefined)
  const { fetchFn: unlimited } = fakeFetch({ credits: { unlimited: true } })
  assert.deepEqual((await fetchCodexUsage(codexSession, unlimited)).credits, { hasCredits: true, unlimited: true })
})

test('fetchCodexUsage maps windows, plan, and reset timestamps', async () => {
  const { fetchFn, requests } = fakeFetch({
    plan_type: 'plus',
    rate_limit: {
      primary_window: { used_percent: 27, limit_window_seconds: 18000, reset_at: 1_782_770_922 },
      secondary_window: { used_percent: 4, limit_window_seconds: 604800, reset_at: 1_783_357_722 },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage, {
    supported: true,
    plan: 'plus',
    windows: [
      { kind: 'session', usedPercent: 27, durationMs: 18000000, resetsAt: 1_782_770_922_000 },
      { kind: 'weekly', usedPercent: 4, durationMs: 604800000, resetsAt: 1_783_357_722_000 },
    ],
  })
  assert.equal(requests.length, 1)
  assert.match(requests[0].url, /backend-api\/wham\/usage/)
  assert.equal(requests[0].headers['chatgpt-account-id'], 'acct-1')
  assert.equal(requests[0].headers.authorization, 'Bearer at')
})

test('fetchCodexResetCredits maps only available Codex reset credits', async () => {
  const { fetchFn, requests } = fakeFetch({ credits: [
    { id: 'credit-1', reset_type: 'codex_rate_limits', status: 'available', granted_at: '2026-09-20T00:00:00Z', expires_at: '2026-10-20T00:00:00Z' },
    { id: 'credit-2', reset_type: 'codex_rate_limits', status: 'redeemed' },
    { id: 'credit-3', reset_type: 'other', status: 'available' },
    { id: 'credit-4', reset_type: 'codex_rate_limits', status: 'available', expires_at: null },
  ] })
  const credits = await fetchCodexResetCredits(codexSession, fetchFn)
  assert.deepEqual(credits, [
    { id: 'credit-1', grantedAt: Date.parse('2026-09-20T00:00:00Z'), expiresAt: Date.parse('2026-10-20T00:00:00Z') },
    { id: 'credit-4' },
  ])
  assert.equal(requests.length, 1)
  assert.ok(requests[0].url.includes('/rate-limit-reset-credits'))
  assert.equal(requests[0].headers.authorization, 'Bearer at')
  assert.equal(requests[0].headers['chatgpt-account-id'], 'acct-1')
})

test('fetchCodexResetCredits reports malformed payloads and endpoint errors', async () => {
  const { fetchFn } = fakeFetch({ available_count: 0 })
  await assert.rejects(fetchCodexResetCredits(codexSession, fetchFn), /missing credits array/)
  const { fetchFn: empty } = fakeFetch({ credits: [] })
  assert.deepEqual(await fetchCodexResetCredits(codexSession, empty), [])
  const { fetchFn: failing } = fakeFetch({ error: 'nope' }, 500)
  await assert.rejects(fetchCodexResetCredits(codexSession, failing), /codex reset credits/)
})

test('fetchCodexUsage classifies a weekly primary window by duration', async () => {
  const { fetchFn } = fakeFetch({
    plan_type: 'plus',
    rate_limit: {
      primary_window: { used_percent: 39, limit_window_seconds: 604800, reset_at: 1_783_357_722 },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage.windows, [
    { kind: 'weekly', usedPercent: 39, durationMs: 604800000, resetsAt: 1_783_357_722_000 },
  ])
})

test('fetchCodexUsage maps unrecognized durations to other, not a fixed label', async () => {
  const { fetchFn } = fakeFetch({
    rate_limit: {
      primary_window: { used_percent: 10, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 5, limit_window_seconds: 10800 },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage.windows, [
    { kind: 'session', usedPercent: 10, durationMs: 18000000 },
    { kind: 'other', usedPercent: 5, durationMs: 10800000 },
  ])
})

test('fetchCodexUsage falls back to slot-based kind when duration is absent', async () => {
  const { fetchFn } = fakeFetch({
    rate_limit: {
      primary_window: { used_percent: 10 },
      secondary_window: { used_percent: 4 },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage.windows, [
    { kind: 'session', usedPercent: 10 },
    { kind: 'weekly', usedPercent: 4 },
  ])
})

test('fetchCodexUsage falls back to reset_after_seconds and tolerates missing windows', async () => {
  const before = Date.now()
  const { fetchFn } = fakeFetch({
    rate_limit: { primary_window: { used_percent: 10, reset_after_seconds: 100 } },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.equal(usage.supported, true)
  assert.equal(usage.plan, undefined)
  assert.equal(usage.windows?.length, 1)
  const [window] = usage.windows ?? []
  assert.equal(window.kind, 'session')
  assert.equal(window.usedPercent, 10)
  assert.ok(window.resetsAt !== undefined && window.resetsAt >= before + 100_000)
})

test('fetchCodexUsage: non-2xx response throws', async () => {
  const { fetchFn } = fakeFetch({ error: 'nope' }, 500)
  await assert.rejects(fetchCodexUsage(codexSession, fetchFn), /codex usage/)
})

test('fetchClaudeUsage maps legacy buckets and skips null ones', async () => {
  const { fetchFn, requests } = fakeFetch({
    five_hour: { utilization: 6, resets_at: '2026-04-08T18:59:59Z' },
    seven_day: { utilization: 35, resets_at: '2026-04-14T16:59:59Z' },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 21, resets_at: null },
  })
  const usage = await fetchClaudeUsage(claudeSession, fetchFn)
  assert.deepEqual(usage, {
    supported: true,
    windows: [
      { kind: 'session', usedPercent: 6, durationMs: 18000000, resetsAt: Date.parse('2026-04-08T18:59:59Z') },
      { kind: 'weekly', usedPercent: 35, durationMs: 604800000, resetsAt: Date.parse('2026-04-14T16:59:59Z') },
      { kind: 'weekly', scope: 'Sonnet', usedPercent: 21, durationMs: 604800000 },
    ],
  })
  assert.equal(requests[0].headers['anthropic-beta'], 'oauth-2025-04-20')
  assert.equal(requests[0].headers.authorization, 'Bearer at')
})

test('fetchClaudeUsage: a 429 carries the retry-after header as retryAfterMs (issue #46)', async () => {
  const fetchFn: FetchFn = ((_url: string | URL | Request, _init?: RequestInit) => Promise.resolve(
    new Response(JSON.stringify({}), { status: 429, headers: { 'retry-after': '462' } }),
  )) as FetchFn
  await assert.rejects(fetchClaudeUsage(claudeSession, fetchFn), (error: unknown) => {
    assert.ok(error instanceof OAuthEndpointError)
    assert.equal(error.status, 429)
    assert.equal(error.retryAfterMs, 462_000)
    return true
  })
})

test('fetchClaudeUsage prefers the modern limits array when present', async () => {
  const { fetchFn } = fakeFetch({
    five_hour: null,
    seven_day: null,
    limits: [
      { kind: 'session', percent: 12, resets_at: '2026-04-08T18:59:59Z' },
      { kind: 'weekly_all', percent: 40, resets_at: '2026-04-14T16:59:59Z' },
      { kind: 'weekly_scoped', percent: 7, resets_at: '2026-04-14T16:59:59Z', scope: { model: { display_name: 'Opus' } } },
      { kind: 'weekly_scoped' }, // no percent → skipped
    ],
  })
  const usage = await fetchClaudeUsage(claudeSession, fetchFn)
  assert.deepEqual(usage.windows, [
    { kind: 'session', usedPercent: 12, resetsAt: Date.parse('2026-04-08T18:59:59Z') },
    { kind: 'weekly', usedPercent: 40, durationMs: 604800000, resetsAt: Date.parse('2026-04-14T16:59:59Z') },
    { kind: 'weekly', scope: 'Opus', usedPercent: 7, durationMs: 604800000, resetsAt: Date.parse('2026-04-14T16:59:59Z') },
  ])
})

test('fetchGrokUsage maps the credits-config shape (weekly percent + reset)', async () => {
  const { fetchFn, requests } = fakeFetch({
    config: {
      creditUsagePercent: 2,
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        start: '2026-08-11T10:14:00Z',
        end: '2026-08-18T10:14:00Z',
      },
    },
    subscriptionTier: 'SuperGrok Heavy',
  })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.deepEqual(usage, {
    supported: true,
    plan: 'SuperGrok Heavy',
    windows: [
      { kind: 'weekly', usedPercent: 2, durationMs: 604800000, resetsAt: Date.parse('2026-08-18T10:14:00Z') },
    ],
  })
  assert.match(requests[0].url, /cli-chat-proxy\.grok\.com\/v1\/billing\?format=credits/)
  assert.equal(requests[0].headers['x-xai-token-auth'], 'xai-grok-cli')
  assert.equal(requests[0].headers.authorization, 'Bearer at')
})

test('fetchGrokUsage derives the percent from the legacy cent-valued shape', async () => {
  const { fetchFn } = fakeFetch({
    config: {
      monthlyLimit: { val: 2000 },
      used: { val: 500 },
      billingPeriodEnd: '2026-09-01T00:00:00Z',
    },
  })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.deepEqual(usage.windows, [
    { kind: 'other', usedPercent: 25, resetsAt: Date.parse('2026-09-01T00:00:00Z') },
  ])
})

/** Build an unsigned JWT with the given payload (header.payload.sig, base64url). */
function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`
}

test('grokTierName maps the JWT tier claim to display names', () => {
  assert.equal(grokTierName(unsignedJwt({ tier: 0 })), 'Free')
  assert.equal(grokTierName(unsignedJwt({ tier: 1 })), 'SuperGrok')
  assert.equal(grokTierName(unsignedJwt({ tier: 3 })), 'X Premium')
  assert.equal(grokTierName(unsignedJwt({ tier: 5 })), 'SuperGrok Heavy')
  // Unknown numeric tiers surface as the raw number.
  assert.equal(grokTierName(unsignedJwt({ tier: 42 })), '42')
  // Missing/non-numeric claims and non-JWT tokens yield nothing.
  assert.equal(grokTierName(unsignedJwt({})), undefined)
  assert.equal(grokTierName(unsignedJwt({ tier: 'pro' })), undefined)
  assert.equal(grokTierName('opaque-token'), undefined)
})

test('fetchGrokUsage falls back to the access-token tier when billing omits subscriptionTier', async () => {
  const session: GrokSession = { ...grokSession, accessToken: unsignedJwt({ tier: 5 }) }
  const { fetchFn } = fakeFetch({
    config: {
      creditUsagePercent: 2,
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-08-18T10:14:00Z' },
    },
  })
  const usage = await fetchGrokUsage(session, fetchFn)
  assert.equal(usage.plan, 'SuperGrok Heavy')
})

test('fetchGrokUsage tolerates a null config and non-2xx responses', async () => {
  const { fetchFn } = fakeFetch({ config: null })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.deepEqual(usage, { supported: true, windows: [] })
  const { fetchFn: failing } = fakeFetch({ error: 'nope' }, 403)
  await assert.rejects(fetchGrokUsage(grokSession, failing), /grok billing/)
})

test('fetchGrokUsage extracts reset window when creditUsagePercent is absent but currentPeriod is present', async () => {
  const { fetchFn } = fakeFetch({
    config: {
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-09-10T12:00:00Z' },
    },
  })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.ok(usage.windows)
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0]?.kind, 'weekly')
  assert.equal(usage.windows[0]?.usedPercent, 0)
  assert.equal(usage.windows[0]?.resetsAt, Date.parse('2026-09-10T12:00:00Z'))
})

/** Mount the plugin with fake llm/connection; return the RPC handler. */
async function mount(): Promise<ConnectionRpcHandler> {
  const ctx = new Context()
  ctx.provide('llm', { registerAdapter: () => Object.assign(() => {}, { replace: () => {} }) })
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  ctx.plugin(plugin, { providers: ['codex'] })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(fake.registered(), 'the subscriptions-auth routes were registered')
  return fake.handler
}

test('usage endpoint: provider without a usage fetcher answers supported:false', async () => {
  const handler = await mount()
  // Only codex is registered, so grok never got a usage fetcher.
  const result = await handler('usage', { provider: 'grok', account: 'a1' }, new AbortController().signal)
  assert.deepEqual(result, { ok: true, value: { supported: false } })
})

test('usage endpoint: logged-out provider answers an error result', async () => {
  const handler = await mount()
  const result = await handler('usage', { provider: 'codex', account: 'a1' }, new AbortController().signal)
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.error.code, 'internal')
    assert.match(result.error.message, /not logged in/)
  }
})

test('usage endpoint: payload validation rejects unknown providers', async () => {
  const handler = await mount()
  const result = await handler('usage', { provider: 'gemini' }, new AbortController().signal)
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'bad-request')
})

test('usage endpoint: payload validation rejects a non-boolean force flag', async () => {
  const handler = await mount()
  const result = await handler('usage', { provider: 'codex', account: 'a1', force: 'yes' }, new AbortController().signal)
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'bad-request')
})

// ---------------------------------------------------------------------------
// SubscriptionsAuthController.usage(): delegation to the pool's usage cache.
// The RPC and mount() tests above only exercise the "no pool tracker yet"
// (logged-out) path; these construct the controller directly, the way
// login.spec.ts does, to prove the actual wiring fixed by issue #46 — a
// failing usage fetch must not be retried through an active cooldown, and a
// manual (forced) refresh must bypass a fresh cache without bypassing that
// cooldown.
// ---------------------------------------------------------------------------

/** A usage fetcher the delegation tests assert is never reached once a pool tracker is wired in. */
function unreachableFetcher(): Promise<ProviderUsage> {
  throw new Error('the raw fetcher must not be called once the pool usage cache is wired in')
}

test('usage(): delegates to the pool usage cache, which withholds retries through a 429 cooldown', async () => {
  let calls = 0
  const error = new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000)
  const poolUsage = new PoolUsageTracker((provider, account) =>
    provider === 'codex' && account === 'a1' ? () => { calls += 1; return Promise.reject(error) } : undefined)
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(), new DeviceFlowManager(), () => {}, () => undefined,
    { codex: unreachableFetcher }, undefined, poolUsage,
  )
  await assert.rejects(controller.usage('codex', 'a1', new AbortController().signal), error)
  assert.equal(calls, 1)
  await assert.rejects(controller.usage('codex', 'a1', new AbortController().signal), error)
  assert.equal(calls, 1, 'a second call inside the retry-after window must not hit the network again')
})

test('usage(): a manual (forced) refresh bypasses a fresh cached snapshot, not a live cooldown', async () => {
  let calls = 0
  const usage: ProviderUsage = { supported: true, windows: [] }
  const poolUsage = new PoolUsageTracker((provider, account) =>
    provider === 'codex' && account === 'a1' ? () => { calls += 1; return Promise.resolve(usage) } : undefined)
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(), new DeviceFlowManager(), () => {}, () => undefined,
    { codex: unreachableFetcher }, undefined, poolUsage,
  )
  await controller.usage('codex', 'a1', new AbortController().signal)
  await controller.usage('codex', 'a1', new AbortController().signal)
  assert.equal(calls, 1, 'a plain call reuses the fresh cache')
  await controller.usage('codex', 'a1', new AbortController().signal, true)
  assert.equal(calls, 2, 'a forced call re-checks despite the fresh cache')
})

test('usage(): a manual (forced) refresh is the "retry now" that clears the account\'s pool cooldowns (issue #139)', async () => {
  const recovered: string[] = []
  const poolUsage = new PoolUsageTracker(() => () => Promise.resolve({ supported: true, windows: [] }))
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(), new DeviceFlowManager(), () => {}, () => undefined,
    { codex: unreachableFetcher }, undefined, poolUsage, undefined, {}, undefined,
    (provider, account) => { recovered.push(`${provider}/${account}`) },
  )
  await controller.usage('codex', 'a1', new AbortController().signal)
  assert.deepEqual(recovered, [], 'a background poll must not disturb live cooldowns')
  await controller.usage('codex', 'a1', new AbortController().signal, true)
  assert.deepEqual(recovered, ['codex/a1'])
})

test('usage(): pool cache and RPC preserve reset credits and optional errors', async () => {
  let snapshot: ProviderUsage = { supported: true, windows: [], resetCredits: [{ expiresAt: 1791152194306 }] }
  const tracker = new PoolUsageTracker(() => async () => snapshot)
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(), new DeviceFlowManager(), () => {}, () => undefined,
    { codex: unreachableFetcher }, undefined, tracker,
  )
  const signal = new AbortController().signal
  assert.deepEqual((await controller.usage('codex', 'a1', signal)).resetCredits, snapshot.resetCredits)
  assert.deepEqual((await controller.usage('codex', 'a1', signal)).resetCredits, snapshot.resetCredits)
  snapshot = {
    supported: true,
    windows: [],
    resetCreditsError: 'HTTP 403',
    credits: { hasCredits: true, unlimited: false, balance: '12.5' },
  }
  const refreshed = await controller.usage('codex', 'a1', signal, true)
  assert.equal(refreshed.resetCreditsError, 'HTTP 403')
  assert.deepEqual(refreshed.credits, snapshot.credits)
})

// ---------------------------------------------------------------------------
// Status-bar click refresh (R6): the badge's forced `usage` RPC goes through
// the controller into the SHARED pool usage cache. These drive the real
// `usage` route (registerAuthRpc + fake connection) so the wire payload
// `{ provider, account, force: true, resetPoolHealth: false }` is pinned.
// ---------------------------------------------------------------------------

const { registerAuthRpc } = await import('../src/auth/rpc.js')

/** Two snapshots of the same account, before and after the quota moved. */
const BEFORE_CLICK: ProviderUsage = { supported: true, windows: [{ kind: 'session', usedPercent: 10 }] }
const AFTER_CLICK: ProviderUsage = { supported: true, windows: [{ kind: 'session', usedPercent: 97 }] }

/**
 * The snapshot CONTENT of a usage RPC result. Responses also carry display
 * metadata (`fetchedAt`, `staleAt`, `stale`, `refreshFailed`, `retryAt`) that
 * depends on timing, so R6 compares only what the provider reported.
 */
function content(result: RpcResult<unknown>): unknown {
  if (!result.ok) return result
  const { supported, windows, plan } = result.value as ProviderUsage
  return { ok: true, supported, windows, plan }
}

/** The display metadata a usage RPC result carries alongside the snapshot. */
function freshness(result: RpcResult<unknown>): { stale: boolean | undefined; refreshFailed: boolean | undefined } {
  assert.ok(result.ok)
  const { stale, refreshFailed } = result.value as { stale?: boolean; refreshFailed?: boolean }
  return { stale, refreshFailed }
}

/**
 * A shared pool usage cache behind a counting fetcher, wired into the real
 * `usage` RPC route. `answer` decides what the provider returns next.
 */
async function sharedUsageRoute(answer: () => Promise<ProviderUsage>, onUsageForced?: (provider: ProviderId, account: string) => void) {
  const calls = { count: 0 }
  const tracker = new PoolUsageTracker((provider, account) =>
    provider === 'claude' && account === 'a1' ? () => { calls.count += 1; return answer() } : undefined)
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(), new DeviceFlowManager(), () => {}, () => undefined,
    { claude: unreachableFetcher }, undefined, tracker, undefined, {}, undefined, onUsageForced,
  )
  const ctx = new Context()
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  registerAuthRpc(ctx, controller, {
    speed: () => Promise.reject(new Error('unused')),
    setSpeed: () => Promise.reject(new Error('unused')),
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(fake.registered(), 'the subscriptions-auth routes were registered')
  const usage = (payload: Record<string, unknown>) =>
    fake.handler('usage', { provider: 'claude', account: 'a1', ...payload }, new AbortController().signal)
  return { calls, tracker, usage }
}

test('UC: a forced usage RPC (status-bar click) replaces the shared cache entry; later plain reads by other views reuse it without a provider call', async () => {
  let snapshot = BEFORE_CLICK
  const route = await sharedUsageRoute(() => Promise.resolve(snapshot))
  assert.deepEqual(content(await route.usage({})), content({ ok: true, value: BEFORE_CLICK }), 'initial background poll')
  assert.equal(route.calls.count, 1)

  snapshot = AFTER_CLICK // the quota moved on the provider side
  assert.deepEqual(content(await route.usage({})), content({ ok: true, value: BEFORE_CLICK }), 'a plain read inside the TTL is served from the cache')
  assert.equal(route.calls.count, 1)

  const clicked = await route.usage({ force: true, resetPoolHealth: false })
  assert.deepEqual(content(clicked), content({ ok: true, value: AFTER_CLICK }), 'the click bypasses the fresh cache')
  assert.deepEqual(freshness(clicked), { stale: false, refreshFailed: false }, 'the forced answer is fresh')
  assert.equal(route.calls.count, 2)

  // Another badge / the Settings page: a plain RPC read gets the new snapshot.
  assert.deepEqual(content(await route.usage({})), content({ ok: true, value: AFTER_CLICK }))
  // Pool routing reads the same entry (97% ≥ the full threshold → out of rotation).
  const quota = await route.tracker.quotaFor({ provider: 'claude', account: 'a1', model: 'claude-test' })
  assert.equal(quota.available, false, 'routing sees the snapshot the click fetched')
  assert.equal(route.calls.count, 2, 'no further provider call after the forced fetch')
})

test('EP: a usage RPC with force:false behaves like a plain read (fresh cache served, no provider call)', async () => {
  const route = await sharedUsageRoute(() => Promise.resolve(BEFORE_CLICK))
  await route.usage({})
  assert.deepEqual(content(await route.usage({ force: false })), content({ ok: true, value: BEFORE_CLICK }))
  assert.equal(route.calls.count, 1)
})

test('ST: a forced usage RPC during a live 429 cooldown makes no provider call and answers the last known snapshot', async () => {
  let rateLimited = false
  const route = await sharedUsageRoute(() => rateLimited
    ? Promise.reject(new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000))
    : Promise.resolve(BEFORE_CLICK))
  assert.deepEqual(content(await route.usage({})), content({ ok: true, value: BEFORE_CLICK }))
  rateLimited = true
  // First click: the forced fetch is attempted, hits the 429 and enters cooldown;
  // the badge still gets the last known values.
  const limited = await route.usage({ force: true, resetPoolHealth: false })
  assert.deepEqual(content(limited), content({ ok: true, value: BEFORE_CLICK }))
  assert.equal(freshness(limited).refreshFailed, true, 'the last known snapshot is marked as a failed refresh')
  assert.equal(route.calls.count, 2)
  // Further clicks (forced) and other views (plain) during the cooldown.
  assert.deepEqual(content(await route.usage({ force: true, resetPoolHealth: false })), content({ ok: true, value: BEFORE_CLICK }))
  assert.deepEqual(content(await route.usage({})), content({ ok: true, value: BEFORE_CLICK }))
  assert.equal(route.calls.count, 2, 'force never punches through the live cooldown')
})

test('ST: a forced usage RPC during a live cooldown with no prior snapshot answers the cooldown error without a provider call', async () => {
  const route = await sharedUsageRoute(() =>
    Promise.reject(new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000)))
  const first = await route.usage({ force: true, resetPoolHealth: false })
  assert.equal(first.ok, false)
  if (!first.ok) assert.match(first.error.message, /HTTP 429/, 'the badge gets an error message to show')
  const second = await route.usage({ force: true, resetPoolHealth: false })
  assert.equal(second.ok, false)
  assert.equal(route.calls.count, 1)
})

test('usage(): a standalone controller without a tracker calls its injected fetcher directly', async () => {
  let calls = 0
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(), new DeviceFlowManager(), () => {}, () => undefined,
    { codex: async () => { calls += 1; return { supported: true, windows: [] } } },
  )
  await controller.usage('codex', 'a1', new AbortController().signal)
  await controller.usage('codex', 'a1', new AbortController().signal)
  assert.equal(calls, 2, 'unchanged prior behavior when the pool usage cache is unavailable')
})

// PR #209 review regressions: exercise the actual RPC/controller/cache path.
for (const outcome of ['success', 'fallback', 'no snapshot'] as const) {
  test(`badge quota refresh preserves inference cooldowns: ${outcome}`, async () => {
    const health = new PoolHealthRegistry()
    const now = Date.now()
    const keys = [accountKey('claude', 'a1'), memberKey('claude', 'a1', 'model-a'), memberKey('claude', 'a2', 'model-b')]
    for (const key of keys) health.markUnavailable(key, 120_000, 'inference limited', now)
    let fail = outcome === 'no snapshot'
    const route = await sharedUsageRoute(() => fail
      ? Promise.reject(new OAuthEndpointError('usage HTTP 429', 429, undefined, 60_000))
      : Promise.resolve(BEFORE_CLICK), (provider, account) => health.clear(provider, account))
    if (!fail) await route.usage({})
    fail = outcome !== 'success'
    const before = keys.map(key => health.earliestRecoveryRecord(new Set([key]), now))
    const clicked = await route.usage({ force: true, resetPoolHealth: false })
    assert.equal(clicked.ok, outcome !== 'no snapshot')
    if (outcome === 'fallback') assert.equal(freshness(clicked).refreshFailed, true)
    assert.equal(route.calls.count, outcome === 'no snapshot' ? 1 : 2, 'cache bypass still fetches')
    await route.usage({ force: true, resetPoolHealth: false })
    assert.deepEqual(keys.map(key => health.earliestRecoveryRecord(new Set([key]), now)), before,
      'account and member records keep their original deadlines and reasons')
    assert.equal(health.isMemberAvailable('claude', 'a1', 'model-a', now), false)
    // Legacy Settings payload must still clear only the selected account.
    await route.usage({ force: true })
    assert.equal(health.isMemberAvailable('claude', 'a1', 'model-a', now), true)
    assert.equal(health.isMemberAvailable('claude', 'a2', 'model-b', now), false)
  })
}

test('usage RPC validates resetPoolHealth and never clears health on a plain read', async () => {
  let clears = 0
  const route = await sharedUsageRoute(() => Promise.resolve(BEFORE_CLICK), () => { clears += 1 })
  for (const resetPoolHealth of [null, 'false', 0, {}]) {
    const response = await route.usage({ force: true, resetPoolHealth })
    assert.equal(response.ok, false)
    if (!response.ok) assert.equal(response.error.code, 'bad-request')
  }
  assert.equal(route.calls.count, 0)
  await route.usage({ resetPoolHealth: true })
  assert.equal(clears, 0)
  await route.usage({ force: true, resetPoolHealth: true })
  assert.equal(clears, 1)
})

test('real fallback metadata reports failure on the first failed recheck and through cooldown, then clears on recovery', async () => {
  let fail = false
  const route = await sharedUsageRoute(() => fail ? Promise.reject(new Error('usage offline')) : Promise.resolve(BEFORE_CLICK))
  const round = async (force: boolean) => {
    const result = await route.usage({ force, resetPoolHealth: false })
    assert.ok(result.ok)
    return resolveUsageRefreshFailure(recordAccountRefreshResults(['claude:a1'], [
      { status: 'fulfilled', value: { usage: result.value as ProviderUsage } },
    ]))
  }
  assert.equal(await round(false), undefined)
  fail = true
  assert.deepEqual(await round(true), { kind: 'unavailable' })
  assert.deepEqual(await round(true), { kind: 'unavailable' })
  assert.equal(route.calls.count, 2, 'usage cooldown is respected')
  fail = false
  route.tracker.invalidate('claude', 'a1') // simulate expiration without waiting five minutes
  assert.equal(await round(true), undefined)
})

test('usage RPC: enforces per-account 60s minimum for forced badge refreshes across tabs without changing Settings force or expire', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  let percent = 10
  let healthClears = 0
  const route = await sharedUsageRoute(
    () => Promise.resolve({ supported: true, windows: [{ kind: 'session', usedPercent: percent }] }),
    () => { healthClears += 1 },
  )

  // Initial plain read.
  assert.deepEqual(content(await route.usage({})), content({ ok: true, value: { supported: true, windows: [{ kind: 'session', usedPercent: 10 }] } }))
  assert.equal(route.calls.count, 1)

  // Tab 1 badge click forces past fresh cache.
  percent = 25
  assert.deepEqual(
    content(await route.usage({ force: true, resetPoolHealth: false })),
    content({ ok: true, value: { supported: true, windows: [{ kind: 'session', usedPercent: 25 }] } }),
  )
  assert.equal(route.calls.count, 2)
  assert.equal(healthClears, 0)

  // Tab 2 badge click inside 60s reuses the cached snapshot without hitting the provider.
  percent = 40
  t.mock.timers.tick(BADGE_FORCE_MIN_INTERVAL_MS - 1)
  assert.deepEqual(
    content(await route.usage({ force: true, resetPoolHealth: false })),
    content({ ok: true, value: { supported: true, windows: [{ kind: 'session', usedPercent: 25 }] } }),
  )
  assert.equal(route.calls.count, 2, 'second tab forced badge click inside 60s does not re-hit provider')

  // Settings manual Refresh (resetPoolHealth omitted/true) still forces immediately and clears pool health.
  assert.deepEqual(
    content(await route.usage({ force: true })),
    content({ ok: true, value: { supported: true, windows: [{ kind: 'session', usedPercent: 40 }] } }),
  )
  assert.equal(route.calls.count, 3)
  assert.equal(healthClears, 1)

  // At exactly 60s from Tab 1's forced badge click, badge force is allowed again.
  percent = 55
  t.mock.timers.tick(1)
  assert.deepEqual(
    content(await route.usage({ force: true, resetPoolHealth: false })),
    content({ ok: true, value: { supported: true, windows: [{ kind: 'session', usedPercent: 55 }] } }),
  )
  assert.equal(route.calls.count, 4)

  // Inference cache invalidation (`expire`) is never suppressed by the 60s badge floor.
  percent = 70
  route.tracker.expire('claude', 'a1')
  assert.deepEqual(
    content(await route.usage({ force: true, resetPoolHealth: false })),
    content({ ok: true, value: { supported: true, windows: [{ kind: 'session', usedPercent: 70 }] } }),
  )
  assert.equal(route.calls.count, 5)
})

test('production path with pool.enabled=false: shares TTL, inflight, negative cache, telemetry, auth invalidation, and badge force floor while keeping pooling disabled', async t => {
  const home = await mkdtemp(join(tmpdir(), 'router-usage-nopool-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const far = Date.now() + 30 * 24 * 60 * 60_000
  await saveAccountSession('claude', 'a1', { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: far, scopes: 'user:profile' })

  const originalFetch = globalThis.fetch
  const observe = t.mock.method(WindowStore.prototype, 'observe')
  let usageFetches = 0
  let utilization = 15
  let mode: 'ok' | 'hold' | '429' = 'ok'
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('registry.npmjs.org')) return Response.json({ version: '2.1.999' })
    if (url.includes('/api/oauth/usage')) {
      usageFetches += 1
      if (mode === 'hold') { started.resolve(); await release.promise }
      if (mode === '429') {
        return new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60' },
        })
      }
      return new Response(JSON.stringify({
        five_hour: { utilization },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`Unexpected request: ${url}`)
  }) as typeof fetch

  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  const runtime = ctx.plugin(plugin, {
    providers: ['claude'],
    models: { claude: [{ id: 'claude-test' }] },
    pool: { enabled: false, tiers: { 'extra-tier': [{ provider: 'claude', account: 'a1', model: 'claude-test' }] } },
  })
  try {
    for (let i = 0; i < 100 && !fake.registered(); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(fake.registered())
    const callUsage = (payload: Record<string, unknown>) =>
      fake.handler('usage', { provider: 'claude', account: 'a1', ...payload }, new AbortController().signal)

    // 1. The configured tier would add a picker row if pool routing were active.
    const listed = await llm.listModels('claude')
    assert.deepEqual(listed.map(m => m.id), ['claude-test'], 'pool.enabled=false must keep the extra tier out of the picker')

    // 2. In-flight dedupe + telemetry: two concurrent cold reads trigger one upstream fetch and one observe().
    mode = 'hold'
    const obsBefore = observe.mock.callCount()
    const first = callUsage({})
    await Promise.race([started.promise, first.then(() => assert.fail('cold read did not call the provider'))])
    const second = callUsage({})
    await new Promise(resolve => setImmediate(resolve))
    mode = 'ok'
    release.resolve()
    const [r1, r2] = await Promise.all([first, second])
    assert.equal(usageFetches, 1, 'concurrent reads share one in-flight fetch')
    assert.equal(r1.ok && r2.ok, true)
    assert.equal((r1.ok ? (r1.value as ProviderUsage).windows?.[0]?.usedPercent : -1), 15)
    assert.equal(observe.mock.callCount() - obsBefore, 1, 'telemetry observes the single upstream fetch')

    // 3. Shared TTL cache: plain read reuses fresh snapshot with zero extra fetches or telemetry calls.
    utilization = 25
    const cached = await callUsage({})
    assert.equal(cached.ok, true)
    assert.equal((cached.ok ? (cached.value as ProviderUsage).windows?.[0]?.usedPercent : -1), 15)
    assert.equal(usageFetches, 1)
    assert.equal(observe.mock.callCount() - obsBefore, 1)

    // 4. Server-side forced badge minimum (`resetPoolHealth: false`): first forces, second within 60s reuses cache.
    const badge1 = await callUsage({ force: true, resetPoolHealth: false })
    assert.equal(badge1.ok, true)
    assert.equal((badge1.ok ? (badge1.value as ProviderUsage).windows?.[0]?.usedPercent : -1), 25)
    assert.equal(usageFetches, 2)

    utilization = 35
    const badge2 = await callUsage({ force: true, resetPoolHealth: false })
    assert.equal(badge2.ok, true)
    assert.equal((badge2.ok ? (badge2.value as ProviderUsage).windows?.[0]?.usedPercent : -1), 25)
    assert.equal(usageFetches, 2, 'forced badge click inside 60s does not re-hit provider even with pooling disabled')

    // 5. Settings explicit manual force (`force: true`) bypasses fresh cache immediately.
    const manual = await callUsage({ force: true })
    assert.equal(manual.ok, true)
    assert.equal((manual.ok ? (manual.value as ProviderUsage).windows?.[0]?.usedPercent : -1), 35)
    assert.equal(usageFetches, 3, 'Settings manual force still bypasses fresh snapshot')

    // 6. Negative cache after 429: subsequent plain and forced reads return fallback without re-hitting provider.
    mode = '429'
    const limited = await callUsage({ force: true })
    assert.equal(limited.ok, true, 'prior snapshot is preserved as fallback on 429')
    assert.equal(freshness(limited).refreshFailed, true)
    assert.equal(usageFetches, 4)

    const duringCooldownPlain = await callUsage({})
    const duringCooldownBadge = await callUsage({ force: true, resetPoolHealth: false })
    const duringCooldownManual = await callUsage({ force: true })
    assert.equal(duringCooldownPlain.ok && duringCooldownBadge.ok && duringCooldownManual.ok, true)
    assert.equal(freshness(duringCooldownPlain).refreshFailed, true)
    assert.equal(usageFetches, 4, 'active 429 negative-cache cooldown blocks plain, badge, and manual retries')

    // 7. Auth invalidation clears the cache/cooldown so a fresh login immediately re-fetches.
    mode = 'ok'
    utilization = 45
    const logoutRes = await fake.handler('logout', { provider: 'claude', account: 'a1' }, new AbortController().signal)
    assert.equal(logoutRes.ok, true)
    await saveAccountSession('claude', 'a1', {
      accessToken: 'at-1-new', refreshToken: 'rt-1-new', expiresAt: far, scopes: 'user:profile', emailAddress: 'a1@example.com',
    })
    const afterAuth = await callUsage({})
    assert.equal(afterAuth.ok, true)
    assert.equal((afterAuth.ok ? (afterAuth.value as ProviderUsage).windows?.[0]?.usedPercent : -1), 45)
    assert.equal(freshness(afterAuth).refreshFailed, false)
    assert.equal(usageFetches, 5, 'auth invalidation dropped the cooldown and fetched fresh usage')
  } finally {
    await runtime.dispose()
    globalThis.fetch = originalFetch
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})
