/**
 * Claude Pro/Max subscription provider: OAuth against claude.ai /
 * platform.claude.com with the Claude Code client id, and streaming against
 * the Anthropic Messages API with the Claude Code identity headers.
 */

import { execFileSync } from 'node:child_process'
import { EMPTY_RESPONSE_CODE, errorChain, LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { FlowSpec } from '../auth/oauth-flow.js'
import type { ClaudeSession } from '../auth/store.js'
import type { ProviderId } from '../auth/store.js'
import type { PoolAdapter } from './pool.js'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { hostSupportsImageOffload, IMAGE_OFFLOAD_REQUIRED, requiredImageOffloadCount, resolveImages } from '../translate/resolved.js'
import type { HostPathMapper, ImageRequestLimit, TranslatableMessage } from '../translate/resolved.js'
import {
  assembleAnthropicMessages,
  isRefusedThinkingError,
  markMessageCache,
  requestBaseDigest,
  streamAnthropic,
  toAnthropicSystem,
  toAnthropicTools,
  toAnthropicToolsDeferred,
} from '../translate/anthropic.js'
import type { AnthropicMessagesAssembly, PromptCacheTtl, ThinkingBinding } from '../translate/anthropic.js'
import {
  httpLlmError,
  idleWatchdog,
  mapFetchFailure,
  mergeReasoning,
  ModelCatalogCache,
  discoverAcrossAccounts,
  discoverOrRetryAuth,
  isCatalogCooldown,
  isDiscoveryAborted,
  isMissingOrInvalidCredential,
  oauthEndpointError,
  OAuthEndpointError,
} from './common.js'
import { AccountTokenManager, DISCOVERY_TIMEOUT_MS, unionAccountCatalogs } from './accounts.js'
import type { CatalogPersistence, DiscoveredModel, FetchFn, ModelEntry, ProviderUsage, UsageWindow } from './common.js'
import { proxiedFetch } from '../http.js'
import { compareVersions } from './npm-cli-version.js'
import type { CliVersion } from './npm-cli-version.js'
import {
  DEFAULT_RATE_LIMIT_WAIT,
  DEFAULT_RETRY,
  earliestReset,
  jsonBody,
  resetFromFields,
  resetInstantFromHeader,
  subscriptionRetryPolicy,
} from './rate-limit.js'
import type { RateLimitResetReader, RateLimitWait } from './rate-limit.js'

export const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
export const CLAUDE_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize'
export const CLAUDE_TOKEN_URL = 'https://claude.ai/v1/oauth/token'
export const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages?beta=true'
export const CLAUDE_PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile'
export const CLAUDE_MODELS_URL = 'https://api.anthropic.com/v1/models?beta=true'
export const CLAUDE_SCOPE = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
export const CLAUDE_CALLBACK_PATH = '/callback'
// Fallbacks only when discovery is unavailable or the model omits its limits.
const CLAUDE_CONTEXT_WINDOW = 200_000
const CLAUDE_DEFAULT_MAX_TOKENS = 32_000
/** Refresh when the access token has less than this much life left. */
export const CLAUDE_PREEMPT_MS = 5 * 60_000

/**
 * Body fields Anthropic uses to name a reset instant, read when the unified
 * headers are absent.
 */
const CLAUDE_RESET_FIELDS = ['resets_at', 'resetsAt', 'reset_at', 'retry_after'] as const

/**
 * Reads the reset instant of the Anthropic window that rejected a request.
 *
 * `anthropic-ratelimit-unified-*` is the subscription-plan family — the one
 * Claude Code renders as "resets 3pm" — and is the only header that names the
 * window which actually rejected this request. The per-bucket
 * `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-reset`
 * headers are deliberately not read: they are rollover snapshots attached to
 * every response, so on a 429 they cannot say which bucket refused, and the
 * earliest of them is typically the bucket that still had room — a wait that
 * lands straight back in the closed window. They reach the operator through
 * `rateLimitDiagnostics` instead.
 */
export const claudeRateLimitReset: RateLimitResetReader = (response, body, now) => {
  const unified = earliestReset(
    resetInstantFromHeader(response, 'anthropic-ratelimit-unified-reset', now),
    resetInstantFromHeader(response, 'anthropic-ratelimit-unified-fallback-reset', now),
  )
  if (unified !== undefined) return unified
  return resetFromFields(jsonBody(body), CLAUDE_RESET_FIELDS, now)
}

/**
 * The subscription endpoint only serves requests presenting as Claude Code,
 * so these headers impersonate the CLI; the harness attribution user-agent
 * cannot be sent here (one user-agent slot, and the CLI's wins). The endpoint
 * also gates new models on the CLI version, so the version normally comes
 * from npm (`ClaudeCliVersionCache`); this is only the offline floor.
 */
export const CLAUDE_CLI_FALLBACK_VERSION = '2.1.283'

/**
 * Candidate invocations, in order of preference. Windows npm installs expose
 * Claude Code as a `.cmd` shim, which must run through a shell.
 */
const CLAUDE_VERSION_PROBES: readonly (readonly [string, readonly string[], { shell?: boolean }])[] =
  process.platform === 'win32'
    ? [
        ['claude --version', [], { shell: true }],
        ['claude.cmd --version', [], { shell: true }],
      ]
    : [['claude', ['--version'], {}]]

export function detectClaudeVersion(): string {
  for (const [command, args, options] of CLAUDE_VERSION_PROBES) {
    try {
      const raw = execFileSync(command, [...args], {
        timeout: 10_000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        ...options,
      })
      const match = raw.match(/(\d+\.\d+\.\d+)/)
      if (match) return match[1]
    } catch {
      // Expected when Claude Code is absent; silently fall back to the floor.
    }
  }
  return CLAUDE_CLI_FALLBACK_VERSION
}

/**
 * The lowest version to present: the local CLI or the bundled fallback,
 * whichever is newer. An outdated local install must not pin requests to a
 * version the endpoint already rejects for new models.
 * @param detect - local CLI probe (injectable for tests).
 */
export function claudeCliVersionFloor(detect: () => string = detectClaudeVersion): CliVersion {
  const local = detect()
  return compareVersions(local, CLAUDE_CLI_FALLBACK_VERSION) > 0
    ? { version: local, source: 'local' }
    : { version: CLAUDE_CLI_FALLBACK_VERSION, source: 'fallback' }
}

/** The User-Agent Claude Code sends at `version`. */
export function claudeCliUserAgent(version: string): string {
  return `claude-cli/${version} (external, cli)`
}

// Lazy + memoized: the floor shells out to `claude --version`, so this must
// not run at module-evaluation time (it would fire for every consumer of this
// module regardless of whether Claude is a configured provider). Used when no
// npm-backed resolver is wired in.
let localCliVersion: string | undefined
async function localClaudeCliVersion(): Promise<string> {
  localCliVersion ??= claudeCliVersionFloor().version
  return localCliVersion
}
export const CLAUDE_BETA_FALLBACK = [
  'claude-code-20250219',
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'effort-2025-11-24',
  'compact-2026-01-12',
  'files-api-2025-04-14',
].join(',')

const CLAUDE_BETA_FLAGS = CLAUDE_BETA_FALLBACK

/**
 * Beta that some models need before the API accepts `speed`. Claude Code sends
 * it with every fast request, and it is harmless on models that do not need it.
 * https://platform.claude.com/docs/en/build-with-claude/fast-mode
 */
export const CLAUDE_FAST_MODE_BETA = 'fast-mode-2026-02-01'

/**
 * Models that accept `speed: "fast"` on the Anthropic API. `/v1/models` does
 * not advertise the capability, so the list follows the fast mode docs.
 * https://platform.claude.com/docs/en/build-with-claude/fast-mode#feature-availability
 */
export const CLAUDE_FAST_MODELS: readonly string[] = [
  'claude-opus-5-5',
  'claude-fable-5-2',
  'claude-mythos-5-2',
  'claude-opus-5',
]

/** Whether a concrete Claude model accepts fast mode (bare alias or `-YYYYMMDD` snapshot). */
export function claudeSupportsFastMode(model: string): boolean {
  return CLAUDE_FAST_MODELS.includes(model.replace(/-\d{8}$/, ''))
}

/**
 * Whether a failed fast request should be sent again at standard speed. The
 * API answers fast rate limits and capacity limits with 429 or 529, and
 * refuses fast mode itself (no usage credits, disabled by the organization,
 * unsupported model) with a 4xx error that names it. A standard retry is what
 * Claude Code does in both cases.
 */
export function isFastModeRefusal(error: LlmError): boolean {
  const status = error.failure.status
  if (status === 429 || status === 529) return true
  return (status === 400 || status === 402 || status === 403)
    && /fast[ _-]?mode|\bspeed\b|usage credits|extra usage|credits_required/i.test(error.message)
}

/** Temporary cooldowns after a fast-mode refusal so subsequent turns skip doomed fast requests. */
const CLAUDE_FAST_RATE_LIMIT_COOLDOWN_MS = 60_000
const CLAUDE_FAST_ENTITLEMENT_COOLDOWN_MS = 5 * 60_000
const CLAUDE_FAST_COOLDOWN_MIN_MS = 15_000
const CLAUDE_FAST_COOLDOWN_MAX_MS = 5 * 60_000

/** Static claude flow facts for the OAuth flow engine. */
export const claudeFlow: FlowSpec = {
  callbackPath: CLAUDE_CALLBACK_PATH,
  // The redirect URI embeds the port, so it must be an ephemeral one.
  listen: { host: 'localhost', ports: [0] },
  buildAuthorizeUrl({ redirectUri, state, pkce }) {
    const params = new URLSearchParams({
      code: 'true',
      client_id: CLAUDE_CLIENT_ID,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: CLAUDE_SCOPE,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state,
    })
    return `${CLAUDE_AUTHORIZE_URL}?${params.toString()}`
  },
}

/** Token endpoint response shape (subset). */
interface ClaudeTokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  scope?: string
}

/** Best-effort account profile; login must not fail when this does. */
async function fetchClaudeProfile(accessToken: string): Promise<Pick<ClaudeSession, 'emailAddress' | 'subscriptionType'>> {
  try {
    const response = await proxiedFetch(CLAUDE_PROFILE_URL, {
      headers: { authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) return {}
    const profile = await response.json() as Record<string, unknown>
    const account = typeof profile.account === 'object' && profile.account !== null
      ? profile.account as Record<string, unknown>
      : {}
    const email = profile.emailAddress ?? profile.email ?? account.email_address ?? account.email
    const subscription = profile.subscriptionType ?? profile.subscription_type ?? account.subscription_type
    return {
      ...typeof email === 'string' && email.length > 0 ? { emailAddress: email } : {},
      ...typeof subscription === 'string' && subscription.length > 0 ? { subscriptionType: subscription } : {},
    }
  } catch {
    // Profile lookup is decorative; only the token exchange owns login success.
    return {}
  }
}

/** Build a session from a token response. */
async function claudeSession(
  tokens: ClaudeTokenResponse,
  fallbackRefreshToken: string | undefined,
  withProfile: boolean,
): Promise<ClaudeSession> {
  if (typeof tokens.access_token !== 'string' || tokens.access_token.length === 0) {
    throw new Error('claude token endpoint returned no access token')
  }
  const refreshToken = tokens.refresh_token ?? fallbackRefreshToken
  if (refreshToken === undefined) throw new Error('claude token endpoint returned no refresh token')
  if (typeof tokens.expires_in !== 'number' || tokens.expires_in <= 0) {
    throw new Error('claude token endpoint returned no usable expiry')
  }
  const profile = withProfile ? await fetchClaudeProfile(tokens.access_token) : {}
  return {
    accessToken: tokens.access_token,
    refreshToken,
    expiresAt: Date.now() + tokens.expires_in * 1000,
    scopes: tokens.scope ?? CLAUDE_SCOPE,
    ...profile,
  }
}

/**
 * Exchange an authorization code for a claude session (JSON grant).
 * @param code - the authorization code from the callback.
 * @param verifier - the PKCE verifier minted for the attempt.
 * @param redirectUri - the attempt's redirect URI.
 * @param state - the attempt's state (echoed to the token endpoint).
 * @returns the session to store.
 */
export async function exchangeClaudeCode(
  code: string,
  verifier: string,
  redirectUri: string,
  state: string,
): Promise<ClaudeSession> {
  const response = await proxiedFetch(CLAUDE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: CLAUDE_CLIENT_ID,
      code_verifier: verifier,
      state,
    }),
  })
  if (!response.ok) throw await oauthEndpointError(response, 'claude')
  return claudeSession(await response.json() as ClaudeTokenResponse, undefined, true)
}

/**
 * Refresh a claude session (JSON grant echoing the issued scope).
 * @param session - the stored session.
 * @returns the fresh session to store.
 */
export async function refreshClaude(session: ClaudeSession): Promise<ClaudeSession> {
  const response = await proxiedFetch(CLAUDE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: session.refreshToken,
      client_id: CLAUDE_CLIENT_ID,
      scope: session.scopes,
    }),
  })
  if (!response.ok) throw await oauthEndpointError(response, 'claude')
  const next = await claudeSession(await response.json() as ClaudeTokenResponse, session.refreshToken, false)
  return {
    ...next,
    ...session.emailAddress === undefined ? {} : { emailAddress: session.emailAddress },
    ...session.subscriptionType === undefined ? {} : { subscriptionType: session.subscriptionType },
  }
}

/**
 * Whether a claude refresh failure means the login is permanently gone.
 * @param error - the thrown refresh error.
 * @returns true when re-login is the only fix.
 */
export function isClaudePermanentRefreshError(error: unknown): boolean {
  return error instanceof OAuthEndpointError
    && (error.oauthCode === 'invalid_grant' || error.oauthCode === 'invalid_token')
}

export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

/** RFC3339 `resets_at` value → epoch ms, or undefined when absent/unparsable. */
function claudeResetsAt(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Map one legacy `{utilization, resets_at}` bucket; undefined when null or unusable. */
function claudeLegacyWindow(value: unknown, kind: 'session' | 'weekly', scope?: string): UsageWindow | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const bucket = value as { utilization?: number; resets_at?: string }
  if (typeof bucket.utilization !== 'number' || !Number.isFinite(bucket.utilization)) return undefined
  const resetsAt = claudeResetsAt(bucket.resets_at)
  return {
    kind,
    ...scope === undefined ? {} : { scope },
    usedPercent: bucket.utilization,
    durationMs: kind === 'session' ? 5 * 3600_000 : 7 * 24 * 3600_000,
    ...resetsAt === undefined ? {} : { resetsAt },
  }
}

/** One entry of the modern `limits` array (subset). */
interface ClaudeLimitEntry {
  kind?: string
  percent?: number
  resets_at?: string
  scope?: { model?: { display_name?: string } }
}

/** Map the modern `limits` array; empty when absent or carrying nothing usable. */
function claudeLimitsWindows(value: unknown): UsageWindow[] {
  if (!Array.isArray(value)) return []
  const windows: UsageWindow[] = []
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue
    const entry = raw as ClaudeLimitEntry
    if (typeof entry.percent !== 'number' || !Number.isFinite(entry.percent)) continue
    const kind: UsageWindow['kind'] = entry.kind === 'session'
      ? 'session'
      : entry.kind === 'weekly_all' || entry.kind === 'weekly_scoped' ? 'weekly' : 'other'
    const scope = entry.scope?.model?.display_name
    const resetsAt = claudeResetsAt(entry.resets_at)
    windows.push({
      kind,
      ...typeof scope === 'string' && scope.length > 0 ? { scope } : {},
      usedPercent: entry.percent,
      ...kind === 'weekly' ? { durationMs: 7 * 24 * 3600_000 } : {},
      ...resetsAt === undefined ? {} : { resetsAt },
    })
  }
  return windows
}

/**
 * Fetch the claude subscription usage from the OAuth usage endpoint (the
 * source of Claude Code's `/usage` screen). Newer responses carry a
 * structured `limits` array; older ones the flat `five_hour`/`seven_day*`
 * buckets — both shapes are read, the array winning when it has entries.
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation from the RPC transport.
 * @param cliVersion - resolves the Claude Code version to present; defaults to the local floor.
 * @returns the mapped usage snapshot.
 */
export async function fetchClaudeUsage(
  session: ClaudeSession,
  fetchFn: FetchFn = proxiedFetch,
  signal?: AbortSignal,
  cliVersion: () => Promise<string> = localClaudeCliVersion,
): Promise<ProviderUsage> {
  const userAgent = claudeCliUserAgent(await cliVersion())
  const response = await fetchFn(CLAUDE_USAGE_URL, {
    headers: {
      'authorization': `Bearer ${session.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      // Unrecognized clients are aggressively rate-limited on this endpoint,
      // so it presents as the CLI like every other subscription request.
      'user-agent': userAgent,
      'accept': 'application/json',
    },
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) throw await oauthEndpointError(response, 'claude usage')
  const payload = await response.json() as Record<string, unknown>
  const modern = claudeLimitsWindows(payload.limits)
  if (modern.length > 0) return { supported: true, windows: modern }
  const windows: UsageWindow[] = []
  const legacy = [
    claudeLegacyWindow(payload.five_hour, 'session'),
    claudeLegacyWindow(payload.seven_day, 'weekly'),
    claudeLegacyWindow(payload.seven_day_opus, 'weekly', 'Opus'),
    claudeLegacyWindow(payload.seven_day_sonnet, 'weekly', 'Sonnet'),
  ]
  for (const window of legacy) {
    if (window !== undefined) windows.push(window)
  }
  return { supported: true, windows }
}

interface ClaudeModelCapabilities {
  thinking?: {
    types?: {
      enabled?: { supported?: boolean }
      adaptive?: { supported?: boolean }
    }
  }
  effort?: {
    supported?: boolean
    low?: { supported?: boolean }
    medium?: { supported?: boolean }
    high?: { supported?: boolean }
    xhigh?: { supported?: boolean }
    max?: { supported?: boolean }
  }
}

function claudeThinkingType(capabilities: ClaudeModelCapabilities | undefined): 'enabled' | 'adaptive' | undefined {
  const types = capabilities?.thinking?.types
  if (types?.enabled?.supported === true) return 'enabled'
  if (types?.adaptive?.supported === true) return 'adaptive'
  return undefined
}

/** Effort levels in display order; a model exposes only the ones it advertises as supported. */
const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function claudeReasoning(capabilities: ClaudeModelCapabilities | undefined): DiscoveredModel['reasoning'] {
  const effort = capabilities?.effort
  if (effort?.supported !== true) return undefined
  const efforts = CLAUDE_EFFORT_LEVELS
    .filter(level => effort[level]?.supported === true)
    .map(level => ({ id: ReasoningEffortId(level), name: level[0].toUpperCase() + level.slice(1) }))
  return efforts.length > 0 ? { efforts } : undefined
}

/** One entry of the `/v1/models` response; only the fields the plugin reads. */
interface ClaudeWireModel {
  id?: string
  display_name?: string
  capabilities?: ClaudeModelCapabilities
  /** Advertised input context size in tokens. */
  max_input_tokens?: number
  /** Advertised per-request output ceiling in tokens. */
  max_tokens?: number
}

/** A token limit the endpoint disclosed, or undefined when absent or malformed. */
function positiveTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * Fetch the live model catalog from the subscription endpoint. `signal`
 * cancels the request; `cliVersion` resolves the Claude Code version to
 * present (defaults to the local floor).
 */
export async function fetchClaudeModels(
  session: ClaudeSession,
  fetchFn: FetchFn = proxiedFetch,
  signal?: AbortSignal,
  cliVersion: () => Promise<string> = localClaudeCliVersion,
): Promise<DiscoveredModel[]> {
  const userAgent = claudeCliUserAgent(await cliVersion())
  const response = await fetchFn(CLAUDE_MODELS_URL, {
    headers: {
      'authorization': `Bearer ${session.accessToken}`,
      'anthropic-version': '2023-06-01',
      'user-agent': userAgent,
      'anthropic-dangerous-direct-browser-access': 'true',
      'accept': 'application/json',
    },
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) throw await httpLlmError(response, 'claude models API')
  const payload = await response.json() as { data?: ClaudeWireModel[] }
  if (!Array.isArray(payload.data)) {
    throw new Error('claude models API returned an invalid catalog')
  }
  const models: DiscoveredModel[] = payload.data
    .filter((m): m is ClaudeWireModel & { id: string } => typeof m.id === 'string')
    .map((m) => {
      const thinkingType = claudeThinkingType(m.capabilities)
      const reasoning = claudeReasoning(m.capabilities)
      // The endpoint advertises each model's limits; carrying them through keeps
      // the route current for models newer than the bundled catalog (#101).
      const contextWindow = positiveTokenCount(m.max_input_tokens)
      const maxOutputTokens = positiveTokenCount(m.max_tokens)
      return {
        id: m.id,
        name: m.display_name ?? m.id,
        ...contextWindow === undefined ? {} : { contextWindow },
        ...maxOutputTokens === undefined ? {} : { maxOutputTokens },
        ...thinkingType === undefined ? {} : { thinkingType },
        ...reasoning === undefined ? {} : { reasoning },
      }
    })
  if (models.length === 0) {
    throw new Error('claude models API returned an empty catalog')
  }
  return models
}

/**
 * The output cap for one model: configuration may lower the default, but never
 * exceeds a server-advertised ceiling; the built-in constant is the last resort.
 */
function claudeMaxTokens(configured: ModelEntry | undefined, disc: DiscoveredModel | undefined): number {
  const outputLimit = disc?.maxOutputTokens
  const preferred = configured?.maxTokens ?? outputLimit ?? CLAUDE_DEFAULT_MAX_TOKENS
  return outputLimit === undefined ? preferred : Math.min(preferred, outputLimit)
}

/** Constructor dependencies for {@link ClaudeAdapter}. */
export interface ClaudeAdapterOptions {
  models: readonly ModelEntry[]
  streamIdleTimeoutMs: number
  tokens: AccountTokenManager<ClaudeSession>
  /** Late-bound pool facade (wired after adapter construction); pools list under their first member's provider. */
  pool?: () => PoolAdapter | undefined
  /** Whether to fetch the live catalog when logged in (false when config `models` overrides). */
  discovery: boolean
  fetchFn?: FetchFn
  onWarn?: (message: string) => void
  /** How long this route may hold a turn open waiting for a rate-limit window; defaults to waiting on, six-hour ceiling. */
  rateLimit?: RateLimitWait
  /** Resolve the attachment service per request; absent means image requests fail loudly. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** Resolve the filesystem's host-path mapping per request, so offloaded images keep a readable path. */
  resolveHostPathMapper?: () => HostPathMapper | undefined
  /** Durable catalog store seeding capability metadata across restarts. */
  catalogStore?: CatalogPersistence
  onCatalogChanged?: () => void
  accountCatalogStore?: (account: string) => CatalogPersistence
  /**
   * Per-model default reasoning effort override (the Settings page's picker).
   * Returns the user-configured default for one model, or undefined to follow
   * the provider's own default.
   */
  defaultEffortOf?: (model: string) => string | undefined
  /** Resolves the Claude Code version to present (npm-backed); absent means the local floor. */
  resolveCliVersion?: () => Promise<string>
  /** Lifetime of the request's cache breakpoints; absent means Anthropic's five-minute default. */
  promptCacheTtl?: PromptCacheTtl
  /**
   * The user's Settings-page choice, read per request so a save applies to
   * the next turn without a restart; undefined falls back to `promptCacheTtl`.
   */
  promptCacheTtlOverride?: () => PromptCacheTtl | undefined
  /**
   * Tool-name patterns sent with `defer_loading: true`, with the server-side
   * tool search tool added. Empty or absent keeps the request body exactly as
   * it was before this option existed. A function so a caller may supply a live
   * value; `apply` passes the configured list, which changes with a config reload.
   */
  deferToolPatterns?: () => readonly string[]
  /**
   * Whether this request runs in fast mode (`speed: "fast"`), read per request
   * so a composer change applies to the next turn. Only models in
   * {@link CLAUDE_FAST_MODELS} are ever sent fast, and requests with a
   * `purpose` never are; absent means standard speed.
   */
  speedFor?: (sessionId: string | undefined, model: string) => Promise<boolean> | boolean
}

/**
 * Anthropic rejects any image edge over 2000px once a request carries many
 * images, and every later turn resends the history, so one oversized
 * screenshot would fail the session for good (#110). Images are sent within
 * this cap; 3.75MB encoded stays under the 5MB base64 per-image limit.
 * Images over 1MB are re-encoded at their own size too: a lossless 2–4MB
 * screenshot would otherwise let only five or six images fit the request
 * image budget below before older ones are offloaded.
 */
export const CLAUDE_IMAGE_LIMIT: ImageRequestLimit = { maxEdge: 2000, maxBytes: 3_750_000, softBytes: 1_000_000 }

/**
 * Inline image data a Claude request may carry, in base64 bytes. Every turn
 * resends the history, so screenshots accumulate until the request passes the
 * API's 32MB body limit and every later turn and compaction fails with HTTP
 * 413 `request_too_large`. Past this budget the host offloads the oldest
 * images to text and retries; the remaining 12MB holds prompts, tools, and text.
 */
export const CLAUDE_REQUEST_IMAGE_BUDGET = 20 * 1024 * 1024

/** The Claude 4.5 family accepts image input. */
const CLAUDE_MODALITIES: readonly ('text' | 'image')[] = ['text', 'image']

/**
 * Beta that lets a request choose what happens to a replayed thinking block
 * whose prefix no longer matches, and makes the API report every dropped
 * block in `input_transformations`. Claude Code sends it.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#preserved-thinking-controls
 */
export const CLAUDE_THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'

/**
 * Whether a model id names the given Claude version or a later one. Ids spell
 * the version as `-<major>-<minor>` (`claude-opus-5-5`, `claude-fable-5-1`); a
 * bare major (`claude-opus-5`) or a date suffix is x.0. False for an id that
 * does not spell it this way.
 */
function isClaudeVersionFrom(model: string, fromMajor: number, fromMinor: number): boolean {
  const match = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model)
  if (match === null) return false
  const major = Number(match[1])
  const minor = match[2] === undefined ? 0 : Number(match[2])
  return major > fromMajor || (major === fromMajor && minor >= fromMinor)
}

/** Whether a model checks a replayed thinking block's prefix: Claude 5.1 and later. */
export function checksThinkingPrefix(model: string): boolean {
  return isClaudeVersionFrom(model, 5, 1)
}

/**
 * Whether a model is known to refuse a conversation that ends with an
 * assistant message (a prefill): Claude 4.6 and later.
 * https://platform.claude.com/docs/en/api/errors#prefill-not-supported
 */
function refusesPrefill(model: string): boolean {
  return isClaudeVersionFrom(model, 4, 6)
}

/**
 * Refuse a request the Messages API cannot answer as the conversation meant it.
 *
 * A turn with nothing the API accepts is left out of the request. Where that
 * removes the user's side at either end, the rest is another conversation: it
 * starts with the assistant, or asks the model to continue its own last
 * answer. No content is invented to fill the gap. A history that itself starts
 * with an assistant message is sent as it is, and so is one that itself ends
 * with one unless the model or the API's whitespace rule is documented to
 * refuse it.
 * @param model - the concrete model.
 * @param history - the conversation as stored.
 * @param assembled - the request messages assembled from it.
 * @throws LlmError `INVALID_REQUEST`, which is not retried.
 */
function assertSendable(model: string, history: readonly TranslatableMessage[], { messages, sent }: AnthropicMessagesAssembly): void {
  const refuse = (reason: string): never => { throw new LlmError(`claude request not sent: ${reason}`, 'INVALID_REQUEST') }
  const last = messages.at(-1)
  if (last === undefined) return refuse('no message has any content')
  // An assistant message counts as a turn only if some of it is sent. One left
  // out whole (blank text, thinking that is not replayed, an unresolved image)
  // must not pass for the message that starts or ends the request. A user-side
  // turn always counts: leaving it out is what this check looks for.
  const turns = history.filter((message, index) => message.role !== 'assistant' || sent.has(index))
  if (messages[0].role === 'assistant' && turns.find(message => message.role !== 'system')?.role !== 'assistant') {
    refuse('the first turn has no content, so the conversation would start with an assistant message')
  }
  if (last.role !== 'assistant') return
  if (turns.at(-1)?.role !== 'assistant') {
    refuse('the last turn has no content, so the conversation would end with an assistant message')
  }
  if (refusesPrefill(model)) refuse(`${model} does not accept a conversation that ends with an assistant message`)
  // https://platform.claude.com/docs/en/build-with-claude/working-with-messages#putting-words-in-claudes-mouth
  const text = last.content.at(-1)?.text
  if (typeof text === 'string' && /\s$/.test(text)) refuse('the assistant message that ends the conversation ends with whitespace')
}

/**
 * The request's `thinking` parameter with `block_binding` set to drop, not
 * reject, a replayed block that no longer matches its prefix.
 *
 * The plugin only replays blocks whose recorded prefix still matches, so this
 * is a backstop for a mismatch it cannot see. Accounts created on or after
 * 2026-08-31 otherwise get an HTTP 400 for it. It is sent only to models that
 * run the check ({@link checksThinkingPrefix}), only alongside
 * {@link CLAUDE_THINKING_BINDING_BETA} (without which the API rejects the
 * field), and only on adaptive thinking, which Sonnet and Haiku 5.5 require
 * for it.
 * @param model - the concrete model.
 * @param thinking - the thinking parameter the model takes, if any.
 * @returns the parameter to send.
 */
export function withThinkingBinding(model: string, thinking: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (thinking?.type !== 'adaptive' || !checksThinkingPrefix(model)) return thinking
  return { ...thinking, block_binding: { prefix_mismatch_behavior: 'drop_block' } }
}

/**
 * Assemble the Anthropic request body.
 *
 * Extracted from the adapter so the wire shape — cache breakpoints above all —
 * is testable without a network round trip. The message array is marked before
 * it is placed so the breakpoints land on the blocks the body ships: one on the
 * last `system` block (covering `tools` + `system`, which render ahead of it)
 * and up to three across the history, Anthropic's four-slot maximum.
 * @param options - the generate request.
 * @param messages - conversation messages with images already resolved.
 * @param maxTokens - the resolved output cap.
 * @param thinking - the thinking parameter, when the model takes one.
 * @param effort - the reasoning effort, when the model advertises efforts.
 * @param cacheTtl - lifetime of every cache breakpoint; defaults to five minutes.
 * @param deferToolPatterns - tool-name patterns to send deferred (see {@link toAnthropicToolsDeferred}); empty keeps the body unchanged.
 * Requests that carry a `purpose` (compaction, session titles) always use five
 * minutes to preserve their existing auxiliary-request behavior. A five-minute
 * mark can still read an entry a one-hour mark wrote.
 * @returns the JSON body to POST.
 */
export function claudeRequestBody(
  options: GenerateOptions<string>,
  messages: readonly TranslatableMessage[],
  maxTokens: number,
  thinking?: Record<string, unknown>,
  effort?: string,
  cacheTtl?: PromptCacheTtl,
  deferToolPatterns: readonly string[] = [],
): Record<string, unknown> {
  return claudeRequest(options, messages, maxTokens, thinking, effort, cacheTtl, true, deferToolPatterns).body
}

/**
 * {@link claudeRequestBody} plus the binding the response to it must record.
 * @param replayThinking - false sends no replayed thinking (the fallback after
 * the API refused a replayed block).
 * @param deferToolPatterns - tool-name patterns to send deferred (see {@link toAnthropicToolsDeferred}); empty keeps the body unchanged.
 */
export function claudeRequest(
  options: GenerateOptions<string>,
  messages: readonly TranslatableMessage[],
  maxTokens: number,
  thinking?: Record<string, unknown>,
  effort?: string,
  cacheTtl?: PromptCacheTtl,
  replayThinking = true,
  deferToolPatterns: readonly string[] = [],
): { body: Record<string, unknown>; binding: ThinkingBinding; replayedThinking: number } {
  const ttl = options.purpose === undefined ? cacheTtl : undefined
  const system = toAnthropicSystem(options.system, messages, ttl)
  const tools = options.tools !== undefined && options.tools.length > 0
    ? (deferToolPatterns.length === 0 && !options.tools.some(tool => tool.deferLoading === true)
      ? toAnthropicTools(options.tools)
      : toAnthropicToolsDeferred(options.tools, { deferPatterns: deferToolPatterns }))
    : undefined
  // Signed thinking goes back only to the route and model that produced it,
  // and only while its prefix is unchanged; the account pool has already
  // narrowed replay to the same account.
  const assembled = assembleAnthropicMessages(messages, {
    provider: options.provider,
    model: options.model,
    base: requestBaseDigest(system, tools),
    ...replayThinking ? {} : { disabled: true },
  })
  assertSendable(options.model, messages, assembled)
  markMessageCache(assembled.messages, ttl)
  const bound = withThinkingBinding(options.model, thinking)
  return {
    body: {
      model: options.model,
      max_tokens: maxTokens,
      system,
      messages: assembled.messages,
      ...tools === undefined ? {} : { tools },
      ...bound === undefined ? {} : { thinking: bound },
      ...effort === undefined ? {} : { output_config: { effort } },
      stream: true,
      ...options.sessionId !== undefined ? { metadata: { user_id: String(options.sessionId) } } : {},
    },
    binding: assembled.binding,
    replayedThinking: assembled.replayedThinking,
  }
}

/** Claude wire adapter: one instance serves the `claude` provider route. */
export class ClaudeAdapter extends LlmAdapter {
  private readonly catalog: ModelCatalogCache
  /** In-memory catalogs for non-default accounts (the persisted cache is the default's). */
  private readonly accountCatalogs = new Map<string, ModelCatalogCache>()
  private accountCatalogsInvalidated = false
  private readonly invalidatedAccounts = new Set<string>()
  /** Account whose snapshot currently lives in {@link catalog}; cleared on default change. */
  private catalogOwner: string | undefined
  /** Per-(account, model) fast-mode refusal cooldowns (`${account}\0${model}` -> epoch ms). */
  private readonly fastCooldowns = new Map<string, number>()

  constructor(private readonly options: ClaudeAdapterOptions) {
    super()
    this.catalog = new ModelCatalogCache(options.catalogStore, undefined, options.onCatalogChanged)
  }

  private async fetchCatalog(account?: string, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    return fetchClaudeModels(
      await this.options.tokens.session(account),
      this.options.fetchFn,
      signal,
      this.options.resolveCliVersion,
    )
  }

  /** Drop cached catalogs after login/logout so the next list does not reuse a stale plan. */
  clearAccountCatalog(account?: string, soft = false): void {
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
    if (account === undefined) { this.accountCatalogsInvalidated = true; this.invalidatedAccounts.clear() }
    else this.invalidatedAccounts.add(account)
    if (account === undefined) {
      for (const cache of this.accountCatalogs.values()) cache.invalidate()
      this.accountCatalogs.clear()
    } else {
      this.accountCatalogs.get(account)?.invalidate()
      this.accountCatalogs.delete(account)
    }
    if (account === undefined || this.catalogOwner === account || this.catalogOwner === undefined) {
      this.catalogOwner = undefined
      this.catalog.invalidate()
    }
    this.clearFastCooldown(account)
  }

  /** Clear temporary fast-mode refusal cooldowns (on auth change or explicit re-enable). */
  clearFastCooldown(account?: string, model?: string): void {
    if (account === undefined && model === undefined) {
      this.fastCooldowns.clear()
      return
    }
    for (const key of this.fastCooldowns.keys()) {
      const separator = key.indexOf('\0')
      const keyAccount = key.slice(0, separator)
      const keyModel = key.slice(separator + 1)
      if ((account === undefined || keyAccount === account)
        && (model === undefined || keyModel === model)) {
        this.fastCooldowns.delete(key)
      }
    }
  }

  private fastCoolingDown(accountKey: string, model: string): boolean {
    const key = `${accountKey}\0${model}`
    const until = this.fastCooldowns.get(key)
    if (until === undefined) return false
    if (Date.now() < until) return true
    this.fastCooldowns.delete(key)
    return false
  }

  private noteFastRefusal(accountKey: string, model: string, error: LlmError): void {
    const status = error.failure.status
    const retryAfter = error.failure.providerRetryAfterMs
    const durationMs = status === 429 || status === 529
      ? (retryAfter !== undefined
        ? Math.min(Math.max(retryAfter, CLAUDE_FAST_COOLDOWN_MIN_MS), CLAUDE_FAST_COOLDOWN_MAX_MS)
        : CLAUDE_FAST_RATE_LIMIT_COOLDOWN_MS)
      : CLAUDE_FAST_ENTITLEMENT_COOLDOWN_MS
    this.fastCooldowns.set(`${accountKey}\0${model}`, Date.now() + durationMs)
  }

  /** Default and secondary accounts each seed their own persisted catalog. */
  private async catalogFor(account?: string): Promise<ModelCatalogCache> {
    const defaultKey = await this.options.tokens.defaultAccount()
    const key = account ?? defaultKey
    if (key === undefined || key === defaultKey) {
      if (this.catalogOwner !== undefined && this.catalogOwner !== defaultKey) {
        this.catalog.invalidate()
      }
      this.catalogOwner = defaultKey
      return this.catalog
    }
    let cache = this.accountCatalogs.get(key)
    if (cache === undefined) {
      cache = new ModelCatalogCache(this.options.accountCatalogStore?.(key), undefined, this.options.onCatalogChanged)
      const invalidated = this.invalidatedAccounts.delete(key)
      if (this.accountCatalogsInvalidated || invalidated) cache.invalidate()
      this.accountCatalogs.set(key, cache)
    }
    return cache
  }

  private async discovered(model: string): Promise<DiscoveredModel | undefined> {
    if (!this.options.discovery) return undefined
    const accounts = (await this.options.tokens.list()).map(entry => entry.key)
    return discoverAcrossAccounts(accounts, async account => {
      const catalog = await this.catalogFor(account)
      const models = await catalog.resolve(() => this.fetchCatalog(account))
      return models?.find(entry => entry.id === model)
    })
  }

  private staticModels(provider: string): LlmModelInfo[] {
    return this.options.models.map(model => ({
      provider,
      id: model.id,
      name: model.name ?? model.id,
      inputModalities: model.inputModalities ?? CLAUDE_MODALITIES,
    }))
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Claude (Subscription)' }
  }

  override providerRetryPolicy(provider: string) {
    return subscriptionRetryPolicy(
      DEFAULT_RETRY,
      this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
      `claude: provider "${provider}" retryPolicy`,
    )
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const own = await this.listOwnModels(provider, undefined, undefined, true)
    const pool = this.options.pool?.()
    if (pool === undefined) return own
    const extra = await pool.modelsForProvider(provider as ProviderId)
    const seen = new Set(own.map(model => model.id))
    // Account pools reuse the catalog row; only configured tiers are extra.
    return [...own, ...extra.filter(model => !seen.has(model.id))]
  }

  /** The provider's own catalog: union of every account, or one account when named. */
  async listOwnModels(provider: string, account?: string, signal?: AbortSignal, preferCached = false): Promise<readonly LlmModelInfo[]> {
    if (account === undefined) {
      const accounts = (await this.options.tokens.list()).map(entry => entry.key)
      if (accounts.length === 0) return []
      return unionAccountCatalogs(
        accounts,
        (key, accountSignal) => this.listOwnModels(provider, key, accountSignal, preferCached),
        { timeoutMs: DISCOVERY_TIMEOUT_MS, ...signal === undefined ? {} : { signal } },
      )
    }
    if (!await this.options.tokens.hasSession(account)) {
      return []
    }
    if (!this.options.discovery) return this.staticModels(provider)
    const catalog = await this.catalogFor(account)
    try {
      const models = await catalog.get(() => discoverOrRetryAuth(
        force => this.options.tokens.session(account, force),
        catalog,
        () => this.fetchCatalog(account, signal),
      ), preferCached)
      return models.map(model => ({
        provider,
        id: model.id,
        name: model.name,
        inputModalities: CLAUDE_MODALITIES,
      }))
    } catch (error: unknown) {
      if (isDiscoveryAborted(error, signal)) throw error
      if (isCatalogCooldown(error)) return this.staticModels(provider)
      if (isMissingOrInvalidCredential(error)) return []
      this.options.onWarn?.(
        `claude model discovery failed; using the built-in catalog (${errorChain(error)})`,
      )
      return this.staticModels(provider)
    }
  }

  /**
   * Catalog ids that accept fast mode (the Speed toggle's visibility list):
   * the union of every account, or one account when named. Logged out means
   * none, so the toggle hides after logout. Uses silent cache resolution so
   * the composer's 3s Speed poll never spams discovery warnings when offline.
   */
  async fastCapableModels(account?: string): Promise<string[]> {
    const accounts = account === undefined
      ? (await this.options.tokens.list()).map(entry => entry.key)
      : (await this.options.tokens.hasSession(account) ? [account] : [])
    if (accounts.length === 0) return []
    if (!this.options.discovery) {
      return [...new Set(this.options.models.map(model => model.id).filter(claudeSupportsFastMode))]
    }
    const perAccount = await Promise.all(accounts.map(async key => {
      try {
        const catalog = await this.catalogFor(key)
        return await catalog.resolve(() => discoverOrRetryAuth(
          force => this.options.tokens.session(key, force),
          catalog,
          () => this.fetchCatalog(key),
        )) ?? []
      } catch {
        return []
      }
    }))
    const seen = new Set<string>()
    const ids: string[] = []
    for (const models of perAccount) {
      for (const model of models) {
        if (!claudeSupportsFastMode(model.id) || seen.has(model.id)) continue
        seen.add(model.id)
        ids.push(model.id)
      }
    }
    return ids
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const pool = this.options.pool?.()
    if (pool !== undefined && await pool.owns(provider as ProviderId, model)) {
      return pool.resolveModel(provider, model)
    }
    return this.resolveOwnModel(provider, model)
  }

  /** Capability resolution of the provider's own models (the pool resolves members here). */
  async resolveOwnModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const disc = await this.discovered(model)
    const configured = this.options.models.find(entry => entry.id === model)
    const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), disc?.reasoning)
    return {
      provider,
      id: model,
      name: disc?.name ?? configured?.name ?? model,
      inputModalities: configured?.inputModalities ?? CLAUDE_MODALITIES,
      context: {
        contextWindow: disc?.contextWindow ?? configured?.contextWindow ?? CLAUDE_CONTEXT_WINDOW,
      },
      defaultMaxTokens: claudeMaxTokens(configured, disc),
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const pool = this.options.pool?.()
    if (pool !== undefined && await pool.owns(options.provider as ProviderId, options.model)) {
      yield* pool.stream(options)
      return
    }
    yield* this.streamCore(options)
  }

  /** Pool seam: stream through one specific account instead of the default. */
  streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    return this.streamCore(options, account)
  }

  private async *streamCore(options: GenerateOptions, account?: string): AsyncIterable<StreamChunk> {
    const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs)
    try {
      let session = await this.options.tokens.session(account)
      const accountKey = account ?? await this.options.tokens.defaultAccount() ?? 'default'
      let replayThinking = true
      let allowFast = !this.fastCoolingDown(accountKey, options.model)
      let sent = await this.request(options, session, watchdog.signal, replayThinking, allowFast)
      if (sent.response.status === 401) {
        session = await this.options.tokens.session(account, true)
        sent = await this.request(options, session, watchdog.signal, replayThinking, allowFast)
      }
      let failure = sent.response.ok ? undefined : await this.failure(sent.response)
      while (failure !== undefined) {
        if (sent.fast && isFastModeRefusal(failure)) {
          // Fast mode has its own rate limits and needs usage credits. When the
          // API refuses it, record a short per-(account, model) cooldown and
          // continue the turn at standard speed and pricing.
          this.noteFastRefusal(accountKey, options.model, failure)
          this.options.onWarn?.(`claude: fast mode was refused; retrying at standard speed (${failure.message.slice(0, 200)})`)
          allowFast = false
          sent = await this.request(options, session, watchdog.signal, replayThinking, allowFast)
          failure = sent.response.ok ? undefined : await this.failure(sent.response)
          continue
        }
        if (replayThinking && sent.replayedThinking > 0 && isRefusedThinkingError(failure)) {
          // The API refused a replayed thinking block (an invalid signature, or a
          // prefix it no longer matches). Resending the same body fails the same
          // way, so send the turn once without replayed thinking; the response
          // records the refusal, so no thinking from before it is sent again.
          this.options.onWarn?.(`claude: replayed thinking was refused; retrying without it (${failure.message.slice(0, 200)})`)
          replayThinking = false
          sent = await this.request(options, session, watchdog.signal, replayThinking, allowFast)
          failure = sent.response.ok ? undefined : await this.failure(sent.response)
          continue
        }
        break
      }
      if (failure !== undefined) throw failure
      if (sent.response.body === null) {
        throw new LlmError('claude API returned no response body', EMPTY_RESPONSE_CODE)
      }
      yield* streamAnthropic(sent.response.body, () => { watchdog.pulse() }, sent.binding)
    } catch (error: unknown) {
      throw mapFetchFailure('claude API', error, watchdog, options.signal)
    } finally {
      watchdog.stop()
    }
  }

  /**
   * `display: 'summarized'` is set explicitly on both shapes: `adaptive`-type
   * models default to `display: 'omitted'`, which returns thinking blocks with
   * an empty `thinking` field — without this override the "Think" panel would
   * always render empty even though real reasoning (and billed thinking_tokens)
   * ran.
   */
  private thinkingParam(thinkingType: 'enabled' | 'adaptive' | undefined, maxTokens: number): Record<string, unknown> | undefined {
    if (thinkingType === 'adaptive') return { type: 'adaptive', display: 'summarized' }
    if (thinkingType === 'enabled') {
      const budget = Math.min(Math.max(1_024, Math.floor(maxTokens * 0.5)), maxTokens - 100)
      if (budget < 1_024) return undefined
      return { type: 'enabled', budget_tokens: budget, display: 'summarized' }
    }
    return undefined
  }

  private failure(response: Response): Promise<LlmError> {
    return httpLlmError(response, 'claude API', {
      rateLimitReset: claudeRateLimitReset,
      ...this.options.onWarn === undefined ? {} : { onWarn: this.options.onWarn },
    })
  }

  private async request(
    options: GenerateOptions,
    session: ClaudeSession,
    signal: AbortSignal,
    replayThinking = true,
    allowFast = true,
  ): Promise<{ response: Response; binding: ThinkingBinding; replayedThinking: number; fast: boolean }> {
    const messages = await resolveImages(
      options.messages, this.options.resolveAttachments?.(), signal, CLAUDE_IMAGE_LIMIT, this.options.resolveHostPathMapper?.(),
    )
    if (hostSupportsImageOffload()) {
      const offloadImages = requiredImageOffloadCount(messages, CLAUDE_REQUEST_IMAGE_BUDGET)
      if (offloadImages > 0) {
        // Older dsh-llm option types lack `offloadImages`; 0.2+ hosts read it.
        throw new LlmError(
          `claude request images exceed the ${CLAUDE_REQUEST_IMAGE_BUDGET}-byte base64 budget; `
          + `${offloadImages} more oldest image(s) must be offloaded`,
          IMAGE_OFFLOAD_REQUIRED,
          { offloadImages } as ErrorOptions,
        )
      }
    }
    const disc = await this.discovered(options.model)
    const maxTokens = options.maxTokens
      ?? claudeMaxTokens(this.options.models.find(entry => entry.id === options.model), disc)
    const thinking = this.thinkingParam(disc?.thinkingType, maxTokens)
    const effort = options.reasoningEffort !== undefined && disc?.reasoning !== undefined
      ? String(options.reasoningEffort)
      : undefined
    const cacheTtl = this.options.promptCacheTtlOverride?.() ?? this.options.promptCacheTtl
    const built = claudeRequest(
      options, messages, maxTokens, thinking, effort, cacheTtl, replayThinking, this.options.deferToolPatterns?.() ?? [],
    )
    const bound = (built.body.thinking as Record<string, unknown> | undefined)?.block_binding !== undefined
    // Auxiliary requests (compaction, session titles) stay at standard speed:
    // fast mode bills usage credits and they gain nothing from it.
    const fast = allowFast
      && options.purpose === undefined
      && claudeSupportsFastMode(options.model)
      && this.options.speedFor !== undefined
      && await this.options.speedFor(options.sessionId, options.model)
    const betas = [CLAUDE_BETA_FLAGS]
    // `block_binding` is only accepted alongside its beta.
    if (bound) betas.push(CLAUDE_THINKING_BINDING_BETA)
    if (fast) betas.push(CLAUDE_FAST_MODE_BETA)
    const cliVersion = await (this.options.resolveCliVersion ?? localClaudeCliVersion)()
    const response = await proxiedFetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${session.accessToken}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': betas.join(','),
        'user-agent': claudeCliUserAgent(cliVersion),
        'x-app': 'cli',
        'anthropic-dangerous-direct-browser-access': 'true',
        'accept': 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify(fast ? { ...built.body, speed: 'fast' } : built.body),
      signal,
    })
    return { response, binding: built.binding, replayedThinking: built.replayedThinking, fast }
  }
}
