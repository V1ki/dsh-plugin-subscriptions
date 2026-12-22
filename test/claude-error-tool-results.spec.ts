/**
 * Failed tool results that carry images, on the Claude wire. The Messages API
 * refuses a request (HTTP 400) whose tool_result has `is_error: true` and holds
 * anything but text, or nothing at all, and a refused result stays in the
 * history, so every later request fails too. The request builder must send such
 * a result as one string, its texts on separate lines, move its images behind
 * the tool results of the same user message, and leave successful results as
 * they were. Every request built here goes through one validity check
 * ({@link assertSendable}). No network.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../src/compat.js'
import type { CompatibleMessage } from '../src/compat.js'
import type { AnthropicMessage } from '../src/translate/anthropic.js'
import { resolveImages } from '../src/translate/resolved.js'
import type { ResolvedImagePart, TranslatableBlock, TranslatableMessage } from '../src/translate/resolved.js'
import { claudeRequestBody } from '../src/providers/claude.js'

type WireBlock = Record<string, unknown>

/** What the Messages API accepts in `tool_use.id` and `tool_result.tool_use_id`. */
const ACCEPTED_ID = /^[a-zA-Z0-9_-]+$/
/** Anthropic's limit on `cache_control` marks in one request. */
const MAX_CACHE_MARKS = 4
const CALL = 'call_1'
/**
 * What a failed result without readable text is sent as. Spelled out, not imported:
 * requests already sent hold this exact text, so changing it rewrites their
 * cached prefix and must be a deliberate change.
 */
const NO_TEXT_PLACEHOLDER = 'The tool call failed. No text is available from its result.'

function text(value: string): { type: 'text'; text: string } {
  return { type: 'text', text: value }
}

/** A resolved image whose bytes are its name, so every image is distinguishable on the wire. */
function image(name: string, mediaType = 'image/png'): ResolvedImagePart {
  return { type: 'image', mediaType, dataBase64: Buffer.from(name).toString('base64') }
}

function user(...content: TranslatableBlock[]): TranslatableMessage {
  return { role: 'user', content, source: { kind: 'user' } }
}

function assistant(...content: TranslatableBlock[]): TranslatableMessage {
  return { role: 'assistant', content, source: { kind: 'model', provider: 'openai-codex', model: 'gpt-6.1-sol' } }
}

function calls(...ids: string[]): TranslatableMessage {
  return assistant(...ids.map(id => ({ type: 'tool-call' as const, id: ToolCallId(id), name: 'bash', arguments: '{}' })))
}

type ResultBuilder = (id: string, content: readonly TranslatableBlock[], isError?: boolean) => TranslatableMessage

/** The two forms a tool result reaches the translator in; `isError` undefined leaves the key out. */
const FORMS: Record<string, ResultBuilder> = {
  'tool-role message': (id, content, isError) => ({
    role: 'tool', toolCallId: id, content, source: { kind: 'tool', callId: ToolCallId(id) }, ...isError === undefined ? {} : { isError },
  }),
  'legacy tool-result block': (id, content, isError) => ({
    role: 'user',
    content: [{ type: 'tool-result', toolCallId: ToolCallId(id), content, ...isError === undefined ? {} : { isError } }],
    source: { kind: 'tool', callId: ToolCallId(id) },
  }),
}

function wireImage(part: ResolvedImagePart): WireBlock {
  return { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.dataBase64 } }
}

/** The blocks a failed result's images are sent as: a label naming the wire id, then the images. */
function moved(id: string, ...images: ResolvedImagePart[]): WireBlock[] {
  return [text(`Images from tool result ${id}:`), ...images.map(wireImage)]
}

function wire(body: Record<string, unknown>): AnthropicMessage[] {
  return body.messages as AnthropicMessage[]
}

function ofType(message: AnthropicMessage | undefined, type: string): WireBlock[] {
  return message?.content.filter(block => block.type === type) ?? []
}

/**
 * The rules the API enforces on tool results and cache marks, over a whole
 * request. A failed result must also be one string that is not blank.
 */
function assertSendable(body: Record<string, unknown>): void {
  for (const [index, message] of wire(body).entries()) {
    assert.ok(message.content.length > 0, `messages.${index} is empty`)
    const results = ofType(message, 'tool_result')
    assert.deepEqual(message.content.slice(0, results.length), results, `messages.${index}: tool results form one leading run`)
    const previous = message.role === 'user' ? wire(body)[index - 1] : undefined
    assert.deepEqual(
      results.map(block => block.tool_use_id).sort(),
      ofType(previous, 'tool_use').map(block => block.id).sort(),
      `messages.${index} answers every call of the message before it once`,
    )
    for (const result of results) {
      assert.match(String(result.tool_use_id), ACCEPTED_ID)
      if ('is_error' in result) {
        assert.equal(result.is_error, true)
        assert.ok(typeof result.content === 'string', 'a failed result is one string')
        assert.notEqual(result.content.trim(), '', 'a failed result is not blank')
      }
    }
  }
  assert.ok(JSON.stringify(body).split('"cache_control"').length - 1 <= MAX_CACHE_MARKS, 'too many cache_control marks')
}

/** Build the request body for a history; it must be sendable and must not touch the history. */
function build(messages: readonly TranslatableMessage[], extra: Partial<GenerateOptions<string>> = {}): Record<string, unknown> {
  const before = structuredClone(messages)
  const options: GenerateOptions<string> = {
    provider: 'claude', model: 'claude-opus-5-5', messages: messages as unknown as Message[], system: 'You are a coding agent.',
    tools: [{ name: 'bash', description: 'run a command', parameters: { type: 'object' } }], ...extra,
  }
  const body = claudeRequestBody(options, messages, 32_000)
  assert.deepEqual(messages, before, 'the input messages are not mutated')
  assertSendable(body)
  return body
}

/** The messages {@link build} sends, without cache marks: those move as the conversation grows. */
function send(messages: readonly TranslatableMessage[], extra?: Partial<GenerateOptions<string>>): AnthropicMessage[] {
  return wire(build(messages, extra)).map(message => ({
    role: message.role,
    content: message.content.map(({ cache_control: _mark, ...block }) => block),
  }))
}

/**
 * What follows the tool results of a user message: each failed result's label
 * and images as one unbroken group, in order. Blocks the user sent alongside
 * may sit before, between or after the groups, but never inside one.
 */
function assertFollowUps(message: AnthropicMessage, groups: WireBlock[][], userBlocks: WireBlock[] = []): void {
  const rest = message.content.slice(ofType(message, 'tool_result').length)
  const allowed = Array.from({ length: groups.length + 1 }, (_, at) => [...groups.slice(0, at), userBlocks, ...groups.slice(at)].flat())
  if (!allowed.some(blocks => isDeepStrictEqual(rest, blocks))) assert.deepEqual(rest, allowed[groups.length])
}

const PNG = image('first')
const JPEG = image('second', 'image/jpeg')

const ATTACHMENT_REF = { attachmentId: 'image-1', mediaType: 'image/png', bytes: 5, width: 1, height: 1 }
const ATTACHMENT = { type: 'image', attachment: ATTACHMENT_REF } as unknown as TranslatableBlock
/** resolveImages adds this text right behind each image, for the image tools. */
const REFERENCE = `Image reference (for image_generate.referenceImages): ${JSON.stringify(ATTACHMENT_REF)}`

/** Failed results as stored, and the exact text each is sent as: the reference counts as text, so none needs the placeholder. */
const STORED_FAILURES: { name: string; content: TranslatableBlock[]; failed: string }[] = [
  { name: 'text and an image', content: [text('screenshot failed'), ATTACHMENT], failed: `screenshot failed\n${REFERENCE}` },
  { name: 'only an image', content: [ATTACHMENT], failed: REFERENCE },
  { name: 'an error, an image and a line break', content: [text('Error: exit code 1'), ATTACHMENT, text('\n')], failed: `Error: exit code 1\n${REFERENCE}\n\n` },
]

/**
 * Content partitions and boundaries, with the exact wire content of a
 * successful result (`sent`) and of a failed one (`failed`).
 */
const CONTENTS: { name: string; content: TranslatableBlock[]; sent: string | WireBlock[]; failed: string }[] = [
  { name: 'empty content', content: [], sent: '', failed: NO_TEXT_PLACEHOLDER },
  { name: 'zero-length text', content: [text(''), text('')], sent: '', failed: NO_TEXT_PLACEHOLDER },
  { name: 'whitespace-only text', content: [text(' \n')], sent: ' \n', failed: NO_TEXT_PLACEHOLDER },
  { name: 'several whitespace-only texts', content: [text(' '), text('\t\n')], sent: ' \t\n', failed: NO_TEXT_PLACEHOLDER },
  { name: 'text', content: [text('exit '), text('code 1')], sent: 'exit code 1', failed: 'exit \ncode 1' },
  { name: 'zero-length text between texts', content: [text('exit'), text(''), text('code 1')], sent: 'exitcode 1', failed: 'exit\ncode 1' },
  { name: 'whitespace-only texts around text', content: [text(' '), text('failed'), text('\n')], sent: ' failed\n', failed: ' \nfailed\n\n' },
  { name: 'one image', content: [PNG], sent: [wireImage(PNG)], failed: NO_TEXT_PLACEHOLDER },
  {
    name: 'zero-length text and images',
    content: [text(''), PNG, JPEG],
    sent: [wireImage(PNG), wireImage(JPEG)],
    failed: NO_TEXT_PLACEHOLDER,
  },
  { name: 'a line break and an image', content: [PNG, text('\n')], sent: [wireImage(PNG), text('\n')], failed: NO_TEXT_PLACEHOLDER },
  {
    name: 'text and one image',
    content: [text('exit '), text('code 1'), PNG],
    sent: [text('exit '), text('code 1'), wireImage(PNG)],
    failed: 'exit \ncode 1',
  },
  {
    name: 'an error, an image and a line break',
    content: [text('Error: exit code 1'), PNG, text('\n')],
    sent: [text('Error: exit code 1'), wireImage(PNG), text('\n')],
    failed: 'Error: exit code 1\n\n',
  },
  {
    name: 'interleaved text and images',
    content: [JPEG, text('before'), PNG, text('after')],
    sent: [wireImage(JPEG), text('before'), wireImage(PNG), text('after')],
    failed: 'before\nafter',
  },
]

for (const [form, result] of Object.entries(FORMS)) {
  for (const { name, content, sent, failed } of CONTENTS) {
    const history = (isError?: boolean) => [user(text('go')), calls(CALL), result(CALL, content, isError)]

    test(`${form}, ${name}: a successful result is sent unchanged`, () => {
      for (const isError of [false, undefined]) {
        assert.deepEqual(send(history(isError))[2].content, [{ type: 'tool_result', tool_use_id: CALL, content: sent }])
      }
    })

    test(`${form}, ${name}: a failed result is sent as one string, its images behind it`, () => {
      const messages = send(history(true))
      const images = content.filter(part => part.type === 'image') as ResolvedImagePart[]
      assert.deepEqual(messages[2].content[0], { type: 'tool_result', tool_use_id: CALL, content: failed, is_error: true })
      assertFollowUps(messages[2], images.length === 0 ? [] : [moved(CALL, ...images)])
      assert.deepEqual(send(history(true)), messages, 'the same history always builds the same request')
    })
  }

  test(`${form}: parallel results stay one leading run whichever of them failed`, () => {
    const ids = ['call_a', 'call_b', 'call_c']
    const notice = [text('also check the logs'), image('sent by the user')]
    for (let mask = 0; mask < 2 ** ids.length; mask++) {
      const failed = ids.filter((_, index) => (mask & 2 ** index) !== 0)
      const [first, ...others] = ids.map(id => result(id, [text(`output of ${id}`), image(id)], failed.includes(id)))
      for (const spliced of [[], notice]) {
        const splice = spliced.length === 0 ? [] : [user(...spliced)]
        const reply = send([user(text('go')), calls(...ids), first, ...splice, ...others])[2]
        for (const sent of ofType(reply, 'tool_result')) {
          const id = String(sent.tool_use_id)
          assert.equal(sent.is_error, failed.includes(id) ? true : undefined)
          if (failed.includes(id)) assert.equal(sent.content, `output of ${id}`)
          else assert.deepEqual(sent.content, [text(`output of ${id}`), wireImage(image(id))])
        }
        assertFollowUps(reply, failed.map(id => moved(id, image(id))), spliced.map(part => part.type === 'image' ? wireImage(part) : part))
      }
    }
  })

  test(`${form}: a history that already holds failed image results is sendable, compaction included`, () => {
    const history = [
      user(text('go')), calls('call_a'), result('call_a', [text('first failure'), PNG], true),
      assistant(text('trying again')), user(text('go on')), calls('call_b'), result('call_b', [JPEG], true),
      assistant(text('both failed')), user(text('summarize')),
    ]
    const messages = send(history)
    assertFollowUps(messages[2], [moved('call_a', PNG)])
    assertFollowUps(messages[6], [moved('call_b', JPEG)])
    assert.deepEqual(send(history, { purpose: 'compaction' }), messages, 'a compaction request follows the same rules')

    // Every request of this session, from the first failure on, is a byte-identical prefix of the last one.
    for (const [end, message] of history.entries()) {
      if (message.role !== 'assistant') continue
      const earlier = send(history.slice(0, end))
      assert.equal(JSON.stringify(messages.slice(0, earlier.length)), JSON.stringify(earlier))
    }
  })

  test(`${form}: the last cache mark lands on a moved image`, () => {
    const steps = Array.from({ length: 20 }, (_, step) => `call_${step}`)
    const long = steps.flatMap(id => [calls(id), result(id, [text('failed'), image(id)], true)])
    const wide = [calls(CALL), result(CALL, [text('failed'), ...steps.map(name => image(name))], true)]
    for (const history of [long, wide]) {
      const last = wire(build([user(text('go')), ...history])).at(-1)?.content.at(-1)
      assert.deepEqual(last, { ...wireImage(image(steps.at(-1)!)), cache_control: { type: 'ephemeral' } })
    }
  })

  for (const { name, content, failed } of STORED_FAILURES) {
    test(`${form}: a stored failed result with ${name} reaches the request through resolveImages`, async () => {
      const stored = [user(text('go')), calls(CALL), result(CALL, content, true)] as CompatibleMessage[]
      const before = structuredClone(stored)
      const resolved = await resolveImages(stored, {
        readImage: async () => ({ ref: ATTACHMENT_REF, data: new Uint8Array(Buffer.from('first')) }),
      } as never)
      const reply = send(resolved)[2]
      assert.deepEqual(reply.content[0], { type: 'tool_result', tool_use_id: CALL, content: failed, is_error: true })
      assertFollowUps(reply, [moved(CALL, PNG)])
      assert.deepEqual(stored, before)
    })
  }
}

test('the image label names the id sent on the wire, however the result names its call', () => {
  const id = 'call_1|fc_1'
  const failure = { content: [text('failed'), PNG], isError: true }
  const results: TranslatableMessage[] = [
    ...Object.values(FORMS).map(result => result(id, failure.content, failure.isError)),
    { role: 'tool', tool_call_id: id, ...failure },
    { role: 'tool', source: { kind: 'tool', callId: ToolCallId(id) }, ...failure },
  ]
  for (const result of results) {
    const messages = send([user(text('go')), calls(id), result])
    const wireId = String(messages[1].content[0].id)
    assert.notEqual(wireId, id)
    assertFollowUps(messages[2], [moved(wireId, PNG)])
  }
})

test('one legacy user message holding several results and its own text keeps the results in front', () => {
  const legacy = FORMS['legacy tool-result block']
  const note = text('context between the results')
  const [failed, succeeded, failedAgain] = [
    legacy('call_a', [text('failed'), PNG], true), legacy('call_b', [JPEG]), legacy('call_c', [JPEG, PNG], true),
  ]
  const packed = user(...failed.content, note, ...succeeded.content, ...failedAgain.content)
  const reply = send([user(text('go')), calls('call_a', 'call_b', 'call_c'), packed])[2]
  assert.deepEqual(reply.content.find(block => block.tool_use_id === 'call_b')?.content, [wireImage(JPEG)])
  assertFollowUps(reply, [moved('call_a', PNG), moved('call_c', JPEG, PNG)], [note])
})
