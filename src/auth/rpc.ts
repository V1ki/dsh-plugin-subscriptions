/**
 * The `subscriptions-auth` host RPC endpoints the web Settings page drives.
 * They are mounted as exact POST Fetch routes on the shared `/api` channel
 * (`/api/subscriptions-auth.<endpoint>`) and registered only when a host
 * `connection` service exists (the web profile); headless compositions load
 * the plugin without it. All business outcomes are returned as RpcResult
 * values; handlers never throw.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { RpcResult } from '../compat.js'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { PROVIDER_IDS, type ProviderId } from './store.js'
import type { ProviderUsage } from '../providers/common.js'
import type { ResetConsumeOutcome } from '../providers/reset-redemption.js'
import type { GoogleAiUltraCredentials } from '../providers/google-ai-ultra-oauth.js'
import { isProxyMode, type ProxyConfigView, type ProxyDraft, type ProxyInput, type ProxyMode, type ProxyTestResult } from '../http.js'
import type { CliVersion } from '../providers/npm-cli-version.js'
import type { TrackedProvider } from '../usage/constants.js'
import {
  DASHBOARD_RANGES,
  UsageQueryRejected,
  type AccountUsagePayload,
  type DashboardRange,
  type UsageDashboardPayload,
  type UsageHistoryController,
} from '../usage/usage-rpc.js'
import { isTrackedProvider } from '../usage/window-tracker.js'
import { UsageUnavailable } from '../usage/service.js'
import { VIEW_KINDS } from '../usage/window-view.js'

/** Internal endpoint dispatcher used after the host authenticates an exact Fetch route. */
export type SubscriptionsRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
) => Promise<RpcResult<unknown>>

/**
 * Endpoint-name prefix under the shared `/api` channel: endpoint `status`
 * is served at `/api/subscriptions-auth.status`. The browser half calls
 * `rpc.call('/api', 'subscriptions-auth.status', payload)`.
 */
export const SUBSCRIPTIONS_AUTH_PREFIX = 'subscriptions-auth.'

/**
 * Every endpoint {@link dispatch} answers; each gets one exact Fetch route.
 * Kept in one place so the route table and the switch cannot drift apart.
 */
export const SUBSCRIPTIONS_AUTH_ENDPOINTS = [
  'providerSettings', 'setProviderSettings', 'setGoogleOAuth',
  'status', 'login', 'saveKey', 'manual', 'cancel', 'logout', 'setDefault', 'usage',
  'image', 'video', 'prepareReset', 'consumeReset',
  'speed', 'setSpeed',
  'setPoolCooldown',
  'proxyGet', 'proxySet', 'proxyTest',
  'modelDefaults', 'setModelDefault',
  'usageDashboard', 'accountUsage', 'clearUsageHistory',
] as const

/**
 * The Settings page's pool-cooldown switch: the effective value and the write
 * path behind it. The plugin owns persistence, so a profile that only edits
 * YAML keeps working; headless compositions get no controller and the
 * endpoint is simply not answered.
 */
export interface PoolCooldownController {
  /** Whether failures are currently remembered and skipped. */
  get(): boolean
  /** Persist the choice and apply it to the live pools. */
  set(enabled: boolean): Promise<void>
}

/** Media types the attachment store accepts (ImageMediaType). */
const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

/** Decoded image bytes returned by the `image` endpoint. */
export interface ImageBytesResult {
  mediaType: string
  dataBase64: string
}

/** Decoded video bytes returned by the `video` endpoint. */
export interface VideoBytesResult {
  mediaType: string
  dataBase64: string
}

/** Bare MP4 file names the `video` endpoint accepts (no path separators). */
const VIDEO_NAME_PATTERN = /^[\w.-]+\.mp4$/

/** One session's speed choice: standard routing or the fast (priority) tier. */
export type SpeedTier = 'standard' | 'fast'

/** `speed` endpoint value: the session's choice plus the visibility list. */
export interface SpeedState {
  /** Explicit session speed, or the subagent's model default when supplied. */
  tier: SpeedTier
  /** Model ids with fast mode: Codex models whose catalog advertises the fast tier, and Claude fast mode models. */
  fastModels: string[]
}

/** Session overrides plus persisted subagent model defaults. */
export interface SpeedController {
  /** Pass the current Codex or Claude model to resolve its remembered speed or a subagent default. */
  speed(sessionId: string, model?: string): Promise<SpeedState>
  /** Set the session override and remember it for this model across restarts when supplied. */
  setSpeed(sessionId: string, tier: SpeedTier, model?: string): Promise<void>
}

/** One logged-in account, as rendered by the Settings page. */
export interface AccountStatus {
  /** Stable account key (store identity). */
  key: string
  /** Display identity (email / login), when known. */
  account?: string
  /** Epoch milliseconds at which the stored access token expires. */
  expiresAt?: number
  /** Plan name the session carries (codex planType / claude subscriptionType), when known. */
  plan?: string
  /** Whether direct (non-pool) routes serve this account. */
  isDefault: boolean
  /** Qwen only: whether a live console session for quota reads is linked. */
  quotaLinked?: boolean
}

/** Login state of one provider, as rendered by the Settings page. */
export interface ProviderStatus {
  /** Saved picker visibility, attached by the status RPC from local preferences. */
  visibleModels?: string[]
  displayName?: string
  /** Saved Settings override fields. The secret itself is write-only. */
  oauthClientId?: string
  oauthClientSecretSet?: boolean
  oauthConfigured?: boolean
  oauthSource?: GoogleAiUltraCredentials['source']
  oauthError?: string
  /** Whether a login attempt is currently waiting for its code. */
  busy: boolean
  /** Logged-in accounts, default first. */
  accounts: AccountStatus[]
  /** The last login error, shown until the next success. */
  detail?: string
  /** Qwen only: whether a console session for quota reads is linked. */
  quotaLinked?: boolean
  /** The CLI version this route presents (Codex, Claude), and where it came from. */
  clientVersion?: CliVersion
}

/** How a Claude login should acquire credentials (other providers ignore it). */
export type LoginMethod = 'oauth' | 'keychain'

/** Proxy config operations behind the `proxyGet/proxySet/proxyTest` endpoints. */
export interface ProxyConfigController {
  /** Current proxy configuration (secrets omitted). */
  get(): Promise<ProxyConfigView>
  /** Validate, persist, and apply one config. */
  set(input: ProxyInput): Promise<ProxyConfigView>
  /** Probe one destination through the draft (unsaved) or stored proxy. */
  test(payload: { url?: string; proxy?: ProxyDraft }): Promise<ProxyTestResult>
}

/** One model's default-effort picker state, as rendered by the Settings page. */
export interface ModelDefaultView {
  /** Wire model id. */
  id: string
  /** Human-readable display name. */
  name: string
  /** Advertised effort levels, in catalog order (empty when the model has no reasoning). */
  efforts: { id: string; name: string }[]
  /** The user-configured default effort, when set. */
  configured?: string
}

/** One provider's default-effort picker state. */
export interface ModelDefaultsCatalog {
  /** The subscription provider route. */
  provider: ProviderId
  /** Models the picker can configure, in catalog order. */
  models: ModelDefaultView[]
}

/** Per-account catalog returned by providerSettings, including providers without usage APIs. */
export interface ProviderAccountCatalog {
  key: string
  /** Original identity; the editable alias lives in settings.accounts[key].alias. */
  label: string
  models: { id: string; name: string }[]
  unavailable?: boolean
}

/** Provider and account preference operations behind providerSettings/setProviderSettings. */
export type GoogleOAuthView = Pick<ProviderStatus, 'oauthClientId' | 'oauthClientSecretSet' | 'oauthConfigured' | 'oauthSource' | 'oauthError'>

export interface ProviderSettingsController {
  /** Local preferences only: status must not fetch a model catalog. */
  displayName?(provider: ProviderId): string | undefined
  /** Local picker selection, without triggering model discovery. */
  visibleModels?(provider: ProviderId): string[] | undefined
  googleOAuth?(): GoogleOAuthView
  setGoogleOAuth?(input: { clientId?: string; clientSecret?: string; clear?: boolean }): Promise<void>
  get(provider: ProviderId, force: boolean): Promise<unknown>
  set(provider: ProviderId, settings: unknown): Promise<void>
}

export interface ModelDefaultsController {
  /** Per-provider picker state for the Settings page. */
  catalog(force?: boolean): Promise<ModelDefaultsCatalog[]>
  /** Set one model's configured default effort; undefined clears the override. */
  set(provider: ProviderId, model: string, effort: string | undefined): Promise<void>
}

/** Provider-agnostic auth operations the RPC handler delegates to. */
export interface AuthController {
  prepareReset?(account: string, signal: AbortSignal): Promise<unknown>
  consumeReset?(account: string, ticket: string, signal: AbortSignal): Promise<ResetConsumeOutcome>
  /** Current status of one provider. */
  status(provider: ProviderId): Promise<ProviderStatus>
  /**
   * Start a background login attempt.
   * @param provider - the provider route.
   * @param method - Claude only: force the OAuth browser flow or the Claude
   *   Code credential import; omitted keeps the auto behavior (import when
   *   available, else OAuth).
   * @returns the authorize URL for the user's browser; device-flow providers
   *   (copilot) also return the `userCode` the user types at that URL.
   * @throws when an attempt is already running for this provider.
   */
  login(provider: ProviderId, method?: LoginMethod, account?: string): Promise<{ authorizeUrl: string; userCode?: string }>
  /**
   * Store one provider API key (Qwen 千问AI平台 has no OAuth). Other providers
   * reject the call: their credentials come from the browser flow.
   * @throws when the provider or key is not accepted.
   */
  saveKey(provider: ProviderId, key: string): Promise<void>
  /**
   * Feed a pasted callback URL or bare code into the pending attempt.
   * @throws when no attempt is pending or the input is unusable.
   */
  manual(provider: ProviderId, input: string): Promise<void>
  /** Abort the pending attempt; a no-op when none is pending. */
  cancel(provider: ProviderId): Promise<void>
  /** Delete one account's stored session. */
  logout(provider: ProviderId, account: string, revoke?: boolean): Promise<void | string>
  /** Pin the account direct (non-pool) routes serve. */
  setDefault(provider: ProviderId, account: string): Promise<void>
  /**
   * Current subscription usage of one account.
   * @param signal - caller cancellation from the RPC transport.
   * @param force - bypass a fresh cached snapshot for an honest re-check
   *   (the manual Refresh button); a live failure cooldown still applies.
   * @param resetPoolHealth - clear inference cooldowns on force (defaults to
   *   true for existing Settings callers); quota-only badge refreshes pass false.
   * @returns `{ supported: false }` when the provider has no usage endpoint.
   * @throws when logged out or the usage lookup fails.
   */
  usage(provider: ProviderId, account: string, signal: AbortSignal, force?: boolean, resetPoolHealth?: boolean): Promise<ProviderUsage>
  /**
   * Read one image attachment's bytes for inline display.
   * @param ref - the full durable reference (`readImage` verifies against it).
   * @param signal - caller cancellation from the RPC transport.
   * @returns the media type and base64-encoded bytes.
   * @throws when no attachment service is mounted or the read fails.
   */
  readImage(ref: ImageAttachmentRef, signal: AbortSignal): Promise<ImageBytesResult>
  /**
   * Read one generated video's bytes for inline playback.
   * @param name - bare MP4 file name inside the plugin's videos directory
   *   (validated against {@link VIDEO_NAME_PATTERN}; never a path).
   * @param signal - caller cancellation from the RPC transport.
   * @returns the media type and base64-encoded bytes.
   * @throws when the file does not exist or cannot be read.
   */
  readVideo(name: string, signal: AbortSignal): Promise<VideoBytesResult>
}

/** Payload carried no usable provider id — an RPC client bug, not a server failure. */
export class BadRequest extends Error {}

/** A provider the endpoint does not serve: usage statistics for Copilot. */
export class Unsupported extends Error {}

/** Kinds a usage query may name; whether the account reports it is checked by the controller. */
const USAGE_QUERY_KINDS: readonly string[] = VIEW_KINDS

/**
 * Structural face of `connection.fetch.register` shared by both dsh lines.
 * The 0.1.2-alpha typings list only `GET`/`HEAD` methods and no
 * `requestBody`, while the 0.1.5 line adds `POST` plus the body mode; the
 * runtime on both lines dispatches any declared method to the exact route,
 * so the route is typed here rather than against either line's declaration.
 */
interface FetchRouteCompat {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  /** Buffered: the bridge aggregates the JSON body before `fetch` runs (0.1.5+; ignored earlier). */
  readonly requestBody: 'buffered'
  readonly fetch: (request: Request) => Promise<Response>
}

type FetchRegisterCompat = (route: FetchRouteCompat) => () => Promise<void>

/** Connection `client-request` envelope, as the browser rpc caller sends it. */
interface ClientRequestEnvelope {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}

function readEnvelope(body: unknown): ClientRequestEnvelope | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const record = body as Record<string, unknown>
  if (record.type !== 'client-request' || typeof record.rpcId !== 'string' || typeof record.method !== 'string') return undefined
  return { type: 'client-request', rpcId: record.rpcId, method: record.method, payload: record.payload }
}

function serverResponse(rpcId: string, result: RpcResult<unknown>): Response {
  return Response.json({ type: 'server-response', rpcId, result })
}

/**
 * Wrap one endpoint's RPC handler as an exact Fetch route: decode the
 * `client-request` envelope the browser rpc caller posts, run the handler,
 * and answer with the matching `server-response` envelope — the same wire
 * contract the dedicated-channel bridge used to apply, reproduced here so
 * `rpc.call('/api', 'subscriptions-auth.<endpoint>', payload)` keeps working
 * unchanged on the browser side.
 */
function fetchRouteFor(endpoint: string, handler: SubscriptionsRpcHandler): FetchRouteCompat {
  const method = `${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`
  return {
    path: `/api/${method}`,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 })
      }
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return new Response('body is not JSON', { status: 400 })
      }
      const envelope = readEnvelope(body)
      if (envelope === undefined) {
        const rawId = (body as Record<string, unknown> | null)?.rpcId
        return serverResponse(typeof rawId === 'string' ? rawId : 'invalid-request', {
          ok: false,
          error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: { issues: [] } },
        })
      }
      if (envelope.method !== method) {
        return serverResponse(envelope.rpcId, {
          ok: false,
          error: {
            code: 'gateway/bad-request',
            message: `method ${JSON.stringify(envelope.method)} does not match endpoint ${JSON.stringify(method)}`,
            details: { issues: [] },
          },
        })
      }
      return serverResponse(envelope.rpcId, await handler(endpoint, envelope.payload, request.signal))
    },
  }
}

function ok(value: unknown): RpcResult<unknown> {
  return { ok: true, value }
}

function failure(error: unknown): RpcResult<unknown> {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof BadRequest || error instanceof UsageQueryRejected) {
    // The issues array is zod-shaped upstream; this channel validates by hand.
    return { ok: false, error: { code: 'bad-request', message, details: { issues: [] } } }
  }
  if (error instanceof Unsupported) return { ok: false, error: { code: 'unsupported', message, details: {} } }
  // Usage tracking off in this process, or no reader: a state, not a server fault.
  if (error instanceof UsageUnavailable) return { ok: false, error: { code: 'unavailable', message, details: {} } }
  return { ok: false, error: { code: 'internal', message, details: {} } }
}

function readProvider(payload: unknown): ProviderId {
  if (typeof payload !== 'object' || payload === null) throw new BadRequest('payload must be an object')
  const provider = (payload as Record<string, unknown>).provider
  if (typeof provider !== 'string' || !(PROVIDER_IDS as readonly string[]).includes(provider)) {
    throw new BadRequest(`payload.provider must be one of ${PROVIDER_IDS.join(', ')}`)
  }
  return provider as ProviderId
}

/** A subscription provider with usage statistics. */
function readUsageProvider(payload: unknown): TrackedProvider {
  const provider = readProvider(payload)
  if (!isTrackedProvider(provider)) throw new Unsupported(`usage statistics are not supported for ${provider}`)
  return provider
}

/** Validate the `accountUsage` payload before checking it against the account's windows. */
function readAccountUsage(payload: unknown): AccountUsagePayload {
  const provider = readUsageProvider(payload)
  const record = payload as Record<string, unknown>
  const { account, kind, scope, label, at } = record
  if (account !== undefined && (typeof account !== 'string' || account.length === 0)) throw new BadRequest('payload.account must be a non-empty string when present')
  if (kind !== undefined && (typeof kind !== 'string' || !USAGE_QUERY_KINDS.includes(kind))) {
    throw new BadRequest(`payload.kind must be one of ${USAGE_QUERY_KINDS.join(', ')} when present`)
  }
  if (scope !== undefined && (typeof scope !== 'string' || scope.length === 0)) throw new BadRequest('payload.scope must be a non-empty string when present')
  if (scope !== undefined && kind === undefined) throw new BadRequest('payload.scope needs payload.kind')
  if (label !== undefined && (typeof label !== 'string' || label.length === 0)) throw new BadRequest('payload.label must be a non-empty string when present')
  if (label !== undefined && kind === undefined) throw new BadRequest('payload.label needs payload.kind')
  if (at !== undefined && (typeof at !== 'number' || !Number.isFinite(at))) throw new BadRequest('payload.at must be a finite number when present')
  return {
    provider,
    ...account === undefined ? {} : { account: account as string },
    ...kind === undefined ? {} : { kind: kind as NonNullable<AccountUsagePayload['kind']> },
    ...scope === undefined ? {} : { scope: scope as string },
    ...label === undefined ? {} : { label: label as string },
    ...at === undefined ? {} : { at: at as number },
  }
}

/** Validate the `usageDashboard` payload's optional filters and range. */
function readUsageDashboard(payload: unknown): UsageDashboardPayload {
  if (payload === undefined || payload === null) return {}
  if (typeof payload !== 'object' || Array.isArray(payload)) throw new BadRequest('payload must be an object')
  const record = payload as Record<string, unknown>
  const { provider, account, range } = record
  let parsedProvider: TrackedProvider | 'all' | undefined
  if (provider !== undefined) {
    if (provider === 'all') parsedProvider = 'all'
    else parsedProvider = readUsageProvider({ provider })
  }
  if (account !== undefined && (typeof account !== 'string' || account.length === 0)) {
    throw new BadRequest('payload.account must be a non-empty string when present')
  }
  if (range !== undefined && (typeof range !== 'string' || !(DASHBOARD_RANGES as readonly string[]).includes(range))) {
    throw new BadRequest(`payload.range must be one of ${DASHBOARD_RANGES.join(', ')} when present`)
  }
  return {
    ...parsedProvider === undefined ? {} : { provider: parsedProvider },
    ...account === undefined ? {} : { account: account as string },
    ...range === undefined ? {} : { range: range as DashboardRange },
  }
}

/** `clearUsageHistory`: `'all'` or one tracked provider (Copilot is unsupported whatever `confirm` says), then `confirm: true` exactly. */
function readClearUsage(payload: unknown): TrackedProvider | 'all' {
  if (typeof payload !== 'object' || payload === null) throw new BadRequest('payload must be an object')
  const record = payload as Record<string, unknown>
  const provider = record.provider === 'all' ? 'all' : readUsageProvider(payload)
  if (record.confirm !== true) throw new BadRequest('payload.confirm must be true')
  return provider
}

function readOptionalString(payload: unknown, field: string): string | undefined {
  const value = (payload as Record<string, unknown>)[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new BadRequest(`payload.${field} must be a non-empty string when present`)
  }
  return value
}

function readString(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown>)[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw new BadRequest(`payload.${field} must be a non-empty string`)
  }
  return value
}

/** Validate the `setModelDefault` endpoint's payload. */
function readModelDefaultInput(payload: unknown): { provider: ProviderId; model: string; effort?: string } {
  const provider = readProvider(payload)
  const model = readString(payload, 'model')
  const record = payload as Record<string, unknown>
  let effort: string | undefined
  if (record.effort !== undefined) {
    if (typeof record.effort !== 'string' || record.effort.length === 0) {
      throw new BadRequest('payload.effort must be a non-empty string when present')
    }
    effort = record.effort
  }
  return {
    provider,
    model,
    ...(effort === undefined ? {} : { effort }),
  }
}

/** Validate the optional Claude login method. */
function readLoginMethod(payload: unknown, provider: ProviderId): LoginMethod | undefined {
  const method = (payload as Record<string, unknown>).method
  if (method === undefined) return undefined
  if (provider !== 'claude') throw new BadRequest('payload.method is only valid for claude')
  if (method !== 'oauth' && method !== 'keychain') {
    throw new BadRequest('payload.method must be "oauth" or "keychain"')
  }
  return method
}

/** Validate the `setSpeed` endpoint's tier. */
function readSpeedTier(payload: unknown): SpeedTier {
  const tier = (payload as Record<string, unknown>).tier
  if (tier !== 'standard' && tier !== 'fast') {
    throw new BadRequest('payload.tier must be "standard" or "fast"')
  }
  return tier
}

/** Validate the `image` endpoint's payload into a full attachment reference. */
function readImageRef(payload: unknown): ImageAttachmentRef {
  if (typeof payload !== 'object' || payload === null) throw new BadRequest('payload must be an object')
  const record = payload as Record<string, unknown>
  const attachmentId = record.attachmentId
  if (typeof attachmentId !== 'string' || attachmentId.length === 0) {
    throw new BadRequest('payload.attachmentId must be a non-empty string')
  }
  const mediaType = record.mediaType
  if (typeof mediaType !== 'string' || !(IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)) {
    throw new BadRequest(`payload.mediaType must be one of ${IMAGE_MEDIA_TYPES.join(', ')}`)
  }
  for (const field of ['bytes', 'width', 'height'] as const) {
    const value = record[field]
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw new BadRequest(`payload.${field} must be a positive integer`)
    }
  }
  const name = record.name
  if (name !== undefined && typeof name !== 'string') {
    throw new BadRequest('payload.name must be a string when present')
  }
  return {
    attachmentId: AttachmentId(attachmentId),
    mediaType: mediaType as ImageAttachmentRef['mediaType'],
    bytes: record.bytes as number,
    width: record.width as number,
    height: record.height as number,
    ...name === undefined ? {} : { name: name as string },
  }
}

/**
 * Validate the `video` endpoint's payload into a bare file name. Rejecting
 * anything with a path separator (the pattern allows none) pins every read
 * inside the plugin's videos directory.
 */
function readVideoName(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) throw new BadRequest('payload must be an object')
  const name = (payload as Record<string, unknown>).name
  if (typeof name !== 'string' || !VIDEO_NAME_PATTERN.test(name)) {
    throw new BadRequest('payload.name must be a bare .mp4 file name')
  }
  return name
}

/** Validate the usage/model catalog endpoints' optional force flag. */
function readForce(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false
  const force = (payload as Record<string, unknown>).force
  if (force === undefined) return false
  if (typeof force !== 'boolean') throw new BadRequest('payload.force must be a boolean when present')
  return force
}

/** Optional opt-out of the legacy forced-refresh inference health reset. */
function readResetPoolHealth(payload: unknown): boolean {
  const value = (payload as Record<string, unknown>).resetPoolHealth
  if (value === undefined) return true
  if (typeof value !== 'boolean') throw new BadRequest('payload.resetPoolHealth must be a boolean when present')
  return value
}

/** Validate the session id both speed endpoints carry. */
function readSessionId(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) throw new BadRequest('payload must be an object')
  return readString(payload, 'sessionId')
}

/** Validate a `proxySet` payload into a shape `ProxyInput` accepts. */
function readProxyInput(payload: unknown): ProxyInput {
  if (typeof payload !== 'object' || payload === null) throw new BadRequest('payload must be an object')
  const record = payload as Record<string, unknown>
  let mode: ProxyMode | undefined
  if (record.mode !== undefined) {
    if (!isProxyMode(record.mode)) throw new BadRequest('payload.mode must be "off", "manual", or "auto" when present')
    mode = record.mode
  }
  let enabled: boolean | undefined
  if (record.enabled !== undefined) {
    if (typeof record.enabled !== 'boolean') throw new BadRequest('payload.enabled must be a boolean when present')
    enabled = record.enabled
  }
  if (mode === undefined && enabled === undefined) throw new BadRequest('payload.mode or payload.enabled is required')
  if (typeof record.url !== 'string') throw new BadRequest('payload.url must be a string')
  let username: string | undefined
  if (record.username !== undefined) {
    if (typeof record.username !== 'string') throw new BadRequest('payload.username must be a string when present')
    username = record.username
  }
  let password: string | null | undefined
  if (record.password !== undefined) {
    if (record.password !== null && typeof record.password !== 'string') {
      throw new BadRequest('payload.password must be a string or null when present')
    }
    password = record.password
  }
  let bypass: string[] | undefined
  if (record.bypass !== undefined) {
    if (!Array.isArray(record.bypass) || record.bypass.some(entry => typeof entry !== 'string')) {
      throw new BadRequest('payload.bypass must be an array of strings when present')
    }
    bypass = record.bypass
  }
  return {
    ...mode === undefined ? {} : { mode },
    ...enabled === undefined ? {} : { enabled },
    url: record.url,
    ...username === undefined ? {} : { username },
    ...password === undefined ? {} : { password },
    ...bypass === undefined ? {} : { bypass },
  }
}

/** Validate a `proxyTest` payload (the destination URL and an optional draft). */
function readProxyTestPayload(payload: unknown): { url?: string; proxy?: ProxyDraft } {
  if (typeof payload !== 'object' || payload === null) return {}
  const record = payload as Record<string, unknown>
  const url = record.url
  if (url === undefined && record.proxy === undefined) return {}
  if (url !== undefined && (typeof url !== 'string' || url.length === 0)) {
    throw new BadRequest('payload.url must be a non-empty string when present')
  }
  let proxy: ProxyDraft | undefined
  if (record.proxy !== undefined) {
    if (typeof record.proxy !== 'object' || record.proxy === null) {
      throw new BadRequest('payload.proxy must be an object when present')
    }
    const draftRecord = record.proxy as Record<string, unknown>
    if (typeof draftRecord.url !== 'string' || draftRecord.url.length === 0) {
      throw new BadRequest('payload.proxy.url must be a non-empty string')
    }
    let username: string | undefined
    if (draftRecord.username !== undefined) {
      if (typeof draftRecord.username !== 'string') {
        throw new BadRequest('payload.proxy.username must be a string when present')
      }
      username = draftRecord.username
    }
    let password: string | undefined
    if (draftRecord.password !== undefined) {
      if (typeof draftRecord.password !== 'string') {
        throw new BadRequest('payload.proxy.password must be a string when present')
      }
      password = draftRecord.password
    }
    proxy = {
      url: draftRecord.url,
      ...username === undefined ? {} : { username },
      ...password === undefined ? {} : { password },
    }
  }
  return {
    ...url === undefined ? {} : { url },
    ...proxy === undefined ? {} : { proxy },
  }
}

async function dispatch(
  controller: AuthController,
  speed: SpeedController,
  proxy: ProxyConfigController | undefined,
  modelDefaults: ModelDefaultsController | undefined,
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  providerSettings?: ProviderSettingsController,
  usageHistory?: UsageHistoryController,
  poolCooldown?: PoolCooldownController,
): Promise<RpcResult<unknown>> {
  switch (endpoint) {
    case 'usageDashboard': {
      const input = readUsageDashboard(payload)
      if (usageHistory === undefined) throw new UsageUnavailable('usage history is unavailable')
      return ok(await usageHistory.usageDashboard(input))
    }
    case 'accountUsage': {
      const input = readAccountUsage(payload)
      if (usageHistory === undefined) throw new UsageUnavailable('usage history is unavailable')
      return ok(await usageHistory.accountUsage(input))
    }
    case 'clearUsageHistory': {
      const provider = readClearUsage(payload)
      if (usageHistory === undefined) throw new UsageUnavailable('usage history is unavailable')
      return ok(await usageHistory.clearUsageHistory(provider))
    }
    case 'providerSettings':
      if (!providerSettings) throw new BadRequest('provider settings are unavailable')
      return ok(await providerSettings.get(readProvider(payload), readForce(payload)))
    case 'setProviderSettings': {
      if (!providerSettings) throw new BadRequest('provider settings are unavailable')
      const provider = readProvider(payload)
      await providerSettings.set(provider, (payload as Record<string, unknown>).settings)
      return ok({ ok: true })
    }
    case 'setGoogleOAuth': {
      if (!providerSettings?.setGoogleOAuth) throw new BadRequest('Google AI Ultra OAuth settings are unavailable')
      if (readProvider(payload) !== 'google-ai-ultra') throw new BadRequest('Google AI Ultra OAuth settings require provider google-ai-ultra')
      const { clientId, clientSecret, clear } = payload as Record<string, unknown>
      if ((clear !== undefined && typeof clear !== 'boolean')
        || (clientId !== undefined && typeof clientId !== 'string')
        || (clientSecret !== undefined && typeof clientSecret !== 'string')) {
        throw new BadRequest('Invalid Google AI Ultra OAuth settings')
      }
      await providerSettings.setGoogleOAuth({
        ...(typeof clientId === 'string' ? { clientId } : {}),
        ...(typeof clientSecret === 'string' ? { clientSecret } : {}),
        ...(clear === true ? { clear } : {}),
      })
      return ok(providerSettings.googleOAuth?.() ?? {})
    }
    case 'status': {
      // One provider's failure (a corrupt store entry, a broken flow) must not
      // blind the whole page: it degrades to an error detail on that provider
      // while the others still report their real status.
      const entries = await Promise.all(PROVIDER_IDS.map(
        async provider => [provider, await controller.status(provider).catch((error: unknown) => ({
          busy: false,
          accounts: [],
          detail: error instanceof Error ? error.message : String(error),
        }) satisfies ProviderStatus)] as const,
      ))
      return ok({ providers: Object.fromEntries(entries.map(([provider, status]) => {
        const displayName = providerSettings?.displayName?.(provider)
        const visibleModels = providerSettings?.visibleModels?.(provider)
        return [provider, { ...status, ...(displayName ? { displayName } : {}),
          ...(visibleModels === undefined ? {} : { visibleModels }),
          ...(provider === 'google-ai-ultra' ? providerSettings?.googleOAuth?.() : {}) }]
      })), ...(poolCooldown === undefined ? {} : { poolCooldown: poolCooldown.get() }) })
    }
    case 'setPoolCooldown': {
      if (poolCooldown === undefined) throw new BadRequest('pool cooldown is unavailable')
      const enabled = (payload as { enabled?: unknown } | undefined)?.enabled
      if (typeof enabled !== 'boolean') throw new BadRequest('enabled must be a boolean')
      await poolCooldown.set(enabled)
      return ok({ ok: true, cooldown: enabled })
    }
    case 'login': {
      const provider = readProvider(payload)
      return ok(await controller.login(provider, readLoginMethod(payload, provider), readOptionalString(payload, 'account')))
    }
    case 'saveKey': {
      const provider = readProvider(payload)
      await controller.saveKey(provider, readString(payload, 'key'))
      return ok({ ok: true })
    }
    case 'manual': {
      const provider = readProvider(payload)
      await controller.manual(provider, readString(payload, 'input'))
      return ok({ ok: true })
    }
    case 'cancel':
      await controller.cancel(readProvider(payload))
      return ok({ ok: true })
    case 'logout': {
      const provider = readProvider(payload)
      const revoke = (payload as Record<string, unknown>).revoke
      if (revoke !== undefined && typeof revoke !== 'boolean') throw new BadRequest('payload.revoke must be a boolean')
      const warning = await controller.logout(provider, readString(payload, 'account'), provider === 'google-ai-ultra' && revoke === true)
      return ok({ ok: true, ...(warning ? { warning } : {}) })
    }
    case 'setDefault': {
      const provider = readProvider(payload)
      await controller.setDefault(provider, readString(payload, 'account'))
      return ok({ ok: true })
    }
    case 'usage': {
      const provider = readProvider(payload)
      return ok(await controller.usage(provider, readString(payload, 'account'), signal, readForce(payload), readResetPoolHealth(payload)))
    }
    case 'prepareReset':
      if (!controller.prepareReset) throw new BadRequest('Reset redemption unavailable')
      return ok(await controller.prepareReset(readString(payload, 'account'), signal))
    case 'consumeReset': {
      if (!controller.consumeReset) throw new BadRequest('Reset redemption unavailable')
      const outcome = await controller.consumeReset(readString(payload, 'account'), readString(payload, 'ticket'), signal)
      return ok({ ok: true, outcome })
    }
    case 'image':
      return ok(await controller.readImage(readImageRef(payload), signal))
    case 'video':
      return ok(await controller.readVideo(readVideoName(payload), signal))
    case 'speed':
      return ok(await speed.speed(readSessionId(payload),
        (payload as Record<string, unknown>).model === undefined ? undefined : readString(payload, 'model')))
    case 'setSpeed':
      await speed.setSpeed(readSessionId(payload), readSpeedTier(payload),
        (payload as Record<string, unknown>).model === undefined ? undefined : readString(payload, 'model'))
      return ok({ ok: true })
    case 'proxyGet':
      if (proxy === undefined) throw new BadRequest('proxy configuration is unavailable')
      return ok(await proxy.get())
    case 'proxySet':
      if (proxy === undefined) throw new BadRequest('proxy configuration is unavailable')
      return ok(await proxy.set(readProxyInput(payload)))
    case 'proxyTest':
      if (proxy === undefined) throw new BadRequest('proxy configuration is unavailable')
      return ok(await proxy.test(readProxyTestPayload(payload)))
    case 'modelDefaults': {
      if (modelDefaults === undefined) throw new BadRequest('model defaults are unavailable')
      return ok(await modelDefaults.catalog(readForce(payload)))
    }
    case 'setModelDefault':
      if (modelDefaults === undefined) throw new BadRequest('model defaults are unavailable')
      {
        const input = readModelDefaultInput(payload)
        await modelDefaults.set(input.provider, input.model, input.effort)
      }
      return ok({ ok: true })
    default:
      throw new BadRequest(`unknown /subscriptions-auth endpoint "${endpoint}"`)
  }
}

/**
 * Register the `/subscriptions-auth` RPC channel when a host connection exists.
 * @param ctx - the plugin context (headless profiles have no `connection`).
 * @param controller - the auth operations backing the endpoints.
 * @param speed - the per-session speed-tier state backing the Speed toggle.
 * @param proxy - optional proxy-config controller backing `proxyGet`/`proxySet`/`proxyTest`.
 * @param modelDefaults - optional per-model default-effort state backing `modelDefaults`/`setModelDefault`.
 * @param usageHistory - optional usage reader backing `accountUsage`/`clearUsageHistory`.
 * @param poolCooldown - optional pool-cooldown switch backing `setPoolCooldown`.
 */
export function registerAuthRpc(
  ctx: Context,
  controller: AuthController,
  speed: SpeedController,
  proxy: ProxyConfigController | undefined = undefined,
  modelDefaults: ModelDefaultsController | undefined = undefined,
  providerSettings: ProviderSettingsController | undefined = undefined,
  usageHistory: UsageHistoryController | undefined = undefined,
  poolCooldown: PoolCooldownController | undefined = undefined,
): void {
  // `connection` is not in this plugin's inject list (headless compositions
  // lack it), so its startup order is unconstrained: defer registration until
  // the service exists instead of probing once at apply time.
  //
  // Exact Fetch routes under `/api` rather than a dedicated `rpc.handle`
  // channel: since dsh 0.1.5 the connection plugin no longer injects
  // `webServer` itself, and `rpc.handle` resolves `webServer` through the
  // connection plugin's own fiber, so every dedicated channel registration
  // throws `cannot get property "webServer" without inject`. The `/api`
  // route is mounted by the connection plugin (with its own webServer scope)
  // and applies the same trust fence and browser authentication, so exact
  // routes below it work on both dsh lines.
  ctx.inject(['connection'], (ctx) => {
    const connection = ctx.get('connection') as HostConnectionHandle
    const handler: SubscriptionsRpcHandler = async (endpoint, payload, signal) => {
      try {
        return await dispatch(controller, speed, proxy, modelDefaults, endpoint, payload, signal, providerSettings, usageHistory, poolCooldown)
      } catch (error) {
        return failure(error)
      }
    }
    const register = connection.fetch.register as unknown as FetchRegisterCompat
    for (const endpoint of SUBSCRIPTIONS_AUTH_ENDPOINTS) {
      ctx.effect(
        () => register(fetchRouteFor(endpoint, handler)),
        `dsh-plugin-subscriptions: /api/${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint} route`,
      )
    }
  })
}
