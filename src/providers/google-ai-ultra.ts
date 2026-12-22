import { setTimeout as sleep } from 'node:timers/promises'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { GoogleAiUltraSession } from '../auth/store.js'
import { proxiedFetch } from '../http.js'
import { GoogleInteractionsStream, googleInteractionsRequest } from '../translate/google-ai-ultra.js'
import { resolveImages } from '../translate/resolved.js'
import { parseSse } from '../translate/sse.js'
import type { AccountAwareAdapter, AccountTokenManager } from './accounts.js'
import { effortDisplayName, idleWatchdog, mapFetchFailure, MAX_REFRESH_HOLD_MS, mergeReasoning, withAbortSignal } from './common.js'
import type { FetchFn, ModelEntry } from './common.js'
import { classifyGoogleAiUltraError, GoogleAllowanceCooldowns, googleAiUltraLlmError } from './google-ai-ultra-errors.js'
import type { GoogleErrorDecision } from './google-ai-ultra-errors.js'
import { RESET_GRACE_MS } from './rate-limit.js'
import { GOOGLE_AI_ULTRA_CONTEXT_WINDOW, SINGLE_REQUEST_OUTPUT_CAP, googleThinkingProfile } from './google-ai-ultra-models.js'

export function googleInteractionsUrl(baseURL = 'https://generativelanguage.googleapis.com/v1beta'): string {
  const url = new URL(baseURL.trim())
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password) {
    throw new Error('Invalid Google AI Ultra base URL')
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v\d+(?:(?:alpha|beta)\d*)?$/i, '')
    + '/v1beta/interactions:createPerUserQuota'
  url.search = ''
  url.hash = ''
  return url.href
}

interface Options {
  models: readonly ModelEntry[]
  tokens: Pick<AccountTokenManager<GoogleAiUltraSession>, 'session' | 'defaultAccount' | 'resolveAccount'>
  streamIdleTimeoutMs: number
  baseURL?: string
  fetchFn?: FetchFn
  resolveAttachments?: () => AttachmentStore | undefined
  defaultEffortOf?: (model: string) => string | undefined
  cooldowns?: GoogleAllowanceCooldowns
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>
  onWarn?: (message: string) => void
}

class GoogleRequestError extends Error {
  constructor(readonly decision: GoogleErrorDecision) { super(decision.message) }
}

export class GoogleAiUltraAdapter extends LlmAdapter implements AccountAwareAdapter {
  private readonly url: string
  private readonly cooldowns: GoogleAllowanceCooldowns

  constructor(private readonly options: Options) {
    super()
    this.url = googleInteractionsUrl(options.baseURL)
    this.cooldowns = options.cooldowns ?? new GoogleAllowanceCooldowns()
  }

  override providerInfo(provider: string): LlmProviderInfo { return { id: provider, name: 'Google AI Ultra' } }

  override providerRetryPolicy() {
    // All request retries are accounted for here, including the one-time 401 refresh
    // and {@link outlastRefreshFailure}.
    return { mode: 'normal' as const, maxRetries: 0, retryableCodes: [], initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0 }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> { return this.listOwnModels(provider) }

  async listOwnModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.options.models.map(({ id, name }) => ({ provider, id, name: name ?? id }))
  }

  clearAccountCatalog(): void {
    // The catalog is fixed. Sign-in transitions clear quota cooldowns independently.
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.resolveOwnModel(provider, model)
  }

  async resolveOwnModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const entry = this.options.models.find(item => item.id === model)
    if (!entry) throw new LlmError('Unknown Google AI Ultra model: ' + model, 'NO_ADAPTER')
    const profile = googleThinkingProfile(model)
    const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), profile && {
      efforts: profile.levels.map(level => ({ id: ReasoningEffortId(level), name: effortDisplayName(level) })),
      defaultEffort: ReasoningEffortId(profile.defaultLevel),
    })
    return {
      provider, id: model, name: entry.name ?? model,
      inputModalities: entry.inputModalities ?? ['text', 'image'],
      context: { contextWindow: entry.contextWindow ?? GOOGLE_AI_ULTRA_CONTEXT_WINDOW },
      defaultMaxTokens: Math.min(entry.maxTokens ?? SINGLE_REQUEST_OUTPUT_CAP, SINGLE_REQUEST_OUTPUT_CAP),
      ...(reasoning ? { reasoning } : {}),
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const account = await this.options.tokens.defaultAccount()
    if (account === undefined) {
      throw new LlmError('Sign in to Google AI Ultra in Settings → Subscriptions.', 'MISSING_CREDENTIAL')
    }
    yield* this.outlastRefreshFailure(() => this.streamAccount(options, account), options.signal)
  }

  /**
   * The host does not retry this route, so a sign-in that could not be renewed
   * for now is retried here, once, when the refresh token may be sent again.
   * The token manager sends it no earlier, whoever asks, so one request sends it
   * twice at most. Only that failure is a `TRANSPORT` with a retry delay. The
   * pool reports it when no other account can serve, which is why this wraps the
   * whole route and not one account's stream.
   */
  async *outlastRefreshFailure(run: () => AsyncIterable<StreamChunk>, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    let started = false
    try {
      for await (const chunk of run()) {
        started = true
        yield chunk
      }
      return
    } catch (error) {
      const waitMs = error instanceof LlmError && error.code === 'TRANSPORT' ? error.failure.providerRetryAfterMs : undefined
      if (started || waitMs === undefined || waitMs > MAX_REFRESH_HOLD_MS) throw error
      const delayMs = waitMs + RESET_GRACE_MS
      this.options.onWarn?.(`Google AI Ultra: the sign-in could not be renewed; the request is tried once more in ${Math.ceil(delayMs / 1000)} s`)
      await this.delay(delayMs, signal).catch((cause: unknown) => {
        throw new LlmError('Google AI Ultra request aborted by caller', 'ABORTED', { cause })
      })
    }
    yield* run()
  }

  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    return this.options.delay?.(ms, signal) ?? sleep(ms, undefined, signal === undefined ? {} : { signal })
  }

  async *streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    const key = await this.options.tokens.resolveAccount(account)
    const active = this.cooldowns.active(key)
    if (active) throw googleAiUltraLlmError(active)
    const info = await this.resolveOwnModel(options.provider, options.model)
    const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs)
    const signal = watchdog.signal
    const tokens = this.options.tokens
    let session: GoogleAiUltraSession
    let didRefresh = false
    let rpmRetries = 0
    let transientRetries = 0
    try {
      const messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal)
      const body = JSON.stringify(googleInteractionsRequest(options, messages, info.defaultMaxTokens))
      session = await withAbortSignal(() => tokens.session(key), signal)
      for (;;) {
        const cooldown = this.cooldowns.active(key)
        if (cooldown) throw googleAiUltraLlmError(cooldown)
        let emitted = false
        try {
          watchdog.pulse()
          const response = await (this.options.fetchFn ?? proxiedFetch)(this.url, {
            method: 'POST', redirect: 'error', signal, body,
            headers: { Authorization: 'Bearer ' + session.accessToken, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          })
          if (!response.ok) {
            const error = await response.text().catch(() => '')
            throw new GoogleRequestError(classifyGoogleAiUltraError(response.status, error, response.headers))
          }
          if (!response.body) throw new LlmError('Google AI Ultra returned no stream', 'EMPTY_RESPONSE')
          const stream = new GoogleInteractionsStream(error => {
            throw new GoogleRequestError(classifyGoogleAiUltraError(undefined, error, response.headers))
          })
          for await (const frame of parseSse(response.body, () => watchdog.pulse())) {
            if (frame.data.trim() === '[DONE]') continue
            let payload: unknown
            try { payload = JSON.parse(frame.data) } catch {
              if (frame.event === 'error') throw new GoogleRequestError(classifyGoogleAiUltraError(undefined, frame.data, response.headers))
              throw new LlmError('Google AI Ultra returned a malformed stream event', 'TRANSPORT')
            }
            for (const chunk of stream.push(payload, frame.event)) {
              emitted = true
              yield chunk
            }
            if (stream.completed) return
          }
          signal.throwIfAborted()
          throw new LlmError('Google stream ended before interaction.completed', 'TRANSPORT')
        } catch (error) {
          signal.throwIfAborted()
          if (!(error instanceof GoogleRequestError)) throw error
          const { decision } = error
          this.cooldowns.record(key, decision)
          // A response that has begun streaming cannot be replayed safely.
          if (!emitted) {
            if (decision.kind === 'unauthorized' && !didRefresh) {
              didRefresh = true
              session = await withAbortSignal(() => tokens.session(key, true), signal)
              continue
            }
            let ms: number | undefined
            if (decision.kind === 'rate_limited' && rpmRetries < 2) {
              rpmRetries++
              ms = (decision.waitSeconds ?? 15) * 1000 + Math.random() * 2000
            } else if (decision.kind === 'transient' && transientRetries < 2) {
              ms = 2000 * 2 ** transientRetries++
            }
            if (ms !== undefined) {
              watchdog.pause()
              await this.delay(ms, signal)
              continue
            }
          }
          throw googleAiUltraLlmError(decision)
        }
      }
    } catch (error) {
      // Transport errors are surfaced without causes that might echo request headers.
      if (error instanceof LlmError && !signal.aborted) throw error
      throw mapFetchFailure('Google AI Ultra', undefined, watchdog, options.signal)
    } finally {
      watchdog.stop()
    }
  }
}
