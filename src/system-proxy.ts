/**
 * Operating-system proxy discovery for the plugin's "follow the system proxy"
 * mode. The plugin runs inside the DSH host process, which does not read the
 * OS proxy settings on its own; this module asks the platform instead:
 *
 * - macOS: `scutil --proxy` (the same source `System Settings → Network →
 *   Proxies` writes to, so Veee/Clash/Surge coexist).
 * - Windows: the WinINET `Internet Settings` registry key, which the system
 *   settings page and most VPN clients write.
 * - Linux: the conventional `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`
 *   environment variables.
 *
 * Only HTTP(S) proxies are reported: undici's ProxyAgent tunnels through an
 * HTTP origin (`CONNECT`), and a SOCKS proxy cannot be expressed in that
 * dispatcher, so a SOCKS-only system proxy is reported as not found rather
 * than silently mis-configured.
 */
import { execFile } from 'node:child_process'

/** Where a discovery answer came from. */
export type SystemProxySource = 'macos-scutil' | 'windows-registry' | 'env' | 'none'

/** Credentials a proxy origin requires, kept on the host side only. */
export interface SystemProxyAuth {
  username: string
  password: string
}

/** One discovery result. */
export interface SystemProxyInfo {
  /** Whether a usable HTTP(S) proxy origin was found. */
  found: boolean
  /** Proxy origin (`http://host:port`), when {@link found}. */
  url?: string
  /**
   * Credentials for {@link url}, when the OS reports an authenticated proxy.
   * Host-side only: the settings page is served a copy without them.
   */
  auth?: SystemProxyAuth
  /** Hosts the OS says must bypass the proxy, loopback entries included. */
  bypass: string[]
  /** Which probe produced this answer. */
  source: SystemProxySource
  /** Why discovery could not answer, when it could not. */
  error?: string
}

/**
 * Hosts that must never reach a proxy. Loopback callbacks (OAuth redirect
 * listeners) and the host machine itself are always local; sending them
 * through a proxy makes a healthy proxy look broken.
 */
export const LOOPBACK_BYPASS: readonly string[] = ['localhost', '127.0.0.1', '::1', '[::1]']

/** Deadline for one platform probe; discovery must never delay a request. */
const PROBE_TIMEOUT_MS = 5_000

/** Run one probe command and return its stdout. */
function run(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error !== null) {
        reject(new Error(`${command} failed: ${error.message}`))
        return
      }
      resolve(stdout)
    })
  })
}

/** Fold the OS bypass entries and the mandatory loopback ones into one list. */
export function mergeBypass(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const merged: string[] = []
  for (const list of [...lists, LOOPBACK_BYPASS]) {
    if (list === undefined) continue
    for (const raw of list) {
      const entry = raw.trim()
      // A CIDR range or the `<local>` sentinel is not a hostname pattern this
      // matcher understands; keeping it would only make the list confusing.
      if (entry === '' || entry === '<local>' || entry.includes('/')) continue
      if (!merged.includes(entry)) merged.push(entry)
    }
  }
  return merged
}

/** Build an `http://host:port` origin from the pieces the OS reports. */
function originOf(host: string, port: string): string | undefined {
  const trimmed = host.trim()
  if (trimmed === '') return undefined
  const bare = trimmed.includes('://') ? trimmed : `http://${trimmed}`
  const numeric = port.trim()
  if (numeric === '' || bare.includes(':', bare.indexOf('://') + 3)) return bare
  return `${bare}:${numeric}`
}

/**
 * Split a configured proxy URL into the credential-free origin and the
 * credentials it carries. `ProxyAgent` needs the credentials, but they must
 * never reach the settings page (or a log line) — so they travel out of band.
 * @param raw - the value from the environment.
 * @returns the split, or `undefined` when it is not an HTTP(S) proxy.
 */
function decodeCredential(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    // A password holding a literal `%` (or any stray escape) is not valid
    // percent-encoding; use the value verbatim instead of dropping the proxy
    // and rejecting the whole discovery answer.
    return value
  }
}

function splitCredentials(raw: string): { url: string, auth?: SystemProxyAuth } | undefined {
  const withScheme = raw.includes('://') ? raw : `http://${raw}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  const username = decodeCredential(parsed.username)
  const password = decodeCredential(parsed.password)
  const auth = username === '' && password === '' ? undefined : { username, password }
  // The origin drops the path, query and fragment a proxy URL should not have
  // anyway; it also drops the userinfo just lifted out.
  return auth === undefined ? { url: parsed.origin } : { url: parsed.origin, auth }
}

/** Render a proxy URL for an error message, never including its credentials. */
function redactUrl(raw: string): string {
  const withScheme = raw.includes('://') ? raw : `http://${raw}`
  try {
    const parsed = new URL(withScheme)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return '<unparseable proxy>'
  }
}

/**
 * Parse `scutil --proxy`. The output is an Apple plist-ish dictionary with a
 * nested `ExceptionsList` array; only the flat keys and that array matter.
 * @param text - the command's stdout.
 * @returns the discovery result (never throws).
 */
export function parseScutilProxy(text: string): SystemProxyInfo {
  const scalars = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    if (line.startsWith('}')) {
      inExceptions = false
      continue
    }
    // Keys start with a letter; a leading digit is an array index, so the
    // pattern must not swallow `0 : *.local` as a scalar named "0".
    const scalar = /^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line)
    if (scalar !== null) {
      inExceptions = scalar[1] === 'ExceptionsList'
      scalars.set(scalar[1], scalar[2].trim())
      continue
    }
    const element = /^(\d+)\s*:\s*(.+)$/.exec(line)
    if (element !== null && inExceptions) exceptions.push(element[2].trim())
  }
  const httpsOn = scalars.get('HTTPSEnable') === '1' && (scalars.get('HTTPSProxy') ?? '') !== ''
  const httpOn = scalars.get('HTTPEnable') === '1' && (scalars.get('HTTPProxy') ?? '') !== ''
  // HTTPS is preferred: it is the setting a VPN client maintains for the
  // traffic this plugin sends. An HTTP-only setup still proxies CONNECT.
  const url = httpsOn
    ? originOf(scalars.get('HTTPSProxy') ?? '', scalars.get('HTTPSPort') ?? '443')
    : httpOn
      ? originOf(scalars.get('HTTPProxy') ?? '', scalars.get('HTTPPort') ?? '80')
      : undefined
  return url === undefined
    ? { found: false, bypass: mergeBypass(exceptions), source: 'macos-scutil' }
    : { found: true, url, bypass: mergeBypass(exceptions), source: 'macos-scutil' }
}

/**
 * Parse `reg query "<Internet Settings>"`, the WinINET proxy store.
 * `ProxyServer` is either `host:port` or a per-scheme list
 * (`http=h:p;https=h:p`); `ProxyOverride` is a `;`-separated bypass list.
 * @param text - the command's stdout.
 * @returns the discovery result (never throws).
 */
export function parseWindowsProxyOutput(text: string): SystemProxyInfo {
  const scalars = new Map<string, string>()
  for (const rawLine of text.split('\n')) {
    const match = /^\s*(\S+)\s+REG_(?:SZ|EXPAND_SZ|DWORD)\s+(.*)$/.exec(rawLine)
    if (match !== null) scalars.set(match[1], match[2].trim())
  }
  const bypass = mergeBypass((scalars.get('ProxyOverride') ?? '').split(';'))
  // `0x0` is the disabled value; anything else (normally `0x1`) is enabled.
  const enabledValue = (scalars.get('ProxyEnable') ?? '').toLowerCase()
  if (enabledValue === '' || enabledValue === '0x0' || enabledValue === '0') {
    return { found: false, bypass, source: 'windows-registry' }
  }
  const server = scalars.get('ProxyServer') ?? ''
  let url: string | undefined
  if (server.includes('=')) {
    const byScheme = new Map<string, string>()
    for (const part of server.split(';')) {
      const [scheme, value] = part.split('=') as [string, string | undefined]
      if (value !== undefined && scheme.trim() !== '') byScheme.set(scheme.trim().toLowerCase(), value.trim())
    }
    const chosen = byScheme.get('https') ?? byScheme.get('http')
    url = chosen === undefined ? undefined : originOf(chosen, '')
  } else if (server !== '') {
    url = originOf(server, '')
  }
  return url === undefined
    ? { found: false, bypass, source: 'windows-registry' }
    : { found: true, url, bypass, source: 'windows-registry' }
}

/**
 * Parse the conventional proxy environment variables.
 * @param env - the process environment (or a stand-in in tests).
 * @returns the discovery result (never throws).
 */
export function parseEnvProxy(env: Record<string, string | undefined>): SystemProxyInfo {
  const pick = (...names: readonly string[]): string | undefined => {
    for (const name of names) {
      const value = env[name]?.trim()
      if (value !== undefined && value !== '') return value
    }
    return undefined
  }
  const raw = pick('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy')
  const bypass = mergeBypass((pick('NO_PROXY', 'no_proxy') ?? '').split(/[,\s]+/))
  if (raw === undefined) return { found: false, bypass, source: 'env' }
  // A SOCKS-only environment cannot be driven by ProxyAgent; report it as
  // "no proxy" so the plugin falls back to host routing instead of failing.
  // The message shows the redacted origin: an authenticated SOCKS proxy would
  // otherwise print its password into the settings page.
  if (/^socks/i.test(raw)) {
    return { found: false, bypass, source: 'env', error: `ignoring SOCKS proxy "${redactUrl(raw)}"` }
  }
  const split = splitCredentials(raw)
  if (split === undefined) {
    return { found: false, bypass, source: 'env', error: `unusable proxy "${redactUrl(raw)}"` }
  }
  return split.auth === undefined
    ? { found: true, url: split.url, bypass, source: 'env' }
    : { found: true, url: split.url, auth: split.auth, bypass, source: 'env' }
}

/**
 * Ask the operating system for its proxy configuration.
 * @returns the discovery result; a probe failure is reported, never thrown.
 */
export async function detectSystemProxy(): Promise<SystemProxyInfo> {
  if (process.platform === 'darwin') {
    try {
      return parseScutilProxy(await run('/usr/sbin/scutil', ['--proxy']))
    } catch (error) {
      return { found: false, bypass: mergeBypass(), source: 'macos-scutil', error: messageOf(error) }
    }
  }
  if (process.platform === 'win32') {
    try {
      const text = await run('reg', [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      ])
      return parseWindowsProxyOutput(text)
    } catch (error) {
      return { found: false, bypass: mergeBypass(), source: 'windows-registry', error: messageOf(error) }
    }
  }
  return parseEnvProxy(process.env)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
