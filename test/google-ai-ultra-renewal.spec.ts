/**
 * DSH never repeats a request on the Google AI Ultra route, so when the login
 * cannot be renewed for the moment, the plugin waits and tries once more itself.
 * The refresh token may be single-use: it is sent at most twice, and never
 * before the wait is over. The clock is mocked; no network.
 */

import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
import './keep-alive.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmAdapter, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GoogleAiUltraSession } from '../src/auth/store.js'
import { accountModelId } from '../src/providers/account-preferences.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'
import { generateDpopKey } from '../src/providers/google-ai-ultra-dpop.js'
import { GOOGLE_ALLOWANCE_LIMIT_CODE } from '../src/providers/google-ai-ultra-errors.js'
import { GOOGLE_AI_ULTRA_MODELS } from '../src/providers/google-ai-ultra-models.js'
import { GOOGLE_AI_ULTRA_PREEMPT_MS, isGoogleAiUltraPermanentRefreshError, refreshGoogleAiUltra } from '../src/providers/google-ai-ultra-oauth.js'
import { GoogleAiUltraAdapter } from '../src/providers/google-ai-ultra.js'
import { poolKey } from '../src/providers/pool-family.js'
import { PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import { PoolAdapter } from '../src/providers/pool.js'
import { freshToken, HELLO, HOUR_MS, json, offline, unavailable, withPlugin } from './plugin-world.js'
import type { MountOptions, ProviderRow, Reply, World } from './plugin-world.js'
import { MINUTE, SECOND, settle } from './pool-scenario.js'

const provider = 'google-ai-ultra'
const model = GOOGLE_AI_ULTRA_MODELS[0].id
/** More than any margin that the plugin adds to the wait, and less than a wait itself. */
const MARGIN = 5 * SECOND
const dpopKey = await generateDpopKey()

const events = (...payloads: object[]) => new Response(payloads.map(payload => `data: ${JSON.stringify(payload)}\n\n`).join(''))
const TEXT = [
  { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
  { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'ok' } },
]
const served: Reply = () => events(...TEXT, { event_type: 'step.stop', index: 0 }, { event_type: 'interaction.completed', interaction: { status: 'completed' } })
const brokenMidway: Reply = () => events(...TEXT)
const limitedMidway: Reply = async () => new Response(await events(...TEXT).text() + 'event: error\ndata: {"code":"too_many_requests","message":"slow down"}\n\n')
const refused: Reply = () => json({}, 401)
const revoked: Reply = () => json({ error: 'invalid_grant' }, 400)
const limited = (seconds: string): Reply => () => json({}, 429, { 'retry-after': seconds })
const status = (code: number): Reply => () => json({}, code)

/** Answers from a script; the last one repeats, so that a request too many is counted instead of failing. */
function scripted(replies: Reply[]): Reply {
  let next = 0
  return (account, url) => replies[Math.min(next++, replies.length - 1)](account, url)
}

/** The adapter over in-memory accounts whose access tokens run out at the given distance from now. */
function bench(token: Reply[], answers: Reply[], accounts: Record<string, number> = { alpha: -1 }, options: Partial<ConstructorParameters<typeof GoogleAiUltraAdapter>[0]> = {}) {
  const start = Date.now()
  const stored = new Map(Object.entries(accounts).map(([key, leftMs]): [string, GoogleAiUltraSession] =>
    [key, { accessToken: `at-${key}`, refreshToken: `rt-${key}`, expiresAt: start + leftMs, sub: key, dpopKey }]))
  /** When which refresh token was sent, and which access token asked for a model. */
  const sent: { token: string; at: number }[] = []
  const asked: string[] = []
  const waits: number[] = []
  const [renew, respond] = [scripted(token), scripted(answers)]
  const tokens = new AccountTokenManager<GoogleAiUltraSession>({
    provider, displayName: 'Google AI Ultra', io: {
      list: async () => [...stored].map(([key, session]) => ({ key, session })),
      get: async account => account === undefined ? [...stored.values()][0] : stored.get(account),
      save: async (account, session) => { stored.set(account, session) },
      remove: async account => { stored.delete(account) },
    },
    makeOptions: account => ({
      preemptMs: GOOGLE_AI_ULTRA_PREEMPT_MS, isPermanent: isGoogleAiUltraPermanentRefreshError,
      refresh: session => refreshGoogleAiUltra(session, { clientId: 'client', clientSecret: 'secret', source: 'config' }, async (url, init) => {
        sent.push({ token: (init?.body as URLSearchParams).get('refresh_token')!, at: Date.now() - start })
        return renew(account, String(url))
      }),
    }),
  })
  const adapter = new GoogleAiUltraAdapter({
    models: GOOGLE_AI_ULTRA_MODELS, tokens, streamIdleTimeoutMs: MINUTE,
    fetchFn: async (url, init) => {
      asked.push(new Headers(init?.headers).get('authorization')!.slice('Bearer '.length))
      return respond('', String(url))
    },
    ...options,
  })
  return { adapter, tokens, stored, sent, asked, waits }
}
/** Waiting moves the mocked clock, and is recorded. */
function skipping(t: TestContext, waits: number[]) {
  return async (ms: number) => {
    waits.push(ms)
    // Time costs nothing here, so a wait without end would never finish.
    if (waits.length > 10) assert.fail('waits again and again')
    t.mock.timers.setTime(Date.now() + ms)
  }
}

/** Mock the clock. A promise timer that was imported by name follows only after the sync; `release` brings the real one back. */
function mockClock(t: TestContext): { release: () => void } {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  syncBuiltinESMExports()
  const release = () => { t.mock.timers.reset(); syncBuiltinESMExports() }
  t.after(release)
  return { release }
}

/** Let work go on until this holds; the mocked clock stands still. */
async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 2_000
  while (!condition()) {
    assert.ok(performance.now() < deadline, 'nothing happened')
    await settle()
  }
}
/** Give signatures and files time to finish, so that whatever is left waits for the mocked clock. */
async function rest(): Promise<void> {
  const end = performance.now() + 25
  await until(() => performance.now() >= end)
}
/** The result of work in the background; undefined while it is waiting. */
function track<T>(work: Promise<T>): { result?: T } {
  const session: { result?: T } = {}
  void work.then(result => { session.result = result })
  return session
}

interface Result { text: string; error?: LlmError }
async function request(adapter: Pick<LlmAdapter, 'stream'>, signal?: AbortSignal): Promise<Result> {
  let text = ''
  try {
    for await (const chunk of adapter.stream({ provider, model, messages: HELLO, ...signal === undefined ? {} : { signal } }) as AsyncIterable<StreamChunk>) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return { text }
  } catch (error) {
    assert.ok(error instanceof LlmError, String(error))
    return { text, error }
  }
}

interface Case {
  name: string
  token: Reply[]
  answers?: Reply[]
  /** Time left on the stored access token. */
  leftMs?: number
  /** The end of the request: its text, or the code of its error. */
  text?: string
  code?: string
  /** The waits that the token endpoint asked for, before the plugin's margin. */
  waits?: number[]
  sent: number
  asked: number
}
const CASES: Case[] = [
  { name: 'server error, then renewed', token: [unavailable, freshToken], text: 'ok', waits: [MINUTE], sent: 2, asked: 1 },
  { name: 'unreachable, then renewed', token: [offline, freshToken], text: 'ok', waits: [MINUTE], sent: 2, asked: 1 },
  { name: 'firewall, then renewed', token: [status(403), freshToken], text: 'ok', waits: [MINUTE], sent: 2, asked: 1 },
  { name: 'rate limit with its own wait, then renewed', token: [limited('120'), freshToken], text: 'ok', waits: [2 * MINUTE], sent: 2, asked: 1 },
  { name: 'fails twice', token: [unavailable], code: 'TRANSPORT', waits: [MINUTE], sent: 2, asked: 0 },
  { name: 'fails for now, then refused', token: [unavailable, refused], code: 'INVALID_CREDENTIAL', waits: [MINUTE], sent: 2, asked: 0 },
  { name: 'refused', token: [refused], code: 'INVALID_CREDENTIAL', sent: 1, asked: 0 },
  { name: 'revoked', token: [revoked], code: 'INVALID_CREDENTIAL', sent: 1, asked: 0 },
  // From here on a model request was made, and the wait is not for that.
  { name: 'renewed late, then broken midway', token: [unavailable, freshToken], answers: [brokenMidway], text: 'ok', code: 'TRANSPORT', waits: [MINUTE], sent: 2, asked: 1 },
  { name: 'renewed late, then HTTP 500', token: [unavailable, freshToken], answers: [status(500)], code: 'HTTP_500', waits: [MINUTE], sent: 2, asked: 1 },
  { name: 'broken midway', token: [freshToken], answers: [brokenMidway], text: 'ok', code: 'TRANSPORT', sent: 1, asked: 1 },
  { name: 'rate limit midway', token: [freshToken], answers: [limitedMidway], text: 'ok', code: 'RATE_LIMIT', sent: 1, asked: 1 },
  { name: 'no connection to the model', token: [freshToken], answers: [offline], code: 'TRANSPORT', sent: 1, asked: 1 },
  { name: 'allowance used up', token: [freshToken], answers: [limited('600')], code: GOOGLE_ALLOWANCE_LIMIT_CODE, sent: 1, asked: 1 },
  // A request refused with a 401 has produced nothing, so it may wait as well.
  { name: 'access token refused, renewal fails for now', token: [unavailable], leftMs: HOUR_MS, answers: [refused], code: 'TRANSPORT', waits: [MINUTE], sent: 2, asked: 2 },
]
for (const { name, token, answers = [served], leftMs = -1, text = '', code, waits = [], sent, asked } of CASES) {
  test(`one account, ${name}: waits ${waits.length} times, sends the token ${sent} times`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const taken: number[] = []
    const world = bench(token, answers, { alpha: leftMs }, { delay: skipping(t, taken) })
    const result = await request(world.adapter)
    assert.deepEqual({ text: result.text, code: result.error?.code, sent: world.sent.length, asked: world.asked.length, waits: taken.length },
      { text, code, sent, asked, waits: waits.length }, result.error?.message)
    for (const [index, wait] of waits.entries()) assert.ok(taken[index] > wait && taken[index] <= wait + MARGIN, `waited ${taken[index]} ms instead of ${wait}`)
    assert.ok(world.sent.every(({ at }, index) => index === 0 || at > waits[0]), JSON.stringify(world.sent))
  })
}

for (const output of [true, false]) test(`a renewal that fails ${output ? 'after' : 'before'} output runs the request ${output ? 'once' : 'twice'}`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const taken: number[] = []
  const { adapter } = bench([freshToken], [served], undefined, { delay: skipping(t, taken) })
  let runs = 0
  const text: StreamChunk = { type: 'text-delta', id: '0', text: 'x' } as never
  const seen: StreamChunk[] = []
  await assert.rejects(async () => {
    for await (const chunk of adapter.outlastRefreshFailure(async function* () {
      runs++
      if (output) yield text
      throw new LlmError('later', 'TRANSPORT', { providerRetryAfterMs: MINUTE })
    })) seen.push(chunk)
  }, /later/)
  assert.deepEqual({ runs, waits: taken.length, seen }, output ? { runs: 1, waits: 0, seen: [text] } : { runs: 2, waits: 1, seen: [] })
})

test('the log tells how long a request waits, and not for whom', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const lines: string[] = []
  const account = 'jane.doe@example.com'
  // The longest wait that is respected, although the provider asks for more.
  const world = bench([limited('3600'), freshToken], [served], { [account]: -1 }, { delay: skipping(t, []), onWarn: line => { lines.push(line) } })
  assert.deepEqual(await request(world.adapter), { text: 'ok' })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /\b302 s\b/)
  assert.doesNotMatch(lines[0], /jane|example/)
})

for (const code of [429, 503]) test(`HTTP ${code} from the model keeps its own two retries, without another round`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const taken: number[] = []
  const world = bench([freshToken], [status(code)], undefined, { delay: skipping(t, taken) })
  assert.ok((await request(world.adapter)).error !== undefined)
  assert.deepEqual({ asked: world.asked.length, waits: taken.length, sent: world.sent.length }, { asked: 3, waits: 2, sent: 1 })
})

test('the real wait outlasts the idle timeout, and the token is not sent before it is over', async t => {
  mockClock(t)
  const world = bench([unavailable, freshToken], [served], undefined, { streamIdleTimeoutMs: SECOND })
  const session = track(request(world.adapter))
  await until(() => world.sent.length === 1)
  await rest()
  for (let second = 0; second < 60; second++) { t.mock.timers.tick(SECOND - 1); await settle() }
  assert.deepEqual({ sent: world.sent.length, session }, { sent: 1, session: {} })
  t.mock.timers.tick(MARGIN)
  await until(() => session.result !== undefined)
  assert.deepEqual({ ...session, sent: world.sent.length }, { result: { text: 'ok' }, sent: 2 })
})

test('cancelling ends the wait at once', async t => {
  mockClock(t)
  const world = bench([unavailable, freshToken], [served])
  const controller = new AbortController()
  const session = track(request(world.adapter, controller.signal))
  await until(() => world.sent.length === 1)
  await rest()
  assert.deepEqual(session, {}, 'waiting')
  controller.abort()
  await until(() => session.result !== undefined)
  assert.equal(session.result?.error?.code, 'ABORTED')
  t.mock.timers.tick(2 * MINUTE)
  await rest()
  assert.deepEqual({ sent: world.sent.length, asked: world.asked.length }, { sent: 1, asked: 0 })
})

test('a pool goes to a healthy account without the wait', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const taken: number[] = []
  const world = bench([unavailable], [served], { alpha: -1, beta: HOUR_MS }, { delay: skipping(t, taken) })
  const adapters: { [provider]: AccountAwareAdapter } = { [provider]: world.adapter }
  const pool = new PoolAdapter({
    adapters, health: new PoolHealthRegistry(), usage: new PoolUsageTracker(() => undefined),
    strategy: 'priority', switchMargin: 2, defaultAccount: async () => 'alpha', tiers: {}, onWarn: () => {},
    families: async () => new Map([[poolKey(provider, model), { members: ['alpha', 'beta'].map(account => ({ provider, account, model })) }]]),
  })
  assert.deepEqual(await request(pool), { text: 'ok' })
  assert.deepEqual({ taken, asked: world.asked, sent: world.sent.map(({ token }) => token) }, { taken: [], asked: ['at-beta'], sent: ['rt-alpha'] })
})

const GOOGLE: ProviderRow = { provider, builtin: model, live: model, uncheckedEffort: 'ultra', session: { sub: 'subject', dpopKey } }

/** The installed plugin on a mocked clock, starting with expired access tokens. */
async function mounted(t: TestContext, options: MountOptions, run: (world: World) => Promise<void>): Promise<void> {
  await withPlugin(GOOGLE, { expiresAt: Date.now() - HOUR_MS, other: served, ...options }, async world => {
    const { release } = mockClock(t)
    // The harness waits on the real clock when it shuts down.
    try { await run(world) } finally { release() }
  })
}
const renewals = (world: World, account?: string) => world.server.hits.filter(hit => hit.endpoint === 'token' && (account === undefined || hit.account === account))
const requests = (world: World) => world.server.asked('other')
async function advance(t: TestContext, ms: number): Promise<void> {
  t.mock.timers.tick(ms)
  await rest()
}

const ROUTES: { name: string; options: MountOptions; id?: string }[] = [
  { name: 'pool', options: {} },
  { name: 'pool without cooldowns', options: { config: { pool: { cooldown: false } } } },
  { name: 'route without a pool', options: { config: { pool: { enabled: false } } } },
  { name: 'independent account entry', options: { settings: { accounts: { alpha: { independentEntry: true } } } }, id: accountModelId('alpha', model) },
]
for (const { name, options, id } of ROUTES) {
  test(`${name}: requests wait for the renewal and are served, also one that starts during the wait`, async t => {
    await mounted(t, { ...options, token: scripted([unavailable, freshToken]) }, async world => {
      const first = track(world.ask(id ?? model))
      await until(() => renewals(world).length === 1)
      await rest()
      await advance(t, 40 * SECOND)
      const second = track(world.ask(id ?? model))
      await rest()
      await advance(t, 19 * SECOND)
      assert.deepEqual([first.result, second.result, renewals(world).length], [undefined, undefined, 1], 'both wait')
      await advance(t, SECOND + MARGIN)
      await until(() => first.result !== undefined && second.result !== undefined)
      assert.deepEqual([first.result, second.result], [{ text: 'ok' }, { text: 'ok' }])
      const [before, after, ...more] = renewals(world).map(({ at }) => at)
      assert.ok(after - before > MINUTE && more.length === 0)
    })
  })

  test(`${name}: a second failure is reported, and not tried again`, async t => {
    await mounted(t, { ...options, token: unavailable }, async world => {
      const session = track(world.ask(id ?? model))
      await until(() => renewals(world).length === 1)
      await rest()
      await advance(t, MINUTE + MARGIN)
      await until(() => session.result !== undefined)
      assert.equal(session.result?.failure?.code, 'TRANSPORT')
      assert.match(session.result.failure.message, /HTTP 503/)
      await advance(t, 10 * MINUTE)
      assert.deepEqual([renewals(world).length, requests(world)], [2, 0])
    })
  })

  test(`${name}: cancelling ends the wait at once`, async t => {
    await mounted(t, { ...options, token: unavailable }, async world => {
      const controller = new AbortController()
      const session = track((async () => {
        for await (const _ of world.route.stream({ provider, model: id ?? model, messages: HELLO, signal: controller.signal })) { /* drain */ }
      })().then(() => 'finished', (error: Error & { code?: string }) => error.code ?? error.name))
      await until(() => renewals(world).length === 1)
      await rest()
      assert.deepEqual(session, {}, 'waiting')
      controller.abort()
      await until(() => session.result !== undefined)
      // DSH reports a cancelled turn for either, because the signal was aborted.
      assert.ok(['ABORTED', 'AbortError'].includes(session.result!), session.result)
      await advance(t, 2 * MINUTE)
      assert.deepEqual([renewals(world).length, requests(world)], [1, 0])
    })
  })
}

test('Refresh of the model list ends the block of a refused login, although the list is fixed', async t => {
  await mounted(t, { token: scripted([refused, freshToken]) }, async world => {
    for (const when of ['refused', 'blocked']) assert.equal((await world.ask(model)).failure?.code, 'INVALID_CREDENTIAL', when)
    assert.equal(renewals(world).length, 1)
    await world.rpc('providerSettings', { force: true })
    assert.deepEqual(await world.ask(model), { text: 'ok' })
    assert.equal(renewals(world).length, 2)
  })
})

test('two accounts: a healthy one serves at once', async t => {
  await mounted(t, { accounts: ['alpha', 'beta'], token: (account, url) => (account === 'alpha' ? unavailable : freshToken)(account, url) }, async world => {
    const session = track(world.ask(model))
    await until(() => session.result !== undefined)
    assert.deepEqual(session.result, { text: 'ok' })
    assert.deepEqual(renewals(world).map(({ account }) => account), ['alpha', 'beta'])
  })
})

test('two accounts that fail for now: the request waits for the first that may try again, and no token is sent early', async t => {
  const token = { alpha: scripted([limited('240'), freshToken]), beta: scripted([unavailable, freshToken]) }
  await mounted(t, { accounts: ['alpha', 'beta'], token: (account, url) => token[account as keyof typeof token](account, url) }, async world => {
    const session = track(world.ask(model))
    await until(() => renewals(world).length === 2)
    await rest()
    await advance(t, MINUTE - SECOND)
    assert.deepEqual([session.result, renewals(world).length], [undefined, 2])
    await advance(t, SECOND + MARGIN)
    await until(() => session.result !== undefined)
    assert.deepEqual(session.result, { text: 'ok' })
    assert.deepEqual([renewals(world, 'alpha').length, renewals(world, 'beta').length], [1, 2])
  })
})
