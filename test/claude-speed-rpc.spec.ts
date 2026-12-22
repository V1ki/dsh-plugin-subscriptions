/** Exercise the real plugin: the Speed RPC lists Claude fast models and a choice reaches the wire. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'
import { accountModelId } from '../src/providers/account-preferences.js'
import { saveAccountSession } from '../src/auth/store.js'
import * as plugin from '../src/index.js'
import { createFakeConnection } from './fake-connection.js'

const SUCCESS = [
  { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 1 } } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

const HISTORY: Message[] = [{ id: MessageId('u0'), role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }]

test('Claude Speed choices list fast models, persist per model and reach the request', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-speed-rpc-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const requests: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://api.anthropic.com/v1/models')) return new Response(JSON.stringify({ data: [
      { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' },
    ] }))
    if (url.startsWith('https://api.anthropic.com/v1/messages')) {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(SUCCESS, { status: 200 })
    }
    if (url.includes('registry.npmjs.org')) return new Response(JSON.stringify({ version: '2.1.999' }))
    throw new Error(`Unexpected outbound request: ${url}`)
  })
  let runtime: { dispose(): unknown } | undefined
  try {
    for (const account of ['a', 'b']) await saveAccountSession('claude', account, {
      accessToken: `synthetic-${account}`, refreshToken: 'synthetic-refresh', expiresAt: Date.now() + 86400000, scopes: 'scope',
    })
    const ctx = new Context()
    const agents = new AgentRegistry(ctx)
    const adapters = new Map<string, AccountAwareAdapter>()
    ctx.provide('llm', { registerAdapter: (routes: string[], adapter: AccountAwareAdapter) => {
      for (const route of routes) adapters.set(route, adapter)
      return Object.assign(() => {}, { replace: () => {} })
    } })
    const connection = createFakeConnection()
    ctx.provide('connection', connection.connection)
    runtime = ctx.plugin(plugin, { providers: ['claude'], pool: { enabled: false } })
    await new Promise(resolve => setTimeout(resolve, 50))
    agents.enter({ id: 'child', ctx, options: { provider: 'claude' }, session: { id: 'child', header: { id: 'child', origin: 'subagent', parentSession: 'main' } } } as unknown as Agent)
    const call = (endpoint: string, payload: unknown) => connection.handler(endpoint, payload, new AbortController().signal)
    const stream = async (model: string, sessionId = 'main'): Promise<unknown> => {
      const before = requests.length
      for await (const chunk of adapters.get('claude')!.stream({
        provider: 'claude', model, messages: HISTORY, sessionId: sessionId as NonNullable<GenerateOptions['sessionId']>,
      })) void chunk
      assert.equal(requests.length, before + 1)
      return requests.at(-1)!.speed
    }

    // Only fast-capable models are listed; the Sonnet row has no Speed toggle.
    assert.deepEqual(await call('speed', { sessionId: 'main', model: 'claude-opus-5-5' }), {
      ok: true, value: { tier: 'standard', fastModels: ['claude-opus-5-5'] },
    })
    assert.equal(await stream('claude-opus-5-5'), undefined)

    assert.equal((await call('setSpeed', { sessionId: 'main', model: 'claude-opus-5-5', tier: 'fast' })).ok, true)
    assert.equal(await stream('claude-opus-5-5'), 'fast')
    // A fresh session remembers the per-model choice.
    assert.equal((await call('speed', { sessionId: 'fresh', model: 'claude-opus-5-5' }) as { value: { tier: string } }).value.tier, 'fast')
    // Claude subagents stay at standard speed rather than inheriting model-speeds.json.
    assert.equal((await call('speed', { sessionId: 'child', model: 'claude-opus-5-5' }) as { value: { tier: string } }).value.tier, 'standard')
    assert.equal(await stream('claude-opus-5-5', 'child'), undefined)

    // Independent account entries carry their own Speed toggle and inherit the underlying model's persisted choice.
    assert.equal((await call('setProviderSettings', { provider: 'claude', settings: {
      accounts: { a: { independentEntry: true } },
    } })).ok, true)
    const listed = await call('speed', { sessionId: 'fresh', model: accountModelId('a', 'claude-opus-5-5') }) as { value: { tier: string; fastModels: string[] } }
    assert.equal(listed.value.tier, 'fast')
    assert.deepEqual(listed.value.fastModels, ['claude-opus-5-5', accountModelId('a', 'claude-opus-5-5')])
    assert.equal(await stream(accountModelId('a', 'claude-opus-5-5'), 'fresh'), 'fast')

    // A model without fast mode stays standard even with a stale session choice.
    assert.equal((await call('setSpeed', { sessionId: 'main', tier: 'fast' })).ok, true)
    assert.equal(await stream('claude-sonnet-5-5'), undefined)

    assert.equal((await call('setSpeed', { sessionId: 'main', model: 'claude-opus-5-5', tier: 'standard' })).ok, true)
    assert.equal(await stream('claude-opus-5-5'), undefined)
  } finally {
    await runtime?.dispose()
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
