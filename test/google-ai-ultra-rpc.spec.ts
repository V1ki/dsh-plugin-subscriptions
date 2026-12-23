import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { GoogleOAuthView } from '../src/auth/rpc.js'
import { accountKeyOf, authFilePath, deleteAccountSession, loadStore, PROVIDER_IDS, saveAccountSession } from '../src/auth/store.js'
import { ProviderSettingsStore } from '../src/provider-settings.js'
import { generateDpopKey } from '../src/providers/google-ai-ultra-dpop.js'
import {
  GOOGLE_AI_ULTRA_DEFAULT_CLIENT_ID, GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET, GOOGLE_AI_ULTRA_SCOPE,
} from '../src/providers/google-ai-ultra-oauth.js'
import type { GoogleAiUltraConfig } from '../src/providers/google-ai-ultra-oauth.js'
import { UsageService } from '../src/usage/service.js'
import { createUsageHistoryController } from '../src/usage/usage-rpc.js'
import { parseMeta } from '../src/usage/usage-schema.js'
import { WindowStore } from '../src/usage/window-store.js'
import * as plugin from '../src/index.js'
import { createFakeConnection } from './fake-connection.js'
import { mockOAuthLoopback } from './google-oauth-loopback.js'

const provider = 'google-ai-ultra'
const codex = { accessToken: 'codex-access', refreshToken: 'codex-refresh', expiresAt: 2_000_000_000_000, accountId: 'codex-user' }

test('legacy auth, provider settings, and tool history are ignored, including malformed retired entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'subscriptions-migration-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const auth = join(dir, 'auth.json')
  await writeFile(auth, JSON.stringify({
    antigravity: { accounts: { old: 'malformed session' } }, codex,
    [provider]: { default: 'bad', accounts: { bad: { ...codex, sub: 'bad', dpopKey: { kty: 'bad' } } } },
  }))
  const store = await loadStore(auth)
  assert.equal(store.codex?.accounts['codex-user'].accessToken, codex.accessToken)
  assert.equal(Object.hasOwn(store, 'antigravity'), false)
  assert.deepEqual(store[provider]?.accounts ?? {}, {})
  const dpopKey = await generateDpopKey()
  const session = { ...codex, dpopKey, sub: 'subject', account: 'name@example.invalid' }
  assert.equal(accountKeyOf(provider, session), 'name@example.invalid')
  assert.equal(accountKeyOf(provider, { ...codex, dpopKey, sub: 'subject' }), 'subject')
  await assert.rejects(saveAccountSession(provider, 'bad', { ...session, dpopKey: { ...dpopKey, d: '' } }, auth), /Invalid Google AI Ultra session/)
  await saveAccountSession(provider, session.account, session, auth)
  await deleteAccountSession(provider, session.account, auth)
  await assert.rejects(saveAccountSession(provider, session.account, { ...session, accessToken: 'refreshed' }, auth, session), /sign-in changed/)
  assert.deepEqual((await loadStore(auth))[provider]?.accounts ?? {}, {}, 'refresh must not restore a signed-out account')

  const settings = join(dir, 'provider-settings.json')
  await writeFile(settings, JSON.stringify({
    providers: { antigravity: ['broken'], codex: { displayName: 'Codex alias' } },
    toolHistory: [
      { provider: 'antigravity', at: 'bad', tools: { retired: 'malformed' } },
      { provider: 'codex', at: 100, tools: { web_search: false } },
    ],
  }))
  const preferences = new ProviderSettingsStore(settings)
  assert.equal(preferences.get('codex').displayName, 'Codex alias')
  assert.equal(preferences.toolEnabled('codex', 'web_search', 100), false)
  assert.deepEqual(preferences.get(provider), {})
  await preferences.setGoogleOAuth({ clientId: 'desktop', clientSecret: 'write-only' })
  await preferences.set(provider, { displayName: 'Google alias', oauthClientSecret: 'ignored' })
  const reloaded = new ProviderSettingsStore(settings)
  assert.deepEqual(reloaded.get(provider), { displayName: 'Google alias', oauthClientId: 'desktop', oauthClientSecret: 'write-only' })
  assert.doesNotMatch(await readFile(settings, 'utf8'), /antigravity/)
  assert.equal((await stat(settings)).mode & 0o777, 0o600)
  await assert.rejects(reloaded.setGoogleOAuth({ clientId: 'other-desktop' }), /OAuth Client Secret/)
  await reloaded.setGoogleOAuth({ clientId: 'desktop' })
  assert.equal(reloaded.get(provider).oauthClientSecret, 'write-only')
  await reloaded.setGoogleOAuth({ clear: true })
  assert.deepEqual(reloaded.get(provider), { displayName: 'Google alias' })
})

test('usageDashboard keeps tracking Codex, Claude, and Grok after a legacy clear of Antigravity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'subscriptions-usage-migration-'))
  const dir = join(root, 'usage')
  const now = Date.UTC(2026, 11, 9, 12)
  const trackingStartedAt = now - 60_000
  const tracked = { codex: now - 30_000, claude: now - 20_000, grok: now - 10_000 }
  const meta = { v: 1, trackingStartedAt, clearedAt: { ...tracked, antigravity: now - 5_000 } }
  await mkdir(dir)
  await writeFile(join(dir, 'meta.json'), JSON.stringify(meta))
  const warnings: string[] = []
  const store = new WindowStore({ dir, now: () => now, onWarn: warning => warnings.push(warning) })
  const service = new UsageService({ store })
  t.after(async () => {
    service.dispose()
    await store.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await store.ready
  for (const provider of ['codex', 'claude', 'grok'] as const) {
    store.recordRequest({ provider, account: `${provider}-account`, model: 'test-model', finishedAt: now,
      chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } } })
  }
  const controller = createUsageHistoryController(service, async () => [], () => now)
  const dashboard = await controller.usageDashboard({})
  assert.equal(dashboard.trackingStartedAt, trackingStartedAt)
  assert.deepEqual(dashboard.providers.map(({ provider, totalTokens, clearedAt }) => ({ provider, totalTokens, clearedAt })),
    [
      ...Object.entries(tracked).map(([provider, clearedAt]) => ({ provider, totalTokens: 15, clearedAt })),
      ...['kimi', 'glm', 'qwen'].map(provider => ({ provider, totalTokens: 0, clearedAt: undefined })),
    ])
  assert.equal(dashboard.summary.totalTokens, 45)
  assert.deepEqual(dashboard.errors, [])
  assert.deepEqual(warnings, [])
  assert.equal(parseMeta({ ...meta, clearedAt: { ...meta.clearedAt, antigravity: 'invalid' } }), undefined)
  assert.equal(parseMeta({ ...meta, clearedAt: { ...meta.clearedAt, unexpected: now } }), undefined)
})

test('the mounted Google AI Ultra route supports write-only settings, login, local logout and disconnect', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'google-ai-ultra-rpc-'))
  const previousHome = process.env.DSH_HOME
  const originalFetch = globalThis.fetch
  const envKeys = ['GOOGLE_AI_ULTRA_CLIENT_ID', 'GOOGLE_AI_ULTRA_CLIENT_SECRET']
  const previousEnv = envKeys.map(key => process.env[key])
  envKeys.forEach(key => { delete process.env[key] })
  process.env.DSH_HOME = dir
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  const plugins = dirname(authFilePath())
  const retired = join(plugins, 'usage', 'antigravity')
  await mkdir(retired, { recursive: true })
  // A directory or legacy file that is unreadable by current parsers must not affect window snapshots.
  await writeFile(join(retired, 'open.json'), 'not JSON')
  await writeFile(join(retired, 'closed-2026.jsonl'), 'not JSON')
  const runtime = ctx.plugin(plugin, {
    providers: [provider], models: { [provider]: [{ id: 'gemini-4-carbon' }] },
  })
  t.after(async () => {
    globalThis.fetch = originalFetch
    await runtime.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome
    envKeys.forEach((key, index) => {
      const value = previousEnv[index]
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    })
    await rm(dir, { recursive: true, force: true })
  })
  for (let i = 0; i < 100 && !fake.registered(); i++) await wait(5)
  if (!fake.registered()) await runtime
  assert.ok(fake.registered())
  assert.deepEqual(PROVIDER_IDS, ['codex', 'claude', 'grok', 'copilot', provider, 'kimi', 'glm', 'qwen'])
  assert.deepEqual(llm.listProviders(), [{ id: provider, name: 'Google AI Ultra' }])
  const rpc = (endpoint: string, payload = {}) => fake.handler(endpoint, payload, new AbortController().signal)
  const value = async <T = Record<string, unknown>>(endpoint: string, payload = {}) => {
    const result = await rpc(endpoint, payload)
    assert.ok(result.ok, !result.ok ? result.error.message : undefined)
    return result.value as T
  }
  const state = async () => (await value<{ providers: Record<string, Record<string, unknown>> }>('status')).providers[provider]
  const defaultStatus = await state()
  const defaultSettings = await value('providerSettings', { provider })
  for (const view of [defaultStatus, defaultSettings]) {
    assert.equal(view.oauthConfigured, true)
    assert.equal(view.oauthSource, 'default')
    assert.equal(view.oauthClientId, undefined)
    assert.equal(view.oauthClientSecretSet, false)
    assert.ok(!JSON.stringify(view).includes(GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET))
  }
  assert.deepEqual(defaultSettings.settings, {})
  const clientId = 'approved-desktop-fixture'
  const clientSecret = 'settings-secret-fixture'

  mockOAuthLoopback(t)
  let nonce = ''
  let refreshed = 0
  let revoked = 0
  let revokeFails = false
  let tokenFails = false
  let activeClientId = GOOGLE_AI_ULTRA_DEFAULT_CLIENT_ID
  let activeClientSecret = GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init?.headers)
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      assert.ok(headers.get('dpop'))
      const form = init?.body as URLSearchParams
      assert.equal(form.get('client_id'), activeClientId)
      assert.ok(form.get('client_secret') === activeClientSecret)
      if (tokenFails) {
        return Response.json({ error: 'invalid_client', error_description: `Rejected client secret ${activeClientSecret}` }, { status: 401 })
      }
      if (form.get('grant_type') === 'refresh_token') {
        refreshed++
        return Response.json({ access_token: 'new-access', expires_in: 3600 })
      }
      const claims = { iss: 'accounts.google.com', aud: activeClientId, exp: Date.now() / 1000 + 300, nonce,
        sub: 'subject', email: 'account@example.invalid' }
      const idToken = 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature'
      return Response.json({ access_token: 'old-access', expires_in: 100, refresh_token: 'refresh-fixture', scope: GOOGLE_AI_ULTRA_SCOPE, id_token: idToken })
    }
    if (String(url) === 'https://oauth2.googleapis.com/revoke') {
      revoked++
      assert.equal(headers.has('dpop'), false)
      assert.equal(String(init?.body), 'token=refresh-fixture')
      return new Response(null, { status: revokeFails ? 503 : 200 })
    }
    assert.equal(headers.get('authorization'), refreshed > 0 ? 'Bearer new-access' : 'Bearer old-access')
    if (String(url) === 'https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota') {
      assert.equal(init?.method, 'GET')
      assert.equal(init?.redirect, 'error')
      return Response.json({ remainingPercentage: 72.5, resetTime: '2030-01-01T00:00:00Z' })
    }
    assert.equal(String(url), 'https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota')
    assert.equal(headers.has('dpop'), false)
    return new Response('data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n')
  }
  const key = 'account@example.invalid'
  async function finishLogin() {
    const login = await value<{ authorizeUrl: string }>('login', { provider })
    const url = new URL(login.authorizeUrl)
    assert.equal(url.searchParams.get('client_id'), activeClientId)
    assert.equal(url.searchParams.has('client_secret'), false)
    nonce = url.searchParams.get('nonce')!
    const callback = new URL(url.searchParams.get('redirect_uri')!)
    callback.search = new URLSearchParams({ state: url.searchParams.get('state')!, code: 'test-code' }).toString()
    await value('manual', { provider, input: callback.href })
    for (let i = 0; i < 100 && (await state()).busy; i++) await wait(5)
  }
  async function signIn() {
    await finishLogin()
    assert.deepEqual(((await state()).accounts as { key: string }[]).map(account => account.key), [key])
  }
  tokenFails = true
  await finishLogin()
  const failed = await state()
  assert.match(String(failed.detail), /sign-in failed \(HTTP 401\)/)
  assert.ok(!JSON.stringify(failed).includes(activeClientSecret))
  tokenFails = false
  await signIn()
  await value('logout', { provider, account: key })

  const updated = await value('setGoogleOAuth', { provider, clientId, clientSecret })
  assert.equal(updated.oauthConfigured, true)
  assert.equal(updated.oauthSource, 'settings')
  assert.doesNotMatch(JSON.stringify(updated), /settings-secret-fixture/)
  assert.equal((await rpc('setGoogleOAuth', { provider, clientId: 'different-id' })).ok, false)
  assert.equal((await rpc('setGoogleOAuth', { provider: 'codex', clear: true })).ok, false)
  await value('setProviderSettings', { provider, settings: { displayName: 'Gemini account' } })
  const settings = await value('providerSettings', { provider, force: true })
  assert.equal(settings.oauthClientSecretSet, true)
  assert.equal(settings.oauthSource, 'settings')
  assert.deepEqual(settings.settings, { displayName: 'Gemini account', oauthClientId: clientId })
  assert.doesNotMatch(JSON.stringify([settings, await state()]), /settings-secret-fixture/)
  assert.deepEqual((settings.models as { id: string }[]).map(model => model.id), ['gemini-4-carbon'])
  assert.equal((await rpc('providerSettings', { provider: 'antigravity' })).ok, false)
  const dashboard = await value<{ providers: { provider: string }[] }>('usageDashboard', {})
  assert.equal(dashboard.providers.some(row => row.provider === 'antigravity' || row.provider === provider), false)
  assert.ok(await stat(join(retired, 'open.json')))

  activeClientId = clientId
  activeClientSecret = clientSecret
  await signIn()
  assert.equal((await stat(authFilePath())).mode & 0o777, 0o600)
  assert.deepEqual((await llm.listModels(provider)).map(model => model.id), ['gemini-4-carbon'])
  const session = (await loadStore(authFilePath()))[provider]?.accounts[key]
  assert.ok(session)
  const legacy = { ...session, refreshTokenExpiresAt: 1 }
  await saveAccountSession(provider, key, { ...legacy, expiresAt: Date.now() + 3_600_000 })
  const usage = await value('usage', { provider, account: key })
  assert.deepEqual(usage.windows, [{ kind: 'monthly', usedPercent: 27.5, resetsAt: Date.UTC(2030, 0, 1) }])
  for await (const chunk of llm.stream({ provider, model: 'gemini-4-carbon', messages: [] })) {
    if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
  }
  assert.equal(refreshed, 0, 'advisory expiry must not trigger a refresh while the access token is fresh')
  assert.equal((await loadStore(authFilePath()))[provider]?.accounts[key]?.accessToken, 'old-access')
  await saveAccountSession(provider, key, legacy)
  for await (const chunk of llm.stream({ provider, model: 'gemini-4-carbon', messages: [] })) {
    if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
  }
  assert.equal(refreshed, 1, 'requests refresh five minutes before the access token expires')
  await value('logout', { provider, account: key })
  assert.equal(revoked, 0)
  assert.deepEqual((await state()).accounts, [])
  await signIn()
  await value('logout', { provider, account: key, revoke: true })
  assert.equal(revoked, 1)
  await signIn()
  revokeFails = true
  const result = await value('logout', { provider, account: key, revoke: true })
  assert.match(String(result.warning), /could not revoke/)
  assert.equal(revoked, 2)
  assert.deepEqual((await state()).accounts, [])
  const cleared = await value('setGoogleOAuth', { provider, clear: true })
  assert.equal(cleared.oauthConfigured, true)
  assert.equal(cleared.oauthSource, 'default')
  assert.equal(cleared.oauthClientId, undefined)
  assert.ok(!JSON.stringify(cleared).includes(GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET))
})

test('Google OAuth RPC exposes the next source after clearing, or reports the missing field', async t => {
  const configPair = { clientId: 'config-id', clientSecret: 'config-secret' }
  const envPair = ['env-id', 'env-secret']
  const cases: {
    name: string
    config?: GoogleAiUltraConfig
    env?: (string | undefined)[]
    saved?: { oauthClientId?: string; oauthClientSecret?: string }
    missing?: string
  }[] = [
    { name: 'config', config: configPair, env: envPair },
    { name: 'env', env: envPair },
    { name: 'partial settings', saved: { oauthClientSecret: 'partial-secret' }, missing: 'OAuth Client ID' },
    { name: 'partial config', config: { clientId: 'config-id' }, missing: 'googleAiUltra.clientSecret' },
    { name: 'partial env', env: [undefined, envPair[1]], missing: 'GOOGLE_AI_ULTRA_CLIENT_ID' },
  ]
  for (const { name, config, env = [], saved, missing } of cases) {
    await t.test(name, async t => {
      const dir = await mkdtemp(join(tmpdir(), 'google-oauth-source-'))
      const envValues = { DSH_HOME: dir, GOOGLE_AI_ULTRA_CLIENT_ID: env[0], GOOGLE_AI_ULTRA_CLIENT_SECRET: env[1] }
      const previousEnv = Object.keys(envValues).map(key => [key, process.env[key]] as const)
      let runtime: ReturnType<Context['plugin']> | undefined
      t.after(async () => {
        await runtime?.dispose()
        for (const [key, previous] of previousEnv) {
          if (previous === undefined) delete process.env[key]; else process.env[key] = previous
        }
        await rm(dir, { recursive: true, force: true })
      })
      for (const [key, value] of Object.entries(envValues)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value
      }
      if (saved) {
        const plugins = dirname(authFilePath())
        await mkdir(plugins, { recursive: true })
        await writeFile(join(plugins, 'provider-settings.json'), JSON.stringify({ providers: { [provider]: saved }, toolHistory: [] }))
      }
      const ctx = new Context()
      new LlmRuntime(ctx)
      const fake = createFakeConnection()
      ctx.provide('connection', fake.connection)
      runtime = ctx.plugin(plugin, { providers: [provider], ...(config ? { googleAiUltra: config } : {}) })
      await runtime
      const rpc = (endpoint: string, payload = {}) => fake.handler(endpoint, payload, new AbortController().signal)
      const value = async <T = GoogleOAuthView>(endpoint: string, payload = {}) => {
        const result = await rpc(endpoint, payload)
        assert.ok(result.ok, !result.ok ? result.error.message : undefined)
        return result.value as T
      }
      if (!missing) {
        const updated = await value('setGoogleOAuth', { provider, clientId: 'settings-id', clientSecret: 'settings-secret' })
        assert.equal(updated.oauthSource, 'settings')
        const cleared = await value('setGoogleOAuth', { provider, clientId: '', clientSecret: '' })
        assert.equal(cleared.oauthSource, name)
        assert.equal(cleared.oauthConfigured, true)
      }
      const settings = await value<GoogleOAuthView & { settings: unknown }>('providerSettings', { provider })
      const status = (await value<{ providers: Record<string, GoogleOAuthView> }>('status')).providers[provider]
      for (const view of [settings, status]) {
        assert.equal(view.oauthConfigured, !missing)
        assert.equal(view.oauthSource, missing ? undefined : name)
        assert.equal(view.oauthClientId, undefined)
        if (missing) assert.ok(view.oauthError?.includes(`missing ${missing}`))
        else assert.equal(view.oauthError, undefined)
        const serialized = JSON.stringify(view)
        for (const secret of [configPair.clientSecret, envPair[1], 'settings-secret', 'partial-secret', GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET]) {
          assert.ok(!serialized.includes(secret))
        }
      }
      assert.deepEqual(settings.settings, {})
      if (missing) {
        const login = await rpc('login', { provider })
        assert.ok(!login.ok)
        assert.equal(login.error.code, 'bad-request')
        assert.equal(login.error.message, status.oauthError)
      }
    })
  }
})
