/**
 * Plumbing shared by the subscription adapters: HTTP error mapping, a
 * stream idle watchdog, fetch failure classification, OAuth endpoint errors,
 * and the per-provider {@link TokenManager} that owns session freshness.
 * Concurrent refreshes for one provider coalesce behind a single in-flight
 * promise (`inflight`), so a rotating refresh token is never spent twice.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  errorChain,
  isContextWindowExceededError,
  isQuotaExceededError,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type { ProviderRequestId } from '@deepseek-ai/dsh-llm'
import { rateLimitDiagnostics, retryAfterInstant, waitFromReset } from './rate-limit.js'
import type { RateLimitResetReader } from './rate-limit.js'

/** One configured model catalog entry. */
export interface ModelEntry {
  /** Wire model id; must be non-empty. */
  id: string
  /** Selector label; defaults to the id. */
  name?: string
  /** Known combined request/response context capacity. */
  contextWindow?: number
  /** Per-request output cap for this model. */
  maxTokens?: number
  /** Accepted request modalities; when set, wins over the provider default. */
  inputModalities?: ('text' | 'image')[]
  /**
   * Force this model's upstream protocol. Only the copilot adapter consumes
   * the semantics; the union is inlined here to avoid a circular import of
   * the copilot module's `CopilotWire`.
   */
  wire?: 'chat-completions' | 'responses'
}

/**
 * Validate a configured model catalog (mirrors llm-deepseek's resolveModels).
 * @param models - raw configured entries.
 * @param label - diagnostic prefix naming the provider.
 * @returns the validated entries.
 */
export function validateModels(models: readonly ModelEntry[], label: string): ModelEntry[] {
  const seen = new Set<string>()
  return models.map((model) => {
    if (model.id.length === 0) throw new Error(`${label}: catalog model ids must be non-empty`)
    if (model.name !== undefined && model.name.length === 0) {
      throw new Error(`${label}: catalog model "${model.id}" has an empty name`)
    }
    if (model.contextWindow !== undefined
      && (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)) {
      throw new Error(`${label}: catalog model "${model.id}" contextWindow must be a positive integer`)
    }
    if (model.maxTokens !== undefined && (!Number.isInteger(model.maxTokens) || model.maxTokens <= 0)) {
      throw new Error(`${label}: catalog model "${model.id}" maxTokens must be a positive integer`)
    }
    if (model.inputModalities !== undefined
      && (model.inputModalities.length === 0
        || model.inputModalities.some(modality => modality !== 'text' && modality !== 'image'))) {
      throw new Error(`${label}: catalog model "${model.id}" inputModalities must be a non-empty list of "text"/"image"`)
    }
    if (model.wire !== undefined && model.wire !== 'chat-completions' && model.wire !== 'responses') {
      throw new Error(`${label}: catalog model "${model.id}" wire must be "chat-completions" or "responses"`)
    }
    if (seen.has(model.id)) throw new Error(`${label}: duplicate catalog model "${model.id}"`)
    seen.add(model.id)
    return {
      id: model.id,
      ...model.name === undefined ? {} : { name: model.name },
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
      ...model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] },
      ...model.wire === undefined ? {} : { wire: model.wire },
    }
  })
}

/** Re-raise an external or plugin-specific failure without losing its code or facts.
 * DSH 0.2.2 narrows the constructor to built-in codes and adds fromFailure;
 * earlier supported hosts accept arbitrary codes in the constructor instead.
 */
export function llmErrorFromFailure(failure: LlmError['failure'], options?: ErrorOptions): LlmError {
  const constructor = LlmError as typeof LlmError & {
    fromFailure?: (failure: LlmError['failure'], options?: ErrorOptions) => LlmError
  }
  if (typeof constructor.fromFailure === 'function') return constructor.fromFailure(failure, options)
  const LegacyLlmError = LlmError as unknown as new (
    message: string, code: string, options?: LlmError['failure'] & ErrorOptions,
  ) => LlmError
  return new LegacyLlmError(failure.message, failure.code, { ...failure, ...options })
}

/**
 * The code for an account Google has disabled for a terms-of-service violation.
 *
 * The cast is deliberate. `BuiltinLlmFailureCode` is a closed union of the
 * codes dsh-llm ships, and none of them distinguishes a permanently suspended
 * account from a broken credential; widening that union is upstream's call, not
 * this plugin's. At runtime an LlmError accepts any non-empty string as its
 * code, so the value survives construction and reaches the UI intact, where
 * rendering previously showed every `AUTH` as an invalid API key and hid the
 * real reason the account was rejected.
 */
export const ACCOUNT_SUSPENDED_CODE = 'ACCOUNT_SUSPENDED' as ConstructorParameters<typeof LlmError>[1]

/** Optional per-call hooks {@link httpLlmError} uses to read a rate-limit window or diagnostic headers. */
export interface HttpLlmErrorOptions {
  /**
   * The calling provider's reader for the instant its rate-limit window
   * reopens. Consulted on a 429 only, and there ahead of the generic
   * `retry-after` header, because a provider's own field names the window while
   * `retry-after` often names a short backoff.
   */
  rateLimitReset?: RateLimitResetReader
  /** Diagnostic sink for a 429 that disclosed no reset instant this code recognizes. */
  onWarn?: (message: string) => void
  /**
   * Non-secret response header carrying a provider-issued request id (e.g.
   * `x-github-request-id` for Copilot). When present and non-empty, attached
   * to `LlmError.failure.requestId` and included in the error message for
   * diagnostics.
   */
  requestIdHeader?: string
}

/**
 * Decide whether a 403 body reports an account Google has disabled for a
 * terms-of-service violation.
 *
 * Some Google-backed routes answer a ToS ban with a Google RPC
 * error carrying `details[].reason: "TOS_VIOLATION"`, an appeal URL, and the
 * wording "This service has been disabled in this account for violation of
 * Terms of Service". That is a permanent state of the account, not a rejected
 * request: re-authenticating cannot lift it and only an appeal can. Matching the
 * reason token rather than parsing the envelope keeps this working across the
 * response's positional variations, and the whole body is searched so a detail
 * object beyond the displayed 500-character prefix still decides the code.
 * @param body - the complete response body.
 * @returns whether the body carries the ToS-violation reason.
 */
function googleAccountSuspended(body: string): boolean {
  return body.includes('TOS_VIOLATION')
}

/**
 * Build an LlmError from a non-2xx provider response, mapping the status to a
 * stable code and, for a rate-limited request, the disclosed reset instant to
 * the `providerRetryAfterMs` the retry plugin waits out.
 *
 * A 429 classifies as `RATE_LIMIT` on the strength of the status alone, ahead
 * of the quota-wording check. On these routes there is no terminal quota to
 * distinguish: a subscription has no balance to top up, only a window that
 * reopens, and providers announce an exhausted window with wording
 * (`usage_limit_reached`) the shared classifier reads as permanent.
 * @param response - the failed response.
 * @param label - diagnostic prefix naming the provider API.
 * @param options - the calling provider's rate-limit reader and warning sink.
 * @returns the classified error.
 */
export async function httpLlmError(
  response: Response,
  label: string,
  options: HttpLlmErrorOptions = {},
): Promise<LlmError> {
  let body = ''
  try {
    body = await response.text()
  } catch {
    // Only swallow error-body reading: the HTTP status still identifies the failure.
  }
  // Truncated for display only; the readers below need the whole body to parse it.
  const shown = body.slice(0, 500)
  const rawRequestId = options.requestIdHeader === undefined
    ? undefined
    : response.headers.get(options.requestIdHeader)?.trim()
  const requestId = rawRequestId !== undefined && rawRequestId.length > 0 ? rawRequestId : undefined
  const requestTag = requestId === undefined || options.requestIdHeader === undefined
    ? ''
    : ` [${options.requestIdHeader}: ${requestId}]`
  const message = shown.length > 0
    ? `${label} error (HTTP ${String(response.status)})${requestTag}: ${shown}`
    : `${label} error (HTTP ${String(response.status)})${requestTag}`
  let code: ConstructorParameters<typeof LlmError>[1]
  if (response.status === 401) code = 'AUTH'
  else if (response.status === 403) code = googleAccountSuspended(body) ? ACCOUNT_SUSPENDED_CODE : 'AUTH'
  else if (response.status === 429) code = 'RATE_LIMIT'
  else if (isQuotaExceededError(shown)) code = QUOTA_EXCEEDED_CODE
  else if (response.status === 400 && isContextWindowExceededError(shown)) code = CONTEXT_WINDOW_EXCEEDED_CODE
  else if (response.status === 408 || response.status === 504) code = 'TIMEOUT'
  else if (response.status >= 500) code = 'SERVER'
  else code = `HTTP_${String(response.status)}` as `HTTP_${number}`
  const now = Date.now()
  // The provider's reader runs on a 429 and nowhere else. Providers attach
  // their rate-limit headers to every response, so reading them on a transient
  // 500 would report the current window's rollover — hours out — as the delay
  // before retrying a failure that has nothing to do with the window, and the
  // retry plugin honours `providerRetryAfterMs` for every retryable code.
  // `retry-after` stays readable on any status: there it is a real backoff the
  // provider asked for (a 503 shedding load), not a window snapshot.
  //
  // On a 429 the provider's own field wins outright rather than being raced
  // against `retry-after`: a rejected window often carries both, and the
  // generic header then names a short backoff that would burn the retry budget
  // re-hitting the same closed window.
  const rateLimited = response.status === 429
  const reset = rateLimited
    ? options.rateLimitReset?.(response, body, now) ?? retryAfterInstant(response, now)
    : retryAfterInstant(response, now)
  if (reset === undefined && rateLimited) {
    options.onWarn?.(`${label}: ${rateLimitDiagnostics(response, body)}`)
  }
  return new LlmError(message, code, {
    status: response.status,
    ...reset === undefined ? {} : { providerRetryAfterMs: waitFromReset(reset, now) },
    ...requestId === undefined ? {} : { requestId: requestId as ProviderRequestId },
  })
}

/**
 * The delay a response's `retry-after` header asks for, in seconds or as a date.
 * @param response - the failed response.
 * @returns the delay in ms, or undefined when absent, unusable or over.
 */
export function parseRetryAfterMs(response: Response): number | undefined {
  const now = Date.now()
  const instant = retryAfterInstant(response, now)
  return instant === undefined || instant <= now ? undefined : instant - now
}

/** An idle watchdog: aborts its signal when no SSE activity arrives within the timeout. */
export interface IdleWatchdog {
  /** Signal to pass to fetch and body reads; aborts on caller cancel or idle expiry. */
  readonly signal: AbortSignal
  /** Reset the idle timer (call on every received SSE event). */
  pulse(): void
  /** Pause during deliberate retry backoff. */
  pause(): void
  /** Stop the timer and detach from the caller signal. */
  stop(): void
  /** Whether the last abort came from idle expiry rather than caller cancellation. */
  timedOut(): boolean
}

/**
 * Create an idle watchdog chained to the caller's signal.
 * @param caller - the request's own abort signal, when present.
 * @param timeoutMs - maximum idle interval while a stream read is outstanding.
 * @returns the watchdog; always {@link IdleWatchdog.stop} it when the stream ends.
 */
export function idleWatchdog(caller: AbortSignal | undefined, timeoutMs: number): IdleWatchdog {
  const controller = new AbortController()
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      expired = true
      controller.abort(new Error(`stream idle timeout after ${String(timeoutMs)}ms`))
    }, timeoutMs)
    timer.unref()
  }
  const onCallerAbort = (): void => controller.abort(caller?.reason)
  if (caller?.aborted === true) controller.abort(caller.reason)
  else caller?.addEventListener('abort', onCallerAbort, { once: true })
  arm()
  return {
    signal: controller.signal,
    pulse: arm,
    pause() { if (timer !== undefined) clearTimeout(timer) },
    stop() {
      if (timer !== undefined) clearTimeout(timer)
      caller?.removeEventListener('abort', onCallerAbort)
    },
    timedOut: () => expired,
  }
}

/**
 * Classify a thrown fetch failure. Caller cancellation maps to ABORTED, idle
 * expiry to TIMEOUT, and everything else (DNS, TLS, refused connection) to
 * TRANSPORT with the cause chained.
 * @param label - diagnostic prefix naming the provider API.
 * @param error - the thrown value.
 * @param watchdog - the request's idle watchdog.
 * @param caller - the request's own abort signal, when present.
 * @returns the classified error.
 */
export function mapFetchFailure(
  label: string,
  error: unknown,
  watchdog: IdleWatchdog,
  caller: AbortSignal | undefined,
): LlmError {
  // A refresh can outlast the idle timer without a stream to be idle; its own error names the cause.
  if (watchdog.timedOut() && !isRefreshFailure(error)) {
    return new LlmError(`${label} stream idle timeout`, 'TIMEOUT', { cause: error })
  }
  if (caller?.aborted === true) return new LlmError(`${label} request aborted by caller`, 'ABORTED', { cause: error })
  if (error instanceof LlmError) return error
  return new LlmError(`${label} request failed`, 'TRANSPORT', { cause: error })
}

/** Failure of a token, usage or models endpoint, carrying the provider's `error` code when it sent one. */
export class OAuthEndpointError extends Error {
  /** HTTP status of the response. */
  readonly status: number
  /** The provider's OAuth `error` code (e.g. `invalid_grant`), when present. */
  readonly oauthCode: string | undefined
  /**
   * The endpoint's `retry-after`, in ms, when it sent one. Usage/models
   * endpoints reuse this error type and can rate-limit progressively (each
   * hit within the window extends the next one), so a caller retrying on a
   * fixed schedule instead of honoring this can keep an account locked out
   * indefinitely.
   */
  readonly retryAfterMs: number | undefined

  constructor(message: string, status: number, oauthCode?: string, retryAfterMs?: number) {
    super(message)
    this.name = 'OAuthEndpointError'
    this.status = status
    this.oauthCode = oauthCode
    this.retryAfterMs = retryAfterMs
  }
}

/** Whether an endpoint refused the token itself (HTTP 401). */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof OAuthEndpointError && error.status === 401
}

/**
 * Read a JSON error body into an {@link OAuthEndpointError}. Three body
 * shapes are understood: RFC 6749 (`{ error: "invalid_grant", error_description }`),
 * the OpenAI API envelope the auth.openai.com token endpoint now answers
 * with (`{ error: { code: "refresh_token_reused", message } }`), and GitHub's
 * bare `{ message }`. The code
 * must land in `oauthCode` either way — the permanent-failure classifiers
 * key on it, and an unrecognized shape would keep a dead login forever.
 * @param response - the failed response.
 * @param label - diagnostic prefix naming the provider and the endpoint.
 * @returns the error to throw.
 */
export async function oauthEndpointError(response: Response, label: string): Promise<OAuthEndpointError> {
  let oauthCode: string | undefined
  let detail = ''
  try {
    const parsed = await response.json() as { error?: unknown; error_description?: unknown; message?: unknown }
    if (typeof parsed.error === 'string') {
      oauthCode = parsed.error
    } else if (typeof parsed.error === 'object' && parsed.error !== null) {
      const nested = parsed.error as { code?: unknown; message?: unknown }
      if (typeof nested.code === 'string' && nested.code.length > 0) oauthCode = nested.code
      if (typeof nested.message === 'string') detail = nested.message
    }
    if (typeof parsed.error_description === 'string') detail = parsed.error_description
    if (detail.length === 0 && typeof parsed.message === 'string') detail = parsed.message
    if (detail.length === 0) detail = oauthCode ?? ''
  } catch {
    // Only swallow error-body parsing: the HTTP status still identifies the failure.
  }
  const message = detail.length > 0
    ? `${label} error (HTTP ${String(response.status)}): ${detail}`
    : `${label} error (HTTP ${String(response.status)})`
  return new OAuthEndpointError(message, response.status, oauthCode, parseRetryAfterMs(response))
}

/** A session fresh enough to serve a request without a refresh. */
interface TimedSession {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

/** Provider hooks the token manager needs. */
export interface TokenManagerOptions<S extends TimedSession> {
  /** Human-readable provider name for error messages. */
  displayName: string
  /** Refresh this long before `expiresAt`. */
  preemptMs: number
  load(): Promise<S | undefined>
  save(session: S, attempted: S, mayRestore: () => boolean): Promise<void>
  remove(attempted?: S): Promise<void>
  /** Perform the provider's refresh-token grant. */
  refresh(session: S): Promise<S>
  /** Whether a refresh failure is permanent (re-login required). */
  isPermanent(error: unknown): boolean
  /** Called after a permanent refresh failure deleted the stored session. */
  onRemoved?(): void
  /** Called once a renewed session is stored, or was found to have replaced one that could not be renewed. */
  onRenewed?(): void
}

/**
 * How long a refresh token stays unused after an attempt that failed. The next
 * attempt is the first one that a request needs after that, so an outage costs
 * at most one attempt per interval, whoever asks.
 */
const REFRESH_HOLD_MS = 60_000
/** Ceiling on a token endpoint's own `retry-after`: a wait, never the loss of the account. */
export const MAX_REFRESH_HOLD_MS = 5 * 60_000

/** How long to leave the refresh token alone after this failure. Every provider's endpoint error names a `retryAfterMs`. */
function refreshHoldMs(error: unknown): number {
  const disclosed = error instanceof Error && 'retryAfterMs' in error ? error.retryAfterMs : undefined
  return Math.min(Math.max(typeof disclosed === 'number' ? disclosed : 0, REFRESH_HOLD_MS), MAX_REFRESH_HOLD_MS)
}

/**
 * The refresh grant failed for a reason that does not show the login to be bad:
 * the network, the token endpoint (403, 429, 5xx), or an answer that cannot be
 * read. `TRANSPORT` is what this is to the host (temporary, retried) and to the
 * pool (try another member); the retry delay is when the token may be sent again,
 * and absent when nothing needs to be sent. The message holds the whole cause
 * chain, so a `cause` would only repeat it.
 */
export class TokenRefreshError extends LlmError {
  constructor(displayName: string, cause: unknown, retryAfterMs?: number) {
    super(`${displayName} token refresh failed: ${errorChain(cause)}`, 'TRANSPORT',
      retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs })
  }
}

/**
 * The provider did not renew the login, and only a new one helps. The code is
 * not `AUTH`, for which DSH shows "API key is invalid" in place of the message.
 */
export class LoginRefusedError extends LlmError {
  constructor(message: string, cause: unknown) {
    super(`${message}; log in again via Settings → Subscriptions`, 'INVALID_CREDENTIAL', { cause })
  }
}

/** Whether a request failed because its account's login could not be renewed, so that a renewal solves it. */
export function isRefreshFailure(error: unknown): error is TokenRefreshError | LoginRefusedError {
  return error instanceof TokenRefreshError || error instanceof LoginRefusedError
}

/** What is left of the last refresh attempt that did not end in a stored session. */
interface HeldRefresh<S> {
  /** The session whose refresh token the attempt spent, or may have spent. */
  attempted: S
  error: unknown
  /** Epoch ms before which the token is not sent again. */
  until: number
  /** The session the provider did grant, when only storing it failed. */
  granted?: S
}

/** A refresh in progress. It goes with its callers, so no session outlives a login change in it. */
interface RefreshRun<S> {
  /** The session whose refresh token it is spending. */
  attempted: S
  /** The login changed since: what comes of it is not kept. */
  forgotten?: boolean
}

/**
 * Per-provider session freshness: loads the stored session, refreshes
 * proactively inside the preempt window or on demand after a 401, and
 * coalesces concurrent refreshes behind one in-flight promise. Failures:
 * - Permanent: delete the stored session and surface a {@link LoginRefusedError}.
 * - Any other: serve a still-valid access token. Without one, a bare 401 is a
 *   {@link LoginRefusedError} too, but the session is kept, and everything else,
 *   including what cannot be told apart, is a temporary {@link TokenRefreshError}.
 *
 * Refresh tokens can be single-use, and a dropped connection does not tell
 * whether the provider already spent this one. An attempt is therefore never
 * repeated on the spot: its failure answers every caller for
 * {@link REFRESH_HOLD_MS}. After that the token is sent once more, because only
 * the provider can tell: it either grants a session or rejects the token, which
 * is the permanent case. A token that was spent lost its successor with the
 * answer, and then only a new login helps, whether or not it is sent again.
 */
export class TokenManager<S extends TimedSession> {
  private inflight: { run: RefreshRun<S>; result: Promise<S> } | undefined
  private held: HeldRefresh<S> | undefined

  constructor(private readonly options: TokenManagerOptions<S>) {
    this.options = options
  }

  /**
   * Read the stored session without any refresh side effect. Catalog queries
   * (`listModels`) use this to decide whether the provider is logged in.
   * @returns the stored session, or `undefined` when logged out.
   */
  peek(): Promise<S | undefined> {
    return this.options.load()
  }

  /**
   * Whether a session is currently stored (cheap; never refreshes).
   * @returns true when logged in.
   */
  async hasSession(): Promise<boolean> {
    return (await this.options.load()) !== undefined
  }

  /**
   * Resolve a usable session, refreshing proactively or on demand.
   * @param forceRefresh - refresh regardless of expiry (used after a 401).
   * @returns the persisted session to send.
   * @throws LlmError MISSING_CREDENTIAL when logged out, LoginRefusedError
   *   when the provider does not renew the login, TokenRefreshError when the
   *   refresh failed for now.
   */
  async session(forceRefresh = false): Promise<S> {
    const { held } = this
    const session = await this.options.load()
    if (held !== undefined && this.held === held && !isSameLogin(session, held.attempted)) {
      // Replaced since by a login, or by another process that renewed it.
      this.held = undefined
      if (session !== undefined) this.options.onRenewed?.()
    }
    if (session === undefined) {
      throw new LlmError(
        `dsh-plugin-subscriptions: not logged in to ${this.options.displayName}; `
        + 'log in via Settings → Subscriptions in the dsh web app',
        'MISSING_CREDENTIAL',
      )
    }
    if (!forceRefresh && this.isFresh(session)) return session
    this.inflight ??= this.startRefresh(session)
    const { run, result } = this.inflight
    try {
      return await result
    } catch (error) {
      if (this.options.isPermanent(error)) {
        // A re-login may have landed while this refresh was failing: its
        // session carries a different refresh token, and deleting it would
        // log out an account that just signed in. Serve it instead.
        const { attempted } = run
        const stored = await this.options.load()
        if (stored !== undefined && stored.refreshToken !== attempted.refreshToken) {
          return stored
        }
        await this.options.remove(attempted)
        this.options.onRemoved?.()
        throw new LoginRefusedError(`${this.options.displayName} login expired or was revoked`, error)
      }
      if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') throw error
      if (!forceRefresh && session.expiresAt > Date.now()) {
        // Transient refresh failure with a still-valid token: use it.
        return session
      }
      if (isUnauthorized(error)) {
        throw new LoginRefusedError(`${this.options.displayName} refused to renew the login (${errorChain(error)})`, error)
      }
      throw error instanceof LlmError
        ? error
        : new TokenRefreshError(this.options.displayName, error, Math.max((this.held?.until ?? 0) - Date.now(), 1))
    }
  }

  /** The user asked to try again now: the next caller may send the refresh token, however recent the last failure. */
  releaseHold(): void {
    if (this.held !== undefined) this.held.until = 0
  }

  /** The login changed: whatever an earlier refresh left behind belongs to the old one. */
  forget(): void {
    this.held = undefined
    if (this.inflight !== undefined) this.inflight.run.forgotten = true
  }

  private startRefresh(session: S): { run: RefreshRun<S>; result: Promise<S> } {
    const run: RefreshRun<S> = { attempted: session }
    return { run, result: this.doRefresh(run).finally(() => { this.inflight = undefined }) }
  }

  private isFresh(session: S): boolean {
    return session.expiresAt - Date.now() > this.options.preemptMs
  }

  private async doRefresh(run: RefreshRun<S>): Promise<S> {
    const session = run.attempted
    // A concurrent caller may have refreshed while this one waited: re-read
    // the store and skip the round trip when the stored session is fresh.
    const current = await this.options.load()
    if (current !== undefined && current.accessToken !== session.accessToken && this.isFresh(current)) return current
    let attempted = current ?? session
    run.attempted = attempted
    const held = isSameLogin(attempted, this.held?.attempted) ? this.held : undefined
    if (held !== undefined && held.until > Date.now()) throw held.error
    if (held?.granted !== undefined) {
      // That grant has spent the token: store its session instead of sending the token again.
      attempted = await this.store(held.granted, run)
      if (this.isFresh(attempted)) return attempted
      // It was kept for too long, and is renewed with its own refresh token.
    }
    let granted: S
    try {
      granted = await this.options.refresh(attempted)
    } catch (error) {
      this.hold(run, { attempted, error, until: Date.now() + refreshHoldMs(error) })
      throw error
    }
    return this.store(granted, run)
  }

  private hold(run: RefreshRun<S>, held: HeldRefresh<S>): void {
    if (!run.forgotten) this.held = held
  }

  /** Persist a session the provider granted; one that cannot be persisted now is kept for the next caller. */
  private async store(granted: S, run: RefreshRun<S>): Promise<S> {
    const { attempted } = run
    try {
      // Another process that sent the same single-use token was rejected, and may have
      // removed the login that this grant renews. Only a logout is final.
      await this.options.save(granted, attempted, () => !run.forgotten)
    } catch (cause) {
      if (cause instanceof LlmError) {
        // The store says that the login changed meanwhile. A new one serves in
        // its place, or the pool would block that for the error of the old one.
        const current = await this.options.load()
        if (current === undefined) throw cause
        run.attempted = current
        return current
      }
      const error = new TokenRefreshError(this.options.displayName, new Error('the renewed login could not be saved', { cause }))
      // Nothing is sent to try again, so there is nothing to wait for.
      this.hold(run, { attempted, error, until: 0, granted })
      throw error
    }
    run.attempted = granted
    this.held = undefined
    this.options.onRenewed?.()
    return granted
  }
}

function isSameLogin(left: TimedSession | undefined, right: TimedSession | undefined): boolean {
  return left?.accessToken === right?.accessToken && left?.refreshToken === right?.refreshToken
}

/** Fetch signature adapters accept for discovery calls (injectable for tests). */
export type FetchFn = typeof fetch

/** Bound on one account catalog fetch or usage poll — a hang must not block the picker. */
export const DISCOVERY_TIMEOUT_MS = 10_000

/** Cancel one caller's wait without cancelling catalog work shared with other callers. */
export async function withAbortSignal<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  if (signal === undefined) return work()
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort)
    const abort = () => { cleanup(); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => { signal.throwIfAborted(); return work() }).then(
      value => { cleanup(); resolve(value) },
      error => { cleanup(); reject(error) },
    )
  })
}

/**
 * Run `work` with an aborting signal. Resolves undefined when the timeout
 * fires (the fetch is aborted); other failures propagate.
 */
export function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  const signal = AbortSignal.timeout(timeoutMs)
  const aborted = new Promise<undefined>(resolve => {
    if (signal.aborted) resolve(undefined)
    else signal.addEventListener('abort', () => resolve(undefined), { once: true })
  })
  return Promise.race([
    work(signal).then(
      value => (signal.aborted ? undefined : value),
      (error: unknown) => {
        if (signal.aborted) return undefined
        throw error
      },
    ),
    aborted,
  ])
}

/** One rate-limit window reported by a provider's usage endpoint. */
export interface UsageWindow {
  /** Window kind: `session` for the short rolling window, `weekly` for the 7-day one. */
  kind: 'session' | 'weekly' | 'other'
  /** Model scope for model-specific windows (e.g. `Opus`), when the provider names one. */
  scope?: string
  /** Display name for a distinct quota window of the same kind and model scope. */
  label?: string
  /** Percent of the window already consumed (0–100). */
  usedPercent: number
  /** Total window length when known from provider telemetry (not time left until reset). */
  durationMs?: number
  /** Epoch milliseconds at which the window resets, when the provider discloses it. */
  resetsAt?: number
}

/** One banked Codex reset credit, returned by the private ChatGPT backend API. */
export interface ResetCredit {
  id?: string
  grantedAt?: number
  expiresAt?: number
}

/**
 * Purchased Codex credit balance from `wham/usage`. Distinct from
 * {@link ResetCredit}: this is spendable balance, not a window-reset card.
 */
export interface CreditBalance {
  /** Backend flag that a spendable balance exists. */
  hasCredits: boolean
  /** True when the backend reports an uncapped credit balance. */
  unlimited: boolean
  /** Remaining balance as reported (decimal string). Absent when undisclosed. */
  balance?: string
  /** True when the backend says credit spending itself is blocked. */
  overageLimitReached?: boolean
  /**
   * What `balance` counts: provider credits (Codex, Qwen Token Plan) or real
   * money (Kimi Extra Usage). Absent means credits, preserving prior callers.
   */
  unit?: 'credit' | 'currency'
  /** ISO 4217 code when `unit` is currency and the provider names one. */
  currency?: string
}

/** Subscription usage of one provider, as served by the `usage` RPC endpoint. */
export interface ProviderUsage {
  /** Display-only telemetry; does not affect routing or cooldown decisions. */
  fetchedAt?: number
  staleAt?: number
  stale?: boolean
  refreshFailed?: boolean
  retryAt?: number

  /** False when the provider has no usage endpoint (grok); windows are absent then. */
  supported: boolean
  /** Usage windows in display order. */
  windows?: UsageWindow[]
  /** True when the provider also reported a limit that could not be read, or an unknown one that is used up, so `windows` may be missing one. */
  partial?: true
  /** Plan name the usage endpoint reported, when present. */
  plan?: string
  /** Remaining purchased Codex credits, when `wham/usage` discloses them. */
  credits?: CreditBalance
  /** Available banked Codex full resets, when the backend discloses them. */
  resetCredits?: ResetCredit[]
  /** Optional reset lookup failure; ordinary usage remains usable. */
  resetCreditsError?: string
}

/** One model discovered from a provider's live model-list endpoint. */
export interface DiscoveredModel {
  /** Account-specific server-advertised ceiling for local context overrides. */
  maxContextWindow?: number
  /** Wire model id. */
  id: string
  /** Human-readable display name. */
  name: string
  description?: string
  /** Advertised combined context capacity in tokens. */
  contextWindow?: number
  /**
   * Selectable context-window tiers the provider advertises, ascending and
   * deduplicated. Present only when the catalog offers more than one tier, so
   * an absent list means the advertised `contextWindow` is the only choice.
   */
  contextWindowOptions?: number[]
  /** Server-advertised per-request output token ceiling, when disclosed. */
  maxOutputTokens?: number
  /** Provider sort hint; lower sorts earlier. */
  priority?: number
  /** Advertised reasoning efforts, when the provider discloses them. */
  reasoning?: {
    efforts: { id: ReasoningEffortId; name: string; description?: string }[]
    defaultEffort?: ReasoningEffortId
  }
  /** Accepted request modalities the endpoint advertised (e.g. Copilot's vision support flag). */
  inputModalities?: ('text' | 'image')[]
  /** Claude-specific: which extended-thinking wire shape this model accepts. */
  thinkingType?: 'enabled' | 'adaptive'
  /** Codex-specific: the catalog advertises a fast (priority) service tier. */
  fastTier?: boolean
  /** Copilot-specific: which upstream protocol the model's endpoints speak. */
  copilotWire?: 'chat-completions' | 'responses'
  /**
   * Copilot-specific: the catalog also lists `/responses` for this model
   * (dual-protocol entries, e.g. gpt-5.4), so a chat-wire request may reroute
   * there when it combines function tools with a reasoning effort.
   */
  copilotResponses?: boolean
}

/** Display name for a wire reasoning-effort identifier. */
export function effortDisplayName(effort: string): string {
  return effort === 'xhigh' ? 'Extra High' : effort.charAt(0).toUpperCase() + effort.slice(1)
}

/** The reasoning-block shape every caller passes to {@link mergeReasoning}. */
export interface ReasoningBlock {
  efforts: readonly { id: ReasoningEffortId; name: string; description?: string }[]
  defaultEffort?: ReasoningEffortId
}

/**
 * Fold a configured per-model default effort into a reasoning block, keeping
 * the DSH runtime invariant `defaultEffort ∈ efforts` (the runtime rejects an
 * unknown default with `INVALID_MODEL_REASONING`).
 *
 * A configured level the base set does not advertise is *dropped*, not
 * appended: for claude/grok/copilot the base is the provider's live catalog,
 * i.e. the truth about what the model accepts, so honouring a stale override
 * would put an unsupported effort on every single request instead of letting
 * the harness reject it before provider I/O. The override then simply falls
 * back to the provider's own default until the user picks a level the catalog
 * still lists.
 *
 * `extendable` opts into the opposite rule for a base that is a *built-in
 * fallback* rather than discovered truth (codex, whose static effort list is
 * known to trail the backend): there, appending the configured level is how a
 * newly shipped tier becomes selectable at all.
 * @param configuredDefault - the user-configured default effort id, or undefined.
 * @param base - the discovered/built-in reasoning block, or undefined.
 * @param options - `extendable` marks the base as a fallback that may be extended.
 * @returns the merged block, or undefined when neither side contributes one.
 */
export function mergeReasoning(
  configuredDefault: string | undefined,
  base: ReasoningBlock | undefined,
  options?: { extendable?: boolean },
): DiscoveredModel['reasoning'] | undefined {
  const detached = base === undefined
    ? undefined
    : {
      efforts: [...base.efforts],
      ...(base.defaultEffort === undefined ? {} : { defaultEffort: base.defaultEffort }),
    }
  if (configuredDefault === undefined) return detached
  const effort = ReasoningEffortId(configuredDefault)
  if (base === undefined) {
    // No capability information at all (catalog unavailable, or a model the
    // catalog does not cover). Inventing a reasoning block here would claim a
    // capability nobody advertised; only a fallback-based provider may.
    return options?.extendable === true
      ? { efforts: [{ id: effort, name: effortDisplayName(effort) }], defaultEffort: effort }
      : undefined
  }
  if (base.efforts.some(entry => entry.id === effort)) {
    return { efforts: [...base.efforts], defaultEffort: effort }
  }
  if (options?.extendable !== true) return detached
  return {
    efforts: [...base.efforts, { id: effort, name: effortDisplayName(effort) }],
    defaultEffort: effort,
  }
}

/**
 * First account catalog that lists `model` (callers pass default-first).
 * One failing lookup sits that account out so a sibling's metadata still
 * resolves — the same isolation as the picker catalog union.
 */
export async function discoverAcrossAccounts(
  accounts: readonly string[],
  lookup: (account: string) => Promise<DiscoveredModel | undefined>,
): Promise<DiscoveredModel | undefined> {
  for (const account of accounts) {
    try {
      const found = await lookup(account)
      if (found !== undefined) return found
    } catch {
      // sit out
    }
  }
  return undefined
}

/** Skip scheduled refreshes when the last successful catalog is this recent. */
export const DISCOVERY_TTL_MS = 5 * 60_000

/** A lookup that failed after this long, well below every caller's time limit, is not repeated for {@link SLOW_DISCOVERY_PAUSE_MS}. */
const SLOW_DISCOVERY_MS = 2_500
const SLOW_DISCOVERY_PAUSE_MS = 60_000

/** A durable snapshot of one provider's discovered catalog. */
export interface CatalogSnapshot {
  /** Epoch milliseconds of the successful fetch that produced it. */
  at: number
  models: DiscoveredModel[]
  /** The account it was listed for, where the store entry itself does not say so. */
  account?: string
}

/** The durable half of a {@link ModelCatalogCache} (the models.json store). */
export interface CatalogPersistence {
  /** The last persisted snapshot, or undefined when absent or unusable. */
  load(): Promise<CatalogSnapshot | undefined>
  /** Persist a fresh snapshot (write-through after every successful fetch). */
  save(snapshot: CatalogSnapshot): Promise<void>
  /** Drop the persisted snapshot (a 401 proved the credential changed). */
  clear(): Promise<void>
}

/**
 * Cache for one provider's discovered model catalog. The TTL only decides
 * when to REFRESH; it never makes the cache forget: capability metadata
 * (reasoning efforts) must stay stable for a session that selected an effort,
 * or mid-conversation calls fail UNSUPPORTED_REASONING_EFFORT the moment the
 * cache goes stale. `get` awaits freshness unless its caller opts into
 * cache-only picker/routing reads. The startup/hourly job owns automatic
 * refreshes; `resolveModel` uses {@link resolve}, which serves the last-known
 * catalog and only awaits the fetch when nothing is known yet. An optional {@link CatalogPersistence} seeds the
 * last-known state across restarts and receives every successful fetch. A 401
 * that still fails after a forced token refresh drops the catalog. A manual
 * refresh calls {@link expire}, which forgets nothing.
 *
 * A refusal ({@link isCatalogRefusal}) is an answer as well and stays valid for
 * the same TTL, or every request without a catalog would ask for it again. So
 * does a lookup that failed only after some seconds, for a minute, or one
 * request would sit through the time limit several times. A 401 does not: it
 * clears the catalog, and may be over soon.
 */
export class ModelCatalogCache {
  private entry: CatalogSnapshot | undefined
  private inflight: Promise<DiscoveredModel[] | undefined> | undefined
  /** Settles once the persisted snapshot (when any) has been considered. */
  private seeded: Promise<void> | undefined
  /** Set by {@link invalidate} so an in-flight disk read cannot resurrect dropped state. */
  private seedDisabled = false
  /** Bumped by {@link invalidate} so a loser in-flight fetch cannot write back. */
  private generation = 0
  /** Set by {@link expire} until a fetch succeeds. */
  private expired = false
  /** Why the latest fetch failed, and until when that stands without asking again. Unset once one succeeds. */
  private lastFailure: { error: unknown; until: number } | undefined
  /** When a token renewed for this catalog was refused all the same. */
  private renewedInVainAt: number | undefined

  constructor(
    private readonly persistence?: CatalogPersistence,
    private readonly ttlMs = DISCOVERY_TTL_MS,
    private readonly onChanged?: () => void,
  ) {}

  /**
   * The cached catalog when fresh, without fetching.
   * @returns the cached models, or `undefined` when absent or stale.
   */
  cached(): readonly DiscoveredModel[] | undefined {
    if (this.entry === undefined || this.expired || Date.now() - this.entry.at >= this.ttlMs) return undefined
    return this.entry.models
  }

  /** Treat the known catalog as stale, however recent: the next refresh asks the provider, and it stays in use until that succeeds. */
  expire(): void {
    this.expired = true
    this.lastFailure = undefined
  }

  /** Why no catalog is known. Undefined while one is known and before any lookup. */
  failure(): unknown {
    return this.entry === undefined ? this.lastFailure?.error : undefined
  }

  /** Why the latest lookup failed or has no answer yet, whether or not an earlier catalog is still in use. */
  latestFailure(): unknown {
    return this.lastFailure?.error ?? (this.inflight === undefined ? undefined : new Error('no answer yet'))
  }

  /** The login works again: a lookup that failed because it did not is no longer a reason for anything. */
  noteLoginRenewed(): void {
    if (isMissingOrInvalidCredential(this.lastFailure?.error)) this.lastFailure = undefined
  }

  /** Whether a 401 may force a token refresh: not again soon after one that did not help. */
  mayRenewLogin(): boolean {
    return this.renewedInVainAt === undefined || Date.now() - this.renewedInVainAt >= this.ttlMs
  }

  /** The renewed token was refused as well. */
  noteRenewedInVain(): void {
    this.renewedInVainAt = Date.now()
  }

  /**
   * The last successfully fetched catalog, ignoring TTL. Used to carry
   * capability metadata forward when a later fetch cannot re-enrich.
   * @returns the last-known models, or `undefined` when nothing has been stored.
   */
  lastKnown(): readonly DiscoveredModel[] | undefined {
    return this.entry?.models
  }

  /** Restore the saved catalog without contacting the provider. */
  async restoreLastKnown(): Promise<readonly DiscoveredModel[] | undefined> {
    await this.ensureSeeded()
    return this.lastKnown()
  }

  /** Load the persisted snapshot once; a fetch or invalidate that landed first wins. */
  private ensureSeeded(): Promise<void> {
    if (this.persistence === undefined) return Promise.resolve()
    this.seeded ??= this.persistence.load().then(
      (snapshot) => {
        if (snapshot !== undefined && this.entry === undefined && !this.seedDisabled) {
          this.entry = snapshot
        }
      },
      () => undefined,
    )
    return this.seeded
  }

  /** Run (or join) the single in-flight fetch, updating memory and disk on success. */
  private refresh(fetcher: () => Promise<DiscoveredModel[] | undefined>): Promise<DiscoveredModel[] | undefined> {
    if (this.inflight !== undefined) return this.inflight
    if (this.lastFailure !== undefined && this.lastFailure.until > Date.now()) return Promise.reject(this.lastFailure.error)
    const gen = this.generation
    const startedAt = Date.now()
    const pending = fetcher()
      .then((models) => {
        if (models === undefined || this.generation !== gen) return models
        const changed = this.entry === undefined || JSON.stringify(this.entry.models) !== JSON.stringify(models)
        const snapshot: CatalogSnapshot = { at: Date.now(), models }
        this.entry = snapshot
        this.expired = false
        this.lastFailure = undefined
        this.renewedInVainAt = undefined
        // Write-through is fire-and-forget: a failed save only costs durability.
        void this.persistence?.save(snapshot).catch(() => undefined)
        if (changed) this.onChanged?.()
        return models
      }, (error: unknown) => {
        if (this.generation === gen) {
          const now = Date.now()
          // A 401 can be over soon. Asking again renews no token, so the next request may.
          this.lastFailure = { error, until: isCatalogRefusal(error) && !isUnauthorized(error) ? now + this.ttlMs
            : now - startedAt >= SLOW_DISCOVERY_MS ? now + SLOW_DISCOVERY_PAUSE_MS : 0 }
          if (isUnauthorized(error)) this.drop()
        }
        throw error
      })
      .finally(() => {
        if (this.generation === gen) this.inflight = undefined
      })
    this.inflight = pending
    return pending
  }

  /**
   * Return the cached catalog when fresh, otherwise fetch and cache it.
   * @param fetcher - performs the provider's model-list request.
   * @param preferCached - serve saved metadata; the startup/hourly job owns automatic refreshes.
   * @returns the discovered models, or undefined when discovery does not apply.
   * @throws the fetcher's failure (the `listModels` caller warns and falls back).
   */
  get(fetcher: () => Promise<DiscoveredModel[]>, preferCached?: boolean): Promise<readonly DiscoveredModel[]>
  get(fetcher: () => Promise<DiscoveredModel[] | undefined>, preferCached?: boolean): Promise<readonly DiscoveredModel[] | undefined>
  async get(fetcher: () => Promise<DiscoveredModel[] | undefined>, preferCached = false): Promise<readonly DiscoveredModel[] | undefined> {
    await this.ensureSeeded()
    const fresh = this.cached()
    if (fresh !== undefined) return fresh
    if (preferCached && this.entry !== undefined) {
      // Menu reads do not increase network frequency. Scheduled and explicit
      // refreshes call get without preferCached and still honor the five-minute TTL.
      return this.entry.models
    }
    return this.refresh(fetcher)
  }

  /**
   * The models for capability resolution. A fresh cache answers directly; a
   * stale one answers immediately from the last-known catalog. Only the
   * startup/hourly job refreshes known metadata automatically; a cold cache
   * awaits one fetch.
   * @param fetcher - performs the provider's model-list request.
   * @returns the models, or `undefined` when nothing is known (the caller
   *   falls back to its static metadata). Never throws.
   */
  async resolve(fetcher: () => Promise<DiscoveredModel[] | undefined>): Promise<readonly DiscoveredModel[] | undefined> {
    await this.ensureSeeded()
    const fresh = this.cached()
    if (fresh !== undefined) return fresh
    const known = this.entry?.models
    if (known !== undefined) return known
    try {
      return await this.refresh(fetcher)
    } catch {
      return undefined
    }
  }

  /** Forget everything about the account's catalog: its login changed. */
  invalidate(): void {
    this.generation += 1
    this.lastFailure = undefined
    this.renewedInVainAt = undefined
    this.inflight = undefined
    this.drop()
  }

  private drop(): void {
    this.entry = undefined
    this.seedDisabled = true
    void this.persistence?.clear().catch(() => undefined)
  }
}

/** Whether discovery failed because the stored login is gone. */
export function isMissingOrInvalidCredential(error: unknown): boolean {
  return error instanceof LlmError
    && (error.code === 'MISSING_CREDENTIAL' || error.code === 'INVALID_CREDENTIAL')
}

/** Whether discovery stopped because the caller cancelled or the timeout fired. */
export function isDiscoveryAborted(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  // Only treat abort-shaped errors as cancellation when this call had a signal;
  // a refresh TimeoutError must not fail the whole picker union.
  return signal !== undefined
    && error instanceof Error
    && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

/** The provider answered with a list that has no usable model, such as for an account without a plan. */
export class EmptyCatalogError extends Error {}

/**
 * Whether a failed lookup is the provider's definite answer about this
 * account's list, so that asking again soon is pointless: no models, no access
 * (403), no such list (404), or a refused login (401, which
 * {@link discoverOrRetryAuth} lets through once a renewed token did not help).
 */
export function isCatalogRefusal(error: unknown): boolean {
  if (error instanceof EmptyCatalogError) return true
  if (!(error instanceof Error) || !('status' in error)) return false
  // A 403 that says when to come back is a rate limit.
  return error.status === 401 || error.status === 404
    || error.status === 403 && !('retryAfterMs' in error && error.retryAfterMs !== undefined)
}

/** A failure that names an account the way Settings does, which can be an email address. */
export class AccountError extends LlmError {
  /** The message without that name. */
  readonly unnamed: string

  /** @param describe - builds the message around what the account is called in it. */
  constructor(describe: (account: string) => string, provider: string, account: string, ...rest: LlmErrorDetails) {
    super(describe(`${provider}/${account}`), ...rest)
    this.unnamed = describe(`a ${provider} account`)
  }
}
type LlmErrorDetails = ConstructorParameters<typeof LlmError> extends [string, ...infer Rest] ? Rest : never

/**
 * An error as a model may read it: DSH hands the text of a rejected
 * `resolveModel` to the running model as a tool result, and so to its provider.
 */
export function withoutAccountNames(error: unknown): unknown {
  if (!(error instanceof LlmError)) return error
  const cause = withoutAccountNames(error.cause)
  if (error instanceof AccountError) return llmErrorFromFailure({ ...error.failure, message: error.unnamed }, { cause })
  return cause === error.cause ? error : llmErrorFromFailure(error.failure, { cause })
}

/** The provider refuses to list models for an account, so that a model missing from the built-in list is not available there. */
export class CatalogRefusedError extends AccountError {
  constructor(provider: string, account: string, cause: unknown) {
    super(name => `The provider lists no models for ${name}: ${errorChain(cause)}`, provider, account, 'NO_ADAPTER', { cause })
  }
}

/**
 * An account's model list could not be loaded and no earlier one is known, so
 * nothing can be said about the requested model. `TRANSPORT` is what this is to
 * the host (temporary, retried) and to the pool (try another member, no cooldown).
 */
export class CatalogUnavailableError extends AccountError {
  /** @param account - the account as Settings shows it. */
  constructor(provider: string, account: string, cause: unknown) {
    const retryAfterMs = cause instanceof LlmError ? cause.failure.providerRetryAfterMs
      : cause instanceof OAuthEndpointError ? cause.retryAfterMs : undefined
    super(name => `The model list of ${name} could not be loaded: ${errorChain(cause)}`, provider, account, 'TRANSPORT', {
      cause, ...retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs },
    })
  }
}

/**
 * What a request reports when it needs an account's list and none is known.
 * @param account - the account as Settings shows it.
 * @returns undefined when the account is logged out, which is no failed lookup.
 */
export function catalogError(provider: string, account: string, cause: unknown): LlmError | undefined {
  if (cause instanceof LlmError && cause.code === 'MISSING_CREDENTIAL') return undefined
  if (cause instanceof LoginRefusedError) return cause
  if (isUnauthorized(cause)) {
    return new AccountError(name => `The provider rejects the login of ${name} (${errorChain(cause)}); log in again via Settings → Subscriptions`,
      provider, account, 'INVALID_CREDENTIAL', { cause })
  }
  return isCatalogRefusal(cause) ? new CatalogRefusedError(provider, account, cause) : new CatalogUnavailableError(provider, account, cause)
}

/** Whether an account could not be tried for a passing reason, so that a retry may solve it. */
export function isPassingFailure(error: unknown): boolean {
  return error instanceof CatalogUnavailableError || error instanceof TokenRefreshError
}

/** Of several accounts' failures the one to report: a retry may solve the first kind, the user the second. */
export function decisiveFailure(errors: readonly unknown[]): LlmError | undefined {
  const rank = (error: unknown): number => isPassingFailure(error) ? 0
    : isMissingOrInvalidCredential(error) ? 1 : error instanceof CatalogRefusedError ? 2 : -1
  return errors.filter((error): error is LlmError => rank(error) >= 0).sort((left, right) => rank(left) - rank(right))[0]
}

/**
 * What to list after a lookup failed for a temporary reason: the last list the
 * account loaded, or undefined for the caller's built-in one.
 */
export function catalogAfterFailure(
  catalog: ModelCatalogCache,
  provider: string,
  error: unknown,
  onWarn?: (message: string) => void,
): readonly DiscoveredModel[] | undefined {
  const known = catalog.lastKnown()
  onWarn?.(`${provider} model discovery failed; using the ${known === undefined ? 'built-in' : 'last discovered'} catalog (${errorChain(error)})`)
  return known
}

/**
 * Run a catalog fetch, and once more with a renewed token when it is answered
 * with a 401. Nothing else says that the token is bad. No refresh is forced for
 * a while after one that did not help. The {@link ModelCatalogCache} this runs
 * in drops its list on the 401 that is left, so a refresh race cannot erase
 * last-known capability metadata.
 */
export async function discoverOrRetryAuth<S, T>(
  session: (forceRefresh?: boolean) => Promise<S>,
  catalog: ModelCatalogCache,
  run: (session: S) => Promise<T>,
): Promise<T> {
  try {
    return await run(await session())
  } catch (error: unknown) {
    if (!isUnauthorized(error) || !catalog.mayRenewLogin()) throw error
  }
  const renewed = await session(true)
  try {
    return await run(renewed)
  } catch (error: unknown) {
    if (isUnauthorized(error)) catalog.noteRenewedInVain()
    throw error
  }
}

/**
 * Keep Codex's session header stable for a supplied, non-empty session ID.
 * Existing UUIDs are preserved; other IDs use a SHA-256-derived UUIDv8 (a
 * custom deterministic layout). UUID formatting is a client convention,
 * not a claim about gateway validation or guaranteed prompt-cache hits.
 * Missing and empty IDs have no session identity and receive a fresh UUIDv4.
 */
export function deterministicSessionId(sessionId?: string): string {
  if (sessionId === undefined || sessionId.length === 0) return randomUUID()
  const str = String(sessionId)
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str)) {
    return str
  }
  const bytes = createHash('sha256').update(str).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}
