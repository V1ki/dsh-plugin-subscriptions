/**
 * Claude fast mode on the wire: the adapter's `speedFor` choice becomes
 * `speed: "fast"` plus the fast mode beta, only on models that accept it, and
 * a refused fast request is sent once more at standard speed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { httpLlmError } from '../src/providers/common.js'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  CLAUDE_FAST_MODE_BETA,
  ClaudeAdapter,
  claudeSupportsFastMode,
  isFastModeRefusal,
} from '../src/providers/claude.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { ClaudeSession } from '../src/auth/store.js'

const session: ClaudeSession = { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, scopes: 'scope' }

function tokens(): AccountTokenManager<ClaudeSession> {
  return new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test',
    makeOptions: () => ({ preemptMs: 0, refresh: s => Promise.resolve(s), isPermanent: () => false }),
    io: {
      list: () => Promise.resolve([{ key: 'acct', session }]),
      get: () => Promise.resolve(session),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
  })
}

const SUCCESS = [
  { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

interface Sent { body: Record<string, unknown>; beta: string }

/**
 * Run one turn through a real adapter. `responses` answers each POST in order;
 * the last entry repeats. Returns what was sent and whether the turn succeeded.
 */
async function turn(options: {
  model: string
  fast: boolean | undefined
  purpose?: GenerateOptions['purpose']
  sessionId?: string
  responses?: (() => Response)[]
}): Promise<{ sent: Sent[]; ok: boolean; warnings: string[]; error?: unknown }> {
  const original = globalThis.fetch
  const sent: Sent[] = []
  const responses = options.responses ?? [() => new Response(SUCCESS, { status: 200 })]
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    sent.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, beta: headers.get('anthropic-beta') ?? '' })
    return responses[Math.min(sent.length - 1, responses.length - 1)]()
  }) as typeof globalThis.fetch
  const warnings: string[] = []
  try {
    const adapter = new ClaudeAdapter({
      models: [{ id: options.model, name: options.model }],
      streamIdleTimeoutMs: 1000,
      tokens: tokens(),
      discovery: false,
      resolveCliVersion: async () => '2.1.999',
      onWarn: message => { warnings.push(message) },
      ...options.fast === undefined ? {} : { speedFor: () => options.fast! },
    })
    const request: GenerateOptions = {
      provider: 'claude',
      model: options.model,
      system: 'be brief',
      messages: [{ id: MessageId('m'), role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
      maxTokens: 1_000,
      ...options.purpose === undefined ? {} : { purpose: options.purpose },
      ...{ sessionId: (options.sessionId ?? 'session') as NonNullable<GenerateOptions['sessionId']> },
    }
    try {
      for await (const _chunk of adapter.stream(request)) { /* drain */ }
      return { sent, ok: true, warnings }
    } catch (error) {
      return { sent, ok: false, warnings, error }
    }
  } finally {
    globalThis.fetch = original
  }
}

const refusal = (status: number, message: string) => () =>
  new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }), { status })

test('fast mode sends speed and its beta on a supported model', async () => {
  const result = await turn({ model: 'claude-opus-5-5', fast: true })
  assert.equal(result.ok, true)
  assert.equal(result.sent.length, 1)
  assert.equal(result.sent[0].body.speed, 'fast')
  assert.ok(result.sent[0].beta.split(',').includes(CLAUDE_FAST_MODE_BETA))
})

test('standard speed, an unsupported model, or an auxiliary request sends no speed', async () => {
  for (const scenario of [
    { model: 'claude-opus-5-5', fast: false },
    { model: 'claude-opus-5-5', fast: undefined },
    { model: 'claude-sonnet-5-5', fast: true },
    { model: 'claude-opus-5-5', fast: true, purpose: 'compaction' as unknown as GenerateOptions['purpose'] },
  ]) {
    const result = await turn(scenario)
    assert.equal(result.ok, true, JSON.stringify(scenario))
    assert.equal(result.sent[0].body.speed, undefined, JSON.stringify(scenario))
    assert.equal(result.sent[0].beta.includes(CLAUDE_FAST_MODE_BETA), false, JSON.stringify(scenario))
  }
})

test('a refused fast request is retried once at standard speed', async () => {
  for (const refused of [
    refusal(429, 'Fast mode rate limit exceeded'),
    refusal(529, 'Overloaded'),
    refusal(400, 'Fast mode requires usage credits'),
  ]) {
    const result = await turn({ model: 'claude-opus-5-5', fast: true, responses: [refused, () => new Response(SUCCESS, { status: 200 })] })
    assert.equal(result.ok, true)
    assert.equal(result.sent.length, 2)
    assert.equal(result.sent[0].body.speed, 'fast')
    assert.equal(result.sent[1].body.speed, undefined)
    assert.equal(result.sent[1].beta.includes(CLAUDE_FAST_MODE_BETA), false)
    assert.match(result.warnings.join('\n'), /fast mode was refused/)
  }
})

test('an unrelated failure of a fast request is not retried, and a standard request is never retried as fast', async () => {
  const unrelated = await turn({ model: 'claude-opus-5-5', fast: true, responses: [refusal(400, 'messages: field required')] })
  assert.equal(unrelated.ok, false)
  assert.equal(unrelated.sent.length, 1)
  const standard = await turn({ model: 'claude-opus-5-5', fast: false, responses: [refusal(400, 'Fast mode requires usage credits')] })
  assert.equal(standard.ok, false)
  assert.equal(standard.sent.length, 1)
})

test('fast mode support follows the documented model list', () => {
  for (const model of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-opus-5']) assert.equal(claudeSupportsFastMode(model), true, model)
  for (const model of ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-8', 'claude-opus-4-7']) assert.equal(claudeSupportsFastMode(model), false, model)
})

test('fast refusal detection matches rate limits and fast-specific refusals only', async () => {
  const matches = async (status: number, message: string): Promise<boolean> =>
    isFastModeRefusal(await httpLlmError(refusal(status, message)(), 'claude API'))
  assert.equal(await matches(429, 'rate limited'), true)
  assert.equal(await matches(529, 'overloaded'), true)
  assert.equal(await matches(400, 'Fast mode is not available for this model'), true)
  assert.equal(await matches(403, 'Fast mode has been disabled by your organization'), true)
  assert.equal(await matches(400, 'speed: unsupported value'), true)
  assert.equal(await matches(400, 'max_tokens: too large'), false)
  assert.equal(await matches(500, 'fast mode internal'), false)
})
