/**
 * Blank text in Claude requests: what is left out, what is kept, and which
 * histories are refused before anything is sent.
 *
 * Blank text has no non-whitespace character. DSH records a withdrawn
 * system-prompt section as an empty text block, and stored histories hold blank
 * text next to tool calls (other providers write it). Anthropic answers HTTP 400
 * to such blocks and to a cache mark on one. The rules covered here:
 *
 * - System, user and assistant text: a blank block is not sent; other text is
 *   sent verbatim. A message left with nothing is omitted and its same-role
 *   neighbours merge.
 * - Tool results are data: always sent. A successful result keeps its whitespace
 *   as the verbatim joined text, or, with an image, as an array that leaves out
 *   only zero-length text. A failed result is one non-blank string (blank text
 *   becomes a fixed sentence); its images ride after the `tool_result` blocks.
 * - A request with no content, one whose blank first or last user-side turn would
 *   leave an assistant message there, and a prefill the model refuses fail with
 *   INVALID_REQUEST instead of being sent.
 * - An assistant message of which nothing is sent, whatever it holds, is not the
 *   turn a history starts or ends with.
 * - Signed thinking is replayed up to the first blank text of its response, not
 *   after it: its signature covers text that is no longer sent.
 * - At most four cache marks, never on blank text. No network.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { BlockAssembler, LlmError, MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { ClaudeSession } from '../src/auth/store.js'
import { ToolCallId } from '../src/compat.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { ClaudeAdapter, claudeRequest, claudeRequestBody } from '../src/providers/claude.js'
import {
  AnthropicStreamTranslator,
  assembleAnthropicMessages,
  cacheControl,
  CACHE_BLOCK_STRIDE as STRIDE,
  CLAUDE_CODE_IDENTITY,
  markMessageCache,
  MESSAGE_CACHE_BREAKPOINTS,
  requestBaseDigest,
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  toAnthropicMessages,
  toAnthropicSystem,
} from '../src/translate/anthropic.js'
import type { AnthropicMessage, AnthropicStreamEvent, PromptCacheTtl, ThinkingBinding } from '../src/translate/anthropic.js'
import type { ResolvedImagePart, TranslatableMessage } from '../src/translate/resolved.js'

type Block = Record<string, unknown>

/** Anthropic's limit on `cache_control` marks in one request. */
const MAX_REQUEST_MARKS = 4
const MAX_TOKENS = 32_000
/** Refuses a conversation that ends with an assistant message. */
const MODEL = 'claude-opus-5'
/** Accepts one (prefill). */
const PREFILL_MODEL = 'claude-opus-4-5-20251101'
const TTLS: readonly (PromptCacheTtl | undefined)[] = [undefined, '5m', '1h']
/** One representative per blank partition: empty, each whitespace kind, a mix. */
const BLANKS = ['', ' ', '\t', '\n', '\r\n', '\u00a0', ' \t\r\n '] as const

let messageCounter = 0

/** One message holding one text block per given text; no texts gives `content: []`. */
function message(role: 'system' | 'user' | 'assistant', ...texts: string[]): Message {
  const id = MessageId(`m-${++messageCounter}`)
  const content = texts.map(text => ({ type: 'text' as const, text }))
  if (role === 'assistant') return { id, role, content, source: { kind: 'model', provider: 'claude', model: MODEL } }
  if (role === 'system') return { id, role, content, source: { kind: 'system-prompt' } }
  return { id, role, content, source: { kind: 'user' } }
}

const isBlankText = (block: Block): boolean => block.type === 'text' && String(block.text).trim() === ''
const isMarked = (block: Block): boolean => block.cache_control !== undefined

/** The whole `system` array the requirements call for: identity, `texts`, one mark on the last. */
function systemOf(texts: readonly string[], ttl?: PromptCacheTtl): Block[] {
  const blocks: Block[] = [CLAUDE_CODE_IDENTITY, ...texts].map(text => ({ type: 'text', text }))
  blocks[blocks.length - 1].cache_control = cacheControl(ttl)
  return blocks
}

// ---- system ----

interface SystemCase {
  name: string
  explicit?: string
  /** Text blocks of each leading system message. */
  leading: string[][]
  /** Texts expected after the identity block. */
  sent: string[]
}

const SYSTEM_CASES: SystemCase[] = [
  // No blank block: unchanged.
  { name: 'no blank blocks', explicit: 'explicit', leading: [['a', 'b'], ['c']], sent: ['explicit', 'a', 'b', 'c'] },
  { name: 'non-blank text keeps its own whitespace, order and duplicates', explicit: ' explicit\n', leading: [['\n\ta', 'b \n\n b', 'c  ', 'c  ', '.']], sent: [' explicit\n', '\n\ta', 'b \n\n b', 'c  ', 'c  ', '.'] },
  // Position of the blank block.
  { name: 'empty block first', explicit: 'explicit', leading: [['', 'a', 'b']], sent: ['explicit', 'a', 'b'] },
  { name: 'empty block in the middle', explicit: 'explicit', leading: [['a', '', 'b']], sent: ['explicit', 'a', 'b'] },
  { name: 'empty block last', explicit: 'explicit', leading: [['a', 'b', '']], sent: ['explicit', 'a', 'b'] },
  { name: 'blank history leaves the mark on the explicit prompt', explicit: 'explicit', leading: [['', ' ']], sent: ['explicit'] },
  // Everything blank: only the identity block is left to carry the mark.
  { name: 'all blocks empty, no explicit prompt', leading: [['', '', '']], sent: [] },
  { name: 'all blocks and the explicit prompt blank', explicit: '', leading: [['', '\n'], [' ']], sent: [] },
  // Several leading messages, and messages without blocks.
  { name: 'blank blocks across several leading messages', leading: [['', 'a'], ['\n'], ['b', ' ', 'c'], ['']], sent: ['a', 'b', 'c'] },
  { name: 'content [] alone', leading: [[]], sent: [] },
  { name: 'content [] before, between and after other leading messages', leading: [[], ['a'], [], ['b', ''], []], sent: ['a', 'b'] },
  // Each blank partition, in the explicit prompt and in history.
  ...BLANKS.flatMap((blank): SystemCase[] => [
    { name: `blank explicit prompt ${JSON.stringify(blank)}`, explicit: blank, leading: [['a']], sent: ['a'] },
    { name: `blank history text ${JSON.stringify(blank)}`, leading: [['a', blank, 'b', blank]], sent: ['a', 'b'] },
  ]),
]

for (const { name, explicit, leading, sent } of SYSTEM_CASES) {
  test(`toAnthropicSystem: ${name}`, () => {
    const history = [...leading.map(texts => message('system', ...texts)), message('user', 'hi')]
    const before = structuredClone(history)
    for (const ttl of TTLS) {
      assert.deepEqual(toAnthropicSystem(explicit, history, ttl), systemOf(sent, ttl), `ttl=${String(ttl)}`)
    }
    assert.deepEqual(history, before, 'the input messages are not mutated')
  })
}

// ---- messages ----

/** `length` text blocks `b0`, `b1`, ... with blank text at the given indices. */
function textBlocks(length: number, blankAt: readonly number[] = []): Block[] {
  return Array.from({ length }, (_, index) => ({
    type: 'text',
    text: blankAt.includes(index) ? BLANKS[index % BLANKS.length] : `b${index}`,
  }))
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, index) => from + index)

/**
 * Mark a conversation of `perMessage`-block messages and return the marked
 * indices in the flattened block sequence, after checking what holds always.
 */
function markedIndices(blocks: Block[], perMessage = Math.max(blocks.length, 1), ttl?: PromptCacheTtl): number[] {
  const before = structuredClone(blocks)
  const messages: AnthropicMessage[] = []
  for (let start = 0; start < blocks.length; start += perMessage) {
    messages.push({ role: messages.length % 2 === 0 ? 'user' : 'assistant', content: blocks.slice(start, start + perMessage) })
  }
  markMessageCache(messages, ttl)
  const after = messages.flatMap(entry => entry.content)
  const marked = after.flatMap((block, index) => isMarked(block) ? [index] : [])
  assert.deepEqual(after.filter(block => isMarked(block) && isBlankText(block)), [], 'no mark on blank text')
  assert.ok(marked.length <= MESSAGE_CACHE_BREAKPOINTS, `at most ${MESSAGE_CACHE_BREAKPOINTS} marks`)
  assert.deepEqual(
    after,
    before.map((block, index) => marked.includes(index) ? { ...block, cache_control: cacheControl(ttl) } : block),
    'blocks are neither removed nor changed apart from the marks',
  )
  return marked
}

/** A conversation with room for every mark: they sit at FIRST, FIRST + STRIDE and TAIL. */
const FIRST = STRIDE - 6
const TAIL = FIRST + STRIDE * (MESSAGE_CACHE_BREAKPOINTS - 1)
const LONG = TAIL + 1
const GRID = range(0, MESSAGE_CACHE_BREAKPOINTS).map(step => FIRST + STRIDE * step)

const MARK_CASES: { name: string, blocks: Block[], marked: number[] }[] = [
  // No blank block, at the lengths where the number of marks changes.
  { name: 'one block', blocks: textBlocks(1), marked: [0] },
  { name: 'exactly one stride of blocks', blocks: textBlocks(STRIDE), marked: [STRIDE - 1] },
  { name: 'one block more than a stride', blocks: textBlocks(STRIDE + 1), marked: [0, STRIDE] },
  { name: 'a long conversation without blanks', blocks: textBlocks(LONG), marked: GRID },
  { name: 'blank blocks away from every mark', blocks: textBlocks(LONG, [0, FIRST + 1, TAIL - 1]), marked: GRID },
  // The tail mark moves.
  { name: 'blank tail', blocks: textBlocks(3, [2]), marked: [1] },
  { name: 'a run of every blank kind at the tail', blocks: textBlocks(BLANKS.length + 1, range(1, BLANKS.length + 1)), marked: [0] },
  { name: 'blank tail behind a tool_result', blocks: [...textBlocks(1), { type: 'tool_result', tool_use_id: 'c1', content: 'ok' }, { type: 'text', text: '' }], marked: [1] },
  { name: 'blank and thinking blocks at the tail', blocks: [...textBlocks(1), { type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text: '\n' }], marked: [0] },
  // A mark further back moves.
  { name: 'blank tail of a long conversation moves only that mark', blocks: textBlocks(LONG, [TAIL]), marked: [...GRID.slice(0, -1), TAIL - 1] },
  { name: 'blank block at the middle mark', blocks: textBlocks(LONG, [FIRST + STRIDE]), marked: [FIRST, FIRST + STRIDE - 1, TAIL] },
  { name: 'blank block at the earliest mark', blocks: textBlocks(LONG, [FIRST]), marked: [FIRST - 1, ...GRID.slice(1)] },
  { name: 'blank blocks at every mark', blocks: textBlocks(LONG, GRID), marked: GRID.map(index => index - 1) },
  { name: 'no earlier block can take the moved mark', blocks: textBlocks(STRIDE + 1, [0]), marked: [STRIDE] },
  // Nothing can carry a mark.
  { name: 'a single blank block', blocks: textBlocks(1, [0]), marked: [] },
  { name: 'a long conversation of only blank blocks', blocks: textBlocks(LONG, range(0, LONG)), marked: [] },
]

for (const { name, blocks, marked } of MARK_CASES) {
  test(`markMessageCache: ${name}`, () => {
    // One block per message makes every move cross a message boundary.
    for (const perMessage of [blocks.length, 1]) {
      for (const ttl of TTLS) {
        assert.deepEqual(markedIndices(structuredClone(blocks), perMessage, ttl), marked, `perMessage=${perMessage} ttl=${String(ttl)}`)
      }
    }
  })
}

test('markMessageCache: marks that would meet on one block never share it', () => {
  // Everything after FIRST is blank, so every mark's nearest carrier is FIRST.
  const marked = markedIndices(textBlocks(LONG, range(FIRST + 1, LONG)))
  assert.equal(marked.at(-1), FIRST, 'the tail mark takes the nearest carrier; the others may only sit before it')
  // Exactly one block can carry a mark at all.
  assert.deepEqual(markedIndices(textBlocks(LONG, range(1, LONG))), [0])
})

// ---- whole request body ----

interface RequestShape { explicit?: string | undefined, ttl?: PromptCacheTtl | undefined, model?: string }

function requestOptions(history: readonly TranslatableMessage[], { explicit, model = MODEL }: RequestShape = {}): GenerateOptions {
  return {
    provider: 'claude',
    model,
    messages: history as unknown as Message[],
    tools: [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
    ...explicit === undefined ? {} : { system: explicit },
  }
}

/** Check what holds for every request that is sent, and return its `system` and `messages`. */
function checkedRequest(body: Record<string, unknown>): { system: Block[], messages: AnthropicMessage[] } {
  const system = body.system as Block[]
  const messages = body.messages as AnthropicMessage[]
  const messageBlocks = messages.flatMap(entry => entry.content)
  const nested = messageBlocks.flatMap(block => Array.isArray(block.content) ? block.content as Block[] : [])
  const marked = [...body.tools as Block[], ...system, ...messageBlocks, ...nested].filter(isMarked)
  assert.ok(marked.length <= MAX_REQUEST_MARKS, `${marked.length} marks exceed Anthropic's limit`)
  assert.deepEqual(marked.filter(isBlankText), [], 'no mark on blank text')
  const messageMarks = messageBlocks.filter(isMarked).length
  assert.ok(messageMarks >= 1 && messageMarks <= MESSAGE_CACHE_BREAKPOINTS, `${messageMarks} marks in the conversation`)
  // Top level only: a tool result may hold whitespace as data.
  assert.deepEqual([...system, ...messageBlocks].filter(isBlankText), [], 'no blank text block is sent')
  assert.equal(messages.some(entry => entry.content.length === 0), false, 'no message has empty content')
  return { system, messages }
}

/** Build a body with tools and check it. */
function checkedBody(history: readonly TranslatableMessage[], shape: RequestShape = {}): { system: Block[], messages: AnthropicMessage[] } {
  const before = structuredClone(history)
  const body = claudeRequestBody(requestOptions(history, shape), history, MAX_TOKENS, undefined, undefined, shape.ttl)
  assert.deepEqual(history, before, 'the input messages are not mutated')
  return checkedRequest(body)
}

const unmarked = (messages: readonly AnthropicMessage[]): AnthropicMessage[] => messages.map(({ role, content }) =>
  ({ role, content: content.map(({ cache_control: _mark, ...block }) => block) }))

test('claudeRequestBody: seven sections followed by two withdrawn ones (the production 400)', () => {
  const sections = range(1, 8).map(index => `section ${index}`)
  const history = [message('system', ...sections, '', ''), message('user', 'hi')]
  for (const ttl of TTLS) assert.deepEqual(checkedBody(history, { ttl }).system, systemOf(sections, ttl), `ttl=${String(ttl)}`)
})

test('claudeRequestBody: a long history with blank text keeps the mark limits', () => {
  const turns = range(0, STRIDE * MESSAGE_CACHE_BREAKPOINTS)
  const conversation = (blankTurns: readonly number[]): Message[] => turns.map(turn =>
    message(turn % 2 === 0 ? 'user' : 'assistant', `t${turn}`, ...blankTurns.includes(turn) ? [''] : []))
  const last = turns.length - 1
  for (const blankTurns of [[], [last], turns]) {
    const history = [message('system', 'a', ''), message('system', ' '), ...conversation(blankTurns)]
    assert.deepEqual(checkedBody(history, { explicit: '\n' }).system, systemOf(['a']), `blank text in ${blankTurns.length} turns`)
  }
})

// ---- blank text in the message history ----

const CALL = 'c1'
const IMAGE: ResolvedImagePart = { type: 'image', mediaType: 'image/png', dataBase64: 'AA==' }
const SENT_IMAGE: Block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }

/** History blocks; a string stands for its text block. */
const parts = (...content: (string | ResolvedImagePart)[]) =>
  content.map(part => typeof part === 'string' ? { type: 'text' as const, text: part } : part)

/** An assistant turn calling a tool, with text blocks before and after the call. */
function callTurn(before: string[], after: string[] = []): TranslatableMessage {
  const call = { type: 'tool-call' as const, id: ToolCallId(CALL), name: 'bash', arguments: '{"cmd":"ls"}' }
  return { ...message('assistant'), content: [...parts(...before), call, ...parts(...after)] }
}

/** The result answering call `id`, by default the one of {@link callTurn}. */
function resultTurn(content: (string | ResolvedImagePart)[] = ['ok'], id = CALL): TranslatableMessage {
  return { role: 'tool', toolCallId: id, content: parts(...content), source: { kind: 'tool', callId: ToolCallId(id) } }
}

/** Request blocks; a string stands for its text block. */
const wireBlocks = (...content: (string | Block)[]): Block[] =>
  content.map(part => typeof part === 'string' ? { type: 'text', text: part } : part)

const wire = (role: AnthropicMessage['role'], ...content: (string | Block)[]): AnthropicMessage =>
  ({ role, content: wireBlocks(...content) })

const toolUse = (id = CALL): Block => ({ type: 'tool_use', id, name: 'bash', input: { cmd: 'ls' } })
const TOOL_USE = toolUse()
const toolResult = (content: string | Block[] = 'ok', id = CALL): Block => ({ type: 'tool_result', tool_use_id: id, content })
const reminder = (text: string): string => `${SYSTEM_REMINDER_OPEN}${text}${SYSTEM_REMINDER_CLOSE}`

const TOOL_RESULT_CASES: { name: string, content: (string | ResolvedImagePart)[], sent: string | Block[] }[] = [
  // Without an image: one string, whatever it holds.
  { name: 'without blocks', content: [], sent: '' },
  ...BLANKS.map(blank => ({ name: `of only ${JSON.stringify(blank)}`, content: [blank], sent: blank })),
  { name: 'of several texts', content: ['', 'a\n', ' ', '\tb ', ''], sent: 'a\n \tb ' },
  // With an image: an array without the zero-length texts.
  { name: 'of an image', content: [IMAGE], sent: [SENT_IMAGE] },
  { name: 'of an image between zero-length texts', content: ['', IMAGE, ''], sent: [SENT_IMAGE] },
  { name: 'of images and every kind of text', content: ['\n', IMAGE, '', ' a ', IMAGE, ' '], sent: wireBlocks('\n', SENT_IMAGE, ' a ', SENT_IMAGE, ' ') },
]

/** `history` is built once per blank partition; `sent` is the same for all of them. */
const HISTORY_CASES: { name: string, history: (blank: string) => TranslatableMessage[], sent: AnthropicMessage[] }[] = [
  // Nothing to drop: the same messages as before.
  {
    name: 'no blank text',
    history: () => [message('user', 'q'), callTurn(['run', 'ls']), resultTurn(), message('system', 'terse'), message('user', 'next'), message('assistant', 'a')],
    sent: [wire('user', 'q'), wire('assistant', 'run', 'ls', TOOL_USE), wire('user', toolResult(), reminder('terse'), 'next'), wire('assistant', 'a')],
  },
  {
    name: 'text keeps its own surrounding whitespace',
    history: () => [message('user', ' q\n'), message('assistant', '\ta '), message('system', '\n terse '), message('user', '\r\nr\t')],
    sent: [wire('user', ' q\n'), wire('assistant', '\ta '), wire('user', reminder('\n terse '), '\r\nr\t')],
  },
  ...TOOL_RESULT_CASES.map(({ name, content, sent }) => ({
    name: `a tool result ${name}`,
    history: () => [message('user', 'q'), callTurn(['run']), resultTurn(content)],
    sent: [wire('user', 'q'), wire('assistant', 'run', TOOL_USE), wire('user', toolResult(sent))],
  })),
  // Blank text beside blocks that stay.
  {
    name: 'blank text before a tool call',
    history: blank => [message('user', 'q'), callTurn([blank]), resultTurn()],
    sent: [wire('user', 'q'), wire('assistant', TOOL_USE), wire('user', toolResult())],
  },
  {
    name: 'blank text around a tool call with text',
    history: blank => [message('user', 'q'), callTurn(['run', blank], [blank, 'done', blank]), resultTurn()],
    sent: [wire('user', 'q'), wire('assistant', 'run', TOOL_USE, 'done'), wire('user', toolResult())],
  },
  {
    name: 'blank text after other text, for each role',
    history: blank => [message('user', 'q', blank), message('assistant', 'a', blank), message('system', 'terse', blank), message('assistant', 'b')],
    sent: [wire('user', 'q'), wire('assistant', 'a'), wire('user', reminder('terse')), wire('assistant', 'b')],
  },
  {
    name: 'several blank blocks in a row',
    history: blank => [message('user', blank, '', 'q', blank, '', 'r', '', blank), message('assistant', '', blank, 'a')],
    sent: [wire('user', 'q', 'r'), wire('assistant', 'a')],
  },
  {
    name: 'blank text beside an image is not an empty first turn',
    history: blank => [{ ...message('user'), content: parts(blank, IMAGE) }, message('assistant', 'a'), message('user', 'q')],
    sent: [wire('user', SENT_IMAGE), wire('assistant', 'a'), wire('user', 'q')],
  },
  // Messages with nothing left: gone, and their neighbours merge.
  {
    name: 'a blank assistant message',
    history: blank => [message('user', 'q'), message('assistant', blank), message('user', 'r')],
    sent: [wire('user', 'q', 'r')],
  },
  {
    name: 'a blank user message',
    history: blank => [message('user', 'q'), message('assistant', 'a'), message('user', blank, blank), message('assistant', 'b'), message('user', 'r')],
    sent: [wire('user', 'q'), wire('assistant', 'a', 'b'), wire('user', 'r')],
  },
  {
    name: 'a blank mid-conversation system message',
    history: blank => [message('user', 'q'), message('assistant', 'a'), message('system', blank), message('assistant', 'b'), message('user', 'r')],
    sent: [wire('user', 'q'), wire('assistant', 'a', 'b'), wire('user', 'r')],
  },
  {
    name: 'consecutive blank messages',
    history: blank => [message('user', 'q'), message('assistant', blank), message('user', blank), message('system', blank), message('assistant', 'a')],
    sent: [wire('user', 'q'), wire('assistant', 'a')],
  },
  {
    name: 'a blank assistant message between a call and its result',
    history: blank => [message('user', 'q'), callTurn([]), message('assistant', blank), resultTurn()],
    sent: [wire('user', 'q'), wire('assistant', TOOL_USE), wire('user', toolResult())],
  },
  // A blank first turn that leaves a user-side message in front.
  {
    name: 'a blank first turn followed by a user message',
    history: blank => [message('user', blank), message('user', 'q')],
    sent: [wire('user', 'q')],
  },
  {
    name: 'a blank first turn followed by a system message',
    history: blank => [message('user', blank), message('system', 'terse')],
    sent: [wire('user', reminder('terse'))],
  },
  {
    name: 'a blank first turn and answer followed by a user message',
    history: blank => [message('user', blank), message('assistant', blank), message('user', 'q')],
    sent: [wire('user', 'q')],
  },
  // The history itself starts with an assistant message.
  {
    name: 'an assistant message first',
    history: () => [message('assistant', 'a'), message('user', 'q')],
    sent: [wire('assistant', 'a'), wire('user', 'q')],
  },
  {
    name: 'an assistant message behind a blank leading system message',
    history: blank => [message('system', blank), message('assistant', 'a'), message('user', 'q')],
    sent: [wire('assistant', 'a'), wire('user', 'q')],
  },
  // A blank last turn that leaves a user-side message at the end.
  {
    name: 'a blank last turn behind a user message',
    history: blank => [message('user', 'q'), message('assistant', 'a'), message('user', 'r'), message('user', blank)],
    sent: [wire('user', 'q'), wire('assistant', 'a'), wire('user', 'r')],
  },
  {
    name: 'a blank last turn behind a system message',
    history: blank => [message('user', 'q'), message('assistant', 'a'), message('system', 'terse'), message('user', blank)],
    sent: [wire('user', 'q'), wire('assistant', 'a'), wire('user', reminder('terse'))],
  },
  {
    name: 'a blank last turn behind an empty tool result',
    history: blank => [message('user', 'q'), callTurn([]), resultTurn(['']), message('user', blank)],
    sent: [wire('user', 'q'), wire('assistant', TOOL_USE), wire('user', toolResult(''))],
  },
  {
    name: 'a blank assistant message last',
    history: blank => [message('user', 'q'), message('assistant', blank)],
    sent: [wire('user', 'q')],
  },
  {
    name: 'a blank assistant message and a blank user message last',
    history: blank => [message('user', 'q'), message('assistant', blank), message('user', blank)],
    sent: [wire('user', 'q')],
  },
]

for (const { name, history, sent } of HISTORY_CASES) {
  test(`message history: ${name}`, () => {
    const models = sent.at(-1)?.role === 'assistant' ? [PREFILL_MODEL] : [MODEL, PREFILL_MODEL]
    for (const blank of BLANKS) {
      const messages = history(blank)
      assert.deepEqual(toAnthropicMessages(messages), sent, `translated, blank=${JSON.stringify(blank)}`)
      for (const model of models) {
        assert.deepEqual(unmarked(checkedBody(messages, { model }).messages), sent, `sent to ${model}, blank=${JSON.stringify(blank)}`)
      }
    }
  })
}

/**
 * What a failed result without readable text is sent as. Spelled out, not imported:
 * requests already sent hold this exact text, so changing it rewrites their
 * cached prefix and must be a deliberate change.
 */
const NO_TEXT_PLACEHOLDER = 'The tool call failed. No text is available from its result.'

/** A failed `tool_result` on the wire. */
const toolResultFailed = (content: string, id = CALL): Block =>
  ({ type: 'tool_result', tool_use_id: id, content, is_error: true })

test('message history: blank text beside a failed tool result that holds only an image', () => {
  const sent = [
    wire('user', 'q'),
    wire('assistant', 'run', TOOL_USE),
    wire('user', toolResultFailed(NO_TEXT_PLACEHOLDER), `Images from tool result ${CALL}:`, SENT_IMAGE, 'next'),
  ]
  for (const blank of BLANKS) {
    const history = [
      message('user', blank, 'q', blank),
      callTurn([blank, 'run', blank], [blank]),
      { role: 'tool' as const, toolCallId: CALL, content: parts(IMAGE), isError: true, source: { kind: 'tool' as const, callId: ToolCallId(CALL) } },
      message('user', blank, 'next'),
    ]
    assert.deepEqual(toAnthropicMessages(history), sent, `translated, blank=${JSON.stringify(blank)}`)
    for (const model of [MODEL, PREFILL_MODEL]) {
      assert.deepEqual(unmarked(checkedBody(history, { model }).messages), sent, `sent to ${model}, blank=${JSON.stringify(blank)}`)
    }
  }
})

test('message history: blank text beside a failed tool result that keeps text and moves its image', () => {
  const sent = [
    wire('user', 'q'),
    wire('assistant', TOOL_USE, 'done'),
    wire('user', toolResultFailed('screenshot failed'), `Images from tool result ${CALL}:`, SENT_IMAGE),
    wire('assistant', 'retrying'),
  ]
  for (const blank of BLANKS) {
    const history = [
      message('user', 'q', blank),
      callTurn([blank], ['done', blank]),
      { role: 'tool' as const, toolCallId: CALL, content: parts('screenshot failed', IMAGE), isError: true, source: { kind: 'tool' as const, callId: ToolCallId(CALL) } },
      message('assistant', blank, 'retrying'),
    ]
    assert.deepEqual(toAnthropicMessages(history), sent, `translated, blank=${JSON.stringify(blank)}`)
    assert.deepEqual(unmarked(checkedBody(history, { model: PREFILL_MODEL }).messages), sent, `sent, blank=${JSON.stringify(blank)}`)
  }
})

/** LONG alternating one-block turns ending with a user turn; `extra` text follows the block of each turn in `at`. */
function longHistory(extra = '', at: readonly number[] = []): Message[] {
  return range(0, LONG).map(turn =>
    message((LONG - turn) % 2 === 1 ? 'user' : 'assistant', `b${turn}`, ...at.includes(turn) ? [extra] : []))
}

test('message history: blank text at a mark position changes neither the messages nor the marks', () => {
  const clean = checkedBody(longHistory()).messages
  assert.deepEqual(clean.flatMap(entry => entry.content).filter(isMarked).map(block => block.text), GRID.map(index => `b${index}`))
  for (const blank of BLANKS) {
    // One extra block after turn GRID[i] would sit exactly where mark i counts back to.
    for (const at of [...GRID.map(index => [index]), GRID, range(0, LONG)]) {
      assert.deepEqual(checkedBody(longHistory(blank, at)).messages, clean, `${JSON.stringify(blank)} after turns ${at.join()}`)
    }
    assert.deepEqual(checkedBody([...longHistory(), message('user', blank)]).messages, clean, `${JSON.stringify(blank)} as the last message`)
  }
})

// ---- requests refused before they are sent ----

const NO_CONTENT = /no message has any content/
const NO_FIRST_TURN = /first turn has no content/
const NO_LAST_TURN = /last turn has no content/
const NO_PREFILL = /does not accept .*ends with an assistant message/
const PREFILL_WHITESPACE = /ends with whitespace/

/** Claude 4.6 and later. */
const REFUSING_MODELS = ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5', 'claude-opus-5-6']
const ACCEPTING_MODELS = ['claude-haiku-4-5-20251001', PREFILL_MODEL, 'claude-sonnet-4-5-20250929', 'claude-opus-4-20250514', 'claude-3-7-sonnet-20250219']
const UNKNOWN_MODELS = ['my-proxy-model', 'claude-next']

// Long enough that finding one in an error message is a leak, not a coincidence.
const QUESTION = 'question-text'
const ANSWER = 'answer-text'

interface RefusedCase {
  name: string
  history: (blank: string) => TranslatableMessage[]
  error: RegExp
  explicit?: string
  /** Defaults to one model of each kind, since only prefill depends on the model. */
  models?: string[]
}

/** An assistant message with blank text and unsigned reasoning, which is never sent. */
const unsignedTurn = (blank: string): TranslatableMessage =>
  ({ ...message('assistant'), content: [{ type: 'reasoning', text: 'r' }, ...parts(blank)] })

const REFUSED_CASES: RefusedCase[] = [
  // Nothing left at all.
  { name: 'an empty list', history: () => [], error: NO_CONTENT },
  { name: 'content []', history: () => [message('user')], error: NO_CONTENT },
  { name: 'one blank user turn', history: blank => [message('user', blank)], error: NO_CONTENT },
  { name: 'one blank assistant turn', history: blank => [message('assistant', blank)], error: NO_CONTENT },
  { name: 'blank turns of every role', history: blank => [message('user', blank), message('assistant', blank, ''), message('system', blank), message('user')], error: NO_CONTENT },
  { name: 'only a system message', history: () => [message('system', 'rules')], error: NO_CONTENT },
  { name: 'system text and a blank user turn', explicit: 'explicit', history: blank => [message('system', 'rules'), message('user', blank)], error: NO_CONTENT },
  // A blank first turn in front of an assistant message.
  { name: 'a blank first turn', history: blank => [message('user', blank), message('assistant', ANSWER), message('user', QUESTION)], error: NO_FIRST_TURN },
  { name: 'a first turn without blocks', history: () => [message('user'), message('assistant', ANSWER), message('user', QUESTION)], error: NO_FIRST_TURN },
  { name: 'a first turn of several blank messages', history: blank => [message('user', blank), message('user', ''), message('system', blank), message('assistant', ANSWER), message('user', QUESTION)], error: NO_FIRST_TURN },
  { name: 'a blank first turn behind system text', history: blank => [message('system', 'rules'), message('user', blank), message('assistant', ANSWER), message('user', QUESTION)], error: NO_FIRST_TURN },
  { name: 'a blank first turn before a tool call', history: blank => [message('user', blank), callTurn([]), resultTurn()], error: NO_FIRST_TURN },
  { name: 'a blank first turn and a blank last turn', history: blank => [message('user', blank), message('assistant', ANSWER), message('user', blank)], error: NO_FIRST_TURN },
  { name: 'a blank first turn and a prefill', history: blank => [message('user', blank), message('assistant', ANSWER)], error: NO_FIRST_TURN },
  { name: 'a blank first turn and a prefill ending with whitespace', history: blank => [message('user', blank), message('assistant', `${ANSWER} `)], error: NO_FIRST_TURN },
  { name: 'unsent reasoning before a blank turn', history: blank => [unsignedTurn(blank), message('user', blank), message('assistant', ANSWER), message('user', QUESTION)], error: NO_FIRST_TURN, models: [...REFUSING_MODELS, ...ACCEPTING_MODELS, ...UNKNOWN_MODELS] },
  // A blank last turn behind an assistant message.
  { name: 'a blank last turn', history: blank => [message('user', QUESTION), message('assistant', ANSWER), message('user', blank)], error: NO_LAST_TURN, models: [...REFUSING_MODELS, ...ACCEPTING_MODELS, ...UNKNOWN_MODELS] },
  { name: 'a last turn without blocks', history: () => [message('user', QUESTION), message('assistant', ANSWER), message('user')], error: NO_LAST_TURN },
  { name: 'a blank last system message', history: blank => [message('user', QUESTION), message('assistant', ANSWER), message('system', blank)], error: NO_LAST_TURN },
  { name: 'a last turn of several blank messages', history: blank => [message('user', QUESTION), message('assistant', ANSWER), message('user', blank), message('system', blank)], error: NO_LAST_TURN },
  { name: 'a blank last turn with a blank answer', history: blank => [message('user', QUESTION), message('assistant', ANSWER), message('user', blank), message('assistant', blank)], error: NO_LAST_TURN },
  { name: 'a blank last turn behind text ending with whitespace', history: blank => [message('user', QUESTION), message('assistant', `${ANSWER}\n`), message('user', blank)], error: NO_LAST_TURN },
  { name: 'a blank last turn after an assistant message first', history: blank => [message('assistant', ANSWER), message('user', blank)], error: NO_LAST_TURN },
  { name: 'unsent reasoning behind a blank turn', history: blank => [message('user', QUESTION), message('assistant', ANSWER), message('user', blank), unsignedTurn(blank)], error: NO_LAST_TURN, models: [...REFUSING_MODELS, ...ACCEPTING_MODELS, ...UNKNOWN_MODELS] },
  // A prefill the model refuses.
  { name: 'a prefill', history: () => [message('user', QUESTION), message('assistant', ANSWER)], error: NO_PREFILL, models: REFUSING_MODELS },
  { name: 'a prefill with a blank assistant message behind it', history: blank => [message('user', QUESTION), message('assistant', ANSWER), message('assistant', blank)], error: NO_PREFILL, models: [MODEL] },
  { name: 'a prefill ending with whitespace on a model without prefill', history: () => [message('user', QUESTION), message('assistant', `${ANSWER} `)], error: NO_PREFILL, models: [MODEL] },
  // A prefill ending with whitespace; blank text behind it does not hide that.
  ...[' ', '\t', '\n', '\r\n'].map((space): RefusedCase => ({
    name: `a prefill ending with ${JSON.stringify(space)}`,
    history: () => [message('user', QUESTION), message('assistant', ANSWER + space)],
    error: PREFILL_WHITESPACE,
    models: ACCEPTING_MODELS,
  })),
  { name: 'a prefill ending with whitespace before a blank block', history: blank => [message('user', QUESTION), message('assistant', `${ANSWER} `, blank)], error: PREFILL_WHITESPACE, models: [PREFILL_MODEL] },
]

/** Validates the error of a refused request, for `assert.throws` and `assert.rejects`. */
const refusedWith = (expected: RegExp) => (error: unknown): true => {
  assert.ok(error instanceof LlmError, String(error))
  assert.equal(error.code, 'INVALID_REQUEST')
  assert.match(error.message, expected)
  for (const text of [QUESTION, ANSWER]) assert.equal(error.message.includes(text), false, 'no conversation text in the message')
  return true
}

for (const { name, history, error: expected, explicit, models = [MODEL, PREFILL_MODEL] } of REFUSED_CASES) {
  test(`refused before sending: ${name}`, () => {
    for (const blank of BLANKS) {
      const messages = history(blank)
      // Translating alone does not judge the conversation.
      const translated = toAnthropicMessages(messages)
      assert.equal(translated.length === 0, expected === NO_CONTENT, 'only a request without content translates to nothing')
      for (const model of models) {
        for (const build of [claudeRequestBody, claudeRequest]) {
          assert.throws(() => build(requestOptions(messages, { explicit, model }), messages, MAX_TOKENS), refusedWith(expected), `${build.name} ${model} blank=${JSON.stringify(blank)}`)
        }
      }
    }
  })
}

test('a prefill is sent unchanged to models that accept it and to unknown models', () => {
  // Only the last text sent may not end with whitespace.
  for (const texts of [['a'], ['a ', 'b'], [' a', '\n']]) {
    const history = [message('user', 'q'), message('assistant', ...texts)]
    const sent = [wire('user', 'q'), wire('assistant', ...texts.filter(text => text.trim() !== ''))]
    for (const model of [...ACCEPTING_MODELS, ...UNKNOWN_MODELS]) {
      assert.deepEqual(unmarked(checkedBody(history, { model }).messages), sent, `${model} ${JSON.stringify(texts)}`)
    }
  }
})

// ---- signed thinking beside blank text ----

const THINKING_MODEL = 'claude-opus-5-5'
const ADAPTIVE = { type: 'adaptive', display: 'summarized' }
const [FIRST_CALL, NEXT_CALL] = ['toolu_0', 'toolu_1']

/** One block of a streamed response. */
type ResponsePart = { thinking: string } | { text: string } | { call: string }

const signatureOf = (thinking: string): string => `signature of ${thinking}`
const sentThinking = (thinking: string): Block => ({ type: 'thinking', thinking, signature: signatureOf(thinking) })

/** The start block and the deltas that stream one part. */
function streamed(part: ResponsePart): [NonNullable<AnthropicStreamEvent['content_block']>, NonNullable<AnthropicStreamEvent['delta']>[]] {
  if ('thinking' in part) {
    return [{ type: 'thinking', thinking: '', signature: '' }, [
      { type: 'thinking_delta', thinking: part.thinking },
      { type: 'signature_delta', signature: signatureOf(part.thinking) },
    ]]
  }
  if ('text' in part) return [{ type: 'text' }, [{ type: 'text_delta', text: part.text }]]
  return [{ type: 'tool_use', id: part.call, name: 'bash' }, [{ type: 'input_json_delta', partial_json: '{"cmd":"ls"}' }]]
}

/** The events of one whole response. */
function responseEvents(response: readonly ResponsePart[]): AnthropicStreamEvent[] {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
    ...response.flatMap((part, index): AnthropicStreamEvent[] => {
      const [block, deltas] = streamed(part)
      return [
        { type: 'content_block_start', index, content_block: block },
        ...deltas.map(delta => ({ type: 'content_block_delta', index, delta })),
        { type: 'content_block_stop', index },
      ]
    }),
    { type: 'message_delta', delta: { stop_reason: response.some(part => 'call' in part) ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

/** Stream a response to the request with this binding, and store it the way the harness does. */
function respond(binding: ThinkingBinding | undefined, response: readonly ResponsePart[], model = THINKING_MODEL): Message {
  const translator = new AnthropicStreamTranslator(binding)
  const assembler = new BlockAssembler()
  for (const event of responseEvents(response)) for (const chunk of translator.push(event)) assembler.push(chunk)
  const replayState = assembler.replayState
  assert.ok(replayState !== undefined, 'the response is stored with its signatures')
  return {
    ...message('assistant'),
    content: assembler.blocks(),
    source: { kind: 'model', provider: 'claude', model, replayState: structuredClone(replayState) },
  } as Message
}

const THINKING_CASES: { name: string, response: (blank: string) => ResponsePart[], sent: (string | Block)[] }[] = [
  // Without blank text every thinking block is replayed.
  { name: 'thinking before text', response: () => [{ thinking: 't1' }, { text: 'run' }], sent: [sentThinking('t1'), 'run'] },
  { name: 'thinking after text', response: () => [{ text: 'run' }, { thinking: 't1' }], sent: ['run', sentThinking('t1')] },
  // Blank text ends the replay within its response.
  { name: 'thinking before blank text', response: blank => [{ thinking: 't1' }, { text: blank }], sent: [sentThinking('t1')] },
  { name: 'thinking before blank and other text', response: blank => [{ thinking: 't1' }, { text: blank }, { text: 'run' }], sent: [sentThinking('t1'), 'run'] },
  { name: 'thinking after blank text', response: blank => [{ text: blank }, { thinking: 't1' }], sent: [] },
  { name: 'thinking on both sides of blank text', response: blank => [{ thinking: 't1' }, { text: blank }, { thinking: 't2' }], sent: [sentThinking('t1')] },
]

for (const { name, response, sent } of THINKING_CASES) {
  test(`signed thinking: ${name}`, () => {
    for (const blank of BLANKS) {
      const label = `blank=${JSON.stringify(blank)}`
      const history: TranslatableMessage[] = [message('user', 'q')]
      const expected = [wire('user', 'q')]
      const send = (): ThinkingBinding | undefined => {
        const request = claudeRequest(requestOptions(history, { model: THINKING_MODEL }), history, MAX_TOKENS, ADAPTIVE)
        assert.deepEqual(unmarked(checkedRequest(request.body).messages), expected, label)
        const replayed = expected.flatMap(entry => entry.content).filter(block => block.type === 'thinking').length
        assert.equal(request.replayedThinking, replayed, label)
        return request.binding
      }
      /** Store a response calling `call` and the call's result, and expect `content` for it on later requests. */
      const step = (binding: ThinkingBinding | undefined, call: string, blocks: ResponsePart[], content: (string | Block)[]): void => {
        history.push(respond(binding, [...blocks, { call }]) as TranslatableMessage, resultTurn(['ok'], call))
        expected.push(wire('assistant', ...content, toolUse(call)), wire('user', toolResult('ok', call)))
      }
      step(send(), FIRST_CALL, response(blank), sent)
      // The next response answers the request without the blank text, and replays on the one after it.
      step(send(), NEXT_CALL, [{ thinking: 'next' }], [sentThinking('next')])
      send()
    }
  })
}

// ---- assistant messages of which nothing is sent ----

/** The binding of a response to `history`, which may be one that is refused as a request. */
function bindingAfter(history: readonly TranslatableMessage[], model: string): ThinkingBinding {
  const { system, tools } = claudeRequestBody(requestOptions([message('user', 'q')], { model }), [message('user', 'q')], MAX_TOKENS) as { system: Block[], tools: Block[] }
  return assembleAnthropicMessages(history, { provider: 'claude', model, base: requestBaseDigest(system, tools) }).binding
}

/** Every kind of assistant content that is left out, alone in its message. */
const UNSENT_TURNS: { name: string, turn: (blank: string) => TranslatableMessage }[] = [
  { name: 'no blocks', turn: () => message('assistant') },
  { name: 'blank text', turn: blank => message('assistant', blank) },
  { name: 'unsigned reasoning', turn: () => ({ ...message('assistant'), content: [{ type: 'reasoning', text: 'r' }] }) },
  { name: 'unsigned reasoning and blank text', turn: unsignedTurn },
  // The binding is right; the model, the prefix or the blank text in front rules the replay out.
  { name: 'thinking signed for another model', turn: () => respond(bindingAfter([], THINKING_MODEL), [{ thinking: 't' }]) as TranslatableMessage },
  { name: 'thinking signed after another prefix', turn: () => respond(bindingAfter([message('user', 'other')], PREFILL_MODEL), [{ thinking: 't' }], PREFILL_MODEL) as TranslatableMessage },
  { name: 'signed thinking after blank text', turn: blank => respond(bindingAfter([], PREFILL_MODEL), [{ text: blank }, { thinking: 't' }], PREFILL_MODEL) as TranslatableMessage },
  { name: 'an unresolved image', turn: () => ({ ...message('assistant'), content: [{ type: 'image', attachment: {} }] } as unknown as TranslatableMessage) },
  { name: 'an unknown block', turn: () => ({ ...message('assistant'), content: [{ type: 'future-block' }] } as unknown as TranslatableMessage) },
]

/** The messages a history is sent as, or the error it is refused with. */
type Outcome = AnthropicMessage[] | RegExp

function checkOutcome(history: readonly TranslatableMessage[], expected: Outcome, replayThinking = true): void {
  const build = () => claudeRequest(requestOptions(history, { model: PREFILL_MODEL }), history, MAX_TOKENS, undefined, undefined, undefined, replayThinking)
  if (expected instanceof RegExp) assert.throws(build, refusedWith(expected))
  else assert.deepEqual(unmarked(checkedRequest(build().body).messages), expected)
}

for (const { name, turn } of UNSENT_TURNS) {
  test(`an assistant message with only ${name} is not the first or last turn`, () => {
    const [question, answer] = [message('user', QUESTION), message('assistant', ANSWER)]
    for (const blank of BLANKS) {
      const [unsent, blankTurn] = [turn(blank), message('user', blank)]
      // It hides no blank user turn, on whichever side of that turn it is.
      checkOutcome([unsent, blankTurn, answer, question], NO_FIRST_TURN)
      checkOutcome([blankTurn, unsent, answer, question], NO_FIRST_TURN)
      checkOutcome([question, answer, blankTurn, unsent], NO_LAST_TURN)
      checkOutcome([question, answer, unsent, blankTurn], NO_LAST_TURN)
      // It makes no stored assistant-first history or prefill a refused one.
      checkOutcome([unsent, answer, question], [wire('assistant', ANSWER), wire('user', QUESTION)])
      checkOutcome([question, answer, unsent], [wire('user', QUESTION), wire('assistant', ANSWER)])
      checkOutcome([question, unsent], [wire('user', QUESTION)])
    }
  })
}

// Thinking that is replayed is sent content, so its message is a turn. The same
// history sent without replay (the fallback after a refused signature) is judged
// by what is left then.
const REPLAYED_CASES: {
  name: string
  /** The history the signed response answered. */
  before: (blank: string) => TranslatableMessage[]
  after: (blank: string) => TranslatableMessage[]
  replayed: Outcome
  withoutReplay: Outcome
}[] = [
  {
    name: 'first, before a blank turn',
    before: () => [],
    after: blank => [message('user', blank), message('assistant', ANSWER), message('user', QUESTION)],
    replayed: [wire('assistant', sentThinking('t'), ANSWER), wire('user', QUESTION)],
    withoutReplay: NO_FIRST_TURN,
  },
  {
    name: 'behind a blank first turn',
    before: blank => [message('user', blank)],
    after: () => [message('user', QUESTION)],
    replayed: NO_FIRST_TURN,
    withoutReplay: [wire('user', QUESTION)],
  },
  {
    name: 'last, behind a blank turn',
    before: blank => [message('user', QUESTION), message('user', blank)],
    after: () => [],
    replayed: [wire('user', QUESTION), wire('assistant', sentThinking('t'))],
    withoutReplay: [wire('user', QUESTION)],
  },
  {
    name: 'before a blank last turn',
    before: () => [message('user', QUESTION)],
    after: blank => [message('user', blank)],
    replayed: NO_LAST_TURN,
    withoutReplay: [wire('user', QUESTION)],
  },
  {
    // Leaving the blank turn out joins it to the answer, so its prefix cannot match.
    name: 'last, behind an answer and a blank turn',
    before: blank => [message('user', QUESTION), message('assistant', ANSWER), message('user', blank)],
    after: () => [],
    replayed: NO_LAST_TURN,
    withoutReplay: NO_LAST_TURN,
  },
]

for (const { name, before, after, replayed, withoutReplay } of REPLAYED_CASES) {
  test(`signed thinking and blank text ${name}`, () => {
    for (const blank of BLANKS) {
      const start = before(blank)
      const response = respond(bindingAfter(start, PREFILL_MODEL), [{ thinking: 't' }, { text: blank }], PREFILL_MODEL) as TranslatableMessage
      const history = [...start, response, ...after(blank)]
      checkOutcome(history, replayed)
      checkOutcome(history, withoutReplay, false)
    }
  })
}

// ---- through the adapter ----

const SESSION: ClaudeSession = { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, scopes: 'scope' }

test('ClaudeAdapter: a refused history is never posted, and a usable one is posted once', async () => {
  const tokens = new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test',
    makeOptions: () => ({ preemptMs: 0, refresh: session => Promise.resolve(session), isPermanent: () => false }),
    io: {
      list: () => Promise.resolve([{ key: 'acct', session: SESSION }]),
      get: () => Promise.resolve(SESSION),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
  })
  const adapter = new ClaudeAdapter({
    models: [{ id: MODEL }, { id: PREFILL_MODEL }],
    streamIdleTimeoutMs: 1000,
    tokens,
    discovery: false,
    resolveCliVersion: async () => '2.1.999',
  })
  const reply = responseEvents([{ text: 'OK' }]).map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  /** Every URL requested, so no request of any kind goes unnoticed. */
  const requested: string[] = []
  const drain = async (history: readonly TranslatableMessage[], shape: RequestShape): Promise<void> => {
    for await (const _chunk of adapter.stream(requestOptions(history, shape))) { /* drain */ }
  }
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(input instanceof Request ? input.url : String(input))
    return new Response(reply, { status: 200 })
  }) as typeof globalThis.fetch
  try {
    for (const { name, history, error, explicit, models = [MODEL, PREFILL_MODEL] } of REFUSED_CASES) {
      for (const model of models) {
        await assert.rejects(drain(history(''), { explicit, model }), refusedWith(error), `${name}, ${model}`)
        assert.deepEqual(requested, [], `${name}, ${model}: nothing is requested`)
      }
    }
    await drain([message('user', QUESTION), message('assistant', ANSWER), message('user', 'next')], {})
    assert.equal(requested.length, 1)
    assert.match(requested[0]!, /\/v1\/messages(\?|$)/)
  } finally {
    globalThis.fetch = original
  }
})
