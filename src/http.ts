/**
 * Proxy routing for every outbound subscription request. When a proxy is
 * configured, {@link proxiedFetch} attaches an undici {@link ProxyAgent} as the
 * fetch `dispatcher`, so token exchanges, model-API streams, usage lookups,
 * model discovery, and the `web_search` / `x_search` / `image_generate` / `video_generate`
 * tools all leave through the proxy without touching their call sites.
 *
 * The config lives at `~/.dsh/plugins/subscriptions/proxy.json` (mode 0600,
 * it may carry a password), sibling to the auth store. The `proxyGet` /
 * `proxySet` / `proxyTest` RPC endpoints drive it from the web Settings page;
 * a saved config applies immediately to subsequent requests.
 *
 * The OAuth authorize step opens in the user's browser, which uses the
 * browser/system proxy and is outside this module's reach.
 */
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { dirname } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { parseJsonText } from './json-text.js'
import { detectSystemProxy, mergeBypass, type SystemProxyAuth, type SystemProxyInfo } from './system-proxy.js'

/**
 * undici's own fetch, typed to the DOM fetch signature: its bundled types are
 * stricter (Request requires `duplex`, `RequestInit.body` is non-null) and
 * incompatible with the DOM shapes the provider code passes. The runtime
 * object is the same Web-fetch implementation Node uses.
 */
const dispatchFetch = undiciFetch as unknown as typeof fetch

/** Stored proxy configuration (the proxy.json shape). */
export interface ProxyConfig {
  /**
   * How the proxy is chosen:
   * - `manual`: use {@link url} exactly as configured.
   * - `auto`: ask the operating system on every apply; {@link url} is ignored.
   * - `off`: no plugin proxy; requests use the host's own routing.
   */
  mode: ProxyMode
  /** Whether outbound subscription requests route through a proxy (kept in sync with {@link mode}). */
  enabled: boolean
  /** Proxy origin: `http://host:port` or `https://host:port`. */
  url: string
  /** Optional proxy user for basic auth. */
  username?: string
  /** Optional proxy password for basic auth; never sent back to the client. */
  password?: string
  /** Hostnames (exact, suffix, or `*.example.com`) that use host routing instead. */
  bypass: string[]
}

/** The three ways the plugin can reach the network. */
export type ProxyMode = 'off' | 'manual' | 'auto'

/** The proxy config as served to the client: secrets replaced by a flag. */
export interface ProxyConfigView {
  /** The configured mode; `auto` resolves through the OS on each apply. */
  mode: ProxyMode
  enabled: boolean
  url: string
  username?: string
  /** Whether a password is stored (the password itself never leaves the host). */
  passwordSet: boolean
  bypass: string[]
  /** The agent actually in use after resolving {@link mode}. */
  effectiveUrl?: string
  /**
   * The system proxy as last detected, when {@link mode} is `auto`. Credentials
   * are stripped: the client never receives one.
   */
  system?: Omit<SystemProxyInfo, 'auth'>
  /** Last load/apply failure, when the stored config is unusable. */
  error?: string
}

/** One `proxySet` payload. */
export interface ProxyInput {
  mode?: ProxyMode
  enabled?: boolean
  url: string
  username?: string
  /** `undefined` keeps the stored password, `null`/`''` clears it. */
  password?: string | null
  bypass?: string[]
}

/** One `proxyTest` result. */
export interface ProxyTestResult {
  /** Whether the destination answered with an HTTP status. */
  ok: boolean
  /** Whether the plugin proxy was used; false means host routing, not necessarily direct. */
  viaProxy: boolean
  /** Status of the answered request, when one was received. */
  status?: number
  /** Round-trip latency in milliseconds. */
  latencyMs?: number
  /** Failure message, when no response was received. */
  error?: string
}

/** A draft proxy for one test probe (never persisted). */
export interface ProxyDraft {
  url: string
  username?: string
  password?: string
}

/** Destination the `proxyTest` endpoint probes when none is given. */
export const DEFAULT_PROXY_TEST_URL = 'https://api.x.ai/v1/models'
/** Probe deadline; a hung proxy must not pin the Settings dialog forever. */
export const DEFAULT_PROXY_TEST_TIMEOUT_MS = 15_000

/**
 * Minimum per-address connect attempt budget for Node's Happy Eyeballs
 * (`net.autoSelectFamilyAttemptTimeout`). Node's default is 250ms, which is
 * shorter than one TCP handshake to Cloudflare-fronted hosts (registry.npmjs.org,
 * chatgpt.com) on a high-latency link: every address then fails with
 * ETIMEDOUT and the whole fetch dies even though curl succeeds.
 */
export const MIN_CONNECT_ATTEMPT_TIMEOUT_MS = 1500

/**
 * Raise the process-wide Happy Eyeballs attempt timeout to at least `minMs`.
 * Never lowers a host-configured value. The setting is per process (there is
 * no per-dispatcher knob that survives the host's global dispatcher), so the
 * plugin restores the previous value on dispose.
 * @param minMs - the floor to enforce.
 * @returns the value in effect before the call.
 */
export function ensureConnectAttemptTimeout(minMs = MIN_CONNECT_ATTEMPT_TIMEOUT_MS): number {
  const previous = getDefaultAutoSelectFamilyAttemptTimeout()
  if (previous < minMs) setDefaultAutoSelectFamilyAttemptTimeout(minMs)
  return previous
}

/** Restore a value captured by {@link ensureConnectAttemptTimeout}. */
export function restoreConnectAttemptTimeout(previous: number): void {
  setDefaultAutoSelectFamilyAttemptTimeout(previous)
}

/** Disabled configuration: the module state before the first load. */
const DISABLED: ProxyConfig = { mode: 'off', enabled: false, url: '', bypass: [] }

/**
 * How long an `auto` route stays valid. Re-probing the OS on every request
 * would spawn a subprocess per fetch; a minute is short enough that starting
 * or stopping the VPN takes effect without a restart.
 */
const AUTO_DETECT_TTL_MS = 60_000

/** The route a config currently resolves to. */
interface ResolvedRoute {
  /** Proxy origin in force, absent when requests use host routing. */
  url?: string | undefined
  /** Credentials for {@link url}; never serialized to the client. */
  auth?: SystemProxyAuth
  /** Bypass entries in force (the config's plus any the OS reports). */
  bypass: string[]
  /** The system proxy as detected, for `auto` mode. */
  system?: SystemProxyInfo
}

/** Current config; updated by every load/apply/save. */
let current: ProxyConfig = DISABLED
/** The live dispatcher, or undefined when proxies are off/errored. */
let agent: ProxyAgent | undefined
/** What {@link current} resolved to; {@link routeAt} is when it was resolved. */
let route: ResolvedRoute = { bypass: [] }
let routeAt = 0
/** Single-flight re-detection of an `auto` route. */
let routeRefresh: Promise<void> | undefined
/**
 * Monotonic epoch bumped whenever the user/disk config changes. In-flight
 * `auto` refreshes capture the epoch before they probe and discard their
 * result when it no longer matches, so a save to `off`/`manual` cannot be
 * overwritten by a stale OS probe.
 */
let configGeneration = 0
/** Last load/apply failure, surfaced by the config view. */
let configError: string | undefined
/** One lazy load of the on-disk config (module-import cheap; file read once). */
let ready: Promise<ProxyConfig> | undefined
/**
 * System-proxy probe used by `auto` mode. Tests replace this to inject a
 * delayed or fixed answer without spawning platform tools.
 */
let systemProxyDetect: () => Promise<SystemProxyInfo> = detectSystemProxy

/** Absolute path of the proxy config file. */
export function proxyFilePath(): string {
  return dshHomePath('plugins', 'subscriptions', 'proxy.json')
}

/** The message of a thrown value, for warnings and error results. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Flatten a fetch failure into a readable message: undici wraps the true
 * cause (`connect ECONNREFUSED ...`) behind a bare "fetch failed", so walk
 * the cause chain and append each distinct layer (up to four, cycle-safe).
 * A hostname resolving to several addresses (e.g. `localhost` → ::1 and
 * 127.0.0.1) fails as an `AggregateError` with an empty message, so its
 * per-address `errors` entries are folded in too.
 */
export function describeFetchError(error: unknown): string {
  const parts: string[] = []
  let node: unknown = error
  for (let depth = 0; depth < 4 && node !== undefined && node !== null; depth += 1) {
    const layer = node as { errors?: unknown[]; code?: unknown; cause?: unknown; message?: unknown }
    if (Array.isArray(layer.errors)) {
      for (const child of layer.errors) {
        const childText = child instanceof Error && child.message !== '' ? child.message : String(child)
        if (childText !== '' && !parts.includes(childText)) parts.push(childText)
      }
    }
    let text = layer instanceof Error ? layer.message : String(node)
    const code = layer.code
    if (typeof code === 'string' && code !== '') {
      if (text === '') text = code
      else if (!text.includes(code)) text = `${text} (${code})`
    }
    if (text !== '' && !parts.includes(text)) parts.push(text)
    const next = layer.cause
    if (next === undefined || next === null || next === node) break
    node = next
  }
  return parts.join(' → ')
}

function withError(error: unknown): void {
  configError = errorMessage(error)
}

/**
 * Parse and validate a proxy URL. Only HTTP(S) proxies are supported because
 * the undici dispatcher speaks CONNECT over HTTP; socks5 is not supported.
 * @param raw - the URL the user configured.
 * @returns the parsed URL (credentials attached by the caller).
 */
export function parseProxyUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`proxy URL "${raw}" is not a valid URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`proxy URL must use the http:// or https:// scheme (got "${raw}")`)
  }
  if (url.hostname === '') throw new Error('proxy URL must include a host')
  return url
}

/**
 * Whether a request hostname bypasses the proxy.
 * @param hostname - the request's hostname.
 * @param entries - configured bypass entries: exact host, plain suffix
 *   (`example.com` also matches `api.example.com`), or `*.example.com`.
 */
export function matchesBypass(hostname: string, entries: readonly string[]): boolean {
  const host = hostname.toLowerCase()
  for (const raw of entries) {
    let entry = raw.trim().toLowerCase()
    if (entry === '') continue
    if (entry.includes('://')) {
      try {
        entry = new URL(entry).hostname
      } catch {
        continue
      }
    }
    entry = entry.replace(/:\d+$/, '')
    if (entry === '' || entry === '*') continue
    if (entry.startsWith('*.')) {
      if (host.endsWith(entry.slice(1))) return true
    } else if (host === entry || host.endsWith(`.${entry}`)) {
      return true
    }
  }
  return false
}

/** Whether a value is one of the three modes. */
export function isProxyMode(value: unknown): value is ProxyMode {
  return value === 'off' || value === 'manual' || value === 'auto'
}

/**
 * The mode a payload asks for. `mode` wins; a legacy payload that only sends
 * `enabled` (an older client, or a hand-written proxy.json) still works.
 */
function modeOf(input: ProxyInput): ProxyMode {
  if (isProxyMode(input.mode)) return input.mode
  return input.enabled === true ? 'manual' : 'off'
}

/** Validate and normalize one config (throws with a user-facing message). */
function normalizeConfig(input: ProxyInput): ProxyConfig {
  const mode = modeOf(input)
  const url = input.url.trim()
  if (mode === 'manual' && url === '') {
    throw new Error('a proxy URL is required when the proxy is enabled')
  }
  if (url !== '') parseProxyUrl(url)
  const bypass = Array.from(new Set((input.bypass ?? [])
    .map(entry => entry.trim())
    .filter(entry => entry !== '')))
  return {
    mode,
    enabled: mode !== 'off',
    url,
    ...input.username !== undefined && input.username !== '' ? { username: input.username.trim() } : {},
    ...input.password !== undefined && input.password !== '' && input.password !== null ? { password: input.password } : {},
    bypass,
  }
}

/** Build the undici agent for a resolved route (throws on an unusable URL). */
function buildAgent(route: ResolvedRoute): ProxyAgent | undefined {
  if (route.url === undefined || route.url === '') return undefined
  const url = parseProxyUrl(route.url)
  if (route.auth !== undefined) {
    url.username = route.auth.username
    url.password = route.auth.password
  }
  return new ProxyAgent(url.toString())
}

/**
 * Map a manual proxy config's `username`/`password` onto the `auth` field
 * {@link buildAgent} reads. Draft "Test connection" probes must go through
 * this same path; passing a {@link ProxyConfig} straight to {@link buildAgent}
 * silently drops credentials.
 */
function manualResolvedRoute(cfg: Pick<ProxyConfig, 'url' | 'username' | 'password' | 'bypass'>): ResolvedRoute {
  const auth = cfg.username === undefined && cfg.password === undefined
    ? undefined
    : { username: cfg.username ?? '', password: cfg.password ?? '' }
  return auth === undefined
    ? { url: cfg.url, bypass: cfg.bypass }
    : { url: cfg.url, auth, bypass: cfg.bypass }
}

/** Normalize an unsaved manual draft into a {@link ProxyConfig}. */
function draftManualConfig(draft: ProxyDraft): ProxyConfig {
  return normalizeConfig({
    mode: 'manual',
    enabled: true,
    url: draft.url,
    ...draft.username === undefined || draft.username === '' ? {} : { username: draft.username },
    ...draft.password === undefined || draft.password === '' ? {} : { password: draft.password },
    bypass: [],
  })
}

/**
 * Resolve a draft manual proxy the same way {@link proxyTestConnection} does
 * before building its probe agent.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function resolveManualProxyDraft(draft: ProxyDraft): {
  url: string
  auth: SystemProxyAuth | undefined
  bypass: string[]
} {
  const route = manualResolvedRoute(draftManualConfig(draft))
  return {
    url: route.url ?? '',
    auth: route.auth,
    bypass: route.bypass,
  }
}

/**
 * Resolve what a config routes to right now. `manual` answers from the config;
 * `auto` asks the operating system (and falls back to host routing when the
 * system has no usable HTTP proxy).
 */
async function resolveRoute(cfg: ProxyConfig): Promise<ResolvedRoute> {
  if (cfg.mode === 'manual') {
    // Manual credentials belong to the manual proxy only; an `auto` route
    // carries whatever the OS reports instead.
    return manualResolvedRoute(cfg)
  }
  if (cfg.mode === 'auto') {
    const system = await systemProxyDetect()
    if (!system.found || system.url === undefined) {
      return { bypass: mergeBypass(cfg.bypass, system.bypass), system }
    }
    const bypass = mergeBypass(cfg.bypass, system.bypass)
    return system.auth === undefined
      ? { url: system.url, bypass, system }
      : { url: system.url, auth: system.auth, bypass, system }
  }
  return { bypass: cfg.bypass }
}

/** Swap in a config and its agent; a failed agent falls back to host routing. */
async function applyConfig(cfg: ProxyConfig | undefined): Promise<void> {
  const generation = configGeneration
  let next: ProxyAgent | undefined
  let nextRoute: ResolvedRoute = { bypass: [] }
  if (cfg !== undefined) {
    // Publish the desired config before any await so a concurrent auto refresh
    // observes the new mode instead of probing against a stale `current`.
    current = cfg
    configError = undefined
    try {
      nextRoute = await resolveRoute(cfg)
    } catch (error) {
      // A probe that fails must never fail the caller's request: degrade to
      // host routing and keep the reason on the config view.
      if (generation !== configGeneration) return
      withError(error)
      nextRoute = { bypass: cfg.bypass }
    }
    if (generation !== configGeneration) return
    try {
      next = buildAgent(nextRoute)
    } catch (error) {
      withError(error)
      next = undefined
      nextRoute = { ...nextRoute, url: undefined }
    }
    if (next === undefined && nextRoute.url !== undefined) nextRoute = { ...nextRoute, url: undefined }
  }
  if (generation !== configGeneration) {
    if (next !== undefined) void next.close().catch(() => undefined)
    return
  }
  const previous = agent
  agent = next
  route = nextRoute
  routeAt = Date.now()
  if (previous !== undefined) void previous.close().catch(() => undefined)
}

/** Read the on-disk config. A missing file is the disabled default. */
async function loadConfigFile(path: string): Promise<ProxyConfig> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DISABLED, bypass: [] }
    throw error
  }
  let parsed: unknown
  try {
    parsed = parseJsonText(text)
  } catch {
    throw new Error(`subscriptions proxy config at ${path} is not valid JSON; fix or delete the file`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('subscriptions proxy config must be a JSON object')
  }
  const record = parsed as Record<string, unknown>
  const enabled = record.enabled === true
  const mode: ProxyMode = isProxyMode(record.mode) ? record.mode : enabled ? 'manual' : 'off'
  const url = typeof record.url === 'string' ? record.url : ''
  const username = typeof record.username === 'string' ? record.username : undefined
  const password = typeof record.password === 'string' ? record.password : undefined
  const bypass = Array.isArray(record.bypass)
    ? record.bypass.filter((entry): entry is string => typeof entry === 'string')
    : []
  return normalizeConfig({
    mode,
    enabled: mode !== 'off',
    url,
    ...username === undefined ? {} : { username },
    ...password === undefined ? {} : { password },
    bypass,
  })
}

/** Resolve the module state once from disk; failures disable the proxy. */
async function ensureReady(): Promise<ProxyConfig> {
  ready ??= loadConfigFile(proxyFilePath()).then(async (cfg) => {
    await applyConfig(cfg)
    return current
  }, async (error) => {
    withError(error)
    await applyConfig(undefined)
    return current
  })
  return ready
}

/** Persist a config atomically with owner-only permissions, then apply it. */
async function persistConfig(cfg: ProxyConfig, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  try {
    await writeFile(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, path)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

/**
 * Close the live agent and drop the cached config. Test-only: lets a suite
 *  unwind the agent's keep-alive sockets before the process exits.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export async function resetProxyForTests(): Promise<void> {
  const previous = agent
  agent = undefined
  current = { ...DISABLED, bypass: [] }
  route = { bypass: [] }
  routeAt = 0
  routeRefresh = undefined
  configGeneration += 1
  ready = undefined
  configError = undefined
  if (previous !== undefined) await previous.close().catch(() => undefined)
}

/**
 * Replace the OS proxy probe used by `auto` mode.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function setSystemProxyDetectForTests(detect: (() => Promise<SystemProxyInfo>) | undefined): void {
  systemProxyDetect = detect ?? detectSystemProxy
}

/**
 * Force the next `auto` caller to re-probe instead of using the cached route.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function expireAutoRouteCacheForTests(): void {
  routeAt = 0
}

/**
 * Re-resolve an `auto` route when its answer has aged out, so starting or
 * stopping the system proxy takes effect without a host restart. Concurrent
 * callers share one probe. A save that bumps {@link configGeneration} (or
 * leaves `auto`) while the probe is in flight discards the stale result.
 */
async function refreshAutoRoute(): Promise<void> {
  if (current.mode !== 'auto') return
  if (Date.now() - routeAt < AUTO_DETECT_TTL_MS) return
  const generation = configGeneration
  const cfg = current
  routeRefresh ??= (async () => {
    if (generation !== configGeneration || current.mode !== 'auto') return
    let nextRoute: ResolvedRoute
    try {
      nextRoute = await resolveRoute(cfg)
    } catch (error) {
      if (generation !== configGeneration || current.mode !== 'auto') return
      withError(error)
      nextRoute = { bypass: cfg.bypass }
    }
    if (generation !== configGeneration || current.mode !== 'auto') return
    let next: ProxyAgent | undefined
    try {
      next = buildAgent(nextRoute)
    } catch (error) {
      withError(error)
      next = undefined
      nextRoute = { ...nextRoute, url: undefined }
    }
    if (generation !== configGeneration || current.mode !== 'auto') {
      if (next !== undefined) void next.close().catch(() => undefined)
      return
    }
    if (next === undefined && nextRoute.url !== undefined) nextRoute = { ...nextRoute, url: undefined }
    const previous = agent
    agent = next
    route = nextRoute
    routeAt = Date.now()
    if (previous !== undefined) void previous.close().catch(() => undefined)
  })().finally(() => { routeRefresh = undefined })
  await routeRefresh
}

/** The system-proxy report without its credentials, for the client view. */
function viewSystemProxy(info: SystemProxyInfo): Omit<SystemProxyInfo, 'auth'> {
  const { auth: _auth, ...rest } = info
  return rest
}

/**
 * Current proxy config as served to the client (secrets omitted).
 * @returns the view; {@link ProxyConfigView.error} carries the last
 *   load/apply failure when the stored config is unusable.
 */
export async function proxyGetConfig(): Promise<ProxyConfigView> {
  await ensureReady()
  await refreshAutoRoute()
  return {
    mode: current.mode,
    enabled: current.enabled,
    url: current.url,
    ...current.username === undefined ? {} : { username: current.username },
    passwordSet: current.password !== undefined && current.password !== '',
    bypass: [...current.bypass],
    ...route.url === undefined ? {} : { effectiveUrl: route.url },
    // Strip credentials before the view leaves the host: `system` is rendered
    // in the settings page, and an authenticated OS proxy would print them.
    ...route.system === undefined ? {} : { system: viewSystemProxy(route.system) },
    ...configError === undefined ? {} : { error: configError },
  }
}

/**
 * Validate, persist, and apply one proxy config. A `password` of `undefined`
 * keeps the stored value; `null` or `''` clears it.
 * @param input - the client's payload.
 * @returns the resulting view (secrets omitted).
 */
export async function proxySetConfig(input: ProxyInput): Promise<ProxyConfigView> {
  await ensureReady()
  const mode = modeOf(input)
  const password = input.password === undefined
    ? current.password
    : input.password === null || input.password === ''
      ? undefined
      : input.password
  const next = normalizeConfig({
    mode,
    enabled: mode !== 'off',
    url: input.url,
    ...input.username === undefined ? {} : { username: input.username },
    ...password === undefined ? {} : { password },
    bypass: input.bypass ?? current.bypass,
  })
  // Invalidate in-flight auto refreshes before the new config is applied.
  configGeneration += 1
  await persistConfig(next, proxyFilePath())
  await applyConfig(next)
  return proxyGetConfig()
}

/**
 * The fetch caller all subscription code uses: routes through the configured
 * proxy unless the host bypasses it. Identity-passthrough otherwise: the host
 * may itself route global fetch through an environment-configured proxy.
 *
 * Proxied requests run on undici's own fetch (not the global one) so the
 * ProxyAgent dispatcher always comes from the same undici build the request
 * is issued with — a mismatched dispatcher can be silently ignored by the
 * host's global fetch.
 */
export async function proxiedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  await ensureReady()
  await refreshAutoRoute()
  let dispatcher: ProxyAgent | undefined
  if (current.enabled && agent !== undefined) {
    let hostname = ''
    try {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url)
      hostname = url.hostname
    } catch {
      hostname = ''
    }
    if (!matchesBypass(hostname, route.bypass)) dispatcher = agent
  }
  if (dispatcher === undefined) return fetch(input, init)
  const proxied = { ...init, dispatcher } as RequestInit
  return dispatchFetch(input, proxied)
}

/**
 * Probe a destination through a proxy, answering with the HTTP status or a
 * flattened transport error. The probe uses `draft` when given (the dialog's
 * current inputs, without saving) and the stored config otherwise.
 * @param target - `http(s)` URL to fetch; defaults to {@link DEFAULT_PROXY_TEST_URL}.
 * @param draft - unsaved proxy inputs to test; absent means the stored config.
 * @returns the result; any HTTP status counts as a successful connection,
 *   only a transport failure is an error.
 */
export async function proxyTestConnection(target = DEFAULT_PROXY_TEST_URL, draft?: ProxyDraft): Promise<ProxyTestResult> {
  let parsed: URL
  try {
    parsed = new URL(target)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, viaProxy: false, error: `test destination must be http or https (got "${parsed.protocol}//")` }
    }
  } catch (error) {
    return { ok: false, viaProxy: false, error: errorMessage(error) }
  }
  await ensureReady()
  await refreshAutoRoute()
  let probeAgent: ProxyAgent | undefined
  let viaProxy: boolean
  let closeProbe = false
  if (draft !== undefined) {
    // Test the typed values: a throw here is a config problem, not a route one.
    // Credentials must land on `route.auth` — {@link buildAgent} does not read
    // `username`/`password` off a raw {@link ProxyConfig}.
    try {
      probeAgent = buildAgent(manualResolvedRoute(draftManualConfig(draft)))
      viaProxy = probeAgent !== undefined
      closeProbe = true
    } catch (error) {
      return { ok: false, viaProxy: false, error: errorMessage(error) }
    }
  } else {
    viaProxy = current.enabled && agent !== undefined && !matchesBypass(parsed.hostname, route.bypass)
    probeAgent = viaProxy ? agent : undefined
  }
  const started = Date.now()
  try {
    const init = probeAgent !== undefined
      ? { method: 'GET', dispatcher: probeAgent, signal: AbortSignal.timeout(DEFAULT_PROXY_TEST_TIMEOUT_MS) }
      : { method: 'GET', signal: AbortSignal.timeout(DEFAULT_PROXY_TEST_TIMEOUT_MS) }
    const response = probeAgent !== undefined
      ? await dispatchFetch(parsed.toString(), init as RequestInit)
      : await fetch(parsed.toString(), init)
    // Drain so the connection can be released; the body is irrelevant.
    void response.arrayBuffer().catch(() => undefined)
    return { ok: true, viaProxy, status: response.status, latencyMs: Date.now() - started }
  } catch (error) {
    return { ok: false, viaProxy, latencyMs: Date.now() - started, error: describeFetchError(error) }
  } finally {
    if (closeProbe && probeAgent !== undefined) {
      await probeAgent.close().catch(() => undefined)
    }
  }
}
