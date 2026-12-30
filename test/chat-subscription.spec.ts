/**
 * The generic Chat Completions subscription adapter: static/discovered
 * catalogs, the request shape (Bearer + reasoning replay), the 401 refresh
 * retry, and discovery fallback. Fetches are injected; no network.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../src/compat.js'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import './keep-alive.js'
import { ChatSubscriptionAdapter, withAssistantReasoning } from '../src/providers/chat-subscription.js'
import type {
  ChatSubscriptionDefinition,
  ChatSubscriptionDiscovered,
  ChatSubscriptionAdapterOptions,
  ChatSubscriptionSession,
} from '../src/providers/chat-subscription.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { AccountEntry } from '../src/auth/store.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'
import { accountCatalogStore, catalogStore } from '../src/providers/catalog-store.js'
import type { CatalogPersistence } from '../src/providers/common.js'

const ENDPOINT = 'https://api.kimi.com/coding/v1/chat/completions'

function session(accessToken = 'at-1'): ChatSubscriptionSession {
  return { accessToken, refreshToken: `${accessToken}-rt`, expiresAt: Date.now() + 3_600_000, account: 'dev' }
}

/** In-memory token store with a refresh counter. */
function harness(options: {
  accounts?: Record<string, ChatSubscriptionSession>
  refresh?: (current: ChatSubscriptionSession) => ChatSubscriptionSession
} = {}) {
  const stored = new Map(Object.entries(options.accounts ?? {}))
  const refreshes: string[] = []
  const tokens = new AccountTokenManager<ChatSubscriptionSession>({
    provider: 'kimi',
    displayName: 'Kimi Code',
    makeOptions: () => ({
      preemptMs: 60_000,
      refresh: async current => {
        refreshes.push(current.accessToken)
        return options.refresh?.(current) ?? current
      },
      isPermanent: () => false,
    }),
    io: {
      list: () => Promise.resolve([...stored.entries()]
        .map(([key, value]) => ({ key, session: value }) as AccountEntry<ChatSubscriptionSession>)),
      get: account => Promise.resolve(account === undefined ? stored.values().next().value : stored.get(account)),
      save: (account, value) => { stored.set(account, value); return Promise.resolve() },
      remove: account => { stored.delete(account); return Promise.resolve() },
    },
  })
  return { tokens, stored, refreshes }
}

function definition(overrides: Partial<ChatSubscriptionDefinition> = {}): ChatSubscriptionDefinition {
  return {
    id: 'kimi',
    name: 'Kimi Code',
    label: 'Kimi Code',
    endpoint: ENDPOINT,
    ...overrides,
  }
}

function sse(...events: unknown[]): Response {
  const frames = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function adapterFor(
  tokens: AccountTokenManager<ChatSubscriptionSession>,
  overrides: Partial<ChatSubscriptionAdapterOptions> = {},
): ChatSubscriptionAdapter {
  return new ChatSubscriptionAdapter({
    definition: overrides.definition ?? definition(),
    tokens,
    models: [
      { id: 'kimi-for-coding', name: 'Kimi for Coding', contextWindow: 262_144 },
      { id: 'k3', name: 'K3', contextWindow: 1_048_576 },
    ],
    streamIdleTimeoutMs: 30_000,
    resolveAttachments: () => undefined,
    ...overrides,
  })
}

const STREAM_OPTIONS: GenerateOptions = {
  provider: 'kimi',
  model: 'kimi-for-coding',
  messages: [{
    id: MessageId('m-1'),
    role: 'user',
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'user' },
  }],
  maxTokens: 1_000,
}

test('chat subscription: logged out lists nothing; logged in lists the built-in catalog', async () => {
  const loggedOut = adapterFor(harness().tokens)
  assert.deepEqual(await loggedOut.listModels('kimi'), [])

  const loggedIn = adapterFor(harness({ accounts: { dev: session() } }).tokens)
  const models = await loggedIn.listModels('kimi')
  assert.deepEqual(models.map(model => model.id), ['kimi-for-coding', 'k3'])
})

test('chat subscription: menu reads use the cache while scheduled refreshes honor the TTL', async () => {
  let calls = 0
  const adapter = adapterFor(harness({ accounts: { dev: session() } }).tokens, {
    definition: definition({
      discover: async () => {
        calls += 1
        return [{ id: `model-${String(calls)}`, name: `Model ${String(calls)}` }]
      },
    }),
  })
  const ids = async (preferCached: boolean, at?: string): Promise<string[]> =>
    (await adapter.listOwnModels('kimi', 'dev', undefined, preferCached)).map(model => model.id)

  assert.deepEqual(await ids(true), ['model-1'])
  // A menu read never refetches, even before the TTL.
  assert.deepEqual(await ids(true), ['model-1'])
  assert.equal(calls, 1)
  // A scheduled refresh inside the TTL keeps the fresh cache.
  assert.deepEqual(await ids(false), ['model-1'])
  assert.equal(calls, 1)

  const realNow = Date.now
  Date.now = () => realNow() + 5 * 60_000 + 1
  try {
    // Menu reads still serve the last known catalog without touching the network.
    assert.deepEqual(await ids(true), ['model-1'])
    assert.equal(calls, 1)
    // The hourly job (preferCached=false) refetches once the TTL lapses.
    assert.deepEqual(await ids(false), ['model-2'])
    assert.equal(calls, 2)
  } finally {
    Date.now = realNow
  }
})

test('chat subscription: discovery replaces the static catalog, failure falls back to it', async () => {
  const discovered: ChatSubscriptionDiscovered[] = [{ id: 'k3.1-pro', name: 'K3.1 Pro', contextWindow: 1_048_576 }]
  const advertised = adapterFor(harness({ accounts: { dev: session() } }).tokens, {
    definition: definition({ discover: () => Promise.resolve(discovered) }),
  })
  assert.deepEqual((await advertised.listModels('kimi')).map(model => model.id), ['k3.1-pro'])
  assert.equal((await advertised.resolveModel('kimi', 'k3.1-pro')).context?.contextWindow, 1_048_576)

  const warnings: string[] = []
  const failing = adapterFor(harness({ accounts: { dev: session() } }).tokens, {
    definition: definition({ discover: () => Promise.reject(new Error('boom')) }),
    onWarn: message => { warnings.push(message) },
  })
  assert.deepEqual((await failing.listModels('kimi')).map(model => model.id), ['kimi-for-coding', 'k3'])
  assert.equal(warnings.length, 1)
})

test('chat subscription: skipped discovery does not warn or cache the built-in fallback', async () => {
  const warnings: string[] = []
  let discovered: ChatSubscriptionDiscovered[] | undefined
  const adapter = adapterFor(harness({ accounts: { dev: session() } }).tokens, {
    definition: definition({ id: 'qwen', discover: async () => discovered }),
    models: [{ id: 'qwen4-max', contextWindow: 1_000_000 }],
    onWarn: message => { warnings.push(message) },
  })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual((await adapter.listModels('qwen')).map(model => model.id), ['qwen4-max'])
    assert.deepEqual((await adapter.listOwnModels('qwen')).map(model => model.id), ['qwen4-max'])
    assert.equal((await adapter.resolveOwnModel('qwen', 'qwen4-max')).context?.contextWindow, 1_000_000)
  }
  assert.deepEqual(warnings, [])
  assert.equal(await adapter.lastKnownOwnModels('qwen', 'dev'), undefined)

  discovered = []
  assert.deepEqual((await adapter.listModels('qwen')).map(model => model.id), ['qwen4-max'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /No models reported for this account/)

  // Soft-expire clears the failure cooldown (Settings force-refresh) without
  // dropping a durable snapshot the empty catalog never wrote.
  adapter.clearAccountCatalog(undefined, true)
  discovered = [{ id: 'live-preview', name: 'Live Preview' }]
  assert.deepEqual((await adapter.listModels('qwen')).map(model => model.id), ['live-preview'])
  assert.equal((await adapter.resolveOwnModel('qwen', 'live-preview')).name, 'Live Preview')
})

test('chat subscription: forced refresh bypasses a fresh persisted secondary catalog', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-subscription-catalog-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = accountCatalogStore('kimi', 'secondary', join(dir, 'models.json'))
  await store.save({ at: Date.now(), models: [{ id: 'old-secondary', name: 'Old secondary' }] })
  const save = t.mock.method(store, 'save')
  const { tokens } = harness({ accounts: { primary: session(), secondary: session() } })
  const discover = t.mock.fn(async () => [{ id: 'new-secondary', name: 'New secondary' }])
  const adapter = adapterFor(tokens, {
    definition: definition({ discover }),
    accountCatalogStore: () => store,
  })

  adapter.clearAccountCatalog()
  assert.deepEqual((await adapter.listOwnModels('kimi', 'secondary')).map(model => model.id), ['new-secondary'])
  assert.equal(discover.mock.callCount(), 1)
  await save.mock.calls[0]?.result
  assert.deepEqual((await store.load())?.models.map(model => model.id), ['new-secondary'])
})

test('chat subscription: logout after restart drops the outgoing default catalog', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-subscription-catalog-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = catalogStore('kimi', join(dir, 'models.json'))
  await store.save({ at: Date.now(), models: [{ id: 'primary-only', name: 'Primary only' }] })
  const save = t.mock.method(store, 'save')
  const { tokens, stored } = harness({ accounts: { primary: session(), secondary: session() } })
  const discover = t.mock.fn<NonNullable<ChatSubscriptionDefinition['discover']>>(
    async (_session, _fetch, _signal, account) => [{ id: account, name: account }],
  )
  const adapter = adapterFor(tokens, { definition: definition({ discover }), catalogStore: store })

  stored.delete('primary')
  adapter.clearAccountCatalog('primary')
  assert.deepEqual((await adapter.listModels('kimi')).map(model => model.id), ['secondary'])
  assert.deepEqual(discover.mock.calls.map(call => call.arguments[3]), ['secondary'])
  await save.mock.calls[0]?.result
  assert.deepEqual((await store.load())?.models.map(model => model.id), ['secondary'])
})

test('chat subscription: restart restores both account catalogs and uses the discovered effort on the wire', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-subscription-catalog-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'models.json')
  const accountStores = { primary: catalogStore('kimi', path), secondary: accountCatalogStore('kimi', 'secondary', path) }
  const saves: Promise<void>[] = []
  function capture(store: CatalogPersistence): CatalogPersistence {
    return { ...store, save: snapshot => {
      const saved = store.save(snapshot)
      saves.push(saved)
      return saved
    } }
  }
  const { tokens } = harness({ accounts: { primary: session('primary-token'), secondary: session('secondary-token') } })
  let catalogChanges = 0
  const first = adapterFor(tokens, {
    definition: definition({ discover: async (_session, _fetch, _signal, account) => [{
      id: `kimi-preview-${account}`, name: account, contextWindow: 1024, maxTokens: 512, inputModalities: ['text', 'image'],
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high',
    }] }),
    catalogStore: capture(accountStores.primary),
    accountCatalogStore: () => capture(accountStores.secondary),
    onCatalogChanged: () => { catalogChanges += 1 },
  })
  assert.deepEqual((await first.listOwnModels('kimi')).map(model => model.id), ['kimi-preview-primary', 'kimi-preview-secondary'])
  assert.equal(catalogChanges, 2)
  assert.equal(saves.length, 2)
  await Promise.all(saves)

  for (const store of Object.values(accountStores)) {
    const saved = await store.load()
    assert.ok(saved)
    await store.save({ ...saved, at: 0 })
  }
  let discoveryCalls = 0
  const bodies: Record<string, unknown>[] = []
  const restarted = adapterFor(tokens, {
    definition: definition({
      discover: async () => { discoveryCalls += 1; throw new Error('discovery offline') },
      discoveredReasoningBody: effort => ({ reasoning_effort: effort }),
    }),
    catalogStore: accountStores.primary,
    accountCatalogStore: () => accountStores.secondary,
    defaultEffortOf: model => model.endsWith('secondary') ? 'low' : undefined,
    fetchFn: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer secondary-token')
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return sse(
        { choices: [{ delta: { content: 'ok' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      )
    },
  })
  const resolved = await restarted.resolveModel('kimi', 'kimi-preview-secondary')
  assert.equal(resolved.reasoning?.defaultEffort, 'low')
  assert.deepEqual(resolved.reasoning?.efforts.map(effort => effort.id), ['low', 'high'])
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.equal(resolved.context?.contextWindow, 1024)
  assert.equal(resolved.defaultMaxTokens, 512)
  assert.equal((await restarted.resolveModel('kimi', 'kimi-preview-primary')).reasoning?.defaultEffort, 'high')
  assert.equal(discoveryCalls, 0)
  assert.deepEqual((await restarted.listOwnModels('kimi')).map(model => model.id), ['kimi-preview-primary', 'kimi-preview-secondary'])
  assert.equal(discoveryCalls, 2)
  for await (const _chunk of restarted.streamAccount({ ...STREAM_OPTIONS, model: 'kimi-preview-secondary' }, 'secondary')) {
    // Drain the response so the request body can be checked below.
  }
  assert.equal(bodies[0]?.reasoning_effort, 'low')
})

test('chat subscription: stream posts the subscription endpoint with Bearer', async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  const { tokens } = harness({ accounts: { dev: session('at-9') } })
  const adapter = adapterFor(tokens, {
    fetchFn: ((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init === undefined ? { url: String(input) } : { url: String(input), init })
      return Promise.resolve(sse(
        { choices: [{ delta: { content: 'ok' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ))
    }) as typeof fetch,
  })
  const chunks = []
  for await (const chunk of adapter.stream(STREAM_OPTIONS)) chunks.push(chunk)

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, ENDPOINT)
  const headers = calls[0]?.init?.headers as Record<string, string>
  assert.equal(headers.authorization, 'Bearer at-9')
  const body = JSON.parse(String(calls[0]?.init?.body)) as {
    model: string
    stream: boolean
    stream_options: { include_usage: boolean }
  }
  assert.equal(body.model, 'kimi-for-coding')
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta'))
})

test('chat subscription: reasoning is replayed on assistant tool rounds', () => {
  const messages = [
    { id: MessageId('u'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
    {
      id: MessageId('a'),
      role: 'assistant',
      source: { kind: 'model', provider: 'kimi', model: 'kimi-for-coding' },
      content: [
        { type: 'reasoning', text: 'think first' },
        { type: 'text', text: 'calling' },
        { type: 'tool-call', id: ToolCallId('c-1'), name: 'bash', arguments: '{"cmd":"ls"}' },
      ],
    },
    {
      id: MessageId('t'),
      role: 'user',
      source: { kind: 'tool', callId: ToolCallId('c-1') },
      content: [{ type: 'tool-result', toolCallId: ToolCallId('c-1'), content: [{ type: 'text', text: 'ok' }] }],
    },
  ] as unknown as TranslatableMessage[]
  const wire = withAssistantReasoning(messages)
  const assistant = wire.find(message => message.role === 'assistant')
  assert.equal(assistant?.reasoning_content, 'think first')
  assert.deepEqual((assistant?.tool_calls as { id: string }[]).map(call => call.id), ['c-1'])
})

test('chat subscription: a 401 refreshes once and replays the request with the new token', async () => {
  const calls: RequestInit[] = []
  const { tokens, refreshes } = harness({
    accounts: { dev: session('old') },
    refresh: current => ({ ...current, accessToken: 'new' }),
  })
  const adapter = adapterFor(tokens, {
    fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init ?? {})
      if (calls.length === 1) return Promise.resolve(new Response('{"error":"expired"}', { status: 401 }))
      return Promise.resolve(sse(
        { choices: [{ delta: { content: 'ok' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ))
    }) as typeof fetch,
  })
  for await (const _chunk of adapter.stream(STREAM_OPTIONS)) { /* drain */ }
  assert.equal(calls.length, 2)
  assert.equal((calls[1]?.headers as Record<string, string>).authorization, 'Bearer new')
  assert.deepEqual(refreshes, ['old'])
})

test('chat subscription: an unknown model fails instead of silently calling the endpoint', async () => {
  const adapter = adapterFor(harness({ accounts: { dev: session() } }).tokens)
  await assert.rejects(() => adapter.resolveModel('kimi', 'nope'), /no model "nope"/)
})

test('chat subscription: a non-chat route is rejected', async () => {
  const adapter = adapterFor(harness({ accounts: { dev: session() } }).tokens)
  await assert.rejects(() => adapter.listModels('glm'), /route mismatch/)
})

test('chat subscription: a reasoning config advertises efforts and maps the selected one', async () => {
  const calls: { init?: RequestInit }[] = []
  const reasoned = definition({
    reasoning: model => model === 'kimi-for-coding'
      ? {
        efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        defaultEffort: 'high',
        body: effort => ({ reasoning_effort: effort }),
      }
      : undefined,
  })
  const adapter = adapterFor(harness({ accounts: { dev: session() } }).tokens, {
    definition: reasoned,
    fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init === undefined ? {} : { init })
      return Promise.resolve(sse(
        { choices: [{ delta: { content: 'ok' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ))
    }) as typeof fetch,
  })

  const info = await adapter.resolveModel('kimi', 'kimi-for-coding')
  assert.deepEqual(info.reasoning?.efforts.map(effort => effort.id), ['low', 'high'])
  assert.equal(info.reasoning?.defaultEffort, 'high')
  assert.equal(await adapter.resolveModel('kimi', 'k3').then(resolved => resolved.reasoning), undefined)

  for await (const _chunk of adapter.stream({ ...STREAM_OPTIONS, reasoningEffort: ReasoningEffortId('low') })) { /* drain */ }
  const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>
  assert.equal(body.reasoning_effort, 'low')

  // No explicit choice: the advertised/default effort is still applied.
  for await (const _chunk of adapter.stream(STREAM_OPTIONS)) { /* drain */ }
  const defaulted = JSON.parse(String(calls[1]?.init?.body)) as Record<string, unknown>
  assert.equal(defaulted.reasoning_effort, 'high')

  await assert.rejects(
    () => (async () => { for await (const _chunk of adapter.stream({
      ...STREAM_OPTIONS, reasoningEffort: ReasoningEffortId('max'),
    })) { /* drain */ } })(),
    /does not support reasoning effort max/,
  )
  await assert.rejects(
    () => (async () => { for await (const _chunk of adapter.stream({
      ...STREAM_OPTIONS, model: 'k3', reasoningEffort: ReasoningEffortId('low'),
    })) { /* drain */ } })(),
    /does not support reasoning effort low/,
  )
})
