/**
 * Blank system-prompt sections and blank message text versus cache breakpoints.
 *
 * DSH records a withdrawn system-prompt section as an empty text block in a
 * leading system message. Anthropic answers HTTP 400 ("cache_control cannot be
 * set for empty text blocks") when a mark sits on one, so blank sections must
 * not reach `system`, and a message mark must move off a blank block.
 *
 * Stored histories also hold empty text next to a tool call (other providers
 * write it). Anthropic refuses such a block with or without a mark ("text
 * content blocks must be non-empty"), so it must not reach `messages` either.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../src/compat.js'
import { claudeRequestBody } from '../src/providers/claude.js'
import {
  cacheControl,
  CACHE_BLOCK_STRIDE as STRIDE,
  CLAUDE_CODE_IDENTITY,
  markMessageCache,
  MESSAGE_CACHE_BREAKPOINTS,
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  toAnthropicMessages,
  toAnthropicSystem,
} from '../src/translate/anthropic.js'
import type { AnthropicMessage, PromptCacheTtl } from '../src/translate/anthropic.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'

type Block = Record<string, unknown>

/** Anthropic's limit on `cache_control` marks in one request. */
const MAX_REQUEST_MARKS = 4
const TTLS: readonly (PromptCacheTtl | undefined)[] = [undefined, '5m', '1h']
/** One representative per blank partition: empty, each whitespace kind, a mix. */
const BLANKS = ['', ' ', '\t', '\n', '\r\n', ' \t\r\n '] as const

let messageCounter = 0

/** One message holding one text block per given text; no texts gives `content: []`. */
function message(role: 'system' | 'user' | 'assistant', ...texts: string[]): Message {
  const id = MessageId(`m-${++messageCounter}`)
  const content = texts.map(text => ({ type: 'text' as const, text }))
  if (role === 'assistant') return { id, role, content, source: { kind: 'model', provider: 'claude', model: 'claude-opus-5' } }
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

/** Build a body with tools, check what holds for every request, and return its `system` and `messages`. */
function checkedBody(history: readonly TranslatableMessage[], explicit?: string, ttl?: PromptCacheTtl): { system: Block[], messages: AnthropicMessage[] } {
  const before = structuredClone(history)
  const options = {
    provider: 'claude',
    model: 'claude-opus-5',
    messages: history as unknown as Message[],
    tools: [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
    ...explicit === undefined ? {} : { system: explicit },
  }
  const body = claudeRequestBody(options, history, 32_000, undefined, undefined, ttl)
  const system = body.system as Block[]
  const messages = body.messages as AnthropicMessage[]
  const messageBlocks = messages.flatMap(entry => entry.content)
  const marked = [...body.tools as Block[], ...system, ...messageBlocks].filter(isMarked)
  assert.ok(marked.length <= MAX_REQUEST_MARKS, `${marked.length} marks exceed Anthropic's limit`)
  assert.deepEqual(marked.filter(isBlankText), [], 'no mark on blank text')
  const messageMarks = messageBlocks.filter(isMarked).length
  assert.ok(messageMarks >= 1 && messageMarks <= MESSAGE_CACHE_BREAKPOINTS, `${messageMarks} marks in the conversation`)
  assert.equal(messageBlocks.some(block => block.type === 'text' && block.text === ''), false, 'no empty text block is sent')
  assert.equal(messages.some(entry => entry.content.length === 0), false, 'no message has empty content')
  assert.deepEqual(history, before, 'the input messages are not mutated')
  return { system, messages }
}

test('claudeRequestBody: seven sections followed by two withdrawn ones (the production 400)', () => {
  const sections = range(1, 8).map(index => `section ${index}`)
  const history = [message('system', ...sections, '', ''), message('user', 'hi')]
  for (const ttl of TTLS) assert.deepEqual(checkedBody(history, undefined, ttl).system, systemOf(sections, ttl), `ttl=${String(ttl)}`)
})

test('claudeRequestBody: a long history with blank text keeps the mark limits', () => {
  const turns = range(0, STRIDE * MESSAGE_CACHE_BREAKPOINTS)
  const conversation = (blankTurns: readonly number[]): Message[] => turns.map(turn =>
    message(turn % 2 === 0 ? 'user' : 'assistant', `t${turn}`, ...blankTurns.includes(turn) ? [''] : []))
  const last = turns.length - 1
  for (const blankTurns of [[], [last], turns]) {
    const history = [message('system', 'a', ''), message('system', ' '), ...conversation(blankTurns)]
    assert.deepEqual(checkedBody(history, '\n').system, systemOf(['a']), `blank text in ${blankTurns.length} turns`)
  }
})

// ---- empty text in the message history ----

const CALL = 'c1'

/** An assistant turn calling a tool, with text blocks before and after the call. */
function callTurn(before: string[], after: string[] = []): TranslatableMessage {
  const text = (value: string) => ({ type: 'text' as const, text: value })
  const call = { type: 'tool-call' as const, id: ToolCallId(CALL), name: 'bash', arguments: '{"cmd":"ls"}' }
  return { ...message('assistant'), content: [...before.map(text), call, ...after.map(text)] }
}

/** The result answering {@link callTurn}. */
function resultTurn(text = 'ok'): TranslatableMessage {
  return { role: 'tool', toolCallId: CALL, content: [{ type: 'text', text }], source: { kind: 'tool', callId: ToolCallId(CALL) } }
}

/** One request message; a string stands for its text block. */
function wire(role: AnthropicMessage['role'], ...content: (string | Block)[]): AnthropicMessage {
  return { role, content: content.map(part => typeof part === 'string' ? { type: 'text', text: part } : part) }
}

const TOOL_USE: Block = { type: 'tool_use', id: CALL, name: 'bash', input: { cmd: 'ls' } }
const toolResult = (content = 'ok'): Block => ({ type: 'tool_result', tool_use_id: CALL, content })
const reminder = (text: string): string => `${SYSTEM_REMINDER_OPEN}${text}${SYSTEM_REMINDER_CLOSE}`

const HISTORY_CASES: { name: string, history: TranslatableMessage[], sent: AnthropicMessage[] }[] = [
  // Nothing to drop: the same messages as before.
  {
    name: 'no empty text',
    history: [message('user', 'q'), callTurn(['run', 'ls']), resultTurn(), message('system', 'terse'), message('user', 'next'), message('assistant', 'a')],
    sent: [wire('user', 'q'), wire('assistant', 'run', 'ls', TOOL_USE), wire('user', toolResult(), reminder('terse'), 'next'), wire('assistant', 'a')],
  },
  {
    name: 'whitespace-only text is sent verbatim',
    history: [message('user', ' ', 'q'), message('assistant', '\n'), message('user', '\t'), callTurn([' \r\n ']), resultTurn()],
    sent: [wire('user', ' ', 'q'), wire('assistant', '\n'), wire('user', '\t'), wire('assistant', ' \r\n ', TOOL_USE), wire('user', toolResult())],
  },
  {
    name: 'an empty tool result still answers its call',
    history: [message('user', 'q'), callTurn(['run']), resultTurn('')],
    sent: [wire('user', 'q'), wire('assistant', 'run', TOOL_USE), wire('user', toolResult(''))],
  },
  // Empty text beside blocks that stay.
  {
    name: 'empty text before a tool call',
    history: [message('user', 'q'), callTurn(['']), resultTurn()],
    sent: [wire('user', 'q'), wire('assistant', TOOL_USE), wire('user', toolResult())],
  },
  {
    name: 'empty text around a tool call with text',
    history: [message('user', 'q'), callTurn(['run', ''], ['', 'done', '']), resultTurn()],
    sent: [wire('user', 'q'), wire('assistant', 'run', TOOL_USE, 'done'), wire('user', toolResult())],
  },
  {
    name: 'empty text after non-empty text, for each role',
    history: [message('user', 'q', ''), message('assistant', 'a', ''), message('system', 'terse', ''), message('assistant', 'b')],
    sent: [wire('user', 'q'), wire('assistant', 'a'), wire('user', reminder('terse')), wire('assistant', 'b')],
  },
  {
    name: 'several empty blocks in a row',
    history: [message('user', '', '', 'q', '', '', 'r', '', ''), message('assistant', '', '', 'a')],
    sent: [wire('user', 'q', 'r'), wire('assistant', 'a')],
  },
  // Messages with nothing left: gone, and their neighbours merge.
  {
    name: 'an assistant message of only empty text',
    history: [message('user', 'q'), message('assistant', ''), message('user', 'r')],
    sent: [wire('user', 'q', 'r')],
  },
  {
    name: 'a user message of only empty text',
    history: [message('user', 'q'), message('assistant', 'a'), message('user', '', ''), message('assistant', 'b')],
    sent: [wire('user', 'q'), wire('assistant', 'a', 'b')],
  },
  {
    name: 'a mid-conversation system message of only empty text',
    history: [message('user', 'q'), message('assistant', 'a'), message('system', ''), message('assistant', 'b')],
    sent: [wire('user', 'q'), wire('assistant', 'a', 'b')],
  },
  {
    name: 'consecutive messages of only empty text',
    history: [message('user', 'q'), message('assistant', ''), message('user', ''), message('system', ''), message('assistant', 'a')],
    sent: [wire('user', 'q'), wire('assistant', 'a')],
  },
  {
    name: 'an empty assistant message between a call and its result',
    history: [message('user', 'q'), callTurn([]), message('assistant', ''), resultTurn()],
    sent: [wire('user', 'q'), wire('assistant', TOOL_USE), wire('user', toolResult())],
  },
]

for (const { name, history, sent } of HISTORY_CASES) {
  test(`message history: ${name}`, () => {
    assert.deepEqual(toAnthropicMessages(history), sent)
    const unmarked = checkedBody(history).messages.map(({ role, content }) =>
      ({ role, content: content.map(({ cache_control: _mark, ...block }) => block) }))
    assert.deepEqual(unmarked, sent, 'claudeRequestBody sends the same messages')
  })
}

test('message history: only empty text leaves no messages', () => {
  assert.deepEqual(toAnthropicMessages([message('user', ''), message('assistant', '', ''), message('system', '')]), [])
})

/** LONG alternating one-block turns; `extra` text follows the block of each turn in `at`. */
function longHistory(extra = '', at: readonly number[] = []): Message[] {
  return range(0, LONG).map(turn =>
    message(turn % 2 === 0 ? 'user' : 'assistant', `b${turn}`, ...at.includes(turn) ? [extra] : []))
}

const markedTexts = (messages: AnthropicMessage[]): unknown[] =>
  messages.flatMap(entry => entry.content).filter(isMarked).map(block => block.text)

test('message history: empty text at a mark position changes neither the messages nor the marks', () => {
  const clean = checkedBody(longHistory()).messages
  assert.deepEqual(markedTexts(clean), GRID.map(index => `b${index}`))
  // One extra block after turn GRID[i] would sit exactly where mark i counts back to.
  for (const at of [...GRID.map(index => [index]), GRID, range(0, LONG)]) {
    assert.deepEqual(checkedBody(longHistory('', at)).messages, clean, `empty text after turns ${at.join()}`)
  }
  assert.deepEqual(checkedBody([...longHistory(), message('user', '')]).messages, clean, 'an empty last message')
})

test('message history: whitespace-only text at the tail is sent and the mark moves off it', () => {
  const { messages } = checkedBody(longHistory('\n', [TAIL]))
  assert.deepEqual(messages.at(-1)?.content, [
    { type: 'text', text: `b${TAIL}`, cache_control: cacheControl() },
    { type: 'text', text: '\n' },
  ])
  // The kept block counts, so the earlier marks sit one block later than in GRID.
  assert.deepEqual(markedTexts(messages), [...GRID.slice(0, -1).map(index => `b${index + 1}`), `b${TAIL}`])
})
