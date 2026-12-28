/**
 * PR 2 contract: `registerProviders` (default true) gates adapter ownership, while
 * account management and settings stay reachable through `configuredProviders`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PoolAdapter } from '../src/providers/pool.js'
import { PoolHealthRegistry } from '../src/providers/pool-health.js'
import { CodexAdapter } from '../src/providers/codex.js'
import { ClaudeAdapter } from '../src/providers/claude.js'
import { GrokAdapter } from '../src/providers/grok.js'
import { saveAccountSession } from '../src/auth/store.js'
import type { ProviderId } from '../src/auth/store.js'
import type { Config } from '../src/index.js'
import * as plugin from '../src/index.js'
import {
  applyAccountPatch,
  buildDeltaSettingsPayload,
  mergeAccountChanges,
} from '../src/client/account-preferences.js'
import { createFakeConnection } from './fake-connection.js'

const ONE_HOUR = 3_600_000
const FIVE_MINUTES = 300_000
const ACCOUNT_SESSION = { accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + ONE_HOUR, accountId: 'account' }

function settle(ms = 60): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'optional-registration-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

const settingsFile = (home: string): string => join(home, 'plugins', 'subscriptions', 'provider-settings.json')
const defaultsFile = (home: string): string => join(home, 'plugins', 'subscriptions', 'model-defaults.json')
const speedsFile = (home: string): string => join(home, 'plugins', 'subscriptions', 'model-speeds.json')

async function writeSettingsSeed(home: string): Promise<void> {
  const path = settingsFile(home)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({
    providers: {
      codex: {
        displayName: 'Stored Codex',
        visibleModels: ['m1'],
        modelDisplayNames: { m1: 'Stored One' },
        contextWindows: { m1: 4000 },
        subagentSpeeds: { m1: 'fast' },
        accounts: {
          'account-key': { alias: 'Stored Alias', poolEnabled: true, poolModels: ['pm1'] },
        },
      },
      claude: { promptCacheTtl: '5m' },
    },
    toolHistory: [],
  }))
}

async function readStoredSettings(home: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(settingsFile(home), 'utf8')) as Record<string, any>
}

function fakeTools(): { registered: string[]; service: { register: (definition: { name: string }) => () => void } } {
  const registered: string[] = []
  return {
    registered,
    service: {
      register: (definition: { name: string }) => {
        registered.push(definition.name)
        return () => undefined
      },
    },
  }
}

function fakeLlm(): {
  llm: {
    registerAdapter: (routes: string[], adapter: unknown) => (() => void) & { replace: (routes: string[]) => void }
    listProviders: () => Promise<{ id: string; name: string }[]>
    listModels: () => Promise<never[]>
    resolveModelInfo: (provider: string, id: string) => Promise<{ provider: string; id: string; name: string }>
  }
  calls: { registerAdapter: string[][]; listProviders: number; listModels: number; resolveModelInfo: number }
} {
  const calls = { registerAdapter: [] as string[][], listProviders: 0, listModels: 0, resolveModelInfo: 0 }
  return {
    llm: {
      registerAdapter: (routes: string[], _adapter: unknown) => {
        calls.registerAdapter.push([...routes])
        return Object.assign(() => undefined, { replace: (_routes: string[]) => undefined })
      },
      listProviders: async () => {
        calls.listProviders += 1
        return [{ id: 'codex', name: 'ChatGPT (Codex)' }, { id: 'grok', name: 'Grok (Subscription)' }]
      },
      listModels: async () => {
        calls.listModels += 1
        return []
      },
      resolveModelInfo: async (provider: string, id: string) => {
        calls.resolveModelInfo += 1
        return { provider, id, name: id }
      },
    },
    calls,
  }
}

function spyTimers(): {
  timeouts: { delay: number; handle: ReturnType<typeof setTimeout> }[]
  intervals: { delay: number; handle: ReturnType<typeof setTimeout> }[]
  restore: () => void
} {
  const realSetTimeout = globalThis.setTimeout as unknown as (
    callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]
  ) => ReturnType<typeof setTimeout>
  const realSetInterval = globalThis.setInterval as unknown as (
    callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]
  ) => ReturnType<typeof setTimeout>
  const timeouts: { delay: number; handle: ReturnType<typeof setTimeout> }[] = []
  const intervals: { delay: number; handle: ReturnType<typeof setTimeout> }[] = []
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(callback, delay, ...args)
    timeouts.push({ delay: delay ?? 0, handle })
    return handle
  }) as unknown as typeof setTimeout
  globalThis.setInterval = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = realSetInterval(callback, delay, ...args)
    intervals.push({ delay: delay ?? 0, handle })
    return handle
  }) as unknown as typeof setInterval
  return {
    timeouts,
    intervals,
    restore: () => {
      globalThis.setTimeout = realSetTimeout as unknown as typeof setTimeout
      globalThis.setInterval = realSetInterval as unknown as typeof setInterval
      for (const entry of timeouts) clearTimeout(entry.handle)
      for (const entry of intervals) clearInterval(entry.handle)
    },
  }
}

function spyEvents(): { names: string[]; restore: () => void } {
  const proto = Context.prototype as unknown as { on: (name: string, ...rest: unknown[]) => unknown }
  const original = proto.on
  const names: string[] = []
  proto.on = function (this: unknown, name: string, ...rest: unknown[]): unknown {
    names.push(name)
    return original.call(this, name, ...rest)
  }
  return { names, restore: () => { proto.on = original } }
}

function spyPool(): { count: () => number; restore: () => void } {
  const proto = PoolAdapter.prototype
  const original = proto.invalidate
  let calls = 0
  proto.invalidate = function (this: PoolAdapter): void {
    calls += 1
    return original.call(this)
  }
  return { count: () => calls, restore: () => { proto.invalidate = original } }
}

function spyPoolHealth(): { setEnabledCalls: () => number; clearCalls: () => number; restore: () => void } {
  const proto = PoolHealthRegistry.prototype
  const originalSetEnabled = proto.setEnabled
  const originalClear = proto.clear
  let setEnabledCalls = 0
  let clearCalls = 0
  proto.setEnabled = function (this: PoolHealthRegistry, enabled: boolean): void {
    setEnabledCalls += 1
    return originalSetEnabled.call(this, enabled)
  }
  proto.clear = function (this: PoolHealthRegistry, provider: ProviderId, account?: string): void {
    clearCalls += 1
    return originalClear.call(this, provider, account)
  }
  return {
    setEnabledCalls: () => setEnabledCalls,
    clearCalls: () => clearCalls,
    restore: () => {
      proto.setEnabled = originalSetEnabled
      proto.clear = originalClear
    },
  }
}

interface Harness {
  ctx: Context
  connection: ReturnType<typeof createFakeConnection>
  tools: { registered: string[]; service: { register: (definition: { name: string }) => () => void } }
  call: (endpoint: string, payload: unknown) => ReturnType<ReturnType<typeof createFakeConnection>['handler']>
}

function prepare(config: Config, withLlmRuntime = false): { harness: Harness; runtime: ReturnType<Context['plugin']>; started: Promise<void> } {
  const ctx = new Context()
  if (withLlmRuntime) new LlmRuntime(ctx)
  else ctx.provide('llm', fakeLlm().llm)
  const tools = fakeTools()
  ctx.provide('tools', tools.service)
  const connection = createFakeConnection()
  ctx.provide('connection', connection.connection)
  const runtime = ctx.plugin(plugin, config)
  const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
  const started = (async () => {
    await settle(80)
    if (!connection.registered()) await runtime
  })()
  return { harness: { ctx, connection, tools, call }, runtime, started }
}

test('registerProviders defaults to true and explicit true keeps adapter registration', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  const originalResolve = CodexAdapter.prototype.resolveOwnModel
  CodexAdapter.prototype.resolveOwnModel = async (provider, model) => {
    return { provider, id: model, name: model, reasoning: { efforts: [] } }
  }
  try {
    for (const registerProviders of [undefined, true] as const) {
      await withHome(async () => {
        const config: Config = {
          providers: ['codex'],
          pool: { enabled: false },
        }
        if (registerProviders !== undefined) config.registerProviders = registerProviders
        const { harness, runtime, started } = prepare(config, true)
        try {
          await started
          assert.equal(harness.connection.registered(), true)
          assert.deepEqual(harness.tools.registered, ['image_generate'], 'tools are registered when routes are owned')
          const settings = await harness.call('providerSettings', { provider: 'codex', force: true })
          assert.equal(settings.ok, true)
          const value = settings.value as { catalogAvailable: boolean; models: { id: string }[] }
          assert.equal(value.catalogAvailable, true)
          assert.ok(Array.isArray(value.models))
          const defaults = await harness.call('modelDefaults', { force: true })
          assert.equal(defaults.ok, true)
          const routes = harness.ctx.llm.listProviders().map(provider => provider.id)
          assert.deepEqual(routes, ['codex'])
        } finally {
          await runtime.dispose()
        }
      })
    }
  } finally {
    globalThis.fetch = originalFetch
    CodexAdapter.prototype.resolveOwnModel = originalResolve
  }
})

test('registerProviders: false is atomic off: no adapters, timers, tools, listeners, web search or pool', async () => {
  const timers = spyTimers()
  const events = spyEvents()
  const pool = spyPool()
  const health = spyPoolHealth()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  try {
    await withHome(async () => {
      await saveAccountSession('codex', 'account', ACCOUNT_SESSION)
      const tools = fakeTools()
      const webProviders: unknown[] = []
      const ctx = new Context()
      const fake = fakeLlm()
      ctx.provide('llm', fake.llm)
      ctx.provide('tools', tools.service)
      ctx.provide('web', {
        registerSearchProvider: (provider: unknown) => {
          webProviders.push(provider)
          return () => undefined
        },
      })
      const connection = createFakeConnection()
      ctx.provide('connection', connection.connection)
      const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
      const runtime = ctx.plugin(plugin, {
        providers: ['codex', 'claude', 'grok', 'copilot', 'google-ai-ultra', 'kimi', 'glm', 'qwen'],
        registerProviders: false,
        pool: { enabled: true },
      } as Config)
      try {
        await settle(120)
        assert.equal(connection.registered(), true)
        assert.equal(fake.calls.registerAdapter.length, 0, 'no adapter is constructed or registered')
        assert.deepEqual(tools.registered, [])
        assert.deepEqual(webProviders, [])
        assert.equal(events.names.filter(name => name === 'agent/created').length, 0)
        assert.equal(timers.timeouts.filter(entry => entry.delay === ONE_HOUR).length, 0)
        assert.equal(timers.intervals.filter(entry => entry.delay === FIVE_MINUTES).length, 0)
        assert.equal(await exists(defaultsFile(process.env.DSH_HOME!)), false)
        const toggle = await call('setPoolCooldown', { enabled: false })
        assert.equal(toggle.ok, true)
        const logout = await call('logout', { provider: 'codex', account: 'account', revoke: false })
        assert.equal(logout.ok, true)
        assert.equal(health.setEnabledCalls(), 0)
        assert.equal(health.clearCalls(), 0)
        assert.equal(pool.count(), 0)
        assert.equal(fake.calls.listProviders, 0)
        assert.equal(fake.calls.listModels, 0)
        assert.equal(fake.calls.resolveModelInfo, 0)
      } finally {
        await runtime.dispose()
      }
    })
  } finally {
    globalThis.fetch = originalFetch
    timers.restore()
    events.restore()
    pool.restore()
    health.restore()
  }
})

class ExternalCodexAdapter extends LlmAdapter {
  readonly calls: string[] = []

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: 'External Codex' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    this.calls.push(`listModels:${provider}`)
    return [{ provider, id: 'external-model', name: 'External Model' }]
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.calls.push(`resolveModel:${provider}:${model}`)
    return { provider, id: model, name: model }
  }

  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* []
  }
}

test('a pre-existing same-name external route receives zero calls and zero replacements', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  try {
    await withHome(async () => {
      const ctx = new Context()
      const llm = new LlmRuntime(ctx)
      const external = new ExternalCodexAdapter()
      const registerCalls: string[][] = []
      const originalRegister = llm.registerAdapter.bind(llm)
      llm.registerAdapter = (routes: string[], adapter: ExternalCodexAdapter) => {
        registerCalls.push([...routes])
        return originalRegister(routes, adapter)
      }
      llm.registerAdapter(['codex'], external)
      registerCalls.length = 0
      const connection = createFakeConnection()
      ctx.provide('connection', connection.connection)
      const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
      const runtime = ctx.plugin(plugin, { providers: ['codex'], registerProviders: false, pool: { enabled: true } } as Config)
      try {
        await settle(120)
        assert.equal(connection.registered(), true)
        assert.equal(registerCalls.length, 0, 'the plugin replaces no external route')
        assert.deepEqual(external.calls, [])
        assert.deepEqual(llm.listProviders(), [{ id: 'codex', name: 'External Codex' }])
        const defaults = await call('modelDefaults', { force: true })
        assert.equal(defaults.ok, true)
        assert.deepEqual(defaults.value, [])
        const settings = await call('providerSettings', { provider: 'codex', force: true })
        assert.equal(settings.ok, true)
        assert.equal((settings.value as { catalogAvailable: boolean }).catalogAvailable, false)
        assert.deepEqual((settings.value as { models: unknown[] }).models, [])
        assert.deepEqual(external.calls, [], 'no adapter method is reached through the plugin')
        assert.deepEqual((await llm.listModels('codex')).map(model => model.id), ['external-model'])
        assert.deepEqual(external.calls, ['listModels:codex'])
      } finally {
        await runtime.dispose()
      }
      assert.deepEqual(llm.listProviders(), [{ id: 'codex', name: 'External Codex' }])
      assert.deepEqual((await llm.listModels('codex')).map(model => model.id), ['external-model'])
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('the tools callback only runs when routes are owned, and enabled hosts still wire everything', async () => {
  const timers = spyTimers()
  const events = spyEvents()
  const pool = spyPool()
  const health = spyPoolHealth()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  const originalCodexOwn = CodexAdapter.prototype.listOwnModels
  const originalClaudeOwn = ClaudeAdapter.prototype.listOwnModels
  const originalGrokOwn = GrokAdapter.prototype.listOwnModels
  CodexAdapter.prototype.listOwnModels = async () => []
  ClaudeAdapter.prototype.listOwnModels = async () => []
  GrokAdapter.prototype.listOwnModels = async () => []
  try {
    await withHome(async () => {
      await saveAccountSession('codex', 'account', ACCOUNT_SESSION)
      const ctx = new Context()
      const fake = fakeLlm()
      ctx.provide('llm', fake.llm)
      const tools = fakeTools()
      ctx.provide('tools', tools.service)
      const webProviders: unknown[] = []
      ctx.provide('web', {
        registerSearchProvider: (provider: unknown) => {
          webProviders.push(provider)
          return () => undefined
        },
      })
      const connection = createFakeConnection()
      ctx.provide('connection', connection.connection)
      const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
      const runtime = ctx.plugin(plugin, { providers: ['codex', 'grok', 'claude', 'kimi', 'glm', 'qwen'] } as Config)
      try {
        await settle(120)
        assert.equal(connection.registered(), true)
        assert.equal(fake.calls.registerAdapter.length, 6)
        assert.deepEqual([...tools.registered].sort(), ['image_generate', 'video_generate', 'x_search'])
        assert.equal(webProviders.length, 1)
        assert.equal(events.names.filter(name => name === 'agent/created').length, 1)
        assert.ok(timers.intervals.some(entry => entry.delay === FIVE_MINUTES), 'Claude 5m sync timer starts')
        const deadline = Date.now() + 3_000
        while (!timers.timeouts.some(entry => entry.delay === ONE_HOUR) && Date.now() < deadline) await settle(20)
        assert.ok(timers.timeouts.some(entry => entry.delay === ONE_HOUR), '1h catalog refresh starts when adapters exist')
        const enabledBefore = health.setEnabledCalls()
        const toggle = await call('setPoolCooldown', { enabled: true })
        assert.equal(toggle.ok, true)
        assert.ok(health.setEnabledCalls() > enabledBefore)
        const logout = await call('logout', { provider: 'codex', account: 'account', revoke: false })
        assert.equal(logout.ok, true)
        assert.ok(pool.count() >= 1, 'pool adapter exists and invalidates on auth changes')
        assert.ok(health.clearCalls() >= 1, 'pool health exists and clears on auth changes')
      } finally {
        await runtime.dispose()
      }
    })
  } finally {
    globalThis.fetch = originalFetch
    timers.restore()
    events.restore()
    pool.restore()
    health.restore()
    CodexAdapter.prototype.listOwnModels = originalCodexOwn
    ClaudeAdapter.prototype.listOwnModels = originalClaudeOwn
    GrokAdapter.prototype.listOwnModels = originalGrokOwn
  }
})

test('no-route settings return stored values with catalogAvailable false and allow only allowed deltas', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  try {
    await withHome(async home => {
      await writeSettingsSeed(home)
      const seededToolHistory = (await readStoredSettings(home)).toolHistory as unknown[]
      await saveAccountSession('codex', 'account-key', ACCOUNT_SESSION)
      const ctx = new Context()
      const fake = fakeLlm()
      ctx.provide('llm', fake.llm)
      const connection = createFakeConnection()
      ctx.provide('connection', connection.connection)
      const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
      const runtime = ctx.plugin(plugin, { providers: ['codex', 'claude', 'google-ai-ultra'], registerProviders: false, pool: { enabled: false } } as Config)
      try {
        await settle(80)
        const read = await call('providerSettings', { provider: 'codex', force: true })
        assert.equal(read.ok, true)
        const value = read.value as {
          catalogAvailable: boolean
          settings: Record<string, any>
          models: unknown[]
          accounts: { key: string; models: unknown[]; unavailable?: boolean }[]
        }
        assert.equal(value.catalogAvailable, false)
        assert.deepEqual(value.models, [])
        assert.equal(value.settings.displayName, 'Stored Codex')
        assert.deepEqual(value.settings.visibleModels, ['m1'])
        assert.deepEqual({ ...value.settings.modelDisplayNames }, { m1: 'Stored One' })
        assert.deepEqual({ ...value.settings.contextWindows }, { m1: 4000 })
        assert.deepEqual({ ...value.settings.subagentSpeeds }, { m1: 'fast' })
        assert.deepEqual({ ...value.settings.accounts['account-key'] }, { alias: 'Stored Alias', poolEnabled: true, poolModels: ['pm1'] })
        assert.equal(value.accounts.length, 1)
        assert.equal(value.accounts[0].key, 'account-key')
        assert.equal(value.accounts[0].unavailable, true)
        assert.deepEqual(value.accounts[0].models, [])
        const afterRead = await readStoredSettings(home)
        assert.equal(JSON.stringify(afterRead).includes('catalogAvailable'), false, 'catalogAvailable is never persisted')
        assert.deepEqual(afterRead.toolHistory, seededToolHistory)

        // Allowed no-route deltas: identity, account fields and allowed scalar/object settings.
        const rename = await call('setProviderSettings', { provider: 'codex', settings: { displayName: 'Renamed Codex' } })
        assert.equal(rename.ok, true)
        const accounts = await call('setProviderSettings', {
          provider: 'codex',
          settings: { accounts: { 'account-key': { alias: 'New Alias', poolEnabled: false, independentEntry: true } } },
        })
        assert.equal(accounts.ok, true)
        const limits = await call('setProviderSettings', { provider: 'codex', settings: { contextWindow: 128000, defaultMaxTokens: 16000 } })
        assert.equal(limits.ok, true)
        const tools = await call('setProviderSettings', { provider: 'codex', settings: { tools: { web_search: false } } })
        assert.equal(tools.ok, true)
        const claudeTtl = await call('setProviderSettings', { provider: 'claude', settings: { promptCacheTtl: '1h' } })
        assert.equal(claudeTtl.ok, true)
        const oauth = await call('setGoogleOAuth', { provider: 'google-ai-ultra', clientId: 'desktop-client', clientSecret: 'write-only-secret' })
        assert.equal(oauth.ok, true)
        const googleView = await call('providerSettings', { provider: 'google-ai-ultra' })
        assert.equal(googleView.ok, true)
        const googleValue = googleView.value as { catalogAvailable: boolean; oauthClientId?: string; oauthClientSecretSet?: boolean }
        assert.equal(googleValue.catalogAvailable, false)
        assert.equal(googleValue.oauthClientId, 'desktop-client')
        assert.equal(googleValue.oauthClientSecretSet, true)

        const stored = await readStoredSettings(home)
        const codex = stored.providers.codex as Record<string, any>
        assert.equal(codex.displayName, 'Renamed Codex')
        assert.deepEqual(codex.visibleModels, ['m1'], 'stored model config survives allowed deltas')
        assert.deepEqual(codex.modelDisplayNames, { m1: 'Stored One' })
        assert.deepEqual(codex.contextWindows, { m1: 4000 })
        assert.deepEqual(codex.subagentSpeeds, { m1: 'fast' })
        assert.deepEqual(codex.accounts['account-key'], {
          alias: 'New Alias', poolEnabled: false, independentEntry: true, poolModels: ['pm1'],
        })
        assert.equal(codex.contextWindow, 128000)
        assert.equal(codex.defaultMaxTokens, 16000)
        assert.deepEqual(codex.tools, { web_search: false })
        assert.equal((stored.providers.claude as Record<string, any>).promptCacheTtl, '1h')
        assert.equal(JSON.stringify(stored).includes('catalogAvailable'), false)
        assert.equal(fake.calls.registerAdapter.length, 0)
        assert.equal(fake.calls.listProviders, 0)
      } finally {
        await runtime.dispose()
      }
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('concurrent no-route writes deep-merge per field inside the write queue', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  try {
    await withHome(async home => {
      await writeSettingsSeed(home)
      const ctx = new Context()
      ctx.provide('llm', fakeLlm().llm)
      const connection = createFakeConnection()
      ctx.provide('connection', connection.connection)
      const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
      const runtime = ctx.plugin(plugin, { providers: ['codex'], registerProviders: false, pool: { enabled: false } } as Config)
      try {
        await settle(80)
        const [alias, poolEnabled, displayName, siblingAccount] = await Promise.all([
          call('setProviderSettings', { provider: 'codex', settings: { accounts: { 'account-key': { alias: 'Concurrent Alias' } } } }),
          call('setProviderSettings', { provider: 'codex', settings: { accounts: { 'account-key': { poolEnabled: false } } } }),
          call('setProviderSettings', { provider: 'codex', settings: { displayName: 'Concurrent Codex' } }),
          call('setProviderSettings', { provider: 'codex', settings: { accounts: { second: { alias: 'Second' } } } }),
        ])
        for (const result of [alias, poolEnabled, displayName, siblingAccount]) assert.equal(result.ok, true)
        const stored = await readStoredSettings(home)
        const codex = stored.providers.codex as Record<string, any>
        assert.equal(codex.displayName, 'Concurrent Codex')
        assert.deepEqual({ ...codex.accounts['account-key'] }, {
          alias: 'Concurrent Alias', poolEnabled: false, poolModels: ['pm1'],
        })
        assert.deepEqual({ ...codex.accounts.second }, { alias: 'Second' })
        assert.deepEqual(codex.visibleModels, ['m1'])
      } finally {
        await runtime.dispose()
      }
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('restricted no-route fields are rejected before normalization and never partially apply', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  try {
    await withHome(async home => {
      await writeSettingsSeed(home)
      const ctx = new Context()
      ctx.provide('llm', fakeLlm().llm)
      const connection = createFakeConnection()
      ctx.provide('connection', connection.connection)
      const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
      const runtime = ctx.plugin(plugin, { providers: ['codex'], registerProviders: false, pool: { enabled: false } } as Config)
      try {
        await settle(80)
        const before = await readFile(settingsFile(home), 'utf8')
        const rejectedPayloads: Record<string, unknown>[] = [
          { visibleModels: [] },
          { modelDisplayNames: {} },
          { contextWindows: {} },
          { subagentSpeeds: {} },
          { accounts: { 'account-key': { poolModels: [] } } },
          { accounts: { 'account-key': { poolModels: {} } } },
          { displayName: 'Should Not Apply', visibleModels: [] },
          { displayName: 'Should Not Apply Either', accounts: { 'account-key': { poolModels: [], alias: 'Nope' } } },
        ]
        for (const settings of rejectedPayloads) {
          const result = await call('setProviderSettings', { provider: 'codex', settings })
          assert.equal(result.ok, false)
          const message = (result.error as { message: string }).message
          assert.match(message, /ROUTE_NOT_OWNED/)
          assert.equal(await readFile(settingsFile(home), 'utf8'), before, 'the stored document is untouched')
        }
      } finally {
        await runtime.dispose()
      }
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('client delta helpers never write back restricted model fields', () => {
  const latest = {
    displayName: 'Latest',
    visibleModels: ['m1'],
    modelDisplayNames: { m1: 'Model One' },
    accounts: { a: { alias: 'Old Alias', poolModels: ['m1'] } },
  }
  const merged = mergeAccountChanges(latest, { a: { poolEnabled: false, independentEntry: true } })
  assert.deepEqual({ ...merged.accounts!.a }, {
    alias: 'Old Alias', poolModels: ['m1'], poolEnabled: false, independentEntry: true,
  })
  assert.deepEqual(merged.visibleModels, ['m1'])
  assert.deepEqual({ ...merged.modelDisplayNames }, { m1: 'Model One' })

  assert.deepEqual({ ...applyAccountPatch(latest.accounts.a, { alias: ' New ', poolEnabled: false }) }, {
    alias: ' New ', poolModels: ['m1'], poolEnabled: false,
  })
  assert.equal(applyAccountPatch(latest.accounts.a, { alias: '' }).alias, undefined)
  assert.equal(applyAccountPatch(latest.accounts.a, { alias: undefined }).alias, undefined)

  const base = {
    nameDirty: false,
    displayName: '',
    cacheTtlDirty: false,
    cacheTtl: '' as const,
    contextDirty: false,
    contextWindow: undefined,
    reserveDirty: false,
    defaultMaxTokens: undefined,
  }
  const delta = buildDeltaSettingsPayload({
    ...base,
    changes: { a: { poolEnabled: false, alias: ' New Alias ', independentEntry: true } },
  })
  assert.deepEqual(delta, { accounts: { a: { alias: 'New Alias', poolEnabled: false, independentEntry: true } } })
  for (const restricted of ['visibleModels', 'modelDisplayNames', 'contextWindows', 'subagentSpeeds']) {
    assert.equal(Object.hasOwn(delta, restricted), false)
  }
  assert.equal(JSON.stringify(delta).includes('poolModels'), false)

  const clearedAlias = buildDeltaSettingsPayload({ ...base, changes: { a: { alias: '' } } })
  assert.deepEqual(clearedAlias, { accounts: { a: { alias: '' } } })

  const dirty = buildDeltaSettingsPayload({
    nameDirty: true,
    displayName: ' Renamed ',
    cacheTtlDirty: true,
    cacheTtl: '',
    contextDirty: true,
    contextWindow: 9000,
    reserveDirty: true,
    defaultMaxTokens: undefined,
    changes: {},
  })
  assert.deepEqual(dirty, { displayName: 'Renamed', promptCacheTtl: null, contextWindow: 9000, defaultMaxTokens: null })
  assert.equal(Object.hasOwn(dirty, 'visibleModels'), false)
})

test('providers: [] starts no background timers regardless of registerProviders', async () => {
  const timers = spyTimers()
  const events = spyEvents()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  try {
    for (const registerProviders of [undefined, true, false] as const) {
      await withHome(async () => {
        const ctx = new Context()
        const fake = fakeLlm()
        ctx.provide('llm', fake.llm)
        const tools = fakeTools()
        ctx.provide('tools', tools.service)
        const webProviders: unknown[] = []
        ctx.provide('web', {
          registerSearchProvider: (provider: unknown) => {
            webProviders.push(provider)
            return () => undefined
          },
        })
        const connection = createFakeConnection()
        ctx.provide('connection', connection.connection)
        const config: Config = { providers: [] }
        if (registerProviders !== undefined) config.registerProviders = registerProviders
        const runtime = ctx.plugin(plugin, config)
        try {
          await settle(120)
          assert.equal(connection.registered(), true)
          assert.equal(fake.calls.registerAdapter.length, 0)
          assert.equal(fake.calls.listProviders, 0)
          assert.deepEqual(tools.registered, [])
          assert.deepEqual(webProviders, [])
          assert.equal(events.names.filter(name => name === 'agent/created').length, 0)
          assert.equal(timers.timeouts.filter(entry => entry.delay === ONE_HOUR).length, 0)
          assert.equal(timers.intervals.filter(entry => entry.delay === FIVE_MINUTES).length, 0)
        } finally {
          await runtime.dispose()
        }
      })
    }
  } finally {
    globalThis.fetch = originalFetch
    timers.restore()
    events.restore()
  }
})

test('no-route modelDefaults and speed stay empty and write nothing', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('offline test') }) as typeof fetch
  try {
    await withHome(async home => {
      const ctx = new Context()
      const fake = fakeLlm()
      ctx.provide('llm', fake.llm)
      const connection = createFakeConnection()
      ctx.provide('connection', connection.connection)
      const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
      const runtime = ctx.plugin(plugin, { providers: ['codex', 'claude'], registerProviders: false, pool: { enabled: false } } as Config)
      try {
        await settle(80)
        const catalog = await call('modelDefaults', { force: true })
        assert.equal(catalog.ok, true)
        assert.deepEqual(catalog.value, [])
        assert.equal(fake.calls.listProviders, 0, 'catalog returns before the provider listing path')
        assert.equal(fake.calls.resolveModelInfo, 0)
        const setDefault = await call('setModelDefault', { provider: 'codex', model: 'm1', effort: 'high' })
        assert.equal(setDefault.ok, false)
        assert.match((setDefault.error as { message: string }).message, /ROUTE_NOT_OWNED/)
        assert.equal(fake.calls.resolveModelInfo, 0, 'set rejects before resolving the model')
        assert.equal(await exists(defaultsFile(home)), false, 'no model-defaults write')
        const speed = await call('speed', { sessionId: 'session-1', model: 'm1' })
        assert.equal(speed.ok, true)
        assert.deepEqual(speed.value, { tier: 'standard', fastModels: [] })
        const setSpeed = await call('setSpeed', { sessionId: 'session-1', tier: 'fast', model: 'm1' })
        assert.equal(setSpeed.ok, false)
        assert.match((setSpeed.error as { message: string }).message, /ROUTE_NOT_OWNED/)
        assert.equal(await exists(speedsFile(home)), false, 'no model-speeds write')
        assert.equal(fake.calls.registerAdapter.length, 0)
      } finally {
        await runtime.dispose()
      }
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('kimi, glm and qwen usage fetchers remain available when registerProviders is false', async () => {
  const requests: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    requests.push(url)
    if (url.includes('console')) return Response.json({ code: '200', data: {} })
    return Response.json({})
  }) as typeof fetch
  try {
    await withHome(async () => {
      const expiresAt = Date.now() + ONE_HOUR
      await saveAccountSession('kimi', 'kimi-account', { accessToken: 'kimi-token', refreshToken: 'kimi-refresh', expiresAt })
      await saveAccountSession('glm', 'glm-account', {
        accessToken: 'glm-token', refreshToken: 'glm-refresh', expiresAt, station: 'bigmodel',
      })
      await saveAccountSession('qwen', 'qwen-account', {
        accessToken: 'qwen-key',
        refreshToken: 'qwen-key',
        expiresAt,
        console: { accessToken: 'console-token', expiresAt, cliAccessToken: 'cli-token' },
      })
      const ctx = new Context()
      const fake = fakeLlm()
      ctx.provide('llm', fake.llm)
      const connection = createFakeConnection()
      ctx.provide('connection', connection.connection)
      const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
      const runtime = ctx.plugin(plugin, { providers: ['kimi', 'glm', 'qwen'], registerProviders: false, pool: { enabled: false } } as Config)
      try {
        await settle(80)
        for (const account of ['kimi-account', 'glm-account', 'qwen-account']) {
          const before = requests.length
          const result = await call('usage', { provider: account.split('-')[0], account, force: true })
          assert.equal(result.ok, true, `${account} usage remains reachable`)
          assert.equal((result.value as { supported: boolean }).supported, true, `${account} is not reported unsupported`)
          assert.ok(requests.length > before, `${account} fetcher issued its provider request`)
        }
        assert.ok(requests.some(url => url.includes('kimi')))
        assert.ok(requests.some(url => url.includes('bigmodel') || url.includes('z.ai')))
        assert.ok(requests.some(url => url.includes('action=BroadScopeAspnGateway')))
        assert.equal(fake.calls.registerAdapter.length, 0, 'the usage path needs no adapter')
      } finally {
        await runtime.dispose()
      }
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})
