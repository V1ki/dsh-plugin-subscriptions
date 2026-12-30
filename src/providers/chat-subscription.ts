/**
 * Generic OAuth-subscription provider speaking the OpenAI Chat Completions
 * wire protocol. Kimi Code, GLM Coding Plan (ZCode) and Qwen Code all expose
 * an OpenAI-compatible endpoint backed by a member subscription rather than a
 * metered API key, so one adapter serves all three: the differences are the
 * endpoint, the static/discovered catalog, and the device headers the
 * official clients send.
 *
 * The adapter owns no credentials of its own: tokens come from the shared
 * {@link AccountTokenManager}, so multi-account login, proactive refresh and
 * account pools behave exactly like the upstream providers.
 */
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { proxiedFetch } from '../http.js'
import { streamChatCompletions, toChatMessages, toChatTools } from '../translate/chat-completions.js'
import { resolveImages } from '../translate/resolved.js'
import type { TranslatableMessage } from '../translate/resolved.js'
import { AccountTokenManager, DISCOVERY_TIMEOUT_MS, unionAccountCatalogs } from './accounts.js'
import type { AccountAwareAdapter } from './accounts.js'
import { discoverAcrossAccounts, idleWatchdog, httpLlmError, isCatalogCooldown, mapFetchFailure, mergeReasoning, ModelCatalogCache } from './common.js'
import type { CatalogPersistence, DiscoveredModel, ModelEntry } from './common.js'
import type { ProviderId } from '../auth/store.js'
import {
  DEFAULT_RATE_LIMIT_WAIT,
  DEFAULT_RETRY,
  subscriptionRetryPolicy,
} from './rate-limit.js'
import type { RateLimitWait } from './rate-limit.js'
import type { PoolAdapter } from './pool.js'

/** The session fields every chat-subscription provider stores. */
export interface ChatSubscriptionSession {
  accessToken: string
  refreshToken: string
  expiresAt: number
  account?: string
}

/** One discovered model, reduced to what the adapter advertises. */
export interface ChatSubscriptionDiscovered {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  inputModalities?: ('text' | 'image')[]
  efforts?: readonly { id: string; name: string }[]
  defaultEffort?: string
}

/** Selectable reasoning depth of one model and the request fields it maps to. */
export interface ChatSubscriptionReasoning {
  efforts: readonly { id: string; name: string }[]
  defaultEffort?: string
  /** Body fields to merge for one selected effort. */
  body: (effort: string) => Record<string, unknown>
}

/** Static facts of one provider route. */
export interface ChatSubscriptionDefinition {
  /** Provider route id. */
  id: ProviderId
  /** Human-readable provider name. */
  name: string
  /** Full Chat Completions URL, or one resolved per session (platform keys). */
  endpoint: string | ((session: ChatSubscriptionSession) => string)
  /** Diagnostic label used in errors. */
  label: string
  /** Whether the stored session can use live discovery, before reading the cache. */
  canDiscover?: (session: ChatSubscriptionSession) => boolean
  /** Optional live catalog. Return undefined when discovery does not apply to the session. */
  discover?: (
    session: ChatSubscriptionSession,
    fetchFn: typeof fetch,
    signal: AbortSignal,
    account: string,
  ) => Promise<ChatSubscriptionDiscovered[] | undefined>
  /**
   * Re-send an assistant turn's `reasoning_content` on tool rounds. GLM and
   * Kimi thinking models require their own thinking back on the next turn.
   */
  replayReasoning?: boolean
  /** Extra request headers (device identity), per session. */
  headers?: (session: ChatSubscriptionSession) => Promise<Record<string, string>> | Record<string, string>
  /**
   * Built-in reasoning metadata and wire fields for a known model.
   */
  reasoning?: (model: string) => ChatSubscriptionReasoning | undefined
  /** Wire fields for an effort advertised by a model beyond the built-in catalog. */
  discoveredReasoningBody?: ChatSubscriptionReasoning['body']
}

export interface ChatSubscriptionAdapterOptions {
  definition: ChatSubscriptionDefinition
  tokens: AccountTokenManager<ChatSubscriptionSession>
  models: readonly ModelEntry[]
  discovery?: boolean
  catalogStore?: CatalogPersistence
  accountCatalogStore?: (account: string) => CatalogPersistence
  onCatalogChanged?: () => void
  streamIdleTimeoutMs: number
  rateLimit?: RateLimitWait
  onWarn?: (message: string) => void
  resolveAttachments: () => AttachmentStore | undefined
  /** User-configured default effort, merged into the advertised defaults. */
  defaultEffortOf?: (model: string) => string | undefined
  pool?: () => PoolAdapter | undefined
  fetchFn?: typeof fetch
}

const ownedErrors = new WeakSet<Error>()

function failure(message: string, code: BuiltinLlmFailureCode): LlmError {
  const error = new LlmError(message, code)
  ownedErrors.add(error)
  return error
}

/**
 * Attach each assistant turn's reasoning to the wire message the shared
 * translator produced. The shared translator intentionally drops reasoning
 * (Responses parity); thinking-only models need it replayed verbatim.
 */
export function withAssistantReasoning(
  messages: readonly TranslatableMessage[],
  system?: string,
): Record<string, unknown>[] {
  const result = toChatMessages(messages, system)
  const assistants = messages.filter(message => message.role === 'assistant'
    && message.content.some(block => block.type === 'text' || block.type === 'tool-call'))
  let index = 0
  for (const wire of result) {
    if (wire.role !== 'assistant') continue
    const source = assistants[index++]
    const reasoning = source?.content
      .filter(block => block.type === 'reasoning')
      .map(block => block.text)
      .join('')
    if (reasoning !== undefined && reasoning.length > 0) wire.reasoning_content = reasoning
  }
  return result
}

/** Map a discovered entry onto the harness model info. */
function toModelInfo(provider: string, entry: DiscoveredModel): LlmModelInfo {
  return {
    provider,
    id: entry.id,
    name: entry.name,
    ...entry.inputModalities === undefined ? {} : { inputModalities: entry.inputModalities },
  }
}

function reasoningMetadata(efforts: ChatSubscriptionReasoning['efforts'], defaultEffort?: string): DiscoveredModel['reasoning'] {
  if (efforts.length === 0) return undefined
  return {
    efforts: efforts.map(effort => ({ id: ReasoningEffortId(effort.id), name: effort.name })),
    ...defaultEffort !== undefined && efforts.some(effort => effort.id === defaultEffort)
      ? { defaultEffort: ReasoningEffortId(defaultEffort) } : {},
  }
}

export class ChatSubscriptionAdapter extends LlmAdapter implements AccountAwareAdapter {
  private readonly catalog: ModelCatalogCache
  private catalogOwner: string | undefined
  private readonly accountCatalogs = new Map<string, ModelCatalogCache>()
  private accountCatalogsInvalidated = false
  private readonly invalidatedAccounts = new Set<string>()
  private readonly discover: ChatSubscriptionDefinition['discover']
  private readonly fetchFn: typeof fetch

  constructor(private readonly options: ChatSubscriptionAdapterOptions) {
    super()
    this.fetchFn = options.fetchFn ?? proxiedFetch
    this.discover = options.discovery === false ? undefined : options.definition.discover
    this.catalog = new ModelCatalogCache(options.catalogStore, undefined, options.onCatalogChanged)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.options.definition.name }
  }

  override providerRetryPolicy(provider: string) {
    return subscriptionRetryPolicy(
      DEFAULT_RETRY,
      this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
      `${this.options.definition.id}: provider "${provider}" retryPolicy`,
    )
  }

  private checkRoute(provider: string): void {
    if (provider !== this.options.definition.id) {
      throw failure(`${this.options.definition.name} provider route mismatch`, 'INVALID_REQUEST')
    }
  }

  /** Static catalog entries, mapped to model info. */
  private staticModels(provider: string): LlmModelInfo[] {
    return this.options.models.map(model => ({
      provider,
      id: model.id,
      name: model.name ?? model.id,
      ...model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities },
    }))
  }

  private async catalogFor(account: string): Promise<ModelCatalogCache> {
    const defaultAccount = await this.options.tokens.defaultAccount()
    if (account === defaultAccount) {
      const invalidated = this.invalidatedAccounts.delete(account)
      if ((this.catalogOwner !== undefined && this.catalogOwner !== account) || invalidated) {
        this.catalog.invalidate()
      }
      this.catalogOwner = account
      return this.catalog
    }
    let cache = this.accountCatalogs.get(account)
    if (cache === undefined) {
      cache = new ModelCatalogCache(this.options.accountCatalogStore?.(account), undefined, this.options.onCatalogChanged)
      const invalidated = this.invalidatedAccounts.delete(account)
      if (this.accountCatalogsInvalidated || invalidated) cache.invalidate()
      this.accountCatalogs.set(account, cache)
    }
    return cache
  }

  private canDiscover(session: ChatSubscriptionSession): boolean {
    return this.discover !== undefined && (this.options.definition.canDiscover?.(session) ?? true)
  }

  private async discoverableCatalog(account: string): Promise<ModelCatalogCache | undefined> {
    const session = await this.options.tokens.peek(account)
    return session !== undefined && this.canDiscover(session) ? this.catalogFor(account) : undefined
  }

  private async fetchCatalog(account: string, signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)): Promise<DiscoveredModel[] | undefined> {
    const session = await this.options.tokens.session(account)
    const entries = await this.discover!(session, this.fetchFn, signal, account)
    if (entries === undefined) return undefined
    if (entries.length === 0) throw new Error('No models reported for this account')
    return entries.map(({ maxTokens, efforts, defaultEffort, ...entry }) => {
      const reasoning = efforts === undefined ? undefined : reasoningMetadata(efforts, defaultEffort)
      return {
        ...entry,
        ...maxTokens === undefined ? {} : { maxOutputTokens: maxTokens },
        ...reasoning === undefined ? {} : { reasoning },
      }
    })
  }

  /** One account's live catalog, with last-known and built-in fallbacks. */
  private async ownCatalog(
    provider: string,
    account: string,
    signal?: AbortSignal,
    preferCached = false,
  ): Promise<LlmModelInfo[]> {
    const session = await this.options.tokens.peek(account)
    if (session === undefined) return []
    if (!this.canDiscover(session)) return this.staticModels(provider)
    const catalog = await this.catalogFor(account)
    try {
      const models = await catalog.get(() => this.fetchCatalog(account, signal), preferCached)
      return models?.map(entry => toModelInfo(provider, entry)) ?? this.staticModels(provider)
    } catch (error) {
      signal?.throwIfAborted()
      const known = catalog.lastKnown()
      if (known !== undefined) return known.map(entry => toModelInfo(provider, entry))
      if (isCatalogCooldown(error)) return this.staticModels(provider)
      this.options.onWarn?.(`${this.options.definition.name} model discovery failed; using the built-in catalog (${String(error)})`)
      return this.staticModels(provider)
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const own = await this.listOwnModels(provider, undefined, undefined, true)
    const pool = this.options.pool?.()
    if (pool === undefined) return own
    const extra = await pool.modelsForProvider(provider as ProviderId)
    const seen = new Set(own.map(model => model.id))
    return [...own, ...extra.filter(model => !seen.has(model.id))]
  }

  async listOwnModels(
    provider: string,
    account?: string,
    signal?: AbortSignal,
    preferCached = false,
  ): Promise<readonly LlmModelInfo[]> {
    this.checkRoute(provider)
    if (account !== undefined) return this.ownCatalog(provider, await this.options.tokens.resolveAccount(account), signal, preferCached)
    const accounts = (await this.options.tokens.list()).map(entry => entry.key)
    if (accounts.length === 0) return []
    return unionAccountCatalogs(
      accounts,
      (key, accountSignal) => this.ownCatalog(provider, key, accountSignal, preferCached),
      { timeoutMs: DISCOVERY_TIMEOUT_MS, ...signal === undefined ? {} : { signal } },
    )
  }

  async lastKnownOwnModels(provider: string, account: string): Promise<readonly LlmModelInfo[] | undefined> {
    if (this.discover === undefined) return undefined
    const catalog = await this.discoverableCatalog(account)
    return (await catalog?.restoreLastKnown())?.map(entry => toModelInfo(provider, entry))
  }

  clearAccountCatalog(account?: string, soft = false): void {
    if (this.discover === undefined) return
    if (soft) {
      if (account === undefined) {
        this.catalog.expire()
        for (const cache of this.accountCatalogs.values()) cache.expire()
      } else if (account === this.catalogOwner || this.catalogOwner === undefined) {
        this.catalog.expire()
        this.accountCatalogs.get(account)?.expire()
      } else {
        this.accountCatalogs.get(account)?.expire()
      }
      return
    }
    if (account === undefined) {
      this.accountCatalogsInvalidated = true
      this.invalidatedAccounts.clear()
      for (const cache of this.accountCatalogs.values()) cache.invalidate()
      this.accountCatalogs.clear()
    } else {
      this.invalidatedAccounts.add(account)
      this.accountCatalogs.get(account)?.invalidate()
      this.accountCatalogs.delete(account)
    }
    if (account === undefined || this.catalogOwner === account || this.catalogOwner === undefined) {
      this.catalogOwner = undefined
      this.catalog.invalidate()
    }
  }

  private staticEntry(model: string): DiscoveredModel | undefined {
    const entry = this.options.models.find(candidate => candidate.id === model)
    return entry === undefined ? undefined : {
      id: entry.id,
      name: entry.name ?? entry.id,
      ...entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow },
      ...entry.maxTokens === undefined ? {} : { maxOutputTokens: entry.maxTokens },
      ...entry.inputModalities === undefined ? {} : { inputModalities: entry.inputModalities },
    }
  }

  async resolveOwnModel(provider: string, model: string, account?: string): Promise<LlmResolvedModelInfo> {
    this.checkRoute(provider)
    const accounts = this.discover === undefined ? [] : account !== undefined
      ? [await this.options.tokens.resolveAccount(account)]
      : (await this.options.tokens.list()).map(entry => entry.key)
    const knownModel = await discoverAcrossAccounts(accounts, async key => {
      const catalog = await this.discoverableCatalog(key)
      return (await catalog?.restoreLastKnown())?.find(entry => entry.id === model)
    })
    const found = knownModel ?? this.staticEntry(model) ?? await discoverAcrossAccounts(accounts, async key => {
      const catalog = await this.discoverableCatalog(key)
      const models = await catalog?.resolve(() => this.fetchCatalog(key))
      return models?.find(entry => entry.id === model)
    })
    if (found === undefined) {
      throw failure(`${this.options.definition.name} has no model "${model}"; configure a supported model in this route catalog`, 'MODEL_UNSUPPORTED')
    }
    const reasoning = this.reasoningOf(model, found.reasoning)
    return {
      provider,
      id: model,
      name: found.name ?? model,
      inputModalities: found.inputModalities ?? ['text'],
      ...found.contextWindow === undefined ? {} : { context: { contextWindow: found.contextWindow } },
      ...found.maxOutputTokens === undefined ? {} : { defaultMaxTokens: found.maxOutputTokens },
      ...reasoning === undefined ? {} : { reasoning },
    }
  }

  /** Advertised efforts plus the user's configured default, when either exists. */
  private reasoningOf(model: string, discovered?: DiscoveredModel['reasoning']): LlmResolvedModelInfo['reasoning'] | undefined {
    const config = this.options.definition.reasoning?.(model)
    const base = discovered ?? (config === undefined ? undefined : reasoningMetadata(config.efforts, config.defaultEffort))
    return mergeReasoning(this.options.defaultEffortOf?.(model), base) as LlmResolvedModelInfo['reasoning']
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.resolveOwnModel(provider, model)
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamCore(options, undefined)
  }

  streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    return this.streamCore(options, account)
  }

  private async *streamCore(options: GenerateOptions, account?: string): AsyncIterable<StreamChunk> {
    this.checkRoute(options.provider)
    const definition = this.options.definition
    account ??= await this.options.tokens.defaultAccount()
    const resolved = await this.resolveOwnModel(options.provider, options.model, account)
    const signal = options.signal
    const watchdog = idleWatchdog(signal, this.options.streamIdleTimeoutMs)
    let response: Response | undefined
    try {
      let session = await this.options.tokens.session(account)
      const messages = await resolveImages(options.messages, this.options.resolveAttachments(), watchdog.signal)
      // The harness normally passes the selected effort; when it does not,
      // the model's advertised default (including a user-configured default
      // from the model editor) is applied here so the choice is not lost.
      const selectedEffort = options.reasoningEffort ?? resolved.reasoning?.defaultEffort
      let effortBody: Record<string, unknown> = {}
      if (selectedEffort !== undefined) {
        const effortFields = definition.reasoning?.(options.model)?.body ?? definition.discoveredReasoningBody
        if (effortFields === undefined || !resolved.reasoning?.efforts.some(entry => entry.id === selectedEffort)) {
          throw failure(
            `${definition.label} model ${options.model} does not support reasoning effort ${String(selectedEffort)}`,
            'UNSUPPORTED_REASONING_EFFORT',
          )
        }
        effortBody = effortFields(selectedEffort)
      }
      const body: Record<string, unknown> = {
        model: options.model,
        ...effortBody,
        messages: definition.replayReasoning === true
          ? withAssistantReasoning(messages, options.system)
          : toChatMessages(messages, options.system),
        stream: true,
        stream_options: { include_usage: true },
        ...options.tools === undefined || options.tools.length === 0 ? {} : { tools: toChatTools(options.tools) },
        ...options.temperature === undefined ? {} : { temperature: options.temperature },
        ...options.maxTokens === undefined && resolved.defaultMaxTokens === undefined
          ? {} : { max_tokens: options.maxTokens ?? resolved.defaultMaxTokens },
        ...options.stop === undefined ? {} : { stop: options.stop },
      }
      const endpoint = typeof definition.endpoint === 'function'
        ? definition.endpoint(session) : definition.endpoint
      const request = async (token: string): Promise<Response> => {
        const headers: Record<string, string> = {
          'authorization': `Bearer ${token}`,
          'content-type': 'application/json',
          'accept': 'text/event-stream',
          ...await definition.headers?.(session) ?? {},
        }
        return this.fetchFn(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: watchdog.signal,
          headers,
          body: JSON.stringify(body),
        })
      }
      response = await request(session.accessToken)
      if (response.status === 401) {
        // The access token was revoked earlier than its stored expiry claimed:
        // refresh once and replay the request, the way the official clients do.
        void response.body?.cancel().catch(() => {})
        session = await this.options.tokens.session(account, true)
        response = await request(session.accessToken)
      }
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        throw failure(`${definition.label} redirects are forbidden; the token is sent only to the fixed subscription endpoint`, 'INVALID_RESPONSE')
      }
      if (!response.ok) {
        throw await httpLlmError(response, `${definition.label} request rejected`,
          this.options.onWarn === undefined ? {} : { onWarn: this.options.onWarn })
      }
      const bodyStream = response.body
      if (bodyStream === null) throw failure(`${definition.label} returned no response body`, 'EMPTY_RESPONSE')
      for await (const chunk of streamChatCompletions(bodyStream, watchdog.pulse)) {
        yield chunk
      }
    } catch (error) {
      if (error instanceof Error && ownedErrors.has(error)) throw error
      throw mapFetchFailure(definition.label, error, watchdog, signal)
    } finally {
      watchdog.stop()
      const leftover = response?.body
      if (leftover !== undefined && leftover !== null && !leftover.locked) void leftover.cancel().catch(() => {})
    }
  }
}
