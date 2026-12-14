import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { ToolCallId } from '../src/compat.js'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import {
  hostSupportsImageOffload,
  imageRequestTarget,
  reactiveImageOffloadCount,
  requiredImageOffloadCount,
  resolveImages,
} from '../src/translate/resolved.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'
import { CLAUDE_IMAGE_LIMIT, CLAUDE_REQUEST_IMAGE_BUDGET, ClaudeAdapter } from '../src/providers/claude.js'
import { COPILOT_API_URL, COPILOT_IMAGE_LIMIT, COPILOT_RESPONSES_URL, CopilotAdapter } from '../src/providers/copilot.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { ClaudeSession, CopilotSession } from '../src/auth/store.js'
import type { CompatibleMessage } from '../src/compat.js'

const LIMIT = { maxEdge: 2000, maxBytes: 3_750_000 }
const WIDE = { attachmentId: 'wide', mediaType: 'image/png', bytes: 9, width: 2560, height: 1215 }
const TALL = { attachmentId: 'tall', mediaType: 'image/png', bytes: 9, width: 1800, height: 2329 }
const SMALL = { attachmentId: 'small', mediaType: 'image/png', bytes: 9, width: 800, height: 600 }

test('offloaded request images remain text without reading attachments or requiring a store', async () => {
  const messages: GenerateOptions['messages'] = [{
    role: 'user',
    content: [{ type: 'image', attachment: { ...SMALL, mediaType: 'image/png', attachmentId: AttachmentId('small') }, offloaded: true }],
  }]
  const { attachments, calls } = store()
  for (const backend of [attachments, undefined]) {
    const result = await resolveImages(messages, backend)
    assert.equal(result[0]?.content.some(block => block.type === 'image'), false)
    assert.match(JSON.stringify(result), /image omitted to fit request image limits/)
  }
  assert.deepEqual(calls, [])
  assert.equal(messages[0]?.content[0]?.type, 'image', 'durable input is not rewritten')
})

test('legacy nested tool images honor offload while retained occurrences still resolve', async () => {
  const attachment = { ...SMALL, mediaType: 'image/png' as const, attachmentId: AttachmentId('small') }
  const messages: CompatibleMessage[] = [{ role: 'user', content: [{
    type: 'tool-result', toolCallId: ToolCallId('call'), content: [
      { type: 'image', attachment, offloaded: true },
      { type: 'image', attachment },
    ],
  }] }]
  const { attachments, calls } = store()
  const result = await resolveImages(messages, attachments)
  assert.deepEqual(calls, ['stored:small'])
  const block = result[0]?.content[0]
  assert.equal(block?.type, 'tool-result')
  if (block?.type !== 'tool-result') throw new Error('missing tool result')
  assert.equal(block.content.filter(part => part.type === 'image').length, 1)
  assert.match(JSON.stringify(block.content[0]), /image omitted/)
})

function withImages(...refs: object[]): Message[] {
  return [{
    id: MessageId('m'),
    role: 'user',
    source: { kind: 'user' },
    content: refs.map(attachment => ({ type: 'image', attachment }) as never),
  }]
}

/** An attachment store recording which read each image took. */
function store(options: { projection?: 'unsupported'; hostPath?: string } = {}) {
  const calls: string[] = []
  const targets: unknown[] = []
  const attachments = {
    imageHostPath: () => {
      if (options.hostPath === 'throw') throw new Error('invalid attachment reference')
      return options.hostPath
    },
    readImage: async (ref: { attachmentId: string }) => {
      calls.push(`stored:${ref.attachmentId}`)
      return { ref, data: new Uint8Array([111]) }
    },
    readImageRequest: async (ref: { attachmentId: string }, target: unknown) => {
      if (options.projection === 'unsupported') throw new Error('The mounted attachment provider cannot derive model-request images.')
      calls.push(`request:${ref.attachmentId}`)
      targets.push(target)
      return { attachment: ref, data: new Uint8Array([115]), mediaType: 'image/jpeg' }
    },
  }
  return { attachments: attachments as never, calls, targets }
}

test('image request targets fit the long edge and carry both host projection shapes', () => {
  // Pre-0.1.7 hosts read maxPixels, 0.1.7+ hosts read width/height, and
  // 0.2.3+ hosts additionally require maxImageBytes/imageTargetBytes.
  assert.deepEqual(imageRequestTarget(WIDE, LIMIT), { width: 2000, height: 949, maxPixels: 1_898_000, maxBytes: 3_750_000, maxImageBytes: 3_750_000, imageTargetBytes: 3_750_000 })
  assert.deepEqual(imageRequestTarget(TALL, LIMIT), { width: 1545, height: 2000, maxPixels: 3_090_000, maxBytes: 3_750_000, maxImageBytes: 3_750_000, imageTargetBytes: 3_750_000 })
  assert.equal(imageRequestTarget({ width: 2000, height: 2000 }, LIMIT), undefined)
  assert.equal(imageRequestTarget(SMALL, LIMIT), undefined)
})

test('a soft byte target re-encodes heavy images at their own size and caps every target', () => {
  const soft = { ...LIMIT, softBytes: 1_000_000 }
  const heavy = { ...SMALL, bytes: 3_000_000 }
  assert.deepEqual(imageRequestTarget(heavy, soft), { width: 800, height: 600, maxPixels: 480_000, maxBytes: 1_000_000, maxImageBytes: 3_750_000, imageTargetBytes: 1_000_000 })
  assert.equal(imageRequestTarget({ ...SMALL, bytes: 1_000_000 }, soft), undefined)
  assert.equal(imageRequestTarget({ width: 800, height: 600 }, soft), undefined, 'unknown size is sent as stored')
  assert.equal(imageRequestTarget(heavy, LIMIT), undefined, 'no soft target keeps the edge-only rule')
  assert.equal(imageRequestTarget(WIDE, soft)?.maxBytes, 1_000_000)
  assert.equal(imageRequestTarget(heavy, { ...LIMIT, softBytes: 5_000_000 }), undefined, 'the soft target never exceeds maxBytes')
  for (const image of [{ ...SMALL, bytes: 4_000_000 }, WIDE]) {
    const target = imageRequestTarget(image, { ...LIMIT, softBytes: 5_000_000 })
    assert.equal(target?.maxBytes, LIMIT.maxBytes)
    assert.equal(target?.maxImageBytes, LIMIT.maxBytes)
    assert.equal(target?.imageTargetBytes, LIMIT.maxBytes)
  }
})

test('Claude re-encodes lossless screenshots over 1MB within the edge limit', async () => {
  assert.equal(CLAUDE_IMAGE_LIMIT.softBytes, 1_000_000)
  const { attachments, calls, targets } = store()
  const heavy = { ...SMALL, attachmentId: 'heavy', bytes: 3_000_000 }
  await resolveImages(withImages(heavy, SMALL), attachments, undefined, CLAUDE_IMAGE_LIMIT)
  assert.deepEqual(calls, ['request:heavy', 'stored:small'])
  assert.deepEqual(targets, [{ width: 800, height: 600, maxPixels: 480_000, maxBytes: 1_000_000, maxImageBytes: CLAUDE_IMAGE_LIMIT.maxBytes, imageTargetBytes: 1_000_000 }])
})

test('offloaded images name a read-only copy when the filesystem maps the host path', async () => {
  const attachment = { ...SMALL, mediaType: 'image/png' as const, attachmentId: AttachmentId('small') }
  const messages: GenerateOptions['messages'] = [{ role: 'user', content: [{ type: 'image', attachment, offloaded: true }] }]
  const { attachments, calls } = store({ hostPath: 'host/small.png' })
  const mapped = await resolveImages(messages, attachments, undefined, undefined, hostPath => `/work/${hostPath}`)
  assert.match(JSON.stringify(mapped), /read-only[^"]*\\"\/work\/host\/small\.png\\"/)
  assert.deepEqual(calls, [], 'an offloaded image is never read back')

  const unmapped = await resolveImages(messages, attachments)
  assert.match(JSON.stringify(unmapped), /No local normalized image path/)
  const outside = await resolveImages(messages, attachments, undefined, undefined, () => undefined)
  assert.match(JSON.stringify(outside), /No local normalized image path/)
  const broken = store({ hostPath: 'throw' })
  const failing = await resolveImages(messages, broken.attachments, undefined, undefined, hostPath => hostPath)
  assert.match(JSON.stringify(failing), /No local normalized image path/, 'a failing lookup keeps the no-path text')
  const throwingMapper = await resolveImages(messages, attachments, undefined, undefined, () => { throw new Error('mapper failed') })
  assert.match(JSON.stringify(throwingMapper), /No local normalized image path/, 'a failing mapper keeps the no-path text')
  const { imageHostPath: _omitted, ...legacy } = attachments as Record<string, unknown>
  const noHostPath = await resolveImages(messages, legacy as never, undefined, undefined, hostPath => hostPath)
  assert.match(JSON.stringify(noHostPath), /No local normalized image path/, 'a store without imageHostPath keeps the no-path text')
})

test('a limited route sends oversized images downscaled and leaves the rest as stored', async () => {
  const { attachments, calls, targets } = store()
  const [message] = await resolveImages(withImages(WIDE, SMALL), attachments, undefined, LIMIT)
  assert.deepEqual(calls, ['request:wide', 'stored:small'])
  assert.deepEqual(targets, [imageRequestTarget(WIDE, LIMIT)])
  assert.deepEqual(message!.content[0], { type: 'image', mediaType: 'image/jpeg', dataBase64: 'cw==' })
  // The reference the model may reuse still names the stored attachment.
  assert.match((message!.content[1] as { text: string }).text, /"attachmentId":"wide","mediaType":"image\/png","bytes":9,"width":2560/)
  assert.deepEqual(message!.content[2], { type: 'image', mediaType: 'image/png', dataBase64: 'bw==' })
})

test('without a limit, or on a host that cannot project, images are sent as stored', async () => {
  const unlimited = store()
  await resolveImages(withImages(WIDE), unlimited.attachments)
  assert.deepEqual(unlimited.calls, ['stored:wide'])
  const unsupported = store({ projection: 'unsupported' })
  const [message] = await resolveImages(withImages(WIDE), unsupported.attachments, undefined, LIMIT)
  assert.deepEqual(unsupported.calls, ['stored:wide'])
  assert.deepEqual(message!.content[0], { type: 'image', mediaType: 'image/png', dataBase64: 'bw==' })
})

/** A Claude adapter on one logged-in account whose requests `fetch` answers. */
function claudeAdapter(attachments: unknown, mapHostPath?: (hostPath: string) => string | undefined) {
  const session: ClaudeSession = { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, scopes: 'scope' }
  const tokens = new AccountTokenManager<ClaudeSession>({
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
  return new ClaudeAdapter({
    models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens,
    discovery: false,
    resolveAttachments: () => attachments as never,
    resolveHostPathMapper: () => mapHostPath,
    resolveCliVersion: async () => '2.1.999',
  })
}

/** Drain one Claude turn with `fetch` stubbed, returning the error and request count. */
async function claudeTurn(messages: Message[], attachments: unknown): Promise<{ error: unknown; fetches: number }> {
  let fetches = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    fetches += 1
    return new Response('{}', { status: 400 })
  }) as typeof globalThis.fetch
  try {
    const options: GenerateOptions = { provider: 'claude', model: 'claude-opus-5-5', messages, maxTokens: 1_000 }
    for await (const _chunk of claudeAdapter(attachments).stream(options)) { /* drain */ }
    return { error: undefined, fetches }
  } catch (error: unknown) {
    return { error, fetches }
  } finally {
    globalThis.fetch = original
  }
}

/** An attachment store whose every image reads back as `bytes` raw bytes. */
function sizedStore(bytes: number) {
  const data = new Uint8Array(bytes)
  return {
    readImage: async (ref: unknown) => ({ ref, data }),
    readImageRequest: async (ref: unknown) => ({ attachment: ref, data, mediaType: 'image/png' }),
  }
}

test('Claude turns send images within the 2000px many-image limit (#110)', async () => {
  const { attachments, calls } = store()
  const { error } = await claudeTurn(withImages(TALL), attachments)
  assert.ok(error instanceof Error)
  assert.deepEqual(calls, ['request:tall'])
})

/** Resolved user turn carrying one inline image per given base64 length. */
function resolvedImages(...lengths: number[]): TranslatableMessage[] {
  return [{ role: 'user', content: lengths.map(length => ({ type: 'image', mediaType: 'image/png', dataBase64: 'A'.repeat(length) })) }]
}

test('a request within the image budget needs no offload', () => {
  assert.equal(requiredImageOffloadCount(resolvedImages(40, 60), 100), 0)
})

test('the oldest images are offloaded until the rest fit the budget', () => {
  assert.equal(requiredImageOffloadCount(resolvedImages(50, 30, 40, 20), 100), 1)
  assert.equal(requiredImageOffloadCount(resolvedImages(10, 10, 90, 20), 100), 3)
})

test('tool-result images count toward the budget and assistant images do not', () => {
  const messages: TranslatableMessage[] = [
    { role: 'assistant', content: resolvedImages(500)[0]!.content },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: ToolCallId('call'), content: resolvedImages(80)[0]!.content }] },
    ...resolvedImages(80),
  ]
  assert.equal(requiredImageOffloadCount(messages, 100), 1)
})

test('this host records image offloads', () => {
  assert.equal(hostSupportsImageOffload(), true)
})

test('Claude asks the host to offload the oldest images instead of sending an oversized request', async () => {
  // 7 images of 3.75MB raw (5MB base64) total 35MB, over the 20MiB budget;
  // offloading the oldest 3 leaves 4 (20MB), which fits.
  const raw = 3_750_000
  const refs = Array.from({ length: 7 }, (_, index) => ({ ...SMALL, attachmentId: `shot${index}`, bytes: raw }))
  const { error, fetches } = await claudeTurn(withImages(...refs), sizedStore(raw))
  assert.equal(fetches, 0, 'nothing is sent before the host offloads')
  assert.ok(error instanceof Error)
  const failure = error as Error & { code?: string; failure?: { offloadImages?: number } }
  assert.equal(failure.code, 'IMAGE_OFFLOAD_REQUIRED')
  const base64 = Math.ceil(raw / 3) * 4
  assert.equal(failure.failure?.offloadImages, 7 - Math.floor(CLAUDE_REQUEST_IMAGE_BUDGET / base64))
})

test('Claude passes the host-path mapper to offloaded image placeholders', async () => {
  const attachment = { ...SMALL, mediaType: 'image/png' as const, attachmentId: AttachmentId('small') }
  const messages: Message[] = [{ id: MessageId('m'), role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment, offloaded: true } as never] }]
  const { attachments } = store({ hostPath: 'host/small.png' })
  let body = ''
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    body = String(init?.body ?? '')
    return new Response('{}', { status: 400 })
  }) as typeof globalThis.fetch
  try {
    const options: GenerateOptions = { provider: 'claude', model: 'claude-opus-5-5', messages, maxTokens: 1_000 }
    await assert.rejects(async () => {
      for await (const _chunk of claudeAdapter(attachments, hostPath => `/work/${hostPath}`).stream(options)) { /* drain */ }
    })
  } finally {
    globalThis.fetch = original
  }
  assert.match(body, /read-only[^"]*\\"\/work\/host\/small\.png\\"/)
})

test('Claude sends a request whose images fit the budget', async () => {
  const refs = Array.from({ length: 3 }, (_, index) => ({ ...SMALL, attachmentId: `shot${index}`, bytes: 1_000_000 }))
  const { error, fetches } = await claudeTurn(withImages(...refs), sizedStore(1_000_000))
  assert.equal(fetches, 1)
  assert.notEqual((error as { code?: string }).code, 'IMAGE_OFFLOAD_REQUIRED')
})

const COPILOT_WIRES = [
  { wire: 'chat-completions', model: 'gemini-4-neon', url: COPILOT_API_URL },
  { wire: 'responses', model: 'gpt-5.6', url: COPILOT_RESPONSES_URL },
] as const

interface CopilotTurnCall {
  url: string
  headers: Record<string, string>
  body: string
}

interface CopilotTurnOptions {
  model?: 'gemini-4-neon' | 'gpt-5.6'
  mapHostPath?: ((hostPath: string) => string | undefined) | undefined
  onRefresh?: ((session: CopilotSession) => Promise<CopilotSession>) | undefined
  fetchFn?: ((url: unknown, init?: unknown) => Promise<Response>) | undefined
}

/** A Copilot adapter on one logged-in account whose requests `fetch` answers. */
function copilotAdapter(attachments: unknown, options: CopilotTurnOptions = {}) {
  let session: CopilotSession = { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000 }
  const tokens = new AccountTokenManager<CopilotSession>({
    provider: 'copilot',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: async (current) => {
        session = options.onRefresh === undefined ? current : await options.onRefresh(current)
        return session
      },
      isPermanent: () => false,
    }),
    io: {
      list: () => Promise.resolve([{ key: 'acct', session }]),
      get: () => Promise.resolve(session),
      save: (_account, next) => {
        session = next
        return Promise.resolve()
      },
      remove: () => Promise.resolve(),
    },
  })
  return new CopilotAdapter({
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', wire: 'chat-completions', inputModalities: ['text', 'image'] },
      { id: 'gpt-5.6', name: 'GPT 5.6', wire: 'responses', inputModalities: ['text', 'image'] },
    ],
    streamIdleTimeoutMs: 1000,
    tokens,
    discovery: false,
    fetchFn: (options.fetchFn ?? (async () => new Response('["1.107.0"]', { status: 200 }))) as never,
    resolveAttachments: () => attachments as never,
    resolveHostPathMapper: () => options.mapHostPath,
  })
}

/** Drain one Copilot turn with `fetch` stubbed, returning the error, request count, and captured calls. */
async function copilotTurn(
  messages: Message[],
  attachments: unknown,
  statusOrRespond: number | ((call: CopilotTurnCall, index: number) => Response),
  options: CopilotTurnOptions = {},
): Promise<{ error: unknown; fetches: number; body: string; calls: CopilotTurnCall[] }> {
  const calls: CopilotTurnCall[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value })
    const call: CopilotTurnCall = { url, headers, body: String(init?.body ?? '') }
    const index = calls.length
    calls.push(call)
    if (typeof statusOrRespond === 'function') return statusOrRespond(call, index)
    return new Response(statusOrRespond === 413 ? 'Request Entity Too Large\n' : '{}', { status: statusOrRespond })
  }
  try {
    const generate: GenerateOptions = {
      provider: 'copilot',
      model: options.model ?? 'gemini-4-neon',
      messages,
      maxTokens: 1_000,
    }
    for await (const _chunk of copilotAdapter(attachments, options).stream(generate)) { /* drain */ }
    return { error: undefined, fetches: calls.length, body: calls.at(-1)?.body ?? '', calls }
  } catch (error: unknown) {
    return { error, fetches: calls.length, body: calls.at(-1)?.body ?? '', calls }
  } finally {
    globalThis.fetch = original
  }
}

/** An attachment store whose images read back with per-attachment byte sizes. */
function sizedStoreById(sizes: Record<string, number>, options: { hostPathPrefix?: string } = {}) {
  return {
    imageHostPath: (ref: { attachmentId: string }) =>
      options.hostPathPrefix === undefined ? undefined : `${options.hostPathPrefix}/${ref.attachmentId}.png`,
    readImage: async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array(sizes[ref.attachmentId] ?? 1) }),
    readImageRequest: async (ref: { attachmentId: string }) => ({
      attachment: ref,
      data: new Uint8Array(sizes[ref.attachmentId] ?? 1),
      mediaType: 'image/png',
    }),
  }
}

/** Simulate the host's image-offload executor marking the oldest `count` retained input images `offloaded: true`. */
function markOldestImagesOffloaded(messages: readonly Message[], count: number): Message[] {
  let remaining = count
  return messages.map((message) => {
    if (message.role === 'assistant' || remaining <= 0) return message
    return {
      ...message,
      content: message.content.map((block) => {
        if (block.type === 'image' && block.offloaded !== true && remaining > 0) {
          remaining -= 1
          return { ...block, offloaded: true as const }
        }
        return block
      }),
    }
  })
}

/** A 413 Response whose stream records whether the adapter cancelled its body. */
function tracked413Response(): { response: Response; cancelled: () => boolean } {
  let didCancel = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('Request Entity Too Large\n'))
    },
    // A regression that reads the error body instead of cancelling must also settle.
    pull(controller) {
      controller.close()
    },
    cancel() {
      didCancel = true
    },
  })
  return {
    response: new Response(body, { status: 413 }),
    cancelled: () => didCancel,
  }
}

test('reactiveImageOffloadCount targets half the bytes but keeps the newest image for one retry', () => {
  // Zero retained input images (text-only or assistant-only).
  assert.equal(reactiveImageOffloadCount([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]), 0)
  assert.equal(reactiveImageOffloadCount([{ role: 'assistant', content: resolvedImages(500)[0]!.content }]), 0)
  // A single retained image still offloads on 413.
  assert.equal(reactiveImageOffloadCount(resolvedImages(100)), 1)
  assert.equal(reactiveImageOffloadCount(resolvedImages(0)), 1)
  // Evenly sized histories halve in O(log N) retries.
  assert.equal(reactiveImageOffloadCount(resolvedImages(100, 100)), 1)
  assert.equal(reactiveImageOffloadCount(resolvedImages(100, 100, 100, 100)), 2)
  // When the latest image dominates the byte total, cap at N - 1 so it stays visible for one retry.
  assert.equal(reactiveImageOffloadCount(resolvedImages(10, 100)), 1, 'dominant latest image with N = 2 caps at N - 1')
  assert.equal(reactiveImageOffloadCount(resolvedImages(10, 10, 10, 100)), 3, 'dominant latest image with N = 4 caps at N - 1')
  assert.equal(reactiveImageOffloadCount(resolvedImages(100, 10, 10, 10)), 1, 'a single dominant oldest image alone clears half')
  // Assistant images are skipped; tool-result images are counted in request order.
  const messages: TranslatableMessage[] = [
    { role: 'assistant', content: resolvedImages(500)[0]!.content },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: ToolCallId('call'), content: resolvedImages(60)[0]!.content }] },
    ...resolvedImages(40),
  ]
  assert.equal(reactiveImageOffloadCount(messages), 1)
  const dominantLatestToolAndUser: TranslatableMessage[] = [
    { role: 'assistant', content: resolvedImages(500)[0]!.content },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: ToolCallId('call'), content: resolvedImages(10)[0]!.content }] },
    ...resolvedImages(100),
  ]
  assert.equal(reactiveImageOffloadCount(dominantLatestToolAndUser), 1)
})

test('Copilot downscales oversized and heavy images using COPILOT_IMAGE_LIMIT', async () => {
  for (const { model, url } of COPILOT_WIRES) {
    const { attachments, calls: storeCalls, targets } = store()
    const heavy = { ...SMALL, attachmentId: 'heavy', bytes: 2_500_000 }
    const { calls } = await copilotTurn(withImages(TALL, heavy, SMALL), attachments, 400, { model })
    assert.equal(calls[0]?.url, url)
    assert.deepEqual(storeCalls, ['request:tall', 'request:heavy', 'stored:small'])
    assert.deepEqual(targets, [
      imageRequestTarget(TALL, COPILOT_IMAGE_LIMIT),
      imageRequestTarget(heavy, COPILOT_IMAGE_LIMIT),
    ])
  }
})

test('Copilot converts HTTP 413 with retained images into IMAGE_OFFLOAD_REQUIRED on chat-completions and responses', async () => {
  for (const { model, url } of COPILOT_WIRES) {
    const refs = Array.from({ length: 4 }, (_, index) => ({ ...SMALL, attachmentId: `shot${index}`, bytes: 500_000 }))
    const tracked = tracked413Response()
    const { error, fetches, calls } = await copilotTurn(withImages(...refs), sizedStore(500_000), () => tracked.response, { model })
    assert.equal(fetches, 1)
    assert.equal(calls[0]?.url, url)
    assert.equal(tracked.cancelled(), true, '413 response body is cancelled before throwing IMAGE_OFFLOAD_REQUIRED')
    assert.ok(error instanceof Error)
    const failure = error as Error & { code?: string; failure?: { status?: number; offloadImages?: number } }
    assert.equal(failure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(failure.failure?.status, 413)
    assert.equal(failure.failure?.offloadImages, 2)
  }
})

test('Copilot preserves HTTP_413 when no retained input images exist to offload', async () => {
  for (const { model, url } of COPILOT_WIRES) {
    const textOnly: Message[] = [{
      id: MessageId('m'),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'huge text without images' }],
    }]
    const { error, fetches, calls } = await copilotTurn(textOnly, store().attachments, 413, { model })
    assert.equal(fetches, 1)
    assert.equal(calls[0]?.url, url)
    assert.ok(error instanceof Error)
    const failure = error as Error & { code?: string; failure?: { offloadImages?: number } }
    assert.equal(failure.code, 'HTTP_413')
    assert.equal(failure.failure?.offloadImages, undefined)

    // Already-offloaded images also leave nothing left to offload.
    const attachment = { ...SMALL, mediaType: 'image/png' as const, attachmentId: AttachmentId('small') }
    const allOffloaded: Message[] = [{
      id: MessageId('m2'),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment, offloaded: true } as never],
    }]
    const second = await copilotTurn(
      allOffloaded,
      store({ hostPath: 'host/small.png' }).attachments,
      413,
      { model, mapHostPath: hostPath => `/work/${hostPath}` },
    )
    assert.equal(second.calls[0]?.url, url)
    assert.equal((second.error as { code?: string }).code, 'HTTP_413')
    assert.match(second.body, /read-only[^"]*\\"\/work\/host\/small\.png\\"/)
  }
})

test('Copilot repeated 413 with dominant latest image and host-marked omissions keeps the newest image for one retry before offloading it', async () => {
  for (const { model, url } of COPILOT_WIRES) {
    const refs = [
      { ...SMALL, attachmentId: AttachmentId('shot0'), mediaType: 'image/png' as const, bytes: 50_000 },
      { ...SMALL, attachmentId: AttachmentId('shot1'), mediaType: 'image/png' as const, bytes: 50_000 },
      { ...SMALL, attachmentId: AttachmentId('shot2'), mediaType: 'image/png' as const, bytes: 50_000 },
      { ...SMALL, attachmentId: AttachmentId('latest'), mediaType: 'image/png' as const, bytes: 500_000 },
    ]
    const attachments = sizedStoreById(
      { shot0: 50_000, shot1: 50_000, shot2: 50_000, latest: 500_000 },
      { hostPathPrefix: 'host' },
    )
    const mapHostPath = (hostPath: string): string => `/work/${hostPath}`
    let messages = withImages(...refs)

    // Attempt 1: 4 retained images with a dominant latest image -> cap at N - 1 = 3.
    const first413 = tracked413Response()
    const first = await copilotTurn(messages, attachments, () => first413.response, { model, mapHostPath })
    assert.equal(first.fetches, 1)
    assert.equal(first.calls[0]?.url, url)
    assert.equal(first.calls[0]?.headers['copilot-vision-request'], 'true')
    assert.equal((first.body.match(/data:image\/png;base64,/g) ?? []).length, 4)
    assert.equal(first413.cancelled(), true)
    const firstFailure = first.error as Error & { code?: string; failure?: { status?: number; offloadImages?: number } }
    assert.equal(firstFailure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(firstFailure.failure?.status, 413)
    assert.equal(firstFailure.failure?.offloadImages, 3)

    // Host marks the oldest 3 images offloaded; Attempt 2 retries with only the newest image inline.
    messages = markOldestImagesOffloaded(messages, firstFailure.failure!.offloadImages!)
    const second413 = tracked413Response()
    const second = await copilotTurn(messages, attachments, () => second413.response, { model, mapHostPath })
    assert.equal(second.fetches, 1)
    assert.equal(second.calls[0]?.url, url)
    assert.equal(second.calls[0]?.headers['copilot-vision-request'], 'true')
    assert.equal((second.body.match(/data:image\/png;base64,/g) ?? []).length, 1)
    assert.match(second.body, /read-only[^"]*\\"\/work\/host\/shot0\.png\\"/)
    assert.match(second.body, /read-only[^"]*\\"\/work\/host\/shot1\.png\\"/)
    assert.match(second.body, /read-only[^"]*\\"\/work\/host\/shot2\.png\\"/)
    assert.doesNotMatch(second.body, /\/work\/host\/latest\.png/)
    assert.equal(second413.cancelled(), true)
    const secondFailure = second.error as Error & { code?: string; failure?: { status?: number; offloadImages?: number } }
    assert.equal(secondFailure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(secondFailure.failure?.status, 413)
    assert.equal(secondFailure.failure?.offloadImages, 1)

    // Host marks the final image offloaded; Attempt 3 has 0 retained images and falls back to HTTP_413.
    messages = markOldestImagesOffloaded(messages, secondFailure.failure!.offloadImages!)
    const third = await copilotTurn(messages, attachments, 413, { model, mapHostPath })
    assert.equal(third.fetches, 1)
    assert.equal(third.calls[0]?.url, url)
    assert.equal(third.calls[0]?.headers['copilot-vision-request'], undefined)
    assert.equal((third.body.match(/data:image\/png;base64,/g) ?? []).length, 0)
    assert.match(third.body, /read-only[^"]*\\"\/work\/host\/latest\.png\\"/)
    const thirdFailure = third.error as Error & { code?: string; failure?: { status?: number; offloadImages?: number } }
    assert.equal(thirdFailure.code, 'HTTP_413')
    assert.equal(thirdFailure.failure?.status, 413)
    assert.equal(thirdFailure.failure?.offloadImages, undefined)
  }
})

test('Copilot retries 401 with forced refresh and still converts a subsequent 413 into IMAGE_OFFLOAD_REQUIRED', async () => {
  for (const [wireIndex, { model, url }] of COPILOT_WIRES.entries()) {
    const refs = [
      { ...SMALL, attachmentId: AttachmentId('shot0'), mediaType: 'image/png' as const, bytes: 50_000 },
      { ...SMALL, attachmentId: AttachmentId('latest'), mediaType: 'image/png' as const, bytes: 500_000 },
    ]
    const attachments = sizedStoreById({ shot0: 50_000, latest: 500_000 })
    const refreshedVersion = `1.108.${wireIndex + 1}`
    let refreshes = 0
    let vscodeFetches = 0
    let vscodeFetchesAt401 = 0
    const tracked413 = tracked413Response()
    const { error, fetches, calls } = await copilotTurn(
      withImages(...refs),
      attachments,
      (_call, index) => {
        if (index === 0) {
          vscodeFetchesAt401 = vscodeFetches
          return new Response('IDE token expired', { status: 401 })
        }
        return tracked413.response
      },
      {
        model,
        onRefresh: async (session) => {
          refreshes += 1
          return { ...session, accessToken: 'at-refreshed' }
        },
        fetchFn: async () => {
          vscodeFetches += 1
          return new Response(JSON.stringify([refreshedVersion]), { status: 200 })
        },
      },
    )
    assert.equal(fetches, 2)
    assert.deepEqual(calls.map(call => call.url), [url, url])
    assert.deepEqual(calls.map(call => call.headers.authorization), ['Bearer at', 'Bearer at-refreshed'])
    assert.equal(refreshes, 1)
    assert.equal(vscodeFetches, vscodeFetchesAt401 + 1, '401 forces a VS Code version refresh')
    assert.equal(calls[1]?.headers['editor-version'], `vscode/${refreshedVersion}`)
    assert.equal(tracked413.cancelled(), true)
    assert.ok(error instanceof Error)
    const failure = error as Error & { code?: string; failure?: { status?: number; offloadImages?: number } }
    assert.equal(failure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(failure.failure?.status, 413)
    assert.equal(failure.failure?.offloadImages, 1)
  }
})
