/**
 * Translate between the harness message vocabulary and the Anthropic Messages
 * API wire format used by the claude provider: request message assembly, tool
 * schema mapping, and a push-model SSE-event → StreamChunk state machine
 * ({@link AnthropicStreamTranslator}) so tests need no streams.
 */

import { createHash, type Hash } from 'node:crypto'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../compat.js'
import type {
  ContentBlock,
  ReplayEnvelope,
  StreamChunk,
  TokenUsage,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { parseSse } from './sse.js'
import { toolResultImagesLabel } from './resolved.js'
import type { ResolvedToolResultBlock, TranslatableBlock, TranslatableMessage } from './resolved.js'

/**
 * The Claude Code identity block. The subscription endpoint rejects requests
 * that do not present as Claude Code, so this block is REQUIRED as the first
 * system entry on every request.
 */
export const CLAUDE_CODE_IDENTITY = 'You are Claude Code, Anthropic\'s official CLI for Claude.'

/** Tags wrapping a mid-conversation system message where it sits in the history. */
export const SYSTEM_REMINDER_OPEN = '<system-reminder>'
export const SYSTEM_REMINDER_CLOSE = '</system-reminder>'

/**
 * How far apart consecutive message breakpoints sit, in content blocks.
 *
 * A breakpoint looks back at most 20 blocks for an entry an earlier request
 * wrote, so marks must stay closer than that: one agentic turn can append a
 * dozen tool_use/tool_result blocks at once, and a single trailing mark would
 * silently fall out of range and rebuild the whole prefix.
 */
export const CACHE_BLOCK_STRIDE = 15

/**
 * Message breakpoints per request. Anthropic allows four in total and the
 * last `system` block takes the fourth, so three are left for the history —
 * enough to tolerate a turn appending roughly {@link CACHE_BLOCK_STRIDE} × 3
 * blocks before a read is lost.
 */
export const MESSAGE_CACHE_BREAKPOINTS = 3

/**
 * How long Anthropic keeps a cache entry after its last use: five minutes
 * (the API default) or one hour. A one-hour entry is written at twice the base
 * input price instead of 1.25×, and reads cost the same either way.
 */
export type PromptCacheTtl = '5m' | '1h'

/** The API default; a marker at this TTL carries no `ttl` field at all. */
export const DEFAULT_PROMPT_CACHE_TTL: PromptCacheTtl = '5m'

/**
 * Build one `cache_control` marker.
 *
 * Five minutes is spelled by omitting `ttl`, so a request that does not opt in
 * stays byte-identical to what earlier releases sent.
 * @param ttl - cache lifetime; defaults to five minutes.
 * @returns a fresh marker object (callers attach it to one block each).
 */
export function cacheControl(ttl: PromptCacheTtl = DEFAULT_PROMPT_CACHE_TTL): Record<string, unknown> {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
}

/** One Anthropic request message. */
export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: Record<string, unknown>[]
}

/**
 * What a response's thinking is bound to, recorded with the response.
 *
 * Anthropic binds each returned `thinking` / `redacted_thinking` block to its
 * prefix (the top-level `system`, the set of `tools`, and everything before
 * the block in `messages`, thinking blocks and cache markers aside) and to the
 * thinking block that preceded it. A block sent back after its prefix changed
 * fails the server's check: it is silently dropped or the request is rejected
 * (HTTP 400), depending on the account. Recording the binding lets a later
 * request tell, before sending, which blocks are still valid. See
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#prefix-check
 */
export interface ThinkingBinding {
  /** {@link prefixDigest} of the request the response was produced for. */
  prefix: string
  /** {@link replayDigest} of the last thinking block that request sent; null when it sent none. */
  prev: string | null
  /**
   * Set on the response to a request sent after the API refused replayed
   * thinking: no thinking from before that response is sent again.
   */
  reset?: true
}

/**
 * Response-level part of the replay envelope this translator emits. The tag
 * keeps a history entry written by another adapter (or another envelope
 * shape) from being read as Anthropic thinking metadata, and a response
 * recorded without its binding is never replayed.
 */
export interface AnthropicReplayResponse extends Partial<ThinkingBinding> {
  kind: 'anthropic'
  version: 2
  /** {@link responseContentDigest} of the response's own non-thinking content, as streamed. */
  content?: string
}

/**
 * Per-block replay metadata, aligned with the emitted blocks: a `thinking`
 * block keeps its signature, a `redacted_thinking` block keeps its opaque
 * payload, and every other block needs nothing.
 */
export type AnthropicBlockReplay =
  | Record<string, never>
  | { signature: string }
  | { redactedData: string }

/** Harness text standing in for a `redacted_thinking` block, which carries no readable reasoning. */
export const REDACTED_THINKING_TEXT = '[Reasoning redacted]'

/** A short, stable identity for one thinking block's signature or redacted payload. */
export function replayDigest(opaque: string): string {
  return createHash('sha256').update(opaque, 'utf8').digest('base64url').slice(0, 22)
}

/** JSON with object keys sorted, so equal content always hashes equally. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort()
      .filter(key => record[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** A wire block as the prefix check sees it: cache markers are not part of the prefix. */
function prefixView(block: Record<string, unknown>): Record<string, unknown> {
  if (!('cache_control' in block)) return block
  const { cache_control: _marker, ...rest } = block
  return rest
}

/** Whether a wire block is a thinking block, which Anthropic does not accept a `cache_control` on. */
function isThinkingBlock(block: Record<string, unknown>): boolean {
  return block.type === 'thinking' || block.type === 'redacted_thinking'
}

/**
 * Whether text holds nothing but whitespace, or nothing at all.
 *
 * Blank system, user and assistant text is never sent: it says nothing, and
 * the Messages API refuses the whole request over it (HTTP 400: "text content
 * blocks must be non-empty", "text content blocks must contain non-whitespace
 * text"). A tool result is data, not something said, and follows its own rule
 * ({@link toolResultContent}).
 */
function isBlankText(text: string): boolean {
  return text.trim().length === 0
}

/** Whether Anthropic accepts a `cache_control` on a wire block; it rejects thinking and empty text (HTTP 400). */
function canCarryCacheMark(block: Record<string, unknown>): boolean {
  return !isThinkingBlock(block) && !(block.type === 'text' && isBlankText(String(block.text)))
}

/**
 * Digest of the request-level part of every thinking block's prefix: the
 * `system` blocks, and the `tools` compared as a set (their order does not
 * matter to the check), without cache markers.
 * @param system - the request's `system` blocks.
 * @param tools - the request's `tools`, when it sends any.
 * @returns the digest each message-level prefix digest starts from.
 */
export function requestBaseDigest(
  system: readonly Record<string, unknown>[],
  tools: readonly Record<string, unknown>[] = [],
): string {
  const set = tools.map(tool => canonicalJson(prefixView(tool))).sort()
  return createHash('sha256')
    .update(canonicalJson(system.map(prefixView)))
    .update(`\u0000${set.join('\u0000')}`)
    .digest('base64url')
}

/** A running prefix digest: the request base, then each non-thinking block with its role. */
function prefixHash(base: string): Hash {
  return createHash('sha256').update(base)
}

function hashBlock(hash: Hash, role: string, block: Record<string, unknown>): void {
  hash.update(`\u0001${role}\u0000${canonicalJson(prefixView(block))}`)
}

function prefixDigest(hash: Hash): string {
  return hash.copy().digest('base64url').slice(0, 32)
}

/**
 * The wire block an assistant message's non-reasoning block is sent as;
 * undefined for blocks the Messages API does not accept there.
 * @param toolId - the id a tool call is sent with: {@link anthropicToolIds}
 * in a request, the stored id where the response-content digest is taken.
 */
function assistantWireBlock(
  block: TranslatableBlock | ContentBlock,
  toolId: (id: string) => string,
): Record<string, unknown> | undefined {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'tool-call':
      return { type: 'tool_use', id: toolId(String(block.id)), name: block.name, input: parseToolInput(block.arguments) }
    case 'image':
      return 'dataBase64' in block
        ? { type: 'image', source: { type: 'base64', media_type: block.mediaType, data: block.dataBase64 } }
        : undefined
    default:
      return undefined
  }
}

/**
 * Digest of one assistant response's non-thinking content in wire form. A
 * thinking block that follows text or a tool call of its own response is bound
 * to that content too, so replay also requires the stored response to be
 * unchanged.
 */
export function responseContentDigest(blocks: readonly (TranslatableBlock | ContentBlock)[]): string {
  const hash = createHash('sha256')
  for (const block of blocks) {
    // Stored ids: the digest is recorded while streaming, before any request maps them.
    const wire = assistantWireBlock(block, id => id)
    if (wire !== undefined) hash.update(`${canonicalJson(wire)}\u0000`)
  }
  return hash.digest('base64url').slice(0, 22)
}

/**
 * How one request replays thinking: the route and concrete model it targets
 * and the {@link requestBaseDigest} of its own `system` and `tools`.
 *
 * This plugin conservatively replays thinking only to the same concrete
 * provider, account and model that produced it (the account through
 * {@link streamAccountWithReplay}). Some models support cross-model thinking
 * replay; this plugin does not enable it.
 */
export interface ThinkingReplayContext {
  provider: string
  model: string
  base: string
  /** Send no thinking at all: the one-time fallback after the API refused replayed thinking. */
  disabled?: boolean
}

/** One stored reasoning block that could be replayed. */
interface ThinkingCandidate {
  /** The wire block to send. */
  block: Record<string, unknown>
  digest: string
  /** The thinking block it followed when produced; null for none. */
  predecessor: string | null
  /** Index into {@link ReplayHistory.responses}. */
  response: number
}

/** One stored response of this route and model with a readable envelope. */
interface StoredResponse {
  binding: Partial<ThinkingBinding>
  /** The response's own content is what it was when its thinking was produced. */
  contentIntact: boolean
  /** Running prefix digest where the response starts in this request (set while assembling). */
  prefixHere?: string
  /** Index of the wire message holding the response's first block (set while assembling). */
  wireMessage?: number
}

/** The replay metadata of one history, for one request. */
interface ReplayHistory {
  responses: StoredResponse[]
  candidates: ThinkingCandidate[]
  /** Response index of each assistant message (by message index) that has an envelope. */
  responseOf: Map<number, number>
  /** Candidate index of each replayable reasoning block, by message index then content position. */
  slots: Map<number, Map<number, number>>
}

/** Read the stored replay metadata of a history: responses of the request's own route and model only. */
function replayHistory(messages: readonly TranslatableMessage[], replay: ThinkingReplayContext | undefined): ReplayHistory {
  const history: ReplayHistory = { responses: [], candidates: [], responseOf: new Map(), slots: new Map() }
  if (replay === undefined) return history
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role !== 'assistant') continue
    const source = message.source
    if (source?.kind !== 'model' || source.provider !== replay.provider || source.model !== replay.model) continue
    const state = source.replayState
    if (state === null || typeof state !== 'object') continue
    const envelope = state as { response?: unknown; blocks?: unknown }
    const response = envelope.response as Partial<AnthropicReplayResponse> | null | undefined
    if (response === null || typeof response !== 'object' || response.kind !== 'anthropic' || response.version !== 2) continue
    const entries = envelope.blocks
    if (!Array.isArray(entries) || entries.length !== message.content.length) continue
    const binding: Partial<ThinkingBinding> = {
      ...typeof response.prefix === 'string' ? { prefix: response.prefix } : {},
      ...response.prev === null || typeof response.prev === 'string' ? { prev: response.prev } : {},
      ...response.reset === true ? { reset: true as const } : {},
    }
    const index = history.responses.push({
      binding,
      contentIntact: typeof response.content === 'string' && response.content === responseContentDigest(message.content),
    }) - 1
    history.responseOf.set(messageIndex, index)
    // The first thinking block followed whatever the request sent last; each
    // later one follows the previous thinking block of the same response.
    let predecessor: string | null | undefined = binding.prev
    const slots = new Map<number, number>()
    for (const [position, block] of message.content.entries()) {
      // Blank text is not sent, so thinking produced after it no longer has the
      // prefix it was signed with.
      if (block.type === 'text' && isBlankText(block.text)) break
      if (block.type !== 'reasoning') continue
      const entry = entries[position] as Record<string, unknown> | null | undefined
      let wire: Record<string, unknown> | undefined
      let digest: string | undefined
      if (entry !== null && typeof entry === 'object' && typeof entry.redactedData === 'string' && entry.redactedData.length > 0) {
        wire = { type: 'redacted_thinking', data: entry.redactedData }
        digest = replayDigest(entry.redactedData)
      } else if (entry !== null && typeof entry === 'object' && typeof entry.signature === 'string' && entry.signature.length > 0) {
        // The text goes back exactly as it was received, with its signature.
        wire = { type: 'thinking', thinking: block.text, signature: entry.signature }
        digest = replayDigest(entry.signature)
      }
      if (wire !== undefined && digest !== undefined && predecessor !== undefined) {
        slots.set(position, history.candidates.push({ block: wire, digest, predecessor, response: index }) - 1)
      }
      // An unsigned block breaks the chain: nothing after it in this response can be placed.
      predecessor = digest
    }
    if (slots.size > 0) history.slots.set(messageIndex, slots)
  }
  return history
}

/**
 * Pick the thinking blocks to send.
 *
 * The API accepts a replayed block only when its prefix is what it was when the
 * block was produced, and when the thinking block sent right before it is the
 * one it followed. The blocks kept must be an unbroken run of the original
 * sequence: the oldest or the newest may be left out, a middle one may not,
 * and one left out must stay out, because later blocks were produced without
 * it. So the run starts at the newest block whose prefix still matches and
 * follows each block's recorded predecessor backwards, stopping at the first
 * block that is missing, changed, or older than a refusal.
 * @returns the candidate indexes to send.
 */
function selectThinking(history: ReplayHistory, replay: ThinkingReplayContext | undefined): Set<number> {
  const chosen = new Set<number>()
  if (replay === undefined || replay.disabled === true) return chosen
  let barrier = -1
  for (const [index, response] of history.responses.entries()) if (response.binding.reset === true) barrier = index
  const usable = (index: number): boolean => {
    const candidate = history.candidates[index]
    const response = history.responses[candidate.response]
    return candidate.response >= barrier && response.contentIntact
      && response.binding.prefix !== undefined && response.binding.prefix === response.prefixHere
  }
  let at = -1
  for (let index = history.candidates.length - 1; index >= 0; index--) if (usable(index)) { at = index; break }
  while (at >= 0) {
    chosen.add(at)
    const predecessor = history.candidates[at].predecessor
    if (predecessor === null) break
    let previous = -1
    for (let earlier = at - 1; earlier >= 0; earlier--) {
      if (history.candidates[earlier].digest === predecessor) { previous = earlier; break }
    }
    at = previous !== -1 && usable(previous) ? previous : -1
  }
  return chosen
}

/**
 * Whether an HTTP failure is the API refusing a replayed thinking block:
 * ``messages.N.content.M: Invalid `signature` in `thinking` block`` (a
 * signature it cannot verify, or one bound to a different prefix) or an
 * invalid `redacted_thinking` payload. Resending the same body fails the same
 * way; dropping the replayed thinking does not.
 */
export function isRefusedThinkingError(error: LlmError): boolean {
  return error.failure.status === 400
    && /Invalid `(?:signature|data)` in `(?:redacted_)?thinking` block/.test(error.message)
}

/** The messages to send, plus the binding the response to them must record. */
export interface AnthropicMessagesAssembly {
  messages: AnthropicMessage[]
  /** Indexes of the stored messages with at least one block in {@link messages}; a leading system message is never one. */
  sent: ReadonlySet<number>
  binding: ThinkingBinding
  /** How many thinking / redacted_thinking blocks are replayed. */
  replayedThinking: number
}

/**
 * Preserve native image blocks, retaining the existing text-only wire shape.
 *
 * On a successful result, whitespace is part of what the tool returned and is
 * sent verbatim; the API accepts it here, also as a text block of its own
 * beside an image. Only zero-length text, which has nothing to preserve, gets
 * no block. A failed result does not send its text through this shape: see
 * {@link toolResultBlocks}, which replaces blank failed text with a fixed
 * sentence and moves images outside the `tool_result`.
 */
function toolResultContent(block: ResolvedToolResultBlock): string | Record<string, unknown>[] {
  if (!block.content.some(part => part.type === 'image' && 'dataBase64' in part)) {
    return block.content.map(part => (part.type === 'text' ? part.text : '')).join('')
  }
  const content: Record<string, unknown>[] = []
  for (const part of block.content) {
    if (part.type === 'text' && part.text.length > 0) content.push({ type: 'text', text: part.text })
    if (part.type === 'image' && 'dataBase64' in part) {
      content.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.dataBase64 } })
    }
  }
  return content
}

/**
 * Sent as the text of a failed tool result that has none, or only whitespace,
 * when the request is built. That is after `resolveImages`, which adds a
 * reference line to every image: a stored result of only images has that line
 * as its text and does not get this one. Requests already sent depend on this
 * exact text: a change rewrites the cached prefix.
 */
const EMPTY_ERROR_RESULT_TEXT = 'The tool call failed. No text is available from its result.'

/**
 * Put between the text blocks of a failed tool result, which are sent as one
 * string. A tool can store its error message and its output as separate blocks
 * without a line break at the end of either. Requests already sent depend on
 * this exact separator: a change rewrites the cached prefix.
 */
const ERROR_RESULT_TEXT_SEPARATOR = '\n'

/**
 * The wire blocks one tool result is sent as.
 *
 * The Messages API accepts only text in a failed result, and requires some
 * (HTTP 400: "all content must be type `text` if `is_error` is true", "content
 * cannot be empty if `is_error` is true"). Whether it accepts a text block of
 * only whitespace there is not known, so the text of a failed result is sent
 * as one string, which is never blank. Its images follow it in the same user
 * message, under the label `withToolResultImages` uses on wires whose tool
 * results are always text; {@link leadWithToolResults} then moves them behind
 * every result of the turn. A successful result keeps its images inside.
 * @param block - the tool result with resolved images.
 * @param toolUseId - the wire id of the call it answers.
 * @returns the `tool_result` block, then any images sent outside it.
 */
function toolResultBlocks(block: ResolvedToolResultBlock, toolUseId: string): Record<string, unknown>[] {
  const content = toolResultContent(block)
  if (block.isError !== true) return [{ type: 'tool_result', tool_use_id: toolUseId, content }]
  const text = block.content
    .flatMap(part => part.type === 'text' && part.text.length > 0 ? [part.text] : [])
    .join(ERROR_RESULT_TEXT_SEPARATOR)
  const images = typeof content === 'string' ? [] : content.filter(part => part.type === 'image')
  return [
    {
      type: 'tool_result',
      tool_use_id: toolUseId,
      content: text.trim().length > 0 ? text : EMPTY_ERROR_RESULT_TEXT,
      is_error: true,
    },
    ...images.length > 0 ? [{ type: 'text', text: toolResultImagesLabel(toolUseId) }, ...images] : [],
  ]
}

/** Parse a tool call's raw JSON arguments into Anthropic's object-shaped `input`. */
function parseToolInput(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    // The model produced malformed JSON; an empty object keeps the request valid.
    return {}
  }
}

/**
 * The ids the Messages API accepts in `tool_use.id` and
 * `tool_result.tool_use_id`. Any other id is refused with HTTP 400:
 * ``messages.N.content.M.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'``.
 */
const ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]+$/

/** Longest id {@link generatedToolId} builds; Anthropic's own ids are shorter. */
const GENERATED_TOOL_ID_MAX_LENGTH = 64

/** Base64url digest characters closing a generated id (96 bits). */
const GENERATED_TOOL_ID_DIGEST = 16

/** The call id a tool-role message answers: its own correlation field, else the call its source names. */
function toolMessageCallId(message: TranslatableMessage): string | undefined {
  return message.toolCallId ?? message.tool_call_id
    ?? (message.source?.kind === 'tool' ? String(message.source.callId) : undefined)
}

/**
 * The accepted id sent for a refused one: the original with every run of
 * refused characters replaced by `_`, cut short, then a digest of the whole
 * original. It stays readable next to the history, uses only accepted
 * characters (base64url included), and depends on nothing but the original
 * and the attempt. Requests already sent depend on this exact form: a change
 * rewrites the cached prefix and drops recorded thinking of switched sessions.
 * @param id - the stored id, which the API refuses.
 * @param attempt - 0, or how many candidates were already taken in this request.
 */
function generatedToolId(id: string, attempt: number): string {
  const digest = createHash('sha256').update(attempt === 0 ? id : `${attempt}\u0000${id}`).digest('base64url')
  const stem = id.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, GENERATED_TOOL_ID_MAX_LENGTH - GENERATED_TOOL_ID_DIGEST - 1)
  return `${stem}_${digest.slice(0, GENERATED_TOOL_ID_DIGEST)}`
}

/**
 * The wire id of every tool call and tool result in one request.
 *
 * A session can switch providers, so its history can hold calls another
 * route produced, with ids the Messages API refuses: the OpenAI Codex route
 * records `call_…|fc_…`. Such ids are rewritten here, in the request only;
 * the stored history keeps its own.
 *
 * - An accepted id is sent verbatim, so a request whose ids are all accepted
 *   is byte-identical to one built without this step.
 * - A refused id becomes {@link generatedToolId}. Its first candidate depends
 *   only on the original, so every request of a session sends the same id and
 *   the cached prefix and the thinking prefix check keep matching. Only a later
 *   call already holding that exact candidate (a 96-bit digest match) moves
 *   it: one cache miss, never a refused request.
 * - No two ids share a wire id: every accepted id is reserved first, and a
 *   generated id already taken is derived again. A call and the results that
 *   answer it carry the same stored id, so they stay paired whichever history
 *   format names the call.
 * @param messages - the request's messages.
 * @returns the wire id of a stored tool-call id.
 */
function anthropicToolIds(messages: readonly TranslatableMessage[]): (id: string) => string {
  const stored = new Set<string>()
  for (const message of messages) {
    const answered = message.role === 'tool' ? toolMessageCallId(message) : undefined
    if (answered !== undefined) stored.add(answered)
    for (const block of message.content) {
      if (block.type === 'tool-call') stored.add(String(block.id))
      else if (block.type === 'tool-result') stored.add(String(block.toolCallId))
    }
  }
  const taken = new Set([...stored].filter(id => ANTHROPIC_TOOL_ID.test(id)))
  const generated = new Map<string, string>()
  for (const id of stored) {
    if (ANTHROPIC_TOOL_ID.test(id)) continue
    let attempt = 0
    let wire = generatedToolId(id, attempt)
    while (taken.has(wire)) wire = generatedToolId(id, ++attempt)
    taken.add(wire)
    generated.set(id, wire)
  }
  return id => generated.get(id) ?? id
}

/**
 * Move a user message's `tool_result` blocks into one contiguous run at the
 * front, preserving the relative order of both groups.
 *
 * Anthropic answers every `tool_use` against the blocks that *lead* the next
 * message, so a block of any other kind before or between the results reads
 * as a call left unanswered and the request is rejected. The harness merges
 * everything queued for one user turn into a single message, and a parallel
 * tool batch arrives as one result message per call, so any context spliced
 * mid-batch lands between two results. Restoring the run here keeps that
 * independent of delivery order. Order *among* the results does not matter.
 * @param message - one assembled user message, reordered in place.
 */
function leadWithToolResults(message: AnthropicMessage): void {
  const firstOther = message.content.findIndex(block => block.type !== 'tool_result')
  if (firstOther === -1) return
  if (!message.content.slice(firstOther).some(block => block.type === 'tool_result')) return
  message.content = [
    ...message.content.filter(block => block.type === 'tool_result'),
    ...message.content.filter(block => block.type !== 'tool_result'),
  ]
}

/**
 * Index of the first non-system message; `messages.length` when every message
 * is a system one.
 *
 * A system message before the conversation starts is the operator's opening
 * instruction and belongs in the `system` slot. One that arrives later is
 * mid-conversation context, and hoisting it into `system` would move bytes in
 * front of the whole history — invalidating every cached turn behind it — so
 * it stays where it is, as a reminder block in `messages`.
 * @param messages - ordered conversation messages.
 * @returns the boundary index separating the two.
 */
function conversationStart(messages: readonly TranslatableMessage[]): number {
  const index = messages.findIndex(message => message.role !== 'system')
  return index === -1 ? messages.length : index
}

/**
 * Convert harness messages into Anthropic messages. Consecutive same-role
 * messages merge into one message with multiple content blocks; tool results
 * arrive as user messages with `tool_result` blocks, which a merged user
 * message keeps in one leading run ({@link leadWithToolResults}); system-role
 * messages before the conversation starts are handled by
 * {@link toAnthropicSystem} and skipped here, while a later one rides in
 * place as a user-role `<system-reminder>` block.
 * Images must arrive pre-resolved ({@link TranslatableMessage}); an
 * unresolved ImageBlock is skipped because its bytes are unreachable here.
 *
 * Reasoning blocks are replayed as signed `thinking` / `redacted_thinking`
 * blocks, in their original position, only for responses of the request's
 * own route and model whose binding still holds ({@link selectThinking}):
 * the prefix each was produced after is computed here from the request being
 * built, so a changed system prompt, tool set or earlier message drops the
 * thinking that depended on it while the rest of the history is sent as before.
 *
 * Tool-call ids the Messages API refuses, such as the OpenAI Codex route's
 * `call_…|fc_…`, go out in an accepted form that is the same on every request
 * ({@link anthropicToolIds}); accepted ids and the stored history are unchanged.
 * @param messages - ordered conversation messages with resolved images.
 * @param replay - the request's route, model and request-level prefix;
 * omitted, no reasoning is replayed.
 * @returns the messages and the binding the response to them must record.
 */
export function assembleAnthropicMessages(
  messages: readonly TranslatableMessage[],
  replay?: ThinkingReplayContext,
): AnthropicMessagesAssembly {
  const history = replayHistory(messages, replay)
  const toolId = anthropicToolIds(messages)
  const out: AnthropicMessage[] = []
  /** Placeholder object of each candidate, so the final position is known before choosing. */
  const placeholders = new Map<Record<string, unknown>, number>()
  /** Stored message index of each block, so what was sent can be read off the final messages. */
  const origins = new Map<Record<string, unknown>, number>()
  const start = conversationStart(messages)
  for (const [index, message] of messages.entries()) {
    // A leading system message is an opening instruction; toAnthropicSystem
    // owns those. A later one rides here so the cached prefix ahead of it
    // stays byte-identical.
    if (message.role === 'system' && index < start) continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const blocks: Record<string, unknown>[] = []
    if (message.role === 'tool') {
      const id = toolMessageCallId(message)
      if (id === undefined) throw new LlmError('tool result has no call id', 'INVALID_REQUEST')
      blocks.push(...toolResultBlocks({
        type: 'tool-result',
        toolCallId: ToolCallId(id),
        content: message.content,
        ...message.isError === undefined ? {} : { isError: message.isError },
      }, toolId(id)))
      for (const block of blocks) origins.set(block, index)
      const last = out[out.length - 1]
      if (last?.role === 'user') last.content.push(...blocks)
      else out.push({ role: 'user', content: blocks })
      continue
    }
    const slots = history.slots.get(index)
    for (const [position, block] of message.content.entries()) {
      switch (block.type) {
        case 'reasoning': {
          const candidate = slots?.get(position)
          if (candidate !== undefined) {
            const placeholder: Record<string, unknown> = { type: 'thinking' }
            placeholders.set(placeholder, candidate)
            blocks.push(placeholder)
          }
          break
        }
        case 'text':
          // Other providers store a response that only calls tools with an
          // empty text block beside the call.
          if (isBlankText(block.text)) break
          blocks.push({
            type: 'text',
            text: message.role === 'system'
              ? `${SYSTEM_REMINDER_OPEN}${block.text}${SYSTEM_REMINDER_CLOSE}`
              : block.text,
          })
          break
        case 'tool-call':
          // Anthropic accepts `tool_use` only in assistant messages, and only
          // when a matching `tool_result` follows. A tool call in any other
          // role is replayed narrative — a settled subagent's closing message
          // spliced into the parent as a user-role notice carries the calls it
          // died holding, which no result will ever answer — so it rides as
          // descriptive text instead of a call the API would reject.
          blocks.push(role === 'assistant'
            ? assistantWireBlock(block, toolId) as Record<string, unknown>
            : { type: 'text', text: `[tool call ${block.name}: ${block.arguments}]` })
          break
        case 'tool-result':
          blocks.push(...toolResultBlocks(block, toolId(String(block.toolCallId))))
          break
        case 'image':
          if ('dataBase64' in block) {
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: block.mediaType, data: block.dataBase64 },
            })
          }
          // An unresolved ImageBlock carries only an attachment reference; the
          // adapter resolves images before translation, so this is skipped.
          break
        default:
          // Unknown blocks carry nothing the Messages API accepts.
          break
      }
    }
    if (blocks.length === 0) continue
    for (const block of blocks) origins.set(block, index)
    const response = history.responseOf.get(index)
    const last = out[out.length - 1]
    if (last !== undefined && last.role === role) {
      // Merged into an earlier message: not where the response started when
      // it was produced, so its prefix cannot match.
      last.content.push(...blocks)
    } else {
      if (response !== undefined) history.responses[response]!.wireMessage = out.length
      out.push({ role, content: blocks })
    }
  }
  for (const message of out) {
    if (message.role === 'user') leadWithToolResults(message)
  }
  // The prefix of every position: the request base, then each message's role
  // and its non-thinking blocks, cache markers aside. If dropping unchosen
  // thinking leaves a thinking-only assistant message empty, omit it, merge any
  // newly adjacent same-role messages, and recompute prefixes so later turns
  // bind to the actual compacted wire sequence rather than an empty message.
  let working: { role: 'user' | 'assistant'; content: Record<string, unknown>[]; responses: number[] }[] = out.map(message => ({
    role: message.role,
    content: message.content,
    responses: [],
  }))
  for (const [responseIndex, response] of history.responses.entries()) {
    if (response.wireMessage !== undefined) working[response.wireMessage]!.responses.push(responseIndex)
  }
  let chosen = new Set<number>()
  let hash = prefixHash(replay?.base ?? '')
  for (;;) {
    hash = prefixHash(replay?.base ?? '')
    for (const response of history.responses) delete response.prefixHere
    for (const message of working) {
      const digest = prefixDigest(hash)
      for (const responseIndex of message.responses) history.responses[responseIndex]!.prefixHere = digest
      hash.update(`\u0002${message.role}`)
      for (const block of message.content) if (!placeholders.has(block)) hashBlock(hash, message.role, block)
    }
    chosen = selectThinking(history, replay)
    let droppedEmpty = false
    const next: typeof working = []
    for (const message of working) {
      const remaining = message.content.filter(block => {
        const candidate = placeholders.get(block)
        return candidate === undefined || chosen.has(candidate)
      })
      if (remaining.length === 0) {
        droppedEmpty = true
        continue
      }
      const previous = next[next.length - 1]
      if (previous !== undefined && previous.role === message.role) {
        previous.content.push(...message.content)
        if (previous.role === 'user') leadWithToolResults(previous)
      } else {
        next.push({ role: message.role, content: message.content, responses: message.responses })
      }
    }
    if (!droppedEmpty) break
    working = next
  }
  let prev: string | null = null
  let replayed = 0
  const sent = new Set<number>()
  const finalMessages: AnthropicMessage[] = working.map(message => ({
    role: message.role,
    content: message.content.flatMap(block => {
      const candidate = placeholders.get(block)
      if (candidate !== undefined && !chosen.has(candidate)) return []
      sent.add(origins.get(block)!)
      if (candidate === undefined) return [block]
      replayed += 1
      prev = history.candidates[candidate]!.digest
      return [history.candidates[candidate]!.block]
    }),
  }))
  return {
    messages: finalMessages,
    sent,
    binding: {
      prefix: prefixDigest(hash),
      prev: replay?.disabled === true ? null : prev,
      ...replay?.disabled === true ? { reset: true as const } : {},
    },
    replayedThinking: replayed,
  }
}

/**
 * Convert harness messages into Anthropic messages ({@link assembleAnthropicMessages}).
 * @param messages - ordered conversation messages with resolved images.
 * @param replay - the request's route, model and request-level prefix; omitted, no reasoning is replayed.
 * @returns Anthropic messages in conversation order.
 */
export function toAnthropicMessages(messages: readonly TranslatableMessage[], replay?: ThinkingReplayContext): AnthropicMessage[] {
  return assembleAnthropicMessages(messages, replay).messages
}

/**
 * Mark the conversation's cache breakpoints in place: the last content block,
 * then one every {@link CACHE_BLOCK_STRIDE} blocks backwards, {@link
 * MESSAGE_CACHE_BREAKPOINTS} in total.
 *
 * The history is append-only, so the block one request marks last is
 * byte-identical in the next — that entry is what the next request reads.
 * Marks are counted across the flattened block sequence, not per message,
 * because the lookback window Anthropic walks counts blocks the same way.
 *
 * Anthropic rejects a `cache_control` on a `thinking`, `redacted_thinking` or
 * empty text block (HTTP 400), so a mark that would land on one moves to the
 * nearest earlier block that can carry it; the prefix it caches still includes
 * the skipped block, which the next mark's lookback spans either way.
 * @param messages - assembled Anthropic messages, marked in place.
 * @param ttl - cache lifetime for every mark; defaults to five minutes.
 */
export function markMessageCache(messages: readonly AnthropicMessage[], ttl?: PromptCacheTtl): void {
  const blocks = messages.flatMap(message => message.content)
  let floor = blocks.length
  for (let mark = 0; mark < MESSAGE_CACHE_BREAKPOINTS; mark++) {
    let at = Math.min(blocks.length - 1 - mark * CACHE_BLOCK_STRIDE, floor - 1)
    while (at >= 0 && !canCarryCacheMark(blocks[at])) at -= 1
    if (at < 0) return
    blocks[at].cache_control = cacheControl(ttl)
    floor = at
  }
}

/**
 * Build the Anthropic `system` array: the mandatory Claude Code identity
 * block, then the explicit system prompt, then any system-role messages.
 *
 * Blank text is left out. DSH records a withdrawn prompt section as a text
 * block with empty text and leaves dropping it to the adapter; Anthropic
 * rejects the `cache_control` the last block carries when its text is empty
 * (HTTP 400). Other text is sent verbatim. The identity block is never blank,
 * so there is always a block to mark.
 * @param system - explicit system prompt, when set.
 * @param messages - conversation messages; the system-role text preceding the
 * conversation is appended, and a later one is left to {@link toAnthropicMessages}.
 * @param ttl - cache lifetime for the tools+system mark; defaults to five minutes.
 * @returns the system content blocks.
 */
export function toAnthropicSystem(
  system?: string,
  messages?: readonly TranslatableMessage[],
  ttl?: PromptCacheTtl,
): Record<string, unknown>[] {
  const texts = [CLAUDE_CODE_IDENTITY, system ?? '']
  const history = messages ?? []
  for (const message of history.slice(0, conversationStart(history))) {
    for (const block of message.content) {
      if (block.type === 'text') texts.push(block.text)
    }
  }
  const blocks: Record<string, unknown>[] = texts.filter(text => !isBlankText(text)).map(text => ({ type: 'text', text }))
  // `tools` renders ahead of `system`, so this one marker caches both. It is
  // deliberately separate from the message marks: a tool_choice or thinking
  // change invalidates the messages tier only, and this entry survives it.
  //
  // Anthropic processes `tools`, `system`, then `messages`, and rejects a
  // one-hour mark that follows a five-minute one (HTTP 400). This mark and the
  // message marks therefore share one TTL, which can never hit that ordering.
  blocks[blocks.length - 1].cache_control = cacheControl(ttl)
  return blocks
}

/**
 * Map harness tool schemas to Anthropic tools, in name order.
 *
 * `tools` renders at position 0 of the cached prefix, so any reordering
 * invalidates every cache entry behind it — `system` and the whole
 * conversation included. Registration order belongs to the caller and plugin
 * load order can differ between processes, so the wire order is fixed here
 * instead. Anthropic selects a tool by name; the array order carries nothing.
 * @param tools - tool schemas from the request.
 * @returns Anthropic `tools` array entries, ordered by tool name.
 */
export function toAnthropicTools(tools: readonly ToolSchema[]): Record<string, unknown>[] {
  return [...tools]
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .map(tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }))
}

/** Name of the server-side tool search tool this adapter adds (regex variant). */
export const TOOL_SEARCH_TOOL_NAME = 'tool_search_tool_regex'

/** Version tag of the regex tool search tool, as documented for the Messages API. */
export const TOOL_SEARCH_TOOL_TYPE = 'tool_search_tool_regex_20251119'

/**
 * Whether a tool name matches one `claudeDeferTools` pattern. A pattern is a
 * literal name, or a literal prefix followed by a single trailing `*`
 * (`mcp__*`); a bare `*` matches everything. Nothing else is a wildcard, so
 * a pattern can never be a regular expression a model or a config typo could
 * turn into something unexpected.
 * @param name - tool name.
 * @param pattern - one configured pattern.
 * @returns true when the pattern covers the name.
 */
export function matchesDeferPattern(name: string, pattern: string): boolean {
  if (pattern.length === 0) return false
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  return name === pattern
}

/** Options for {@link toAnthropicToolsDeferred}. */
export interface DeferredToolsOptions {
  /** Name patterns whose tools are sent with `defer_loading: true`. */
  deferPatterns: readonly string[]
}

/**
 * Like {@link toAnthropicTools}, with deferred loading and the tool search
 * tool added. A tool is deferred when DSH marked it (`deferLoading`) or when
 * its name matches one of `deferPatterns`.
 *
 * The API rejects a request in which every tool is deferred, but the search
 * tool is itself a loaded tool, so deferring every other tool is valid
 * (verified against the endpoint). It is added only when something is
 * actually deferred; otherwise the output equals {@link toAnthropicTools}.
 * The API also rejects `cache_control` on a deferred tool: this function never
 * adds one, and the request body places its cache mark on `system`. The wire
 * order stays name-sorted for the existing cache-prefix reason, with the
 * search tool first so that the deferred set never moves a loaded tool.
 * @param tools - tool schemas from the request.
 * @param options - defer rule.
 * @returns Anthropic `tools` array entries.
 */
export function toAnthropicToolsDeferred(
  tools: readonly ToolSchema[],
  options: DeferredToolsOptions,
): Record<string, unknown>[] {
  const isDeferred = (tool: ToolSchema): boolean =>
    tool.deferLoading === true || options.deferPatterns.some(pattern => matchesDeferPattern(tool.name, pattern))
  const deferred = tools.filter(isDeferred)
  if (deferred.length === 0) return toAnthropicTools(tools)
  const deferredNames = new Set(deferred.map(tool => tool.name))
  return [
    { type: TOOL_SEARCH_TOOL_TYPE, name: TOOL_SEARCH_TOOL_NAME },
    ...toAnthropicTools(tools).map(entry => (
      deferredNames.has(entry.name as string) ? { ...entry, defer_loading: true } : entry
    )),
  ]
}

/** The subset of Anthropic SSE event shapes this translator reads. */
export interface AnthropicStreamEvent {
  type: string
  index?: number
  message?: {
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
    }
  }
  content_block?: {
    type?: string
    id?: string
    name?: string
    /** `thinking` blocks: text and signature may already be present at start. */
    thinking?: string
    signature?: string
    /** `redacted_thinking` blocks: the encrypted reasoning payload. */
    data?: string
  }
  delta?: {
    type?: string
    text?: string
    thinking?: string
    signature?: string
    partial_json?: string
    stop_reason?: string
  }
  usage?: {
    output_tokens?: number
    /** Cumulative across server-side iterations (tool search); absent on ordinary replies. */
    input_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  }
  error?: { type?: string; message?: string }
}

/** One open harness block under assembly. */
interface OpenBlock {
  index: number
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  callId: string
  name?: string
  /** A `thinking` block's signature, accumulated from `signature_delta`. */
  signature?: string
  /** A `redacted_thinking` block's opaque payload. */
  redactedData?: string
}

/** The replay entry one closed block contributes to the finish envelope. */
function blockReplay(block: OpenBlock): AnthropicBlockReplay {
  if (block.kind !== 'reasoning') return {}
  if (block.redactedData !== undefined && block.redactedData.length > 0) return { redactedData: block.redactedData }
  if (block.signature !== undefined && block.signature.length > 0) return { signature: block.signature }
  return {}
}

/** Assemble the final ContentBlock for one open block. */
function closeBlock(block: OpenBlock): ContentBlock {
  switch (block.kind) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'reasoning':
      return { type: 'reasoning', text: block.text }
    case 'tool-call':
      return {
        type: 'tool-call',
        id: ToolCallId(block.callId),
        name: block.name ?? '',
        arguments: block.text,
      }
  }
}

/**
 * Classify an Anthropic `error` event into a thrown LlmError.
 * @param error - the wire error object.
 * @returns the mapped error.
 */
export function anthropicFailure(error: { type?: string; message?: string } | undefined): LlmError {
  const type = error?.type ?? 'unknown_error'
  const message = error?.message ?? `Anthropic reported ${type}`
  if (type === 'invalid_request_error' && /prompt is too long/i.test(message)) {
    return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE)
  }
  if (type === 'rate_limit_error') return new LlmError(message, 'RATE_LIMIT')
  if (type === 'authentication_error') return new LlmError(message, 'AUTH')
  return new LlmError(message, 'SERVER')
}

/**
 * Push-model Anthropic SSE translator: feed each parsed event object to
 * {@link push} and collect the emitted harness StreamChunks. Block indexes
 * are allocated in first-seen order; `usage` is emitted before the terminal
 * `finish`, and nothing is emitted after it. `error` events throw
 * {@link LlmError}.
 */
export class AnthropicStreamTranslator {
  private blocks = new Map<number, OpenBlock>()
  /** Replay entry per emitted block, by harness index. */
  private replay: AnthropicBlockReplay[] = []
  /** Each emitted block, by harness index, for the response-content digest. */
  private emitted: ContentBlock[] = []
  /** Set once any block carries a signature or redacted payload worth replaying. */
  private sawSignedThinking = false
  private nextIndex = 0

  /**
   * @param binding - what the request this response answers is bound to
   * ({@link assembleAnthropicMessages}); without it the response's thinking
   * is recorded unbound and never replayed.
   */
  constructor(private readonly binding?: ThinkingBinding) {}
  private sawAnyBlock = false
  private pendingUsage: { inputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined
  private outputTokens: number | undefined
  private stopReason: 'stop' | 'tool-calls' | 'max-tokens' = 'stop'
  private usageEmitted = false
  /** Set once `message_stop` produced the terminal finish chunk. */
  terminated = false

  private open(wireIndex: number, kind: OpenBlock['kind'], chunks: StreamChunk[], callId = '', name?: string): OpenBlock {
    const block: OpenBlock = {
      index: this.nextIndex++,
      kind,
      text: '',
      callId,
      ...name === undefined ? {} : { name },
    }
    this.blocks.set(wireIndex, block)
    this.sawAnyBlock = true
    chunks.push({ type: 'block-start', index: block.index, blockType: kind })
    return block
  }

  /** Emit one block's `block-end` and record its replay entry. */
  private close(block: OpenBlock, chunks: StreamChunk[]): void {
    const entry = blockReplay(block)
    if (Object.keys(entry).length > 0) this.sawSignedThinking = true
    this.replay[block.index] = entry
    const content = closeBlock(block)
    this.emitted[block.index] = content
    chunks.push({ type: 'block-end', index: block.index, block: content })
  }

  /**
   * The finish envelope: each thinking block's signature aligned with the
   * emitted blocks, plus the binding of the request it answered and a digest
   * of the response's own content. Absent when no block needs replay
   * metadata, so a response without signed thinking stores exactly what it
   * did before.
   */
  private replayState(): ReplayEnvelope | undefined {
    // A response to a request sent after a refusal records the refusal even
    // without thinking of its own, so older thinking is never resent.
    if (!this.sawSignedThinking && this.binding?.reset !== true) return undefined
    const blocks: AnthropicBlockReplay[] = []
    for (let index = 0; index < this.nextIndex; index++) blocks.push(this.replay[index] ?? {})
    const emitted = this.emitted.filter((block): block is ContentBlock => block !== undefined)
    const response: AnthropicReplayResponse = {
      kind: 'anthropic',
      version: 2,
      ...this.binding === undefined ? {} : {
        prefix: this.binding.prefix,
        prev: this.binding.prev,
        ...this.binding.reset === true ? { reset: true as const } : {},
      },
      content: responseContentDigest(emitted),
    }
    return { response, blocks }
  }

  private emitUsage(chunks: StreamChunk[]): void {
    if (this.usageEmitted) return
    this.usageEmitted = true
    const usage: TokenUsage = {
      inputTokens: this.pendingUsage?.inputTokens ?? 0,
      outputTokens: this.outputTokens ?? 0,
      ...this.pendingUsage?.cacheReadTokens !== undefined
        ? { cacheReadTokens: this.pendingUsage.cacheReadTokens }
        : {},
      ...this.pendingUsage?.cacheWriteTokens !== undefined
        ? { cacheWriteTokens: this.pendingUsage.cacheWriteTokens }
        : {},
    }
    chunks.push({ type: 'usage', usage })
  }

  /**
   * Process one parsed Anthropic SSE event.
   * @param event - the parsed event object.
   * @returns the StreamChunks this event produced (possibly none).
   */
  push(event: AnthropicStreamEvent): StreamChunk[] {
    if (this.terminated) return []
    const chunks: StreamChunk[] = []
    switch (event.type) {
      case 'message_start': {
        const usage = event.message?.usage
        if (usage !== undefined) {
          this.pendingUsage = {
            inputTokens: usage.input_tokens ?? 0,
            ...usage.cache_read_input_tokens !== undefined
              ? { cacheReadTokens: usage.cache_read_input_tokens }
              : {},
            ...usage.cache_creation_input_tokens !== undefined
              ? { cacheWriteTokens: usage.cache_creation_input_tokens }
              : {},
          }
          this.outputTokens = usage.output_tokens ?? this.outputTokens
        }
        return chunks
      }
      case 'content_block_start': {
        const wireIndex = event.index ?? 0
        const block = event.content_block
        switch (block?.type) {
          case 'text':
            this.open(wireIndex, 'text', chunks)
            break
          case 'thinking': {
            const opened = this.open(wireIndex, 'reasoning', chunks)
            // Both fields normally arrive empty and fill in through deltas;
            // keep whatever the start event already carries.
            if (typeof block.signature === 'string' && block.signature.length > 0) opened.signature = block.signature
            if (typeof block.thinking === 'string' && block.thinking.length > 0) {
              opened.text = block.thinking
              chunks.push({ type: 'reasoning-delta', index: opened.index, text: block.thinking })
            }
            break
          }
          case 'redacted_thinking': {
            // Encrypted reasoning: nothing readable to show, but the payload
            // must go back verbatim for the model to keep its reasoning.
            const opened = this.open(wireIndex, 'reasoning', chunks)
            opened.text = REDACTED_THINKING_TEXT
            if (typeof block.data === 'string') opened.redactedData = block.data
            chunks.push({ type: 'reasoning-delta', index: opened.index, text: REDACTED_THINKING_TEXT })
            break
          }
          case 'tool_use': {
            const opened = this.open(wireIndex, 'tool-call', chunks, block.id ?? '', block.name)
            chunks.push({
              type: 'tool-call-delta',
              index: opened.index,
              id: ToolCallId(opened.callId),
              ...block.name === undefined ? {} : { name: block.name },
              argumentsDelta: '',
            })
            break
          }
          default:
            break
        }
        return chunks
      }
      case 'content_block_delta': {
        const wireIndex = event.index ?? 0
        const block = this.blocks.get(wireIndex)
        const delta = event.delta
        if (block === undefined || delta === undefined) return chunks
        switch (delta.type) {
          case 'text_delta':
            block.text += delta.text ?? ''
            chunks.push({ type: 'text-delta', index: block.index, text: delta.text ?? '' })
            break
          case 'thinking_delta':
            block.text += delta.thinking ?? ''
            chunks.push({ type: 'reasoning-delta', index: block.index, text: delta.thinking ?? '' })
            break
          case 'input_json_delta':
            block.text += delta.partial_json ?? ''
            chunks.push({
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(block.callId),
              ...block.name === undefined ? {} : { name: block.name },
              argumentsDelta: delta.partial_json ?? '',
            })
            break
          case 'signature_delta':
            // Not harness content: the signature rides in the finish
            // envelope so the next request can replay this thinking block.
            if (block.kind === 'reasoning') block.signature = (block.signature ?? '') + (delta.signature ?? '')
            break
          default:
            // Future deltas carry no harness content.
            break
        }
        return chunks
      }
      case 'content_block_stop': {
        const wireIndex = event.index ?? 0
        const block = this.blocks.get(wireIndex)
        if (block === undefined) return chunks
        this.blocks.delete(wireIndex)
        this.close(block, chunks)
        return chunks
      }
      case 'message_delta': {
        if (event.usage?.output_tokens !== undefined) this.outputTokens = event.usage.output_tokens
        // When the server runs a tool search inside the turn, `message_start` reports only the first iteration's input;
        // `message_delta` then carries the cumulative total. Replace the start figures only for the fields it sends,
        // so an ordinary reply (no input fields in the delta) keeps reporting exactly what it did before.
        const total = event.usage
        if (total !== undefined && (total.input_tokens !== undefined
          || total.cache_read_input_tokens !== undefined || total.cache_creation_input_tokens !== undefined)) {
          this.pendingUsage = {
            inputTokens: total.input_tokens ?? this.pendingUsage?.inputTokens ?? 0,
            ...(total.cache_read_input_tokens ?? this.pendingUsage?.cacheReadTokens) !== undefined
              ? { cacheReadTokens: (total.cache_read_input_tokens ?? this.pendingUsage?.cacheReadTokens) as number }
              : {},
            ...(total.cache_creation_input_tokens ?? this.pendingUsage?.cacheWriteTokens) !== undefined
              ? { cacheWriteTokens: (total.cache_creation_input_tokens ?? this.pendingUsage?.cacheWriteTokens) as number }
              : {},
          }
        }
        switch (event.delta?.stop_reason) {
          case 'end_turn':
          case 'stop_sequence':
            this.stopReason = 'stop'
            break
          case 'tool_use':
            this.stopReason = 'tool-calls'
            break
          case 'max_tokens':
            this.stopReason = 'max-tokens'
            break
          default:
            break
        }
        return chunks
      }
      case 'message_stop': {
        this.terminated = true
        for (const [wireIndex, block] of [...this.blocks]) {
          this.blocks.delete(wireIndex)
          this.close(block, chunks)
        }
        this.emitUsage(chunks)
        if (this.stopReason === 'stop' && !this.sawAnyBlock) {
          chunks.push({
            type: 'finish',
            reason: {
              kind: 'error',
              failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE },
            },
          })
        } else {
          const replayState = this.replayState()
          chunks.push({
            type: 'finish',
            reason: { kind: this.stopReason },
            ...replayState === undefined ? {} : { replayState },
          })
        }
        return chunks
      }
      case 'error':
        throw anthropicFailure(event.error)
      default:
        // ping and future event types carry no harness content.
        return chunks
    }
  }
}

/**
 * Consume an Anthropic SSE byte stream and yield harness StreamChunks.
 * @param stream - raw response body.
 * @param onActivity - transport-activity callback for the idle watchdog.
 * @param binding - what the request is bound to, recorded with its thinking.
 * @returns the chunk stream; throws when the stream ends before `message_stop`.
 */
export async function* streamAnthropic(
  stream: ReadableStream<Uint8Array>,
  onActivity?: () => void,
  binding?: ThinkingBinding,
): AsyncGenerator<StreamChunk> {
  const translator = new AnthropicStreamTranslator(binding)
  for await (const sseEvent of parseSse(stream, onActivity)) {
    let event: AnthropicStreamEvent
    try {
      event = JSON.parse(sseEvent.data) as AnthropicStreamEvent
    } catch {
      throw new LlmError(`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`, 'MALFORMED_RESPONSE')
    }
    yield* translator.push(event)
    if (translator.terminated) return
  }
  throw new LlmError('Anthropic SSE stream ended before message_stop', 'STREAM_CLOSED')
}
