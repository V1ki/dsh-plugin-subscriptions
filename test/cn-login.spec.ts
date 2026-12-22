/**
 * 国产订阅登录：Kimi Code 设备码、Qwen Code 设备码、GLM Coding Plan（ZCode
 * 服务器中转轮询 + 套餐 Key 铸造）。全部使用注入的 fetch，不访问网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as plugin from '../src/index.js'
import { glmReasoning, kimiReasoning, qwenReasoning } from '../src/index.js'
import './keep-alive.js'
import { DeviceFlowManager, type DeviceAttempt } from '../src/auth/device-flow.js'
import { OAuthFlowManager } from '../src/auth/oauth-flow.js'
import {
  completeKimiLogin,
  fetchKimiModels,
  isKimiPermanentRefreshError,
  KIMI_API_BASE,
  kimiDeviceFlow,
  refreshKimi,
} from '../src/auth/kimi.js'
import {
  parseQwenApiKey,
  QWEN_STANDARD_BASE,
  QWEN_TOKEN_PLAN_BASE,
  QWEN_USER_AGENT,
  qwenSessionFromKey,
  refreshQwen,
} from '../src/auth/qwen.js'
import { OAuthEndpointError } from '../src/providers/common.js'
import { isGlmPermanentRefreshError, mintKey, refreshGlm, startGlmLogin } from '../src/auth/zcode.js'
import { accountKeyOf, listAccounts, saveAccountSession } from '../src/auth/store.js'
import type { GlmSession, KimiSession, QwenSession } from '../src/auth/store.js'

/** A fetch stub replaying one response queue per URL and recording calls. */
function stubFetch(script: Record<string, unknown[]>): {
  fetchFn: typeof fetch
  calls: { url: string; init?: RequestInit }[]
} {
  const queues = new Map(Object.entries(script).map(([url, responses]) => [url, [...responses]]))
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(init === undefined ? { url } : { url, init })
    const queue = queues.get(url)
    if (queue === undefined || queue.length === 0) {
      return Promise.reject(new Error(`unexpected fetch to ${url}`))
    }
    const payload = queue.shift()
    if (payload instanceof Error) return Promise.reject(payload)
    if (payload instanceof Response) return Promise.resolve(payload)
    const record = payload as { status?: number; body?: unknown }
    return Promise.resolve(new Response(JSON.stringify(record.body ?? {}), { status: record.status ?? 200 }))
  }) as typeof fetch
  return { fetchFn, calls }
}

/** Minimal unsigned JWT, enough for the claim reader. */
function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`
}

const KIMI_DEVICE = 'https://auth.kimi.com/api/oauth/device_authorization'
const KIMI_TOKEN = 'https://auth.kimi.com/api/oauth/token'

test('kimi: device flow is form-encoded, carries the client device headers, and prefers the complete URL', async () => {
  const flow = await kimiDeviceFlow()
  assert.equal(flow.deviceCodeUrl, KIMI_DEVICE)
  assert.equal(flow.tokenUrl, KIMI_TOKEN)
  assert.equal(flow.preferCompleteUri, true)
  assert.equal(flow.scope, undefined)
  assert.equal(flow.headers?.['x-msh-platform'], 'kimi_code_cli')
  assert.match(flow.headers?.['x-msh-device-id'] ?? '', /^[0-9a-f-]{32,36}$/i)

  const { fetchFn, calls } = stubFetch({
    [KIMI_DEVICE]: [{
      status: 200,
      body: {
        device_code: 'dc', user_code: 'WDJB-MJHT',
        verification_uri: 'https://kimi.com/device',
        verification_uri_complete: 'https://kimi.com/device?user_code=WDJB-MJHT',
        interval: 0.01, expires_in: 60,
      },
    }],
    [KIMI_TOKEN]: [
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 200, body: { access_token: 'at', refresh_token: 'rt', expires_in: 60, token_type: 'Bearer' } },
    ],
  })
  const manager = new DeviceFlowManager()
  const attempt = await manager.start('kimi', { ...flow, fetchFn })
  assert.equal(attempt.verificationUrl, 'https://kimi.com/device?user_code=WDJB-MJHT')
  assert.equal(attempt.userCode, 'WDJB-MJHT')
  const tokens = await attempt.waitTokens()
  assert.equal(tokens.accessToken, 'at')
  assert.equal(tokens.refreshToken, 'rt')
  assert.equal(tokens.expiresIn, 60)

  const body = new URLSearchParams(String(calls[0]?.init?.body))
  assert.equal(body.get('client_id'), '17e5f671-d194-4dfb-9706-5516cb48c098')
  assert.equal(body.get('scope'), null)
  assert.equal((calls[0]?.init?.headers as Record<string, string>)['x-msh-platform'], 'kimi_code_cli')
})

test('kimi: a completed grant becomes an account-keyed session and requires the refresh token', () => {
  const session = completeKimiLogin({
    accessToken: jwt({ email: 'dev@example.com' }),
    refreshToken: 'rt-1',
    expiresIn: 3600,
  })
  assert.equal(session.account, 'dev@example.com')
  assert.ok(session.expiresAt > Date.now() + 3_000_000)
  assert.equal(accountKeyOf('kimi', session), 'dev@example.com')
  assert.throws(() => completeKimiLogin({ accessToken: 'at' }), /no refresh token/)
})

test('kimi: refresh posts the rotating grant and keeps the account', async () => {
  const { fetchFn, calls } = stubFetch({
    [KIMI_TOKEN]: [{ status: 200, body: { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 120 } }],
  })
  const next = await refreshKimi({ accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: 1, account: 'a@b.c' }, fetchFn)
  assert.deepEqual({ at: next.accessToken, rt: next.refreshToken, account: next.account }, { at: 'at-2', rt: 'rt-2', account: 'a@b.c' })
  assert.equal(calls[0]?.init?.redirect, 'error')
  const body = new URLSearchParams(String(calls[0]?.init?.body))
  assert.equal(body.get('grant_type'), 'refresh_token')
  assert.equal(body.get('refresh_token'), 'rt-1')
  assert.equal(body.get('client_id'), '17e5f671-d194-4dfb-9706-5516cb48c098')
})

test('kimi: only invalid_grant is a permanent refresh failure, whatever the HTTP status', async () => {
  for (const [status, code, permanent] of [
    [400, 'invalid_grant', true], [401, 'invalid_grant', true], [403, 'invalid_grant', true],
    [401, undefined, false], [403, undefined, false], [401, 'invalid_client', false], [500, undefined, false],
  ] as const) {
    const { fetchFn } = stubFetch({ [KIMI_TOKEN]: [{ status, body: { error: code } }] })
    const error: unknown = await refreshKimi({ accessToken: 'a', refreshToken: 'r', expiresAt: 1 }, fetchFn).catch((reason: unknown) => reason)
    assert.ok(error instanceof OAuthEndpointError, `HTTP ${status} ${code}`)
    assert.deepEqual([error.status, error.oauthCode, isKimiPermanentRefreshError(error)], [status, code, permanent])
  }
})

test('qwen-platform: the key product type selects the endpoint', () => {
  assert.deepEqual(parseQwenApiKey('sk-sp-abc123'), {
    key: 'sk-sp-abc123', baseURL: QWEN_TOKEN_PLAN_BASE, plan: 'Token Plan',
  })
  assert.equal(parseQwenApiKey('sk-ws-abc123').baseURL, QWEN_STANDARD_BASE)
  assert.equal(parseQwenApiKey('sk-abc123').baseURL, QWEN_STANDARD_BASE)
  assert.equal(parseQwenApiKey('  sk-sp-trimmed  ').key, 'sk-sp-trimmed')
  assert.throws(() => parseQwenApiKey('nope'), /sk-sp-/)
  assert.throws(() => parseQwenApiKey('sk-sp-\nheader'), /Invalid Qwen API key/)
  assert.match(QWEN_USER_AGENT, /^QwenCode\//)
})

test('glm: the account key distinguishes bigmodel from zai for the same email', () => {
  const base: GlmSession = {
    accessToken: 'kid.secret',
    refreshToken: 'biz',
    expiresAt: Date.now() + 3_600_000,
    station: 'bigmodel',
    account: 'dev@example.com',
  }
  assert.notEqual(accountKeyOf('glm', base), accountKeyOf('glm', { ...base, station: 'zai' }))
  assert.equal(accountKeyOf('glm', base), accountKeyOf('glm', { ...base, accessToken: 'new.secret' }))
})

test('qwen-platform: two keys on the same plan are distinct accounts', () => {
  const first = qwenSessionFromKey('sk-sp-first')
  const second = qwenSessionFromKey('sk-sp-second')
  assert.equal(first.plan, second.plan)
  assert.notEqual(accountKeyOf('qwen', first), accountKeyOf('qwen', second))
  assert.equal(accountKeyOf('qwen', qwenSessionFromKey('sk-sp-first')), accountKeyOf('qwen', first))
})

test('qwen-platform: a saved key becomes a non-expiring, plan-labelled session', async () => {
  const session = qwenSessionFromKey('sk-sp-key')
  assert.equal(session.accessToken, 'sk-sp-key')
  assert.equal(session.refreshToken, 'sk-sp-key')
  assert.equal(session.plan, 'Token Plan')
  assert.equal(session.baseURL, QWEN_TOKEN_PLAN_BASE)
  assert.match(session.account ?? '', /^Token Plan · [0-9a-f]{8}$/)
  assert.equal(accountKeyOf('qwen', session), session.account)
  assert.ok(session.expiresAt > Date.now() + 90 * 365 * 24 * 60 * 60_000)
  assert.equal(await refreshQwen(session), session)
})

const ZCODE_INIT = 'https://zcode.z.ai/api/v1/oauth/cli/init'
const ZCODE_POLL = 'https://zcode.z.ai/api/v1/oauth/cli/poll/flow-1'
const ZCODE_LOGIN = 'https://api.z.ai/api/auth/z/login'

function initEnvelope(provider: 'bigmodel' | 'zai') {
  return {
    status: 200,
    body: {
      code: 0,
      data: {
        flow_id: 'flow-1',
        poll_token: 'server-poll-token',
        authorize_url: provider === 'zai'
          ? 'https://chat.z.ai/api/oauth/authorize?client_id=x'
          : 'https://bigmodel.cn/login?appId=zcode',
        expires_at: Math.floor(Date.now() / 1000) + 300,
        server_time: Math.floor(Date.now() / 1000),
        poll_interval_sec: 0.01,
      },
    },
  }
}

/** Business-API stub: default org/project, an existing key, and its secret. */
function businessScript(host: string, opts: { keys?: unknown[] } = {}) {
  const base = `${host}/api/biz/v1/organization/org-1/projects/proj-1/api_keys`
  return {
    [`${host}/api/biz/customer/getCustomerInfo`]: [{
      status: 200,
      body: {
        code: 0,
        data: {
          organizations: [{
            organizationId: 'org-1',
            organizationName: '默认机构',
            projects: [{ projectId: 'proj-1', projectName: '默认项目' }],
          }],
        },
      },
    }],
    [base]: [
      { status: 200, body: { code: 0, data: opts.keys ?? [] } },
      { status: 200, body: { code: 0, data: { apiKey: 'created-key' } } },
    ],
    [`${base}/copy/kid`]: [{ status: 200, body: { code: 0, data: { secretKey: 'secret' } } }],
    [`${base}/copy/created-key`]: [{ status: 200, body: { code: 0, data: { secretKey: 'secret' } } }],
  }
}

test('glm(bigmodel): poll ready -> raw business token -> reuse key -> mint id.secret', async () => {
  const script = {
    [ZCODE_INIT]: [initEnvelope('bigmodel')],
    [ZCODE_POLL]: [
      { status: 200, body: { code: 0, data: { status: 'pending' } } },
      {
        status: 200,
        body: {
          code: 0,
          data: {
            status: 'ready',
            bigmodel: { access_token: 'bm-account-token' },
            user: { email: 'me@example.com' },
          },
        },
      },
    ],
    ...businessScript('https://bigmodel.cn', { keys: [{ name: 'zcode-api-key', apiKey: 'kid' }] }),
  }
  const { fetchFn, calls } = stubFetch(script)
  const attempt = await startGlmLogin('bigmodel', { fetchFn, minPollMs: 5 })
  assert.equal(attempt.authorizeUrl, 'https://bigmodel.cn/login?appId=zcode')
  const session = await attempt.wait()

  assert.equal(session.accessToken, 'kid.secret')
  assert.equal(session.refreshToken, 'bm-account-token')
  assert.equal(session.station, 'bigmodel')
  assert.equal(session.account, 'me@example.com')
  assert.equal(accountKeyOf('glm', session), JSON.stringify(['bigmodel', 'me@example.com']))

  const initCall = calls.find(call => call.url === ZCODE_INIT)
  assert.equal((initCall?.init?.headers as Record<string, string>).authorization !== undefined, true)
  assert.deepEqual(JSON.parse(String(initCall?.init?.body)), { provider: 'bigmodel' })
  const pollCall = calls.find(call => call.url === ZCODE_POLL)
  assert.equal((pollCall?.init?.headers as Record<string, string>).authorization, 'Bearer server-poll-token')
  const customer = calls.find(call => call.url === 'https://bigmodel.cn/api/biz/customer/getCustomerInfo')
  // bigmodel takes the account token verbatim, without a Bearer prefix.
  assert.equal((customer?.init?.headers as Record<string, string>).authorization, 'bm-account-token')
})

test('glm(zai): z/login exchanges the account token and creates the key when missing', async () => {
  const script = {
    [ZCODE_INIT]: [initEnvelope('zai')],
    [ZCODE_POLL]: [{
      status: 200,
      body: {
        code: 0,
        data: { status: 'ready', zai: { access_token: 'zai-account-token' }, user: { name: 'Zed' } },
      },
    }],
    [ZCODE_LOGIN]: [{ status: 200, body: { code: 0, data: { access_token: 'biz-jwt' } } }],
    ...businessScript('https://api.z.ai'),
  }
  const { fetchFn, calls } = stubFetch(script)
  const session = await (await startGlmLogin('zai', { fetchFn, minPollMs: 5 })).wait()
  assert.equal(session.accessToken, 'created-key.secret')
  assert.equal(session.refreshToken, 'biz-jwt')
  assert.equal(session.station, 'zai')
  assert.equal(session.account, 'Zed')
  const login = calls.find(call => call.url === ZCODE_LOGIN)
  assert.deepEqual(JSON.parse(String(login?.init?.body)), { token: 'zai-account-token' })
   const customer = calls.find(call => call.url === 'https://api.z.ai/api/biz/customer/getCustomerInfo')
  assert.equal((customer?.init?.headers as Record<string, string>).authorization, 'Bearer biz-jwt')
  const created = calls.find(call => call.url.endsWith('/api_keys') && call.init?.method === 'POST')
  assert.deepEqual(JSON.parse(String(created?.init?.body)), { name: 'zcode-api-key' })
})

test('glm: a business error envelope fails the login instead of storing a key', async () => {
  const script = {
    [ZCODE_INIT]: [initEnvelope('bigmodel')],
    [ZCODE_POLL]: [{
      status: 200,
      body: { code: 0, data: { status: 'ready', bigmodel: { access_token: 'tok' } } },
    }],
    'https://bigmodel.cn/api/biz/customer/getCustomerInfo': [
      { status: 200, body: { code: 1001, msg: 'Authentication parameter not received', success: false } },
      { status: 200, body: { code: 1001, msg: 'Authentication parameter not received', success: false } },
    ],
  }
  const { fetchFn } = stubFetch(script)
  const attempt = await startGlmLogin('bigmodel', { fetchFn, minPollMs: 5 })
  await assert.rejects(attempt.wait(), /customer lookup was not authorized/)
})

test('glm: no organization with a project reports "no coding plan"', async () => {
  const script = {
    [ZCODE_INIT]: [initEnvelope('bigmodel')],
    [ZCODE_POLL]: [{
      status: 200,
      body: { code: 0, data: { status: 'ready', bigmodel: { access_token: 'tok' } } },
    }],
    'https://bigmodel.cn/api/biz/customer/getCustomerInfo': [{
      status: 200,
      body: { code: 0, data: { organizations: [{ organizationId: 'org-1', projects: [] }] } },
    }],
  }
  const { fetchFn } = stubFetch(script)
  await assert.rejects(
    (await startGlmLogin('bigmodel', { fetchFn, minPollMs: 5 })).wait(),
    /no organization with a coding-plan project/,
  )
})

test('glm: cancel rejects the pending login', async () => {
  const { fetchFn } = stubFetch({
    [ZCODE_INIT]: [initEnvelope('bigmodel')],
    [ZCODE_POLL]: [{ status: 200, body: { code: 0, data: { status: 'pending' } } }],
  })
  const attempt = await startGlmLogin('bigmodel', { fetchFn, minPollMs: 50 })
  attempt.cancel()
  await assert.rejects(attempt.wait(), /login cancelled/)
})

test('glm: refresh re-mints the plan key from the stored business token', async () => {
  const base = 'https://bigmodel.cn/api/biz/v1/organization/org-1/projects/proj-1/api_keys'
  const { fetchFn, calls } = stubFetch({
    'https://bigmodel.cn/api/biz/customer/getCustomerInfo': [{
      status: 200,
      body: { code: 0, data: { organizations: [{ organizationId: 'org-1', projects: [{ projectId: 'proj-1' }] }] } },
    }],
    [base]: [
      { status: 200, body: { code: 0, data: [] } },
      { status: 200, body: { code: 0, data: { apiKey: 'fresh-key' } } },
    ],
    [`${base}/copy/fresh-key`]: [{ status: 200, body: { code: 0, data: { secretKey: 's2' } } }],
  })
  const session: GlmSession = {
    accessToken: 'old-key', refreshToken: 'bm-token', expiresAt: Date.now() + 1000, station: 'bigmodel',
  }
  const next = await refreshGlm(session, fetchFn)
  assert.equal(next.accessToken, 'fresh-key.s2')
  assert.equal(next.refreshToken, 'bm-token')
  assert.ok(next.expiresAt > Date.now() + 29 * 24 * 60 * 60_000)
  const customer = calls.find(call => call.url.endsWith('/getCustomerInfo'))
  assert.equal((customer?.init?.headers as Record<string, string>).authorization, 'bm-token')
})

test('kimi: the inference base stays the subscription endpoint', () => {
  assert.equal(KIMI_API_BASE, 'https://api.kimi.com/coding/v1')
})

test('kimi: catalog reads forbid redirects and preserve advertised efforts', async () => {
  const { fetchFn, calls } = stubFetch({
    [`${KIMI_API_BASE}/models`]: [{ body: { data: [{
      id: 'future-model', reasoning: { effort: { valid: ['low', 'high'], default: 'high' } },
    }] } }],
  })
  const [model] = await fetchKimiModels({ accessToken: 'at', refreshToken: 'rt', expiresAt: 1 }, fetchFn)
  assert.equal(calls[0]?.init?.redirect, 'error')
  assert.deepEqual(model?.efforts?.map(effort => effort.id), ['low', 'high'])
  assert.equal(model?.defaultEffort, 'high')
})

test('kimi: opaque grants reuse a proven legacy identity and keep distinct unknown accounts', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kimi-identity-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })
  const expiresAt = Date.now() + 3600_000
  await saveAccountSession('kimi', 'legacy-key', {
    accessToken: 'legacy-token', refreshToken: 'legacy-refresh', expiresAt, account: 'alice@example.com',
  })
  let loginToken = 'alice-token'
  class KimiDevice extends DeviceFlowManager {
    override async start(): Promise<DeviceAttempt> {
      const accessToken = loginToken
      return {
        verificationUrl: 'https://kimi.com/device', userCode: 'test-code',
        waitToken: async () => accessToken,
        waitTokens: async () => ({ accessToken, refreshToken: `${accessToken}-refresh` }),
        cancel() {},
      }
    }
  }
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    calls.push(url)
    const auth = new Headers(init.headers).get('authorization')
    return Response.json(auth === 'Bearer alice-token' && url.endsWith('/usages')
      ? { user: { email: 'alice@example.com' } } : {})
  })
  const authChanges: (string | undefined)[] = []
  const controller = new plugin.SubscriptionsAuthController(
    new OAuthFlowManager(), new KimiDevice(), (_provider, key) => authChanges.push(key), () => undefined,
  )
  await controller.login('kimi')
  await controller.settled('kimi')
  assert.deepEqual(authChanges, ['legacy-key'])
  assert.deepEqual(calls, [`${KIMI_API_BASE}/me`, `${KIMI_API_BASE}/usages`])
  for (const token of ['unknown-one', 'unknown-two', 'unknown-two']) {
    loginToken = token
    await controller.login('kimi')
    await controller.settled('kimi')
  }
  const accounts = await listAccounts('kimi')
  assert.equal(accounts.length, 3)
  assert.deepEqual(accounts.map(entry => entry.session.accessToken).sort(), ['alice-token', 'unknown-one', 'unknown-two'])
  assert.equal(authChanges[2], authChanges[3])
  assert.notEqual(authChanges[1], authChanges[2])
})

test('GLM account status distinguishes stations for the same email', async t => {
  const home = await mkdtemp(join(tmpdir(), 'glm-stations-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })
  for (const station of ['bigmodel', 'zai'] as const) {
    const session: GlmSession = {
      station, account: 'me@example.com', accessToken: 'key', refreshToken: 'biz', expiresAt: Date.now() + 3600_000,
    }
    await saveAccountSession('glm', accountKeyOf('glm', session), session)
  }
  const controller = new plugin.SubscriptionsAuthController(
    new OAuthFlowManager(), new DeviceFlowManager(), () => {}, () => undefined,
  )
  const status = await controller.status('glm')
  assert.deepEqual(status.accounts.map(({ account, plan }) => [account, plan]), [
    ['me@example.com', 'bigmodel'], ['me@example.com', 'zai'],
  ])
})

test('GLM startup cancelled before init returns never starts polling', async t => {
  const initialized = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<AbortSignal>()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls += 1
    assert.equal(url, ZCODE_INIT)
    requested.resolve(init.signal!)
    return initialized.promise
  })
  const controller = new plugin.SubscriptionsAuthController(
    new OAuthFlowManager(), new DeviceFlowManager(), () => assert.fail('cancelled login changed auth'), () => undefined,
  )
  const login = controller.login('glm')
  const signal = await requested.promise
  await assert.rejects(controller.login('glm'), /already in progress/)
  await controller.cancel('glm')
  assert.equal(signal.aborted, true)
  initialized.resolve(Response.json(initEnvelope('bigmodel').body))
  await assert.rejects(login, /login cancelled/)
  assert.equal((await controller.status('glm')).busy, false)
  assert.equal(calls, 1)
})

test('GLM accepts HTTPS authorization URLs and encodes each poll flow ID as one segment', async () => {
  const init = initEnvelope('bigmodel').body
  const invalid = stubFetch({
    [ZCODE_INIT]: [{ body: { ...init, data: { ...init.data, authorize_url: 'http://example.invalid/verify' } } }],
  })
  await assert.rejects(startGlmLogin('bigmodel', { fetchFn: invalid.fetchFn }), /HTTPS URL/)
  assert.equal(invalid.calls.length, 1)

  const flowId = 'flow/with space'
  const pollUrl = `https://zcode.z.ai/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`
  const valid = stubFetch({
    [ZCODE_INIT]: [{ body: { ...init, data: { ...init.data, flow_id: flowId } } }],
    [pollUrl]: [{ body: { code: 0, data: { status: 'failed' } } }],
  })
  const attempt = await startGlmLogin('bigmodel', { fetchFn: valid.fetchFn, minPollMs: 1 })
  await assert.rejects(attempt.wait(), /declined/)
  assert.equal(valid.calls[1]?.url, pollUrl)
})

test('GLM key copy tolerates an empty secret only for bigmodel and propagates other failures', async () => {
  const host = 'https://bigmodel.cn'
  const copy = `${host}/api/biz/v1/organization/org-1/projects/proj-1/api_keys/copy/kid`
  const keys = [{ name: 'zcode-api-key', apiKey: 'kid' }]
  const script = () => businessScript(host, { keys })
  const empty = stubFetch({ ...script(), [copy]: [{ body: { code: 0, data: {} } }] })
  assert.equal(await mintKey('bigmodel', 'business', empty.fetchFn), 'kid')
  const noContent = stubFetch({ ...script(), [copy]: [new Response(null, { status: 204 })] })
  assert.equal(await mintKey('bigmodel', 'business', noContent.fetchFn), 'kid')
  for (const [reply, message] of [
    [{ status: 403, body: {} }, /HTTP 403/],
    [new Error('offline'), /offline/],
  ] as const) {
    const { fetchFn } = stubFetch({ ...script(), [copy]: [reply] })
    await assert.rejects(mintKey('bigmodel', 'business', fetchFn), message)
  }
  const start = stubFetch(script())
  const controller = new AbortController()
  const fetchFn: typeof fetch = async (input, init) => {
    if (String(input) === copy) {
      controller.abort(new Error('cancelled during copy'))
      return Response.json({ code: 0, data: {} })
    }
    return start.fetchFn(input, init)
  }
  await assert.rejects(mintKey('bigmodel', 'business', fetchFn, controller.signal), /cancelled during copy/)

  const zaiHost = 'https://api.z.ai'
  const zaiCopy = copy.replace(host, zaiHost)
  const zai = stubFetch({ ...businessScript(zaiHost, { keys }), [zaiCopy]: [{ body: { code: 0, data: {} } }] })
  await assert.rejects(mintKey('zai', 'business', zai.fetchFn), /key secret required/)
})

test('GLM key-copy auth envelopes trigger Bearer retry and permanent failure when rejected again', async () => {
  const host = 'https://bigmodel.cn'
  const copy = `${host}/api/biz/v1/organization/org-1/projects/proj-1/api_keys/copy/kid`
  const keys = [{ name: 'zcode-api-key', apiKey: 'kid' }]
  for (const code of [1000, '1001', 401]) {
    const script = Object.fromEntries(Object.entries(businessScript(host, { keys }))
      .map(([url, responses]) => [url, [responses[0], responses[0]]]))
    const unauthorized = { body: { code, success: false } }
    const recovered = stubFetch({
      ...script, [copy]: [unauthorized, { body: { code: 0, data: { secretKey: 'secret' } } }],
    })
    assert.equal(await mintKey('bigmodel', 'business', recovered.fetchFn), 'kid.secret')
    assert.deepEqual(recovered.calls.filter(call => call.url === copy)
      .map(call => new Headers(call.init?.headers).get('authorization')), ['business', 'Bearer business'])

    const permanent = stubFetch({ ...script, [copy]: [unauthorized, unauthorized] })
    await assert.rejects(mintKey('bigmodel', 'business', permanent.fetchFn), isGlmPermanentRefreshError)
  }
})

test('host integration: the three routes register and stay catalog-empty until login', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cn-routes-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  ctx.provide('tools', { register: () => () => {} })
  const runtime = ctx.plugin(plugin, {
    providers: ['kimi', 'glm', 'qwen'],
    pool: { enabled: false },
    glm: { station: 'zai' },
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 50))
    const providers = llm.listProviders()
    assert.deepEqual(providers.map(provider => provider.id), ['kimi', 'glm', 'qwen'])
    assert.deepEqual(providers.map(provider => provider.name), ['Kimi Code', 'GLM Coding Plan', 'Qwen 千问AI平台'])
    // No account yet: a subscription route advertises nothing rather than a
    // catalog the user cannot call.
    assert.deepEqual(await llm.listModels('kimi'), [])
    assert.deepEqual(await llm.listModels('glm'), [])
    assert.deepEqual(await llm.listModels('qwen'), [])
  } finally {
    await runtime.dispose()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('glm: an unauthorized business envelope is a permanent refresh failure', async () => {
  const { fetchFn } = stubFetch({
    'https://bigmodel.cn/api/biz/customer/getCustomerInfo': [
      { status: 200, body: { code: 1001, msg: 'Authentication parameter not received', success: false } },
      { status: 200, body: { code: 1001, msg: 'Authentication parameter not received', success: false } },
    ],
  })
  const session: GlmSession = {
    accessToken: 'k', refreshToken: 'dead', expiresAt: Date.now() + 1000, station: 'bigmodel',
  }
  const error = await refreshGlm(session, fetchFn).catch(value => value)
  assert.equal(isGlmPermanentRefreshError(error), true)
})

test('glm(bigmodel): a raw-token 1001 retries provisioning with a Bearer header', async () => {
  const base = 'https://bigmodel.cn/api/biz/v1/organization/org-1/projects/proj-1/api_keys'
  const { fetchFn, calls } = stubFetch({
    'https://bigmodel.cn/api/biz/customer/getCustomerInfo': [
      { status: 200, body: { code: 1001, msg: 'Authentication parameter not received', success: false } },
      {
        status: 200,
        body: { code: 0, data: { organizations: [
          { organizationId: 'org-1', projects: [{ projectId: 'proj-1' }] },
        ] } },
      },
    ],
    [base]: [{ status: 200, body: { code: 0, data: [{ name: 'zcode-api-key', apiKey: 'kid' }] } }],
    [`${base}/copy/kid`]: [{ status: 200, body: { code: 0, data: { secretKey: 's' } } }],
  })
  assert.equal(await mintKey('bigmodel', 'bm-token', fetchFn), 'kid.s')
  const customerCalls = calls.filter(call => call.url.endsWith('/getCustomerInfo'))
  assert.equal((customerCalls[0]?.init?.headers as Record<string, string>).authorization, 'bm-token')
  assert.equal((customerCalls[1]?.init?.headers as Record<string, string>).authorization, 'Bearer bm-token')
})

test('reasoning configs: the advertised efforts and wire fields match the vendor APIs', () => {
  assert.deepEqual(kimiReasoning('k3')?.efforts.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(kimiReasoning('k3')?.defaultEffort, 'high')
  assert.equal(kimiReasoning('kimi-for-coding')?.defaultEffort, 'max')
  assert.equal(kimiReasoning('kimi-for-coding-highspeed'), undefined)
  assert.deepEqual(kimiReasoning('k3')?.body('low'), { reasoning_effort: 'low' })

  assert.deepEqual(glmReasoning('glm-5.3')?.body('max'), {
    thinking: { type: 'enabled' },
    reasoning_effort: 'max',
  })
  assert.equal(glmReasoning('glm-5.3-flash')?.defaultEffort, 'max')
  assert.deepEqual(glmReasoning('glm-5.4')?.efforts.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(glmReasoning('glm-5.4')?.defaultEffort, 'max')
  assert.equal(glmReasoning('glm-4.7'), undefined)

  assert.deepEqual(qwenReasoning('qwen3.8-max')?.efforts.map(effort => effort.id), ['low', 'medium', 'xhigh'])
  assert.equal(qwenReasoning('qwen3.8-max')?.defaultEffort, 'xhigh')
  assert.deepEqual(qwenReasoning('qwen3.8-flash')?.body('xhigh'), { reasoning_effort: 'xhigh' })
  assert.deepEqual(qwenReasoning('qwen4-max-preview')?.efforts.map(effort => effort.id), ['low', 'medium', 'xhigh'])
  assert.equal(qwenReasoning('qwen4-max-preview')?.defaultEffort, 'xhigh')
  assert.equal(qwenReasoning('qwen3.7-plus'), undefined)
})
