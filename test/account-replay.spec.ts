import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmError, LlmRuntime, MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AccountPreferencesAdapter, accountModelId } from '../src/providers/account-preferences.js'
import { ProviderSettingsStore } from '../src/provider-settings.js'
import { GoogleInteractionsStream, googleInteractionsRequest } from '../src/translate/google-ai-ultra.js'
import { PoolAdapter } from '../src/providers/pool.js'
import { PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import { poolKey } from '../src/providers/pool-family.js'

for (const mode of ['independent', 'pool'] as const) test(`${mode} routes retain signed replay only for the originating account and model`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-replay-'))
  const model = 'gemini-3-test'
  let wire: ReturnType<typeof googleInteractionsRequest>['input'] = []
  let failPrimary = false
  const attempts: string[] = []
  class Raw extends LlmAdapter {
    listOwnModels = async (provider: string) => [{ provider, id: model, name: model }]
    resolveOwnModel = async (provider: string, id: string) => ({ provider, id, name: id })
    clearAccountCatalog() {}
    async *stream(): AsyncIterable<StreamChunk> { throw new Error('use account seam') }
    async *streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
      attempts.push(account)
      if (failPrimary && account === 'a') throw new LlmError('primary unavailable', 'TRANSPORT')
      wire = googleInteractionsRequest(options, options.messages).input
      const translator = new GoogleInteractionsStream(() => { throw new Error('unexpected stream error') })
      yield* translator.push({ event_type: 'step.start', index: 0, step: {
        type: 'thought', signature: `signature-${account}`, summary: [{ type: 'text', text: 'signed reasoning' }],
      } })
      yield* translator.push({ event_type: 'step.start', index: 1, step: {
        type: 'model_output', content: [{ type: 'text', text: 'OK' }],
      } })
      yield* translator.push({ event_type: 'interaction.completed', interaction: { status: 'completed' } })
    }
  }
  const raw = new Raw()
  const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
  await settings.set('google-ai-ultra', { accounts: { a: { independentEntry: true }, b: { independentEntry: true } } })
  const pool = new PoolAdapter({ adapters: { 'google-ai-ultra': raw }, health: new PoolHealthRegistry(), usage: new PoolUsageTracker(() => undefined), strategy: 'priority', switchMargin: 2,
    defaultAccount: async () => 'a', families: async () => new Map([[poolKey('google-ai-ultra', 'tier'), { members: [
      { provider: 'google-ai-ultra', account: 'a', model }, { provider: 'google-ai-ultra', account: 'b', model },
    ] }]]), tiers: {}, onWarn: () => {} })
  const route = new AccountPreferencesAdapter({ provider: 'google-ai-ultra', adapter: raw, settings, accounts: async () => ['a', 'b'].map(key => ({ key, label: key })), pool: () => mode === 'pool' ? pool : undefined })
  const llm = new LlmRuntime(new Context())
  const dispose = llm.registerAdapter(['google-ai-ultra'], route)
  const selected = mode === 'pool' ? 'tier' : accountModelId('a', model)
  const history: Message[] = []
  try {
    const content: Message['content'][number][] = []
    let replayState
    for await (const chunk of llm.stream({ provider: 'google-ai-ultra', model: selected, messages: [] })) {
      if (chunk.type === 'block-end') content.push(chunk.block)
      if (chunk.type === 'finish') replayState = chunk.replayState
    }
    assert.ok(replayState)
    history.push({ role: 'assistant', id: MessageId('signed'), source: { kind: 'model', provider: 'google-ai-ultra', model: selected, replayState }, content })
    const saved = structuredClone(history)
    for await (const _ of llm.stream({ provider: 'google-ai-ultra', model: selected, messages: history })) { /* drain */ }
    assert.ok(wire.some(message => message.type === 'thought' && message.signature === 'signature-a'), 'same route must preserve signed thinking')
    failPrimary = true
    attempts.length = 0
    const next = mode === 'pool' ? 'tier' : accountModelId('b', model)
    for await (const _ of llm.stream({ provider: 'google-ai-ultra', model: next, messages: history })) { /* drain */ }
    assert.deepEqual(attempts, mode === 'pool' ? ['a', 'b'] : ['b'])
    assert.deepEqual(wire, [{ type: 'model_output', content: [{ type: 'text', text: 'OK' }] }])
    assert.deepEqual(history, saved, 'durable history stays unchanged')
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})
