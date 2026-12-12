import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BlockAssembler, LlmError, MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GoogleAiUltraSession } from '../src/auth/store.js'
import { ToolCallId } from '../src/compat.js'
import { GoogleAllowanceCooldowns, classifyGoogleAiUltraError, GOOGLE_ALLOWANCE_LIMIT_CODE } from '../src/providers/google-ai-ultra-errors.js'
import { generateDpopKey } from '../src/providers/google-ai-ultra-dpop.js'
import { GOOGLE_AI_ULTRA_MODELS } from '../src/providers/google-ai-ultra-models.js'
import { GoogleAiUltraAdapter, googleInteractionsUrl } from '../src/providers/google-ai-ultra.js'
import { PoolAdapter } from '../src/providers/pool.js'
import { PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import { poolKey } from '../src/providers/pool-family.js'
import type { FetchFn } from '../src/providers/common.js'
import { googleInteractionsRequest, googleToolParameters } from '../src/translate/google-ai-ultra.js'
import type { ResolvedImagePart, TranslatableMessage } from '../src/translate/resolved.js'

const provider = 'google-ai-ultra'
const model = 'gemini-4-hydrogen'
const image: ResolvedImagePart = { type: 'image', mediaType: 'image/png', dataBase64: 'AQID' }
const text = (value: string) => ({ type: 'text' as const, text: value })
const call = (id: string, args = '{}') => ({ type: 'tool-call' as const, id: ToolCallId(id), name: 'lookup', arguments: args })
const base: GenerateOptions = { provider, model, messages: [] }
const request = (opts: Partial<GenerateOptions> = {}, messages: TranslatableMessage[] = []) =>
  googleInteractionsRequest({ ...base, ...opts }, messages)
const run = async (stream: AsyncIterable<StreamChunk>) => {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function sse(events: unknown[], ending = true): Response {
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('') + (ending ? 'data: [DONE]\r\n\r\n' : ''))
}
const completed = (status = 'completed', extra = {}) => ({ event_type: 'interaction.completed', interaction: { status, ...extra } })

async function harness(fetchFn: FetchFn, cooldowns = new GoogleAllowanceCooldowns(), attachments?: AttachmentStore) {
  const session: GoogleAiUltraSession = {
    accessToken: 'access', refreshToken: 'refresh-secret', expiresAt: Date.now() + 60_000,
    sub: 'subject', dpopKey: await generateDpopKey(),
  }
  const sessions: [string | undefined, boolean | undefined][] = []
  const waits: number[] = []
  const adapter = new GoogleAiUltraAdapter({
    models: GOOGLE_AI_ULTRA_MODELS, streamIdleTimeoutMs: 1_000, cooldowns, fetchFn,
    resolveAttachments: () => attachments,
    tokens: {
      defaultAccount: async () => 'primary',
      resolveAccount: async key => key,
      session: async (key, force) => {
        sessions.push([key, force])
        return { ...session, accessToken: force ? 'fresh-access' : key === 'secondary' ? 'secondary-token' : session.accessToken }
      },
    },
    delay: async ms => { waits.push(ms) },
  })
  return { adapter, sessions, waits, cooldowns }
}

test('Interactions builds stateless typed history with replay, tool results and images', () => {
  const body = googleInteractionsRequest({
    ...base, maxTokens: 70_000, reasoningEffort: ReasoningEffortId('minimal'), temperature: 0.3,
    stop: ['STOP'], toolChoice: { type: 'function', name: 'lookup' },
    tools: [{ name: 'lookup', description: 'Look it up', parameters: {
      $schema: 'https://example.invalid/schema', type: 'object',
      properties: { search: { $ref: '#/$defs/search' } }, $defs: { search: { type: 'string', minLength: 1 } },
    } }],
  }, [
    { role: 'system', content: [text('System\uD800')] },
    { role: 'system', content: [text('Second')] },
    { role: 'user', content: [text('First'), image] },
    { role: 'user', content: [text('Second')] },
    { role: 'assistant', source: { kind: 'model', provider, model,
      replayState: { response: { kind: provider, version: 1 }, blocks: [{ thoughtSignature: 'opaque' }] } },
    content: [{ type: 'reasoning', text: 'Reasoning' }, text('a'), text('b'), call('call1', '{"q":1}'), call('call2')] },
    { role: 'tool', toolCallId: 'call1', content: [text('{"value":1}')] },
    { role: 'tool', toolCallId: 'call2', content: [text('image result'), image], isError: true },
    { role: 'assistant', source: { kind: 'model', provider: 'codex', model: 'different' }, content: [call('call3'), call('call4')] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: ToolCallId('call3'), content: [text('{"$ref":"#/x"}')] }] },
    { role: 'tool', tool_call_id: 'call4', content: [text('regular text')] },
  ])
  assert.deepEqual(body, {
    model, store: false, stream: true, system_instruction: 'System\uFFFD\n\nSecond',
    tools: [{ type: 'function', name: 'lookup', description: 'Look it up', parameters: {
      type: 'object', properties: { search: { type: 'string', minLength: 1 } },
    } }],
    generation_config: {
      max_output_tokens: 65_536, stop_sequences: ['STOP'],
      thinking_level: 'low', thinking_summaries: 'auto', tool_choice: { allowed_tools: { mode: 'any', tools: ['lookup'] } },
    },
    input: [
      { type: 'user_input', content: [text('First'), { type: 'image', mime_type: 'image/png', data: 'AQID' }, text('Second')] },
      { type: 'thought', signature: 'opaque', summary: [text('Reasoning')] },
      { type: 'model_output', content: [text('a'), text('b')] },
      { type: 'function_call', id: 'call1', name: 'lookup', arguments: { q: 1 } },
      { type: 'function_call', id: 'call2', name: 'lookup', arguments: {} },
      { type: 'function_result', call_id: 'call1', name: 'lookup', result: { value: 1 } },
      { type: 'function_result', call_id: 'call2', name: 'lookup', result: [text('image result'), { type: 'image', mime_type: 'image/png', data: 'AQID' }], is_error: true },
      { type: 'thought', signature: 'skip_thought_signature_validator' },
      { type: 'function_call', id: 'call3', name: 'lookup', arguments: {} },
      { type: 'function_call', id: 'call4', name: 'lookup', arguments: {} },
      { type: 'function_result', call_id: 'call3', name: 'lookup', result: '{"$ref":"#/x"}' },
      { type: 'function_result', call_id: 'call4', name: 'lookup', result: 'regular text' },
    ],
  })
  const recursive = { properties: { node: { $ref: '#/$defs/node' } }, $defs: { node: { $ref: '#/$defs/node' } } }
  assert.deepEqual(googleToolParameters(recursive), { type: 'object', ...recursive })
})

test('Interactions drops unsigned reasoning on same-model history and provider or model switches', () => {
  const replayState = { response: { kind: provider, version: 1 }, blocks: [{ thoughtSignature: 'foreign-signature' }] }
  for (const source of [
    { kind: 'model' as const, provider, model },
    { kind: 'model' as const, provider, model: 'gemini-4-neon', replayState },
    { kind: 'model' as const, provider: 'claude', model: 'claude-sonnet', replayState },
  ]) {
    const reasoning = { type: 'reasoning' as const, text: 'Do not replay this summary without a signature' }
    assert.deepEqual(request({}, [{ role: 'assistant', source, content: [reasoning, text('Answer')] }]).input, [
      { type: 'model_output', content: [text('Answer')] },
    ])
    assert.deepEqual(request({}, [{ role: 'assistant', source, content: [reasoning, call('one'), call('two')] }]).input, [
      { type: 'thought', signature: 'skip_thought_signature_validator' },
      { type: 'function_call', id: 'one', name: 'lookup', arguments: {} },
      { type: 'function_call', id: 'two', name: 'lookup', arguments: {} },
    ])
  }
})

test('the fixed catalog uses supported thinking bounds, output limits, and a normalized endpoint', async () => {
  const { adapter } = await harness(async () => { throw new Error('listing must not fetch') })
  assert.deepEqual((await adapter.listModels(provider)).map(item => item.id), [
    'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest',
  ])
  const defaults = ['high', 'high', 'medium', 'low', 'low']
  for (const [i, entry] of GOOGLE_AI_ULTRA_MODELS.entries()) {
    const info = await adapter.resolveModel(provider, entry.id)
    assert.equal(info.context?.contextWindow, 1_048_576)
    assert.equal(info.defaultMaxTokens, 65_536)
    assert.deepEqual(info.inputModalities, ['text', 'image'])
    assert.equal(info.reasoning?.defaultEffort, defaults[i])
    assert.equal(request({ model: entry.id }).generation_config.thinking_level, defaults[i])
    assert.equal(request({ model: entry.id, reasoningEffort: ReasoningEffortId('xhigh') }).generation_config.thinking_level, i < 2 ? 'xhigh' : 'high')
    assert.equal(request({ model: entry.id, reasoningEffort: ReasoningEffortId('off') }).generation_config.thinking_level, i < 3 ? 'low' : 'minimal')
    assert.equal(request({ model: entry.id, reasoningEffort: ReasoningEffortId('off') }).generation_config.thinking_summaries, undefined)
  }
  assert.equal(request({ model: 'models/' + model }).model, model)
  assert.equal(googleInteractionsUrl(), 'https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota')
  assert.equal(googleInteractionsUrl('http://127.0.0.1:8811/gateway/v1alpha/'), 'http://127.0.0.1:8811/gateway/v1beta/interactions:createPerUserQuota')
  assert.equal(adapter.providerRetryPolicy().maxRetries, 0)
})

test('Interactions streams thinking, prepopulated and delta arguments, usage and durable replay', async () => {
  const { adapter } = await harness(async (url, init) => {
    assert.equal(url, googleInteractionsUrl())
    assert.equal(init?.method, 'POST')
    const headers = new Headers(init?.headers)
    const headerNames: string[] = []
    headers.forEach((_value, key) => headerNames.push(key))
    assert.deepEqual(headerNames, ['accept', 'authorization', 'content-type'])
    assert.equal(headers.get('authorization'), 'Bearer access')
    assert.equal(headers.get('accept'), 'text/event-stream')
    assert.equal(headers.get('content-type'), 'application/json')
    return sse([
      { event_type: 'interaction.created', interaction: { id: 'opaque-interaction' } },
      { event_type: 'step.start', index: 0, step: { type: 'thought', summary: [text('Think ')] } },
      { event_type: 'step.delta', index: 0, delta: { type: 'thought_summary', content: text('more') } },
      { event_type: 'step.delta', index: 0, delta: { type: 'thought_signature', signature: 'sig' } },
      { event_type: 'step.delta', index: 0, delta: { type: 'thought_signature', signature: 'nature' } },
      { event_type: 'step.stop', index: 0 },
      { event_type: 'step.start', index: 1, step: { type: 'model_output', content: [text('Hello')] } },
      { event_type: 'step.delta', index: 1, delta: text(' world') },
      { event_type: 'step.stop', index: 1 },
      { event_type: 'step.start', index: 2, step: { type: 'function_call', id: 'streaming', name: 'lookup' } },
      { event_type: 'step.start', index: 3, step: { type: 'function_call', id: 'initial', name: 'lookup', arguments: { ready: true } } },
      { event_type: 'step.delta', index: 2, delta: { type: 'arguments_delta', arguments: '{"value":' } },
      { event_type: 'step.stop', index: 3 },
      { event_type: 'step.delta', index: 2, delta: { type: 'arguments_delta', arguments: '1}' } },
      { event_type: 'step.stop', index: 2 },
      completed('requires_action', { usage: {
        total_cached_tokens: 3, total_input_tokens: 10, total_output_tokens: 20, total_thought_tokens: 4, total_tokens: 34,
      } }),
    ])
  })
  const chunks = await run(adapter.stream(base))
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'reasoning', text: 'Think more' }, text('Hello world'), call('initial', '{"ready":true}'), call('streaming', '{"value":1}'),
  ])
  assert.deepEqual(chunks.at(-2), { type: 'usage', usage: { inputTokens: 7, outputTokens: 24, cacheReadTokens: 3, reasoningTokens: 4, totalTokens: 34 } })
  const finish = chunks.at(-1)
  assert.ok(finish?.type === 'finish')
  assert.deepEqual(finish.reason, { kind: 'tool-calls' })
  assert.deepEqual(finish.replayState?.response, { kind: provider, version: 1, interactionId: 'opaque-interaction' })
  assert.deepEqual(finish.replayState?.blocks?.[0], { thoughtSignature: 'signature' })
})

test('the adapter resolves attachment-backed user and tool images in the request path', async () => {
  const reads: string[] = []
  const attachments = {
    readImage: async (ref: ImageAttachmentRef) => {
      reads.push(ref.attachmentId)
      return { ref, data: new Uint8Array([1, 2, 3]) }
    },
  } as AttachmentStore
  const { adapter } = await harness(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body))
    assert.deepEqual(input[0].content[0], { type: 'image', mime_type: 'image/png', data: 'AQID' })
    assert.equal(input.at(-1).name, 'lookup')
    assert.deepEqual(input.at(-1).result.at(-1), { type: 'image', mime_type: 'image/png', data: 'AQID' })
    return sse([completed()])
  }, undefined, attachments)
  const attachment = (id: string) => ({
    type: 'image' as const, attachment: { attachmentId: AttachmentId(id), mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 },
  })
  await run(adapter.stream({ ...base, messages: [
    { role: 'user', content: [attachment('user-image')] },
    { role: 'assistant', id: MessageId('model-message'), source: { kind: 'model', provider, model }, content: [call('call1')] },
    { role: 'tool', id: MessageId('tool-message'), toolCallId: ToolCallId('call1'), source: { kind: 'tool', callId: ToolCallId('call1') },
      content: [text('Example image'), attachment('tool-image')] },
  ] }))
  assert.deepEqual(reads, ['user-image', 'tool-image'])
})

test('Interactions finish reasons, truncation and in-band errors are distinct', async () => {
  for (const [status, kind, extra] of [['completed', 'stop'], ['incomplete', 'max-tokens'], ['budget_exceeded', 'max-tokens'],
    ['requires_action', 'max-tokens', { incomplete_details: { reason: 'budget_exceeded' } }]] as const) {
    const { adapter } = await harness(async () => sse([completed(status, extra)]))
    const chunks = await run(adapter.stream(base))
    assert.equal(chunks[0]?.type === 'finish' && chunks[0].reason.kind, kind)
  }
  const truncated = await harness(async () => sse([], false))
  await assert.rejects(run(truncated.adapter.stream(base)), /ended before interaction.completed/)
  const inBand = await harness(async () => new Response('event: error\ndata: {"code":"too_many_requests",\ndata: "message":"reached your monthly Gemini allowance"}\n\n'))
  await assert.rejects(run(inBand.adapter.stream(base)), (error: LlmError) => error.code === GOOGLE_ALLOWANCE_LIMIT_CODE)
  const failed = await harness(async () => sse([completed('failed', { errors: [{ code: 'payment_required', message: 'failed' }] })]))
  await assert.rejects(run(failed.adapter.stream(base)), /active eligible Google AI Ultra plan/)
})

test('Interactions dispatches completed tool calls and keeps truncated calls unexecutable', async () => {
  const step = { event_type: 'step.start', index: 0, step: { type: 'function_call', id: 'tool', name: 'lookup' } }
  for (const [status, kind] of [['completed', 'tool-calls'], ['incomplete', 'max-tokens'], ['budget_exceeded', 'max-tokens']] as const) {
    const { adapter } = await harness(async () => sse([step, completed(status)]))
    const assembler = new BlockAssembler()
    for (const chunk of await run(adapter.stream(base))) assembler.push(chunk)
    assert.equal(assembler.finish.kind, kind)
    assert.deepEqual(assembler.blocks(), kind === 'tool-calls' ? [call('tool')] : [])
  }
})

test('Interactions closes a reused wire step index before opening its replacement and keeps replay aligned', async () => {
  const { adapter } = await harness(async () => sse([
    { event_type: 'step.start', index: 7, step: { type: 'thought', signature: 'signed', summary: [text('Think')] } },
    { event_type: 'step.start', index: 4, step: { type: 'model_output', content: [text('First')] } },
    { event_type: 'step.start', index: 7, step: { type: 'model_output', content: [text('Second')] } },
    { event_type: 'step.stop', index: 7 },
    completed(),
  ]))
  const chunks = await run(adapter.stream(base))
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  assert.deepEqual(chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.index] : []), [0, 2, 1])
  assert.deepEqual(assembler.blocks(), [{ type: 'reasoning', text: 'Think' }, text('First'), text('Second')])
  assert.deepEqual(assembler.replayState?.blocks, [{ thoughtSignature: 'signed' }, {}, {}])
})

const detail = (type: string, fields: object) => ({ '@type': 'type.googleapis.com/google.rpc.' + type, ...fields })
const quota = (quotaId: string, quotaValue: string) => detail('QuotaFailure', { violations: [{ quotaId, quotaValue }] })

test('Google keeps RPC error details in SSE responses that end with a DONE frame', () => {
  const sseError = (...details: object[]) => [
    'event: error\r\ndata: {"error":{"status":"RESOURCE_EXHAUSTED",',
    'data: "details":' + JSON.stringify(details) + '}}',
    '\r\ndata: [DONE]\r\n\r\n',
  ].join('\r\n')
  const retry = detail('RetryInfo', { retryDelay: '301.2s' })
  const errorInfo = detail('ErrorInfo', { reason: 'QUOTA_LIMIT_EXCEEDED' })
  assert.equal(classifyGoogleAiUltraError(undefined, sseError(quota('GeminiPerDay', '0'), errorInfo, retry)).kind, 'model_unavailable')
  assert.equal(classifyGoogleAiUltraError(undefined, sseError(errorInfo)).kind, 'allowance_limit')
  assert.equal(classifyGoogleAiUltraError(undefined, sseError(retry)).waitSeconds, 301.2)
})

test('Google formats multi-day allowance reset countdowns in days and hours', () => {
  for (const [seconds, expected] of [[86_400, '1d'], [18 * 86_400 + 4 * 3600, '18d 4h']] as const) {
    const decision = classifyGoogleAiUltraError(429, {}, new Headers({ 'Retry-After': String(seconds) }))
    assert.equal(decision.waitSeconds, seconds)
    assert.ok(decision.message.includes(`It resets in ${expected}.`))
  }
})

test('Google classifies all 429 formats and keeps terminal messages free of upstream secrets', () => {
  const now = Date.UTC(2026, 0, 1)
  const retry = new Headers({ 'Retry-After': new Date(now + 5_400_000).toUTCString() })
  const exhaustion = { status: 'RESOURCE_EXHAUSTED', message: 'some echoed secret', details: [quota('GeminiPer30Days', '100')] }
  const cooldown = classifyGoogleAiUltraError(undefined, [exhaustion], retry, now)
  assert.equal(cooldown.kind, 'allowance_limit')
  assert.equal(cooldown.waitSeconds, 5400)
  assert.equal(cooldown.retryable, false)
  assert.match(cooldown.message, /monthly Google AI Ultra allowance.*1h 30m.*Gemini API key/)
  assert.doesNotMatch(cooldown.message, /some echoed secret|upgrade|switch.*model/i)
  for (const body of [
    JSON.stringify({ error: { details: [quota('GeminiPerDay', '0')] } }),
    "event: error\ndata: {\"error\":{\"message\":\"Rate limit exceeded (limit: 0 tokens per month)\"}}\n\n",
    'Please upgrade your tier',
  ]) {
    const decision = classifyGoogleAiUltraError(429, body)
    assert.equal(decision.kind, 'model_unavailable')
    assert.equal(decision.retryable, false)
  }
  for (const body of ['Reached your monthly Gemini allowance', "Reached today's usage limit", 'Rate limit exceeded (requests per day)', { error: { code: 'quota_limit_exceeded' } }]) {
    assert.equal(classifyGoogleAiUltraError(429, body).kind, 'allowance_limit')
  }
  assert.equal(classifyGoogleAiUltraError(429, {}, new Headers({ 'retry-after': '300' })).kind, 'allowance_limit')
  assert.equal(classifyGoogleAiUltraError(429, { error: { details: [detail('RetryInfo', { retryDelay: '301.2s' })] } }).waitSeconds, 301.2)
  assert.deepEqual(classifyGoogleAiUltraError(429, {}).waitSeconds, 15)
  assert.equal(classifyGoogleAiUltraError(429, {}).retryable, true)

  const tracker = new GoogleAllowanceCooldowns()
  tracker.record('a', cooldown, now)
  tracker.record('b', classifyGoogleAiUltraError(429, 'Reached your monthly Gemini allowance'), now)
  assert.equal(tracker.active('a', now + 1000)?.waitSeconds, 5399)
  assert.equal(tracker.active('b', now), undefined)
  assert.equal(tracker.active('a', now + 5_400_000), undefined)
  tracker.record('a', cooldown, now)
  tracker.clear('a')
  assert.equal(tracker.active('a', now), undefined)
})

test('Google classifies auth, entitlement, invalid requests, and server failures explicitly', () => {
  const cases: [number, unknown, string, string, boolean, RegExp][] = [
    [402, {}, 'not_entitled', 'HTTP_402', false, /ai.dev\/ultra/],
    [403, {}, 'not_entitled', 'HTTP_402', false, /Gemini API key/],
    [403, { error: { details: [detail('ErrorInfo', { reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' })] } }, 'scope_missing', 'AUTH', false, /Sign in again/],
    [403, 'Insufficient authentication scopes', 'scope_missing', 'AUTH', false, /Sign in again/],
    [403, { error: { details: [detail('ErrorInfo', { reason: 'SERVICE_DISABLED' })] } }, 'client_or_api_disabled', 'HTTP_403', false, /Generative Language API/],
    [403, 'OAuth client is not authorized', 'client_or_api_disabled', 'HTTP_403', false, /approval/],
    [400, 'User location is not supported', 'region_unsupported', 'HTTP_400', false, /available-regions/],
    [400, 'previous_interaction_id is set', 'stateless_required', 'HTTP_400', false, /stateless/],
    [400, 'This is not supported for per-user quota', 'model_unavailable', 'HTTP_400', false, /Supported models/],
    [400, {}, 'invalid_argument', 'HTTP_400', false, /HTTP 400/],
    [401, {}, 'unauthorized', 'AUTH', false, /7-day/],
    [404, {}, 'not_found', 'HTTP_404', false, /endpoint or model/],
    [503, {}, 'transient', 'SERVER', true, /503/],
    [504, {}, 'transient', 'TIMEOUT', true, /504/],
  ]
  for (const [status, body, kind, code, retryable, message] of cases) {
    const result = classifyGoogleAiUltraError(status, body)
    assert.equal(result.kind, kind)
    assert.equal(result.code, code)
    assert.equal(result.retryable, retryable)
    assert.match(result.message, message)
  }
})

test('401 forces one refresh, and rate and transient retries stay bounded', async () => {
  const seen: (string | null)[] = []
  const unauthorized = await harness(async (_url, init) => {
    seen.push(new Headers(init?.headers).get('authorization'))
    return new Response(null, { status: 401 })
  })
  await assert.rejects(run(unauthorized.adapter.stream(base)), (error: LlmError) => error.code === 'AUTH')
  assert.deepEqual(seen, ['Bearer access', 'Bearer fresh-access'])
  assert.deepEqual(unauthorized.sessions, [['primary', undefined], ['primary', true]])

  for (const status of [429, 503, 504]) {
    let requests = 0
    const failing = await harness(async () => { requests++; return new Response(null, { status }) })
    await assert.rejects(run(failing.adapter.stream(base)), (error: LlmError) => error.failure.status === status)
    assert.equal(requests, 3)
    if (status === 429) assert.ok(failing.waits.every(ms => ms >= 15_000 && ms < 17_000))
    else assert.deepEqual(failing.waits, [2000, 4000])
  }
})

test('monthly allowance fails fast across models and a pool can fall over to another account', async () => {
  const requests: (string | null)[] = []
  const { adapter, cooldowns } = await harness(async (_url, init) => {
    const authorization = new Headers(init?.headers).get('authorization')
    requests.push(authorization)
    if (authorization === 'Bearer access') return new Response('{}', { status: 429, headers: { 'Retry-After': '330' } })
    return sse([completed()])
  })
  const pool = new PoolAdapter({
    adapters: { [provider]: adapter }, health: new PoolHealthRegistry(), usage: new PoolUsageTracker(() => undefined),
    strategy: 'priority', switchMargin: 2, defaultAccount: async () => 'primary',
    families: async () => new Map([[poolKey(provider, model), { members: [
      { provider, account: 'primary', model }, { provider, account: 'secondary', model },
    ] }]]), tiers: {}, onWarn: () => {},
  })
  assert.equal((await run(pool.stream(base))).at(-1)?.type, 'finish')
  assert.deepEqual(requests, ['Bearer access', 'Bearer secondary-token'])
  await assert.rejects(run(adapter.stream({ ...base, model: 'gemini-4-neon' })), /monthly Google AI Ultra allowance/)
  assert.equal(requests.length, 2, 'no second inference when the same account is cooling down')
  cooldowns.clear('primary')
  await assert.rejects(run(adapter.stream(base)), /monthly Google AI Ultra allowance/)
  assert.equal(requests.length, 3)
})
