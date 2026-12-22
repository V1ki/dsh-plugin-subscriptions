/**
 * An account's model list outlives a refresh, a failed lookup and a restart, and
 * an unknown list is reported as a temporary failure instead of a missing model.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { Config } from '../src/index.js'
import type { ProviderId } from '../src/auth/store.js'
import { ProviderSettingsStore } from '../src/provider-settings.js'
import { AccountCatalogs } from '../src/providers/account-catalogs.js'
import { AccountPreferencesAdapter, accountModelId } from '../src/providers/account-preferences.js'
import { accountCatalogStore, catalogStore } from '../src/providers/catalog-store.js'
import { ClaudeAdapter } from '../src/providers/claude.js'
import { CodexAdapter } from '../src/providers/codex.js'
import { CatalogUnavailableError, ModelCatalogCache, OAuthEndpointError } from '../src/providers/common.js'
import type { CatalogPersistence, CatalogSnapshot, FetchFn } from '../src/providers/common.js'
import { CopilotAdapter } from '../src/providers/copilot.js'
import { GrokAdapter } from '../src/providers/grok.js'
import {
  answer, assertFinal, assertServed, assertTemporary, atOnce, barrier, CODEX, EFFORTS, eventually, frames, freshToken, gated, HELLO,
  HOUR_MS, json, LIST_FAILED, listing, notFound, offline, passRefreshHold, pause, PROVIDERS, RESPONSES_TEXT, revokedToken, ROUTES,
  tokensOf, unavailable, withPlugin,
} from './plugin-world.js'
import type { ProviderRow, Reply, World } from './plugin-world.js'

/** Equivalence classes of a lookup that fails without saying anything about the login. */
const LOOKUP_FAILURES: { name: string; models: Reply; other?: Reply; cause?: RegExp; retryAfterMs?: number }[] = [
  { name: 'network error', models: offline, cause: /socket closed/ },
  { name: 'server error', models: unavailable, cause: /503/ },
  { name: 'rate limit with a retry delay', models: () => json({ error: { message: 'slow down' } }, 429, { 'retry-after': '7' }), cause: /429/, retryAfterMs: 7_000 },
  { name: 'refusal with a retry delay', models: () => json({ error: { message: 'slow down' } }, 403, { 'retry-after': '7' }), cause: /403/, retryAfterMs: 7_000 },
  { name: 'timeout', models: () => { throw new DOMException('The operation timed out', 'TimeoutError') }, cause: /timed out/ },
  { name: 'payload that is not JSON', models: () => new Response('<html>'), cause: /JSON/ },
  { name: 'payload without models', models: () => json({ code: '200' }) },
  { name: 'failed token refresh', models: () => json({}, 401), other: unavailable },
]

/** Below DSH, where the error is still an instance: it leaves the prepared stream, and `resolveModel` without the account's name. */
async function assertUnavailable(route: LlmAdapter, provider: ProviderId, model: string): Promise<void> {
  const reported = (error: unknown) => error instanceof CatalogUnavailableError && error.code === 'TRANSPORT'
  const prepared = await route.prepareCall(provider, model)
  for (const call of [prepared, route]) {
    await assert.rejects(async () => { for await (const _ of call.stream({ provider, model, messages: HELLO })) { /* drain */ } }, reported)
  }
  await assert.rejects(route.resolveModel(provider, model), (error: unknown) => error instanceof LlmError && error.code === 'TRANSPORT' && LIST_FAILED.test(error.message))
}

const alphaOnly: Reply = (account, url) => account === 'alpha' ? listing(CODEX.live) : offline(account, url)

for (const row of PROVIDERS) for (const enabled of [true, false]) test(`${row.provider}, ${enabled ? 'pooled' : 'no pool'}: saved lists serve during and after a failed manual refresh, until new ones load`, async t => {
  const only = { alpha: `${row.live}-alpha`, beta: `${row.live}-beta` }
  const accounts = Object.keys(only) as (keyof typeof only)[]
  await withPlugin(row, { accounts, saved: { alpha: [only.alpha], beta: [only.beta] }, config: { pool: { enabled } } }, async world => {
    const { server } = world
    const serveEach = async (state: string) => {
      for (const account of accounts) {
        const before = server.asked('message', account)
        assertServed(await atOnce(world.ask(only[account])), `${account} ${state}`)
        assert.equal(server.asked('message', account), before + 1, `${account} serves its own model ${state}`)
        assert.ok(await world.onDisk(only[account]), `${account}'s list is on disk ${state}`)
      }
    }
    assert.equal(server.asked('models'), 0, 'a young list needs no lookup at startup')
    for (const endpoint of ['modelDefaults', 'providerSettings']) await t.test(endpoint, async () => {
      const before = accounts.map(account => server.asked('models', account))
      const { reply, release } = gated(unavailable)
      server.models = reply
      const refresh = world.rpc(endpoint, { force: true })
      try {
        for (const [index, account] of accounts.entries()) {
          await eventually(() => server.asked('models', account) > before[index], `${account}'s young list was not asked for again`)
        }
        await serveEach('while the refresh runs')
      } finally { release() }
      await refresh
      await serveEach('after the refresh failed')
    })
    server.models = (account, url) => account === 'alpha' ? listing(`${row.live}-new-alpha`) : unavailable(account, url)
    await world.rpc('modelDefaults', { force: true })
    assertServed(await world.ask(`${row.live}-new-alpha`), 'alpha has its new list')
    assertServed(await world.ask(only.beta), 'beta keeps its saved one')
    server.models = account => listing(`${row.live}-new-${account}`)
    await world.rpc('modelDefaults', { force: true })
    for (const account of accounts) {
      assertServed(await world.ask(`${row.live}-new-${account}`), `${account}'s new list`)
      await eventually(async () => await world.onDisk(`${row.live}-new-${account}`) && !await world.onDisk(only[account]), 'the new list replaces the saved one')
      assertFinal(await world.ask(only[account]), 'a model the new list dropped')
    }
  })
})

test('an old saved list serves although the startup lookup failed', async () => {
  await withPlugin(CODEX, { saved: { alpha: [CODEX.live] }, savedAgeMs: 2 * HOUR_MS }, async world => {
    await eventually(() => world.server.asked('models') > 0, 'the startup job did not refresh the old list')
    await world.server.idle()
    assertServed(await world.ask(CODEX.live), 'old list')
    assert.ok(await world.onDisk(CODEX.live))
  })
})

test('a list that exists only on disk survives a failed manual refresh, for default and other accounts', async () => {
  await withPlugin(CODEX, { accounts: [], models: unavailable }, async world => {
    // Nothing has read these files yet: the accounts appear after the startup job ran.
    for (const account of ['alpha', 'beta']) {
      await world.login(account)
      await world.save(account, account === 'alpha', [`disk-${account}`])
    }
    await world.rpc('modelDefaults', { force: true })
    for (const account of ['alpha', 'beta']) {
      assert.ok(world.server.asked('models', account) > 0)
      assert.ok(await world.onDisk(`disk-${account}`))
      assertServed(await world.ask(`disk-${account}`), account)
    }
  })
})

test('expiring a list keeps serving it and asks once more, whatever the outcome', async () => {
  const snapshot: CatalogSnapshot = { at: Date.now(), models: [{ id: 'saved', name: 'Saved' }] }
  let stored: CatalogSnapshot | undefined = snapshot
  const cache = new ModelCatalogCache({ load: async () => stored, save: async next => { stored = next }, clear: async () => { stored = undefined } })
  const ids = async (reader: 'get' | 'resolve', fetcher: () => Promise<{ id: string; name: string }[]>) => (await cache[reader](fetcher))?.map(model => model.id)
  const forbidden = async () => assert.fail('no lookup expected')
  assert.deepEqual(await ids('get', forbidden), ['saved'], 'young')
  cache.expire()
  assert.deepEqual(await ids('resolve', forbidden), ['saved'], 'expired')
  await assert.rejects(cache.get(async () => { throw new Error('offline') }), /offline/)
  assert.deepEqual(await ids('resolve', forbidden), ['saved'], 'failed')
  assert.equal(stored, snapshot)
  assert.deepEqual(await ids('get', async () => [{ id: 'new', name: 'New' }]), ['new'], 'a failed refresh leaves the list due')
  assert.deepEqual(await ids('get', forbidden), ['new'], 'loaded')
})

for (const row of PROVIDERS.slice(0, 4)) test(`${row.provider}: the adapter answers a failed refresh with the saved list, not the built-in one`, async () => {
  const saved: CatalogSnapshot = { at: 1, models: [{ id: row.live, name: 'Live' }] }
  const options = {
    models: [{ id: row.builtin }], discovery: true, streamIdleTimeoutMs: 1_000, fetchFn: (async () => unavailable('', '')) as FetchFn,
    catalogStore: { load: async () => saved, save: async () => {}, clear: async () => assert.fail('cleared') },
  }
  const adapter = row.provider === 'codex' ? new CodexAdapter({ ...options, tokens: tokensOf(row), resolveClientVersion: async () => '0.1.0' })
    : row.provider === 'claude' ? new ClaudeAdapter({ ...options, tokens: tokensOf(row), resolveCliVersion: async () => '2.1.999' })
    : row.provider === 'grok' ? new GrokAdapter({ ...options, tokens: tokensOf(row) })
    : new CopilotAdapter({ ...options, tokens: tokensOf(row) })
  assert.deepEqual((await adapter.listOwnModels(row.provider, 'alpha')).map(model => model.id), [row.live])
})

for (const row of PROVIDERS) test(`${row.provider}: an unknown list fails for now, whatever broke the lookup, and a retry recovers`, async t => {
  await withPlugin(row, {}, async world => {
    for (const { name, models, other, cause, retryAfterMs } of LOOKUP_FAILURES) {
      Object.assign(world.server, { models, other: other ?? notFound })
      await t.test(`${name}: request`, async () => {
        const lookups = world.server.asked('models')
        // Qwen's console lookup has no retry delay to pass on.
        assertTemporary(await world.ask(row.live), 'alpha', cause, row.provider === 'qwen' ? undefined : retryAfterMs)
        assert.ok(world.server.asked('models') > lookups, 'each attempt looks the list up again')
      })
      await t.test(`${name}: picker`, async () => {
        const picker = await world.picker()
        assert.ok(picker.includes(row.builtin) && !picker.includes(row.live), `expected the built-in list, got [${picker.join()}]`)
      })
    }
    assert.equal(world.server.asked('message'), 0, 'nothing reached the message endpoint')
    world.server.models = () => listing(row.live)
    assertServed(await world.ask(row.live), 'the next attempt, with no cooldown in between')
  })
})

for (const row of PROVIDERS) for (const { name, config, model } of ROUTES) test(`${row.provider}, ${name}: every effort passes preparation and the stream reports the failed lookup`, async () => {
  const { provider, live } = row
  const id = model?.(row) ?? live
  await withPlugin(row, { config: config?.(row) ?? {}, settings: { accounts: { alpha: { independentEntry: true } } } }, async world => {
    for (const effort of [undefined, ...row === CODEX ? EFFORTS : ['none', 'ultra']]) {
      assertTemporary(await world.ask(id, effort), 'alpha', /socket closed/)
    }
    await assertUnavailable(world.route, provider, id)
    assert.equal(world.server.asked('message'), 0)
    world.server.models = () => listing(live)
    assertServed(await world.ask(id), 'the retry')
    assert.equal((await world.ask(id, 'ultra')).failure?.code, 'UNSUPPORTED_REASONING_EFFORT', 'a known list is checked again')
  })
})

test('a lookup that never answers is a temporary failure once its time is up', async () => {
  const home = await mkdtemp(join(tmpdir(), 'catalog-retention-'))
  const hang: FetchFn = (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => { reject(init.signal!.reason) }))
  const adapter = new CodexAdapter({ models: [{ id: CODEX.builtin }], discovery: true, streamIdleTimeoutMs: 1_000, tokens: tokensOf(CODEX), fetchFn: hang, resolveClientVersion: async () => '0.1.0' })
  const route = new AccountPreferencesAdapter({
    provider: 'codex', adapter, settings: new ProviderSettingsStore(join(home, 'settings.json')),
    accounts: async () => [{ key: 'alpha', label: 'Alpha' }], pool: () => undefined, discoveryTimeoutMs: 20,
  })
  try { await assertUnavailable(route, 'codex', CODEX.live) } finally { await rm(home, { recursive: true, force: true }) }
})

test('an expired session whose refresh fails for now is a failed lookup, not a lost login', async t => {
  await withPlugin(CODEX, { expiresAt: Date.now() - HOUR_MS, other: unavailable, models: () => listing(CODEX.live) }, async world => {
    assertTemporary(await world.ask(CODEX.live), 'alpha')
    world.server.other = freshToken
    passRefreshHold(t)
    assertServed(await world.ask(CODEX.live), 'once the token could be refreshed')
  })
})

for (const row of PROVIDERS) test(`${row.provider}: a built-in model works while the list is unknown, unless its effort cannot be checked`, async t => {
  await withPlugin(row, {}, async world => {
    for (const effort of new Set([undefined, row.builtinEffort])) await t.test(`effort ${effort ?? 'not set'}`, async () => {
      assertServed(await world.ask(row.builtin, effort), row.builtin)
    })
    const sent = world.server.asked('message')
    await t.test(`effort ${row.uncheckedEffort}`, async () => {
      assertTemporary(await world.ask(row.builtin, row.uncheckedEffort), 'alpha', /socket closed/)
    })
    assert.equal(world.server.asked('message'), sent)
  })
})

for (const { name, model, beta } of [
  { name: 'an independent entry', model: accountModelId('alpha', CODEX.live), beta: {} },
  { name: 'the only pooled account', model: CODEX.live, beta: { poolEnabled: false } },
  { name: 'the only listing account', model: CODEX.live, beta: {} },
]) test(`${name} with a known list rejects an unsupported effort for good, whatever another account's lookup did`, async () => {
  await withPlugin(CODEX, { accounts: ['beta', 'alpha'], models: alphaOnly, settings: { accounts: { alpha: { independentEntry: true }, beta } } }, async world => {
    assertServed(await world.ask(model, 'low'), 'supported')
    assert.equal((await world.ask(model, 'ultra')).failure?.code, 'UNSUPPORTED_REASONING_EFFORT')
  })
})

for (const { name, model, alpha } of [
  { name: 'an independent entry', model: accountModelId('beta', CODEX.builtin), alpha: {} },
  { name: 'the only pooled account', model: CODEX.builtin, alpha: { poolEnabled: false } },
]) test(`${name} with an unknown list cannot check an effort by another account's list`, async () => {
  const models: Reply = (account, url) => account === 'alpha' ? listing(CODEX.builtin) : offline(account, url)
  await withPlugin(CODEX, { accounts: ['alpha', 'beta'], models, settings: { accounts: { alpha, beta: { independentEntry: true } } } }, async world => {
    assertTemporary(await world.ask(model, 'ultra'), 'beta', /socket closed/)
  })
})

const EXHAUSTED: Reply = () => json({ error: { type: 'usage_limit_reached', message: 'limit reached', resets_in_seconds: 200_000 } }, 429)
/** Every window is used up, so the pool knows a reset is the only way back. */
const fullUsage: Reply = (_account, url) => url.includes('/usage')
  ? json({ rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 604_800 } } })
  : json({}, 404)
const explicitFamily: Config = { pool: { families: { [CODEX.live]: ['alpha', 'beta'].map(account => ({ provider: 'codex' as const, account, model: CODEX.live })) } } }

for (const { name, message, usage, original } of [
  { name: 'exhausted', message: EXHAUSTED, usage: ((account, url) => account === 'alpha' ? fullUsage(account, url) : notFound(account, url)) as Reply, original: /limit reached/ },
  { name: 'rejecting before output', message: (() => json({ error: { message: 'overloaded' } }, 503)) as Reply, usage: notFound, original: /overloaded|503/ },
] as const) for (const [pool, config] of [['automatic', {}], ['configured', explicitFamily]] as const) test(`${pool} pool: a listing account that is ${name} leaves the unlisted one open`, async () => {
  await withPlugin(CODEX, { accounts: ['beta', 'alpha'], models: alphaOnly, config }, async world => {
    const { server } = world
    assertServed(await world.ask(CODEX.live), 'the listing account comes first')
    Object.assign(server, { message, other: usage })
    const rejected = await world.ask(CODEX.live)
    assertTemporary(rejected, 'beta', /socket closed/)
    assert.match(rejected.failure!.message, original)
    const attempts = server.asked('message')
    const cooling = await world.ask(CODEX.live)
    assertTemporary(cooling, 'beta', /socket closed/)
    assert.match(cooling.failure!.message, /pool|quota|limit|cool/i)
    assert.equal(server.asked('message'), attempts, 'alpha is cooling down')
    assert.equal(server.asked('message', 'beta'), 0)
    Object.assign(server, { models: () => listing(CODEX.live), message: answer })
    assertServed(await world.ask(CODEX.live), 'beta takes over once its list loads')
    assert.equal(server.asked('message', 'beta'), 1)
  })
})

for (const { name, beta, models = alphaOnly, code } of [
  { name: 'an unknown list in the pool', beta: {}, code: 'TRANSPORT' },
  { name: 'an unknown list outside the pool', beta: { poolEnabled: false }, code: 'QUOTA' },
  { name: 'an unknown list barred from the model', beta: { poolModels: [CODEX.builtin] }, code: 'QUOTA' },
  { name: 'every list known', beta: {}, models: (() => listing(CODEX.live)) as Reply, code: 'QUOTA' },
]) test(`all usable accounts exhausted, ${name}: ${code}`, async () => {
  await withPlugin(CODEX, { accounts: ['alpha', 'beta'], models, other: fullUsage, settings: { accounts: { beta } } }, async world => {
    world.server.message = EXHAUSTED
    await world.ask(CODEX.live)
    const { failure } = await world.ask(CODEX.live)
    assert.equal(failure?.code, code, failure?.message)
    assert.match(failure!.message, /exhausted subscription quota/)
    assert.equal(LIST_FAILED.test(failure!.message), code === 'TRANSPORT')
  })
})

test('the latest failure of any kind is remembered as the reason why no list is known', async () => {
  const cache = new ModelCatalogCache()
  assert.equal(cache.failure(), undefined, 'never asked')
  for (const error of [new Error('offline'), new LlmError('rejected', 'INVALID_CREDENTIAL'), new OAuthEndpointError('forbidden', 403), new Error('offline again')]) {
    await assert.rejects(cache.get(async () => { throw error }))
    assert.equal(cache.failure(), error, error.message)
    // A refusal would stand for a while.
    cache.expire()
  }
  await cache.get(async () => [{ id: 'm', name: 'M' }])
  assert.equal(cache.failure(), undefined, 'loaded')
})

// State transitions out of a saved list, driven by a manual refresh or a login change.
const LOGIN_EVENTS: { name: string; keeps: boolean; models: Reply; other: Reply; logout?: boolean; expired?: boolean }[] = [
  { name: 'logout', keeps: false, models: offline, other: unavailable, logout: true },
  { name: 'token rejected again after a forced refresh', keeps: false, models: () => json({}, 401), other: freshToken },
  { name: 'refresh token revoked', keeps: false, models: offline, other: revokedToken, expired: true },
  { name: 'token refresh answered 503', keeps: true, models: () => json({}, 401), other: unavailable },
  { name: 'token refresh offline', keeps: true, models: () => json({}, 401), other: offline },
]
for (const row of PROVIDERS) for (const { name, keeps: kept, models, other, logout, expired } of LOGIN_EVENTS) {
  // Qwen's list comes from a console login apart from the inference key, which is
  // static: a rejected console says nothing about the key, and nothing revokes it.
  const keeps = kept || (row.provider === 'qwen' && !logout)
  if (row.provider !== 'qwen' || !expired) test(`${row.provider}: ${name} ${keeps ? 'keeps' : 'clears'} the saved list`, async () => {
    await withPlugin(row, { saved: { alpha: [row.live] } }, async world => {
      assertServed(await world.ask(row.live), 'saved')
      Object.assign(world.server, { models, other })
      if (expired) await world.login('alpha', Date.now() - HOUR_MS)
      if (logout) await world.rpc('logout', { account: 'alpha' })
      else await world.rpc('modelDefaults', { force: true })
      if (keeps) {
        assertServed(await world.ask(row.live), 'kept')
        return assert.ok(await world.onDisk(row.live))
      }
      await eventually(async () => !await world.onDisk(row.live), 'the list is still on disk')
      assertFinal(await world.ask(row.live), name)
    })
  })
}

test('a logout during a refresh wins over the list that arrives afterwards', async () => {
  await withPlugin(CODEX, { saved: { alpha: [CODEX.live] } }, async world => {
    const { reply, release } = gated(() => listing(CODEX.live))
    world.server.models = reply
    const refresh = world.rpc('modelDefaults', { force: true })
    try {
      await eventually(() => world.server.asked('models') > 0, 'the refresh did not start')
      await world.rpc('logout', { account: 'alpha' })
    } finally { release() }
    await refresh
    await world.server.idle()
    await eventually(async () => !await world.onDisk(CODEX.live), 'the late list was saved')
    assertFinal(await world.ask(CODEX.live), 'logged out')
  })
})

test('an expired session keeps its list through a refresh that fails for now', async t => {
  await withPlugin(CODEX, { saved: { alpha: [CODEX.live] }, expiresAt: Date.now() - HOUR_MS, other: unavailable }, async world => {
    await world.rpc('modelDefaults', { force: true })
    assert.ok(await world.onDisk(CODEX.live))
    world.server.other = freshToken
    passRefreshHold(t)
    assertServed(await world.ask(CODEX.live), 'the token works again while the models endpoint is still down')
  })
})

const both = { accounts: ['alpha', 'beta'], settings: { accounts: { alpha: { independentEntry: true }, beta: { independentEntry: true } } } }

test('one account\'s failed lookup neither borrows nor harms another account\'s list', async () => {
  await withPlugin(CODEX, { ...both, models: alphaOnly }, async world => {
    assertServed(await world.ask(accountModelId('alpha', CODEX.live)), 'alpha')
    assertTemporary(await world.ask(accountModelId('beta', CODEX.live)), 'beta', /socket closed/)
    assert.equal(world.server.asked('message', 'beta'), 0)
  })
})

/** Transitions of the default account; `left` are the accounts still logged in. */
const DEFAULT_CHANGES: { name: string; left: string[]; change: (world: World) => Promise<unknown> }[] = [
  { name: 'another default is chosen', left: ['alpha', 'beta'], change: world => world.rpc('setDefault', { account: 'beta' }) },
  { name: 'the default changes there and back', left: ['alpha', 'beta'], change: async world => {
    for (const account of ['beta', 'alpha']) await world.rpc('setDefault', { account })
  } },
  { name: 'the default account logs out', left: ['beta'], change: world => world.rpc('logout', { account: 'alpha' }) },
  { name: 'the former default account logs out', left: ['beta'], change: async world => {
    await world.rpc('setDefault', { account: 'beta' })
    await world.rpc('logout', { account: 'alpha' })
  } },
  { name: 'the default login is revoked', left: ['beta'], change: async world => {
    world.server.other = (account, url) => (account === 'alpha' ? revokedToken : notFound)(account, url)
    await world.login('alpha', Date.now() - HOUR_MS)
    await world.rpc('modelDefaults', { force: true })
  } },
  { name: 'the new default login is rejected', left: ['alpha'], change: async world => {
    await world.rpc('setDefault', { account: 'beta' })
    Object.assign(world.server, { models: ((account, url) => account === 'beta' ? json({}, 401) : offline(account, url)) as Reply, other: freshToken })
    await world.rpc('modelDefaults', { force: true })
  } },
]
for (const { name, left, change } of DEFAULT_CHANGES) for (const states of [['running', 'restarted'], ['restarted']]) test(`lists stay with their accounts when ${name}, then ${states.join(' and ')}`, async t => {
  await withPlugin(CODEX, { ...both, saved: { alpha: ['only-alpha'], beta: ['only-beta'] } }, async world => {
    await change(world)
    for (const state of states) await t.test(state, async t => {
      if (state === 'restarted') { await world.stop(); await world.start() }
      for (const [account, foreign] of [['alpha', 'only-beta'], ['beta', 'only-alpha']]) await t.test(`${account} does not serve ${foreign}`, async () => {
        const { text, failure } = await world.ask(accountModelId(account, foreign))
        assert.ok(text === '' && failure !== undefined)
      })
      for (const account of ['alpha', 'beta']) await t.test(`${account}'s own list is ${left.includes(account) ? 'kept' : 'gone'}`, async () => {
        const outcome = await world.ask(accountModelId(account, `only-${account}`))
        if (left.includes(account)) assertServed(outcome, account); else assertFinal(outcome, account)
        await eventually(async () => await world.onDisk(`only-${account}`) === left.includes(account), 'models.json disagrees')
      })
    })
  })
})

/** The catalogs of alpha (default) and beta over in-memory stores; reads of the `held` store wait for `release`. */
class CatalogBench {
  /** Stored list by store: the provider entry, or an account's own key. */
  readonly saved = new Map<string, CatalogSnapshot>()
  defaultAccount = 'alpha'
  reading = false
  /** Writes land in the order they were issued, and not before this. */
  written = Promise.resolve()
  private readonly barrier = barrier()
  readonly release = this.barrier.release
  readonly catalogs = new AccountCatalogs({
    tokens: { defaultAccount: async () => this.defaultAccount }, catalogStore: this.store('provider'), accountCatalogStore: account => this.store(account),
  })

  constructor(private readonly held?: string, entryAccount: { account?: string } = { account: 'alpha' }) {
    this.saved.set('provider', { at: Date.now(), models: [{ id: 'only-alpha', name: 'Alpha' }], ...entryAccount })
    this.saved.set('beta', { at: Date.now(), models: [{ id: 'only-beta', name: 'Beta' }] })
  }

  private store(key: string): CatalogPersistence {
    const write = (change: () => void) => this.written = this.written.then(change)
    return {
      load: async () => {
        const list = this.saved.get(key)
        if (key === this.held) { this.reading = true; await this.barrier.gate }
        return list
      },
      save: snapshot => write(() => { this.saved.set(key, snapshot) }),
      clear: () => write(() => { this.saved.delete(key) }),
    }
  }

  readonly listOf = async (account: string) => (await (await this.catalogs.for(account)).restoreLastKnown())?.[0].id

  async refresh(account: string, id: string): Promise<void> {
    const catalog = await this.catalogs.for(account)
    catalog.expire()
    await catalog.get(async () => [{ id, name: id }])
    await pause(0)
  }

  stored(): Record<string, string> {
    return Object.fromEntries([...this.saved].map(([key, { models }]) => [key, models[0].id]))
  }

  async state(): Promise<{ alpha: string | undefined; beta: string | undefined; stored: string[] }> {
    return { alpha: await this.listOf('alpha'), beta: await this.listOf('beta'), stored: Object.values(this.stored()).sort() }
  }
}

/** What is left of both lists after a login change. */
const LOGIN_CHANGES = [
  { cleared: 'alpha', left: { alpha: undefined, beta: 'only-beta', stored: ['only-beta'] } },
  { cleared: 'beta', left: { alpha: 'only-alpha', beta: undefined, stored: ['only-alpha'] } },
]
for (const { cleared, left } of LOGIN_CHANGES) {
  test(`a login change of ${cleared} before any list was read drops its list only`, async () => {
    const bench = new CatalogBench()
    bench.catalogs.clear(cleared)
    await pause(0)
    assert.deepEqual(Object.values(bench.stored()), left.stored, 'gone from the store without another request')
    assert.deepEqual(await bench.state(), left)
  })
  test(`a login change of ${cleared} while the default changes drops its list only`, async () => {
    const bench = new CatalogBench('beta')
    assert.equal(await bench.listOf('alpha'), 'only-alpha')
    bench.defaultAccount = 'beta'
    const asked = bench.listOf('beta')
    await eventually(() => bench.reading, 'the store of beta was not read')
    bench.catalogs.clear(cleared)
    bench.release()
    await asked
    assert.deepEqual(await bench.state(), left)
  })
}

for (const { cleared, defaultAccount, beta } of [
  { cleared: 'beta', defaultAccount: 'alpha', beta: undefined },
  { cleared: 'alpha', defaultAccount: 'beta', beta: 'only-beta' },
]) test(`a login change of ${cleared} before any list was read drops an entry that names no account`, async () => {
  // Whose it is cannot be told: after a logout the default has changed already.
  const bench = new CatalogBench(undefined, {})
  bench.defaultAccount = defaultAccount
  bench.catalogs.clear(cleared)
  assert.deepEqual(await bench.state(), { alpha: undefined, beta, stored: beta === undefined ? [] : [beta] })
})

test('concurrent requests get their own account\'s list while the default changes', async () => {
  const bench = new CatalogBench('beta')
  assert.equal(await bench.listOf('alpha'), 'only-alpha')
  bench.defaultAccount = 'beta'
  const asked = ['alpha', 'beta', 'alpha', 'beta'].map(bench.listOf)
  await eventually(() => bench.reading, 'the store of beta was not read')
  bench.release()
  assert.deepEqual(await Promise.all(asked), ['only-alpha', 'only-beta', 'only-alpha', 'only-beta'])
  assert.deepEqual(await bench.state(), { alpha: 'only-alpha', beta: 'only-beta', stored: ['only-alpha', 'only-beta'] })
})

test('a list cleared while the provider entry is read does not return with the next default', async () => {
  const bench = new CatalogBench('provider')
  const asked = bench.listOf('alpha')
  await eventually(() => bench.reading, 'the provider entry was not read')
  bench.catalogs.clear('alpha')
  bench.release()
  await asked
  bench.defaultAccount = 'beta'
  await bench.refresh('beta', 'new-beta')
  assert.deepEqual(await bench.state(), { alpha: undefined, beta: 'new-beta', stored: ['new-beta'] })
})

for (const { name, change, alpha } of [
  { name: 'is found', change: () => {}, alpha: 'only-alpha' },
  { name: 'is dropped with its login', change: ({ catalogs }: CatalogBench) => { catalogs.clear('alpha') }, alpha: undefined },
]) test(`the former default's list ${name} while it moves to its own key`, async () => {
  // Nothing has read alpha's list since the restart, so only the store and the move know it.
  const bench = new CatalogBench()
  const { gate, release } = barrier()
  Object.assign(bench, { defaultAccount: 'beta', written: gate })
  await bench.refresh('beta', 'new-beta')
  change(bench)
  assert.equal(await bench.listOf('alpha'), alpha, 'before the writes land')
  release()
  await pause(0)
  assert.deepEqual(await bench.state(), { alpha, beta: 'new-beta', stored: ['new-beta', ...alpha === undefined ? [] : [alpha]] })
})

test('each list has one stored copy, whichever account is the default when it is saved', async () => {
  const bench = new CatalogBench()
  await bench.state()
  for (const [defaultAccount, account, id, stored] of [
    ['beta', 'alpha', 'alpha-2', { alpha: 'alpha-2', beta: 'only-beta' }],
    ['beta', 'beta', 'beta-2', { alpha: 'alpha-2', provider: 'beta-2' }],
    ['alpha', 'beta', 'beta-3', { alpha: 'alpha-2', beta: 'beta-3' }],
    ['alpha', 'alpha', 'alpha-3', { provider: 'alpha-3', beta: 'beta-3' }],
    ['beta', 'beta', 'beta-4', { alpha: 'alpha-3', provider: 'beta-4' }],
  ] as const) {
    bench.defaultAccount = defaultAccount
    await bench.refresh(account, id)
    assert.deepEqual(bench.stored(), stored, id)
  }
})

test('the provider entry of models.json names its account and makes room for a new default', async () => {
  await withPlugin(CODEX, { ...both, saved: { alpha: ['only-alpha'] }, unnamed: true }, async world => {
    const entry = async () => (await catalogStore('codex').load())?.account
    const own = async (account: string) => (await accountCatalogStore('codex', account).load())?.models.map(model => model.id)
    const restart = async () => { await world.stop(); await world.start() }
    await eventually(async () => await entry() === 'alpha', 'the old entry was not named')
    await world.rpc('setDefault', { account: 'beta' })
    await restart()
    assertServed(await world.ask(accountModelId('alpha', 'only-alpha')), 'alpha')
    assertTemporary(await world.ask(accountModelId('beta', 'only-alpha')), 'beta')
    world.server.models = (account, url) => account === 'beta' ? listing('only-beta') : offline(account, url)
    await world.rpc('modelDefaults', { force: true })
    await eventually(async () => await entry() === 'beta', 'the new default does not own the entry')
    assert.deepEqual(await own('alpha'), ['only-alpha'], 'the former default is stored under its key')
    assert.equal(await own('beta'), undefined, 'one copy only')
    await restart()
    for (const account of ['alpha', 'beta']) assertServed(await world.ask(accountModelId(account, `only-${account}`)), account)
  })
})

test('a request that already produced output fails as itself and is not sent again', async () => {
  await withPlugin(CODEX, { accounts: ['alpha', 'beta'], models: alphaOnly }, async world => {
    world.server.message = () => new Response(frames([...RESPONSES_TEXT, { type: 'response.failed', response: { error: { code: 'server_error', message: 'broke midway' } } }]))
    const { text, failure } = await world.ask(CODEX.live)
    assert.equal(text, 'ok')
    assert.match(failure!.message, /broke midway/)
    assert.doesNotMatch(failure!.message, LIST_FAILED)
    assert.equal(world.server.asked('message'), 1)
  })
})
