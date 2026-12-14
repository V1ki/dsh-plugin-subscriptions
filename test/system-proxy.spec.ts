import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LOOPBACK_BYPASS,
  mergeBypass,
  parseEnvProxy,
  parseScutilProxy,
  parseWindowsProxyOutput,
} from '../src/system-proxy.js'
import { proxyFilePath, proxyGetConfig, proxySetConfig, resetProxyForTests } from '../src/http.js'

/** `scutil --proxy` output with HTTP+HTTPS+SOCKS enabled (the Veee/Clash shape). */
const SCUTIL_ENABLED = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 15236
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 15236
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 15235
  SOCKSProxy : 127.0.0.1
}
`

/** `scutil --proxy` output with every proxy switched off. */
const SCUTIL_DISABLED = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
  }
  FTPPassive : 1
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 0
}
`

test('scutil parsing prefers the HTTPS proxy and keeps its bypass list', () => {
  const info = parseScutilProxy(SCUTIL_ENABLED)
  assert.equal(info.found, true)
  assert.equal(info.source, 'macos-scutil')
  assert.equal(info.url, 'http://127.0.0.1:15236')
  for (const entry of ['*.local', ...LOOPBACK_BYPASS]) {
    assert.ok(info.bypass.includes(entry), `bypass should include ${entry}`)
  }
  // A CIDR range is not a hostname pattern; it is dropped, not carried along.
  assert.equal(info.bypass.includes('169.254/16'), false)
})

test('scutil parsing reports no proxy when the switches are off', () => {
  const info = parseScutilProxy(SCUTIL_DISABLED)
  assert.equal(info.found, false)
  assert.equal(info.url, undefined)
})

test('scutil parsing accepts an HTTP-only setup', () => {
  const info = parseScutilProxy(`<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : proxy.lan
  HTTPSEnable : 0
}
`)
  assert.equal(info.found, true)
  assert.equal(info.url, 'http://proxy.lan:7890')
})

test('scutil parsing ignores a disabled proxy that still carries an address', () => {
  const info = parseScutilProxy(`<dictionary> {
  HTTPSEnable : 0
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}
`)
  assert.equal(info.found, false)
})

test('windows registry parsing reads the enabled per-scheme server', () => {
  const text = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891
    ProxyOverride    REG_SZ    *.local;<local>;192.168.*
`
  const info = parseWindowsProxyOutput(text)
  assert.equal(info.found, true)
  assert.equal(info.url, 'http://127.0.0.1:7891')
  assert.equal(info.bypass.includes('*.local'), true)
  // `<local>` and a CIDR-ish wildcard are not hostname patterns.
  assert.equal(info.bypass.includes('<local>'), false)
  assert.equal(info.bypass.includes('192.168.*'), true)
})

test('windows registry parsing respects ProxyEnable 0', () => {
  const info = parseWindowsProxyOutput(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`)
  assert.equal(info.found, false)
})

test('windows registry parsing accepts a bare host:port server', () => {
  const info = parseWindowsProxyOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
`)
  assert.equal(info.found, true)
  assert.equal(info.url, 'http://127.0.0.1:7890')
})

test('environment parsing prefers HTTPS_PROXY and merges NO_PROXY', () => {
  const info = parseEnvProxy({
    HTTP_PROXY: 'http://127.0.0.1:1111',
    HTTPS_PROXY: 'http://127.0.0.1:2222',
    NO_PROXY: 'localhost, .example.com  *.lan',
  })
  assert.equal(info.found, true)
  assert.equal(info.url, 'http://127.0.0.1:2222')
  assert.equal(info.bypass.includes('.example.com'), true)
  assert.equal(info.bypass.includes('*.lan'), true)
})

test('environment parsing ignores a socks-only setup instead of mis-routing it', () => {
  const info = parseEnvProxy({ ALL_PROXY: 'socks5://127.0.0.1:1080' })
  assert.equal(info.found, false)
  assert.equal(info.error, 'ignoring SOCKS proxy "socks5://127.0.0.1:1080"')
})

test('an environment-only proxy entry with no scheme gains http://', () => {
  const info = parseEnvProxy({ http_proxy: '127.0.0.1:7890' })
  assert.equal(info.found, true)
  assert.equal(info.url, 'http://127.0.0.1:7890')
})

test('credentials in an environment proxy stay out of the reported origin', () => {
  const info = parseEnvProxy({ HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' })
  assert.equal(info.found, true)
  // The origin is what the settings page renders; the password never appears.
  assert.equal(info.url, 'http://127.0.0.1:7890')
  assert.deepEqual(info.auth, { username: 'user', password: 'secret' })
  assert.equal(JSON.stringify({ ...info, auth: undefined }).includes('secret'), false)
})

test('the SOCKS refusal message does not print an embedded password', () => {
  const info = parseEnvProxy({ ALL_PROXY: 'socks5://user:secret@127.0.0.1:1080' })
  assert.equal(info.found, false)
  assert.equal(info.error, 'ignoring SOCKS proxy "socks5://127.0.0.1:1080"')
  assert.equal((info.error ?? '').includes('secret'), false)
})

test('a password with a literal percent sign still yields a usable proxy', () => {
  // `decodeURIComponent` rejects `%zz`; discovery must not throw over it.
  const info = parseEnvProxy({ HTTPS_PROXY: 'http://user:se%zzcret@127.0.0.1:7890' })
  assert.equal(info.found, true)
  assert.equal(info.url, 'http://127.0.0.1:7890')
  assert.deepEqual(info.auth, { username: 'user', password: 'se%zzcret' })
})

test('mergeBypass always folds in the loopback hosts', () => {
  const merged = mergeBypass(['*.local'], undefined)
  for (const entry of LOOPBACK_BYPASS) assert.ok(merged.includes(entry))
  assert.equal(merged.includes('*.local'), true)
  // No duplicates even when the same entry arrives twice.
  assert.equal(mergeBypass(['localhost'], ['localhost']).filter(entry => entry === 'localhost').length > 1, false)
})

test('auto mode persists its mode and reports the detected route', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'subscriptions-system-proxy-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  await resetProxyForTests()
  try {
    const view = await proxySetConfig({ mode: 'auto', url: '', bypass: [] })
    assert.equal(view.mode, 'auto')
    assert.equal(view.enabled, true)
    // The auto route always resolves to something: a detected proxy, or host
    // routing with the reason recorded on `system`.
    assert.notEqual(view.system, undefined)
    if (view.system?.found === true) {
      assert.equal(view.effectiveUrl, view.system.url)
    } else {
      assert.equal(view.effectiveUrl, undefined)
    }
    const stored = JSON.parse(await readFile(proxyFilePath(), 'utf8')) as { mode?: string; enabled?: boolean }
    assert.equal(stored.mode, 'auto')
    assert.equal(stored.enabled, true)
    const reloaded = await proxyGetConfig()
    assert.equal(reloaded.mode, 'auto')
  } finally {
    await resetProxyForTests()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(dir, { recursive: true, force: true })
  }
})

test('off and manual modes keep their own routing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'subscriptions-system-proxy-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  await resetProxyForTests()
  try {
    const off = await proxySetConfig({ mode: 'off', url: 'http://127.0.0.1:7890', bypass: [] })
    assert.equal(off.mode, 'off')
    assert.equal(off.enabled, false)
    assert.equal(off.effectiveUrl, undefined)
    const manual = await proxySetConfig({ mode: 'manual', url: 'http://127.0.0.1:7890', bypass: ['example.com'] })
    assert.equal(manual.mode, 'manual')
    assert.equal(manual.effectiveUrl, 'http://127.0.0.1:7890')
    assert.equal(manual.system, undefined)
    // A legacy payload without `mode` still means manual.
    const legacy = await proxySetConfig({ enabled: true, url: 'http://127.0.0.1:7891', bypass: [] })
    assert.equal(legacy.mode, 'manual')
    assert.equal(legacy.url, 'http://127.0.0.1:7891')
  } finally {
    await resetProxyForTests()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(dir, { recursive: true, force: true })
  }
})
