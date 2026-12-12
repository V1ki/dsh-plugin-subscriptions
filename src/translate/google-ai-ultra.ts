import { randomUUID } from 'node:crypto'
import type { ContentBlock, GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../compat.js'
import { googleRecord } from '../providers/google-ai-ultra-errors.js'
import { bareGoogleModel, googleThinkingConfig, SINGLE_REQUEST_OUTPUT_CAP } from '../providers/google-ai-ultra-models.js'
import type { TranslatableBlock, TranslatableMessage } from './resolved.js'

type Text = { type: 'text'; text: string }
type Image = { type: 'image'; mime_type: string; data: string }
type Step =
  | { type: 'user_input'; content: (Text | Image)[] }
  | { type: 'model_output'; content: Text[] }
  | { type: 'thought'; signature?: string; summary?: Text[] }
  | { type: 'function_call'; id: string; name: string; arguments: Record<string, unknown> }
  | { type: 'function_result'; call_id: string; name?: string; result: string | Record<string, unknown> | (Text | Image)[]; is_error?: true }

const REPLAY_KIND = 'google-ai-ultra'
const SKIP_SIGNATURE = 'skip_thought_signature_validator'

function textBlock(text: string): Text { return { type: 'text', text: text.toWellFormed() } }

function images(blocks: readonly TranslatableBlock[]): Image[] {
  return blocks.flatMap(block => block.type === 'image' && 'dataBase64' in block
    ? [{ type: 'image', mime_type: block.mediaType, data: block.dataBase64 }] : [])
}

function messageText(blocks: readonly TranslatableBlock[]): string {
  return blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').toWellFormed()
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // Plain tool text is valid input.
  }
}

function hasSchemaRef(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasSchemaRef)
  if (!value || typeof value !== 'object') return false
  return Object.hasOwn(value, '$ref') || Object.values(value).some(hasSchemaRef)
}

/** Preserve JSON Schema keywords and inline local definitions when possible. */
export function googleToolParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _schema, ...root } = parameters
  let remaining = 256
  function visit(value: unknown, seen: readonly string[]): unknown {
    if (Array.isArray(value)) return value.map(item => visit(item, seen))
    if (value === null || typeof value !== 'object') return value
    const { $ref, ...siblings } = googleRecord(value)
    let target: unknown
    if (typeof $ref === 'string') {
      if (!$ref.startsWith('#/') || seen.includes($ref) || remaining-- <= 0) throw new Error('Unresolved tool schema reference')
      target = $ref.slice(2).split('/').reduce<unknown>((node, part) => {
        const record = googleRecord(node)
        const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
        return Object.hasOwn(record, key) ? record[key] : undefined
      }, root)
      if (target === undefined) throw new Error('Unresolved tool schema reference')
    }
    const fields = Object.fromEntries(Object.entries(siblings).map(([key, item]) => [key, visit(item, seen)]))
    return typeof $ref === 'string' ? { ...googleRecord(visit(target, [...seen, $ref])), ...fields } : fields
  }
  const { $defs: _defs, definitions: _definitions, ...schema } = root
  try {
    const translated = googleRecord(visit(schema, []))
    return { type: 'object', properties: {}, ...translated }
  } catch {
    // Keep definitions intact when a recursive schema cannot be inlined.
    return { type: 'object', properties: {}, ...root }
  }
}

function buildInput(messages: readonly TranslatableMessage[], provider: string, model: string, baseSystem?: string) {
  const input: Step[] = []
  const system = baseSystem ? [baseSystem] : []
  const names = new Map<string, string>()
  const result = (id: string, blocks: readonly TranslatableBlock[], isError?: boolean): void => {
    const text = messageText(blocks)
    const media = images(blocks)
    const json = media.length ? undefined : jsonObject(text)
    const name = names.get(id)
    input.push({
      type: 'function_result', call_id: id, ...(name ? { name } : {}),
      result: media.length ? [...(text ? [textBlock(text)] : []), ...media] : json && !hasSchemaRef(json) ? json : text,
      ...(isError ? { is_error: true } : {}),
    })
  }
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = messageText(message.content)
      if (text) system.push(text)
      continue
    }
    const callId = message.toolCallId ?? message.tool_call_id
    if (callId && (message.role === 'tool' || message.role === 'user')) {
      result(callId, message.content, message.isError)
      continue
    }
    let signed = false
    const source = message.source
    const replay = source?.kind === 'model' && source.provider === provider && source.model === model ? googleRecord(source.replayState) : {}
    const blocks = googleRecord(replay.response).kind === REPLAY_KIND && Array.isArray(replay.blocks) ? replay.blocks : []
    for (const [index, block] of message.content.entries()) {
      if (block.type === 'tool-result') {
        result(block.toolCallId, block.content, block.isError)
        continue
      }
      if (message.role === 'assistant') {
        const signature = googleRecord(blocks[index]).thoughtSignature
        if (block.type !== 'reasoning' && typeof signature === 'string' && signature) {
          input.push({ type: 'thought', signature })
          signed = true
        }
        if (block.type === 'reasoning') {
          if (typeof signature === 'string' && signature) {
            signed = true
            input.push({ type: 'thought', signature,
              ...(block.text.trim() ? { summary: [textBlock(block.text)] } : {}) })
          }
        } else if (block.type === 'tool-call') {
          if (!signed) input.push({ type: 'thought', signature: SKIP_SIGNATURE })
          signed = true
          names.set(block.id, block.name)
          input.push({ type: 'function_call', id: block.id, name: block.name, arguments: jsonObject(block.arguments) ?? {} })
        } else if (block.type === 'text' && block.text) {
          const previous = input.at(-1)
          if (previous?.type === 'model_output') previous.content.push(textBlock(block.text))
          else input.push({ type: 'model_output', content: [textBlock(block.text)] })
        }
      } else if (message.role === 'user') {
        const parts = block.type === 'text' ? [textBlock(block.text)] : images([block])
        if (parts.length) {
          const previous = input.at(-1)
          if (previous?.type === 'user_input') previous.content.push(...parts)
          else input.push({ type: 'user_input', content: parts })
        }
      }
    }
  }
  return { input, systemInstruction: system.join('\n\n').toWellFormed() }
}

export function googleInteractionsRequest(
  options: GenerateOptions & { toolChoice?: 'auto' | 'none' | 'any' | { type: 'function'; name: string } },
  messages: readonly TranslatableMessage[],
  maxTokens = SINGLE_REQUEST_OUTPUT_CAP,
) {
  const { input, systemInstruction } = buildInput(messages, options.provider, options.model, options.system)
  const tools = options.tools?.map(tool => ({
    type: 'function', name: tool.name, description: tool.description.toWellFormed(),
    parameters: googleToolParameters(tool.parameters),
  }))
  return {
    model: bareGoogleModel(options.model),
    store: false,
    stream: true,
    input,
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    ...(tools?.length ? { tools } : {}),
    generation_config: {
      max_output_tokens: Math.min(options.maxTokens ?? maxTokens, maxTokens, SINGLE_REQUEST_OUTPUT_CAP),
      ...googleThinkingConfig(options.model, options.reasoningEffort),
      ...(tools?.length ? {
        tool_choice: typeof options.toolChoice === 'object'
          ? { allowed_tools: { mode: 'any', tools: [options.toolChoice.name] } }
          : options.toolChoice ?? 'auto',
      } : {}),
      ...(options.stop?.length ? { stop_sequences: options.stop.map(stop => stop.toWellFormed()) } : {}),
    },
  }
}

export function googleInteractionsUsage(wire: Record<string, unknown>): TokenUsage {
  const count = (key: string) => typeof wire[key] === 'number' && Number.isSafeInteger(wire[key]) && wire[key] >= 0 ? wire[key] : undefined
  const cached = count('total_cached_tokens')
  const thoughts = count('total_thought_tokens')
  const total = count('total_tokens')
  return {
    inputTokens: Math.max(0, (count('total_input_tokens') ?? 0) - (cached ?? 0)),
    outputTokens: (count('total_output_tokens') ?? 0) + (thoughts ?? 0),
    ...(cached === undefined ? {} : { cacheReadTokens: cached }),
    ...(thoughts === undefined ? {} : { reasoningTokens: thoughts }),
    ...(total === undefined ? {} : { totalTokens: total }),
  }
}

type Block =
  | { index: number; type: 'reasoning' | 'text'; text: string; signature: string }
  | { index: number; type: 'tool-call'; id: ToolCallId; name: string; args: string; initial: string }

function asText(value: unknown): string { return typeof value === 'string' ? value : '' }
function textParts(value: unknown): string {
  return Array.isArray(value) ? value.map(item => asText(googleRecord(item).text)).join('') : ''
}

export class GoogleInteractionsStream {
  private readonly open = new Map<number, Block>()
  private readonly replay: { thoughtSignature?: string }[] = []
  private interactionId = ''
  private status = ''
  private sawToolCall = false
  completed = false

  constructor(private readonly onError: (body: unknown) => never) {}

  push(value: unknown, eventName?: string): StreamChunk[] {
    const event = googleRecord(value)
    const interaction = googleRecord(event.interaction)
    const index = typeof event.index === 'number' ? event.index : 0
    switch (event.event_type ?? eventName) {
      case 'error': return this.onError(event.error ?? value)
      case 'interaction.created':
        this.interactionId = asText(interaction.id)
        return []
      case 'interaction.status_update':
        this.status = asText(event.status)
        return []
      case 'step.start': return this.start(index, googleRecord(event.step))
      case 'step.delta': return this.delta(index, googleRecord(event.delta))
      case 'step.stop': return this.stop(index)
      case 'interaction.completed': {
        const status = asText(interaction.status) || this.status
        const incompleteReason = googleRecord(interaction.incomplete_details).reason
        const truncated = ['incomplete', 'budget_exceeded', 'requires_continuation'].includes(status)
          || (status === 'requires_action' && (incompleteReason === 'budget_exceeded' || incompleteReason === 'max_tokens'))
        const needsTools = status === 'requires_action' || (status === 'completed' && this.sawToolCall)
        const kind = truncated ? 'max-tokens' : needsTools ? 'tool-calls' : status === 'completed' ? 'stop' : undefined
        if (!kind) return this.onError(interaction.error ?? interaction.errors ?? event.error ?? interaction)
        const chunks = [...this.open.keys()].flatMap(key => this.stop(key))
        if (interaction.usage && typeof interaction.usage === 'object') {
          chunks.push({ type: 'usage', usage: googleInteractionsUsage(googleRecord(interaction.usage)) })
        }
        const id = asText(interaction.id) || this.interactionId
        chunks.push({ type: 'finish', reason: { kind }, replayState: {
          response: { kind: REPLAY_KIND, version: 1, ...(id ? { interactionId: id } : {}) }, blocks: this.replay,
        } })
        this.completed = true
        return chunks
      }
      default: return []
    }
  }

  private start(key: number, step: Record<string, unknown>): StreamChunk[] {
    const chunks = this.stop(key)
    const index = this.replay.length
    let block: Block
    if (step.type === 'thought' || step.type === 'model_output') {
      block = {
        index, type: step.type === 'thought' ? 'reasoning' : 'text',
        signature: asText(step.signature), text: textParts(step.type === 'thought' ? step.summary : step.content),
      }
    } else if (step.type === 'function_call') {
      const initial = typeof step.arguments === 'string' ? step.arguments
        : step.arguments && typeof step.arguments === 'object' ? JSON.stringify(step.arguments) : '{}'
      block = { index, type: 'tool-call', id: ToolCallId(asText(step.id) || 'call_' + randomUUID()), name: asText(step.name), args: '', initial }
      this.sawToolCall = true
    } else return chunks
    this.replay.push({})
    this.open.set(key, block)
    chunks.push({ type: 'block-start', index, blockType: block.type })
    if (block.type === 'tool-call') {
      chunks.push({ type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: '' })
    } else if (block.text) {
      chunks.push({ type: block.type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: block.text })
    }
    return chunks
  }

  private delta(key: number, delta: Record<string, unknown>): StreamChunk[] {
    const block = this.open.get(key)
    if (!block) return []
    const { index } = block
    if (block.type === 'tool-call') {
      const args = asText(delta.arguments)
      if (delta.type !== 'arguments_delta' || !args) return []
      block.args += args
      return [{ type: 'tool-call-delta', index, id: block.id, argumentsDelta: args }]
    }
    if (delta.type === 'thought_signature') block.signature += asText(delta.signature)
    const text = delta.type === 'text' ? asText(delta.text)
      : delta.type === 'thought_summary' ? asText(googleRecord(delta.content).text) || asText(delta.text) : ''
    if (!text) return []
    block.text += text
    return [{ type: block.type === 'text' ? 'text-delta' : 'reasoning-delta', index, text }]
  }

  private stop(key: number): StreamChunk[] {
    const block = this.open.get(key)
    if (!block) return []
    this.open.delete(key)
    const { index } = block
    const chunks: StreamChunk[] = []
    let content: ContentBlock
    if (block.type === 'tool-call') {
      if (!block.args) {
        block.args = block.initial
        chunks.push({ type: 'tool-call-delta', index, id: block.id, argumentsDelta: block.args })
      }
      content = { type: 'tool-call', id: block.id, name: block.name, arguments: block.args }
    } else {
      content = { type: block.type, text: block.text }
      if (block.signature) this.replay[index] = { thoughtSignature: block.signature }
    }
    chunks.push({ type: 'block-end', index, block: content })
    return chunks
  }
}
