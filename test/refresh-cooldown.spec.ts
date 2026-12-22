/**
 * A failed token refresh blocks its account for as long as the reason lasts:
 * about a minute for a network or server problem, a day for a lost login. The
 * managers and pools are the real ones, over an in-memory store. Only Date is
 * mocked, and the global fetch is stubbed: no sleeps, no network.
 */

import { after, afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import './keep-alive.js'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { isKimiPermanentRefreshError, refreshKimi } from '../src/auth/kimi.js'
import type { ProviderId } from '../src/auth/store.js'
import { isGlmPermanentRefreshError, refreshGlm } from '../src/auth/zcode.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'
import { isClaudePermanentRefreshError, refreshClaude } from '../src/providers/claude.js'
import { codexRateLimitReset, isCodexPermanentRefreshError, refreshCodex } from '../src/providers/codex.js'
import { mapFetchFailure, OAuthEndpointError, TokenRefreshError } from '../src/providers/common.js'
import type { IdleWatchdog } from '../src/providers/common.js'
import { isCopilotPermanentRefreshError, refreshCopilot } from '../src/providers/copilot.js'
import { generateDpopKey } from '../src/providers/google-ai-ultra-dpop.js'
import { isGoogleAiUltraPermanentRefreshError, refreshGoogleAiUltra } from '../src/providers/google-ai-ultra-oauth.js'
import type { GoogleAiUltraCredentials } from '../src/providers/google-ai-ultra-oauth.js'
import { isGrokPermanentRefreshError, refreshGrok } from '../src/providers/grok.js'
import { ImageAccountPool } from '../src/providers/image-pool.js'
import { poolKey } from '../src/providers/pool-family.js'
import { accountKey, classifyPoolFailure, memberKey, PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import { PoolAdapter } from '../src/providers/pool.js'

const NOW = Date.UTC(2030, 0, 1)
const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// Proxy settings and device ids are read from here instead of the user's home.
const home = mkdtempSync(join(tmpdir(), 'refresh-cooldown-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home
after(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})
beforeEach(() => { mock.timers.enable({ apis: ['Date'], now: NOW }) })
afterEach(() => { mock.timers.reset(); mock.restoreAll() })

/** Move the clock to this long after the start of the test. */
const at = (ms: number) => { mock.timers.setTime(NOW + ms) }

interface Session { accessToken: string; refreshToken: string; expiresAt: number }
/** A login whose access token lives for `ttlMs`; the refresh token names the account. */
const login = (account: string, ttlMs: number): Session =>
  ({ accessToken: `at-${account}`, refreshToken: `rt-${account}`, expiresAt: Date.now() + ttlMs })
const expired = (account: string) => login(account, -1)
const fresh = (account: string) => login(account, 30 * DAY)

interface RefreshHooks {
  refresh: (session: Session) => Promise<Session>
  isPermanent: (error: unknown) => boolean
}

/** The real account token manager over an in-memory store. */
function memoryTokens(provider: ProviderId, sessions: Record<string, Session>, hooks: RefreshHooks) {
  const stored = new Map(Object.entries(sessions))
  /** Set `error` to make every save fail; `tried` is the access token of every session it was asked to save. */
  const disk: { error?: Error; tried: string[] } = { tried: [] }
  /** What the plugin does once an account's login was renewed. */
  const onRenewed: ((account: string) => void)[] = []
  const tokens = new AccountTokenManager<Session>({
    provider, displayName: 'Test', makeOptions: () => ({ preemptMs: MINUTE, ...hooks }),
    onAccountRenewed: account => { for (const listener of onRenewed) listener(account) },
    io: {
      list: async () => [...stored].map(([key, session]) => ({ key, session })),
      get: async account => account === undefined ? [...stored.values()][0] : stored.get(account),
      save: async (account, session) => {
        disk.tried.push(session.accessToken)
        if (disk.error !== undefined) throw disk.error
        stored.set(account, session)
      },
      remove: async account => { stored.delete(account) },
    },
  })
  return { tokens, stored, disk, onRenewed }
}

/** A provider whose refresh fails for the tokens listed in `failures`; `sent` is every refresh token it received. */
function world(failures: Record<string, unknown>, sessions: Record<string, Session> = { a: expired('a'), b: fresh('b') }) {
  const sent: string[] = []
  return { failures, sent, ...memoryTokens('codex', sessions, {
    refresh: async ({ refreshToken }) => {
      sent.push(refreshToken)
      await Promise.resolve()
      if (failures[refreshToken] !== undefined) throw failures[refreshToken]
      return fresh(`${refreshToken.slice('rt-'.length)}+`)
    },
    isPermanent: error => error instanceof OAuthEndpointError && error.oauthCode === 'invalid_grant',
  }) }
}
type World = ReturnType<typeof world>

interface AdapterScript {
  /** Rate-limits an account for that long. */
  limits: Record<string, number>
  /** `account/model` whose stored access token the provider answers with 401; renewing the login helps. */
  refused: string[]
  /** Runs between that 401 and the renewal. */
  onRefused: () => void
}

/** Answers with the name of the account that served. */
class TokenAdapter extends LlmAdapter implements AccountAwareAdapter {
  constructor(private readonly tokens: World['tokens'], private readonly script: AdapterScript) { super() }
  resolveOwnModel(provider: string, id: string): Promise<LlmResolvedModelInfo> { return Promise.resolve({ provider, id, name: id }) }
  listOwnModels(): Promise<readonly LlmModelInfo[]> { return Promise.resolve([]) }
  clearAccountCatalog(): void {}
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> { return this.streamAccount(options, 'a') }
  async *streamAccount({ model }: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    const { limits, refused, onRefused } = this.script
    if (limits[account] !== undefined) throw new LlmError('limited', 'RATE_LIMIT', { providerRetryAfterMs: limits[account] })
    const { accessToken } = await this.tokens.session(account)
    if (refused.includes(`${account}/${model}`) && accessToken === `at-${account}`) {
      onRefused()
      await this.tokens.session(account, true)
    }
    yield { type: 'text-delta', index: 0, text: account }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function chatPool(
  { tokens, onRenewed }: World, accounts = ['a', 'b'],
  { cooldown = true, limits = {}, refused = [], onRefused = () => {} }: Partial<AdapterScript> & { cooldown?: boolean } = {},
) {
  const health = new PoolHealthRegistry({ enabled: cooldown })
  onRenewed.push(account => { health.clearRefreshBlocks('codex', account) })
  const pool = new PoolAdapter({
    adapters: { codex: new TokenAdapter(tokens, { limits, refused, onRefused }) }, health, usage: new PoolUsageTracker(() => undefined),
    strategy: 'priority', switchMargin: 2, defaultAccount: async () => accounts[0], tiers: {}, onWarn: () => {},
    families: async () => new Map(['m', 'n'].map(model => [poolKey('codex', model), { members: accounts.map(account => ({ provider: 'codex' as const, account, model })) }])),
  })
  return {
    health,
    /** The account that served one request. */
    async ask(model = 'm'): Promise<string> {
      let text = ''
      for await (const chunk of pool.stream({ provider: 'codex', model, messages: [] })) if (chunk.type === 'text-delta') text += chunk.text
      return text
    },
    /** How much longer the account is skipped for the model. */
    blockMs: (account: string, model = 'm') => (health.blockingRecords('codex', account, model).at(-1)?.unavailableUntil ?? Date.now()) - Date.now(),
  }
}

/** The LlmError a promise fails with. */
async function failure(work: Promise<unknown>): Promise<LlmError> {
  const error = await work.then(value => assert.fail(`expected a failure, got ${JSON.stringify(value)}`), (reason: unknown) => reason)
  assert.ok(error instanceof LlmError, `not an LlmError: ${String(error)}`)
  return error
}

function assertTemporaryCause(error: LlmError, cause: RegExp): void {
  assert.equal(error.code, 'TRANSPORT', `code of "${error.message}"`)
  assert.match(error.message, cause)
}

/** What DSH needs in order to retry: the code, the real cause, and a wait of at most `maxMs`. */
function assertTemporary(error: LlmError, cause: RegExp, maxMs = MINUTE): void {
  assertTemporaryCause(error, cause)
  const wait = error.failure.providerRetryAfterMs ?? 0
  assert.ok(wait > 0 && wait <= maxMs, `wait ${wait} is not within 1..${maxMs}`)
}

const connection = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code} 192.0.2.1:443`), { code }) })
const http = (status: number, oauthCode?: string, retryAfterMs?: number) =>
  new OAuthEndpointError(`token endpoint error (HTTP ${status})`, status, oauthCode, retryAfterMs)
const REFUSED = connection('ECONNREFUSED')
const REVOKED = http(400, 'invalid_grant')
const DISK_FULL = new Error('ENOSPC: no space left on device')
/** The login is kept, so the text has to say that the provider refused it, and what helps. */
const REFUSED_LOGIN = /refused to renew.*log in again/is

interface FailureCase { name: string; error: unknown; code: string; message: RegExp; blockMs: number; kept: boolean }
const temporary = (name: string, error: unknown, message: RegExp, blockMs = MINUTE): FailureCase =>
  ({ name, error, message, blockMs, code: 'TRANSPORT', kept: true })
const limited = (retryAfterMs: number, blockMs: number) =>
  temporary(`HTTP 429 with Retry-After ${retryAfterMs} ms`, http(429, undefined, retryAfterMs), /HTTP 429/, blockMs)

const FAILURES: FailureCase[] = [
  temporary('connection refused', REFUSED, /ECONNREFUSED/),
  temporary('connection reset', connection('ECONNRESET'), /ECONNRESET/),
  temporary('timeout', new DOMException('The operation timed out', 'TimeoutError'), /timed out/),
  ...[500, 503, 429, 400, 402, 403].map(status => temporary(`HTTP ${status}`, http(status), new RegExp(`HTTP ${status}`))),
  temporary('HTTP 400 with an unknown code', http(400, 'invalid_request'), /HTTP 400/),
  temporary('malformed answer', new SyntaxError('Unexpected end of JSON input'), /Unexpected end of JSON/),
  // Retry-After is followed between one and five minutes.
  limited(1, MINUTE), limited(MINUTE - 1, MINUTE), limited(MINUTE + 1, MINUTE + 1),
  limited(5 * MINUTE - 1, 5 * MINUTE - 1), limited(5 * MINUTE + 1, 5 * MINUTE), limited(DAY, 5 * MINUTE),
  { name: 'revoked', error: REVOKED, code: 'INVALID_CREDENTIAL', message: /log in again/i, blockMs: DAY, kept: false },
  { name: 'logged out', error: undefined, code: 'MISSING_CREDENTIAL', message: /log in/i, blockMs: DAY, kept: false },
  // Not `AUTH`: DSH replaces the text of that code, and the text says what to do.
  { name: 'bare HTTP 401', error: http(401), code: 'INVALID_CREDENTIAL', message: REFUSED_LOGIN, blockMs: DAY, kept: true },
  { name: 'HTTP 401 with an unknown code', error: http(401, 'denied'), code: 'INVALID_CREDENTIAL', message: REFUSED_LOGIN, blockMs: DAY, kept: true },
]

for (const { name, error, code, message, blockMs, kept } of FAILURES) {
  test(`refresh fails (${name}): ${code}, account blocked ${blockMs} ms, another one serves`, async () => {
    const setup = () => world({ 'rt-a': error }, { ...code === 'MISSING_CREDENTIAL' ? {} : { a: expired('a') }, b: fresh('b') })
    const direct = setup()
    const thrown = await failure(direct.tokens.session('a'))
    const pooled = setup()
    const pool = chatPool(pooled)
    const served = await pool.ask()
    assert.deepEqual(
      { code: thrown.code, blockMs: pool.blockMs('a'), kept: direct.stored.has('a'), served, sent: pooled.sent },
      { code, blockMs, kept, served: 'b', sent: error === undefined ? [] : ['rt-a'] },
    )
    assert.match(thrown.message, message)
    if (code !== 'TRANSPORT') return
    assert.ok(thrown instanceof TokenRefreshError)
    assertTemporary(thrown, message, blockMs)
  })
}

test('a blocked account serves again after a minute, and not before', async () => {
  const w = world({ 'rt-a': REFUSED })
  const pool = chatPool(w)
  assert.equal(await pool.ask(), 'b')
  delete w.failures['rt-a']
  at(MINUTE - 1)
  assert.equal(await pool.ask(), 'b')
  assert.deepEqual(w.sent, ['rt-a'])
  at(MINUTE + 1)
  assert.equal(await pool.ask(), 'a')
  assert.deepEqual(w.sent, ['rt-a', 'rt-a'])
})

test('an ordinary TRANSPORT failure still blocks nobody', () => {
  const error = new LlmError('connection lost', 'TRANSPORT', { providerRetryAfterMs: MINUTE })
  assert.deepEqual(classifyPoolFailure(error, 'codex'), { action: 'switch' })
})

for (const cooldown of [true, false]) {
  test(`the only account: every request says why and for how long (cooldown ${cooldown})`, async () => {
    const w = world({ 'rt-a': REFUSED })
    const pool = chatPool(w, ['a'], { cooldown })
    assertTemporary(await failure(pool.ask()), /ECONNREFUSED/)
    at(20 * SECOND)
    const held = await failure(pool.ask())
    // While the account is blocked nothing is tried, so only the code and the wait are known.
    assertTemporary(held, cooldown ? /./ : /ECONNREFUSED/, 40 * SECOND)
    assert.deepEqual(w.sent, ['rt-a'])
    delete w.failures['rt-a']
    at(MINUTE + 1)
    assert.equal(await pool.ask(), 'a')
  })
}

/** Why account `b` cannot serve for good. */
const LOST_LOGINS = {
  revoked: { b: REVOKED, sessions: { a: expired('a'), b: expired('b') } },
  'HTTP 401': { b: http(401), sessions: { a: expired('a'), b: expired('b') } },
  'logged out': { b: undefined, sessions: { a: expired('a') } },
}
for (const [name, { b, sessions }] of Object.entries(LOST_LOGINS)) for (const order of [['a', 'b'], ['b', 'a']]) for (const cooldown of [true, false]) {
  test(`a temporary failure outweighs a lost login (${name}, order ${order}, cooldown ${cooldown})`, async () => {
    const pool = chatPool(world({ 'rt-a': REFUSED, 'rt-b': b }, sessions), order, { cooldown })
    assertTemporary(await failure(pool.ask()), /ECONNREFUSED/)
  })
}

test('a failed refresh that ends the request is reported once', async () => {
  const error = await failure(chatPool(world({ 'rt-a': REFUSED }), ['b', 'a'], { limits: { b: 2 * MINUTE } }).ask())
  assert.equal(error.message.match(/ECONNREFUSED/g)?.length, 1, error.message)
})

for (const limitMs of [10 * SECOND, 2 * MINUTE]) for (const order of [['a', 'b'], ['b', 'a']]) {
  test(`the shorter wait wins (a: refresh, b: rate limit ${limitMs} ms, order ${order})`, async () => {
    mock.method(Math, 'random', () => 0)
    const error = await failure(chatPool(world({ 'rt-a': REFUSED }), order, { limits: { b: limitMs } }).ask())
    assert.ok(['TRANSPORT', 'RATE_LIMIT'].includes(error.code), `code ${error.code} is not retried`)
    assert.equal(error.failure.providerRetryAfterMs, Math.min(limitMs, MINUTE))
  })
}

test('concurrent callers share one refresh attempt and its failure', async () => {
  const w = world({ 'rt-a': REFUSED })
  const errors = await Promise.all([false, false, true].map(force => failure(w.tokens.session('a', force))))
  assert.deepEqual(w.sent, ['rt-a'])
  assert.equal(new Set(errors.map(error => error.message)).size, 1)
})

test('a failed refresh token is held back for a minute, whoever asks', async () => {
  const w = world({ 'rt-a': REFUSED })
  assertTemporary(await failure(w.tokens.session('a')), /ECONNREFUSED/)
  for (const [elapsed, force] of [[0, false], [20 * SECOND, true], [MINUTE - 1, false]] as const) {
    at(elapsed)
    assertTemporary(await failure(w.tokens.session('a', force)), /ECONNREFUSED/, MINUTE - elapsed)
    assert.deepEqual(w.sent, ['rt-a'], `after ${elapsed} ms`)
  }
  at(MINUTE + 1)
  assertTemporary(await failure(w.tokens.session('a')), /ECONNREFUSED/)
  assert.deepEqual(w.sent, ['rt-a', 'rt-a'])
})

test('a manual refresh in Settings may try before the minute is over', async () => {
  const w = world({ 'rt-a': REFUSED })
  await failure(w.tokens.session('a'))
  delete w.failures['rt-a']
  w.tokens.tokensFor('a').releaseHold()
  assert.equal((await w.tokens.session('a')).accessToken, 'at-a+')
})

test('an access token that is still valid is served while its refresh token is held back', async () => {
  const w = world({ 'rt-a': REFUSED }, { a: login('a', 30 * SECOND) })
  for (const elapsed of [0, 10 * SECOND, 30 * SECOND - 1]) {
    at(elapsed)
    assert.equal((await w.tokens.session('a')).accessToken, 'at-a')
    assert.deepEqual(w.sent, ['rt-a'], `after ${elapsed} ms`)
  }
  // The provider refused the access token itself, so serving it again would not help.
  assertTemporary(await failure(w.tokens.session('a', true)), /ECONNREFUSED/, 30 * SECOND + 1)
  at(30 * SECOND + 1)
  assertTemporary(await failure(w.tokens.session('a')), /ECONNREFUSED/, 30 * SECOND)
  assert.deepEqual(w.sent, ['rt-a'])
})

test('a new login is not held back', async () => {
  const w = world({ 'rt-a': REFUSED })
  await failure(w.tokens.session('a'))
  w.stored.set('a', expired('new'))
  assert.equal((await w.tokens.session('a')).accessToken, 'at-new+')
  assert.deepEqual(w.sent, ['rt-a', 'rt-new'])
})

/** Only this computer is at fault, so there is nothing to wait for and no wait to name. */
function assertUnsaved(error: LlmError): void {
  assertTemporaryCause(error, /ENOSPC/)
  assert.equal(error.failure.providerRetryAfterMs, undefined)
}

for (const { name, force, stale } of [
  { name: 'an expired login', force: false, stale: expired },
  { name: 'a login whose access token was refused', force: true, stale: fresh },
]) {
  test(`${name} is renewed but not saved: every request saves again at once, none sends the token again`, async () => {
    const w = world({}, { a: stale('a') })
    w.disk.error = DISK_FULL
    for (let attempts = 1; attempts <= 3; attempts++) {
      assertUnsaved(await failure(w.tokens.session('a', force)))
      assert.deepEqual({ sent: w.sent, tried: w.disk.tried }, { sent: ['rt-a'], tried: Array(attempts).fill('at-a+') })
    }
    delete w.disk.error
    const served = await Promise.all([1, 2, 3].map(() => w.tokens.session('a', force)))
    assert.deepEqual(served.map(session => session.accessToken), ['at-a+', 'at-a+', 'at-a+'])
    assert.deepEqual({ stored: w.stored.get('a')?.refreshToken, sent: w.sent, saves: w.disk.tried.length }, { stored: 'rt-a+', sent: ['rt-a'], saves: 4 })
  })
}

/** Changes of the login while its renewed session waits to be saved, and what is sent and saved after that. */
const LOGIN_CHANGES: { name: string; change: (w: World) => void | Promise<unknown>; served: string; sent: string[]; tried: string[] }[] = [
  { name: 'replaced by an expired login', change: w => { w.stored.set('a', expired('new')) }, served: 'at-new+', sent: ['rt-a', 'rt-b', 'rt-new'], tried: ['at-new+'] },
  { name: 'replaced by a valid login', change: w => { w.stored.set('a', fresh('new')) }, served: 'at-new', sent: ['rt-a', 'rt-b'], tried: [] },
  // Some providers never replace the refresh token, so the next login may bring the same one.
  { name: 'gone, then back', change: async w => {
    w.stored.delete('a')
    assert.equal((await failure(w.tokens.session('a'))).code, 'MISSING_CREDENTIAL')
    w.stored.set('a', expired('a'))
  }, served: 'at-a+', sent: ['rt-a', 'rt-b', 'rt-a'], tried: ['at-a+'] },
  { name: 'reported by a login or logout', change: w => w.tokens.forget('a'), served: 'at-a+', sent: ['rt-a', 'rt-b', 'rt-a'], tried: ['at-a+'] },
]
for (const { name, change, served, sent, tried } of LOGIN_CHANGES) {
  test(`an unsaved session is dropped when its login is ${name}, and only that one`, async () => {
    const w = world({}, { a: expired('a'), b: expired('b') })
    w.disk.error = DISK_FULL
    for (const account of ['a', 'b']) assertUnsaved(await failure(w.tokens.session(account)))
    delete w.disk.error
    w.disk.tried.length = 0
    await change(w)
    assert.equal((await w.tokens.session('a')).accessToken, served)
    assert.equal((await w.tokens.session('b')).accessToken, 'at-b+')
    assert.deepEqual({ sent: w.sent, tried: w.disk.tried }, { sent, tried: [...tried, 'at-b+'] })
  })
}

for (const { name, prepare, during } of [
  { name: 'after a renewal', prepare: () => {} },
  { name: 'with a renewed session that could not be saved', prepare: w => { w.disk.error = DISK_FULL } },
  { name: 'after a failed renewal', prepare: w => { w.failures['rt-a'] = REFUSED } },
  { name: 'during a renewal that then fails', prepare: w => { w.failures['rt-a'] = REFUSED }, during: true },
  { name: 'during a renewal that then cannot be saved', prepare: w => { w.disk.error = DISK_FULL }, during: true },
] as { name: string; prepare: (w: World) => void; during?: true }[]) test(`a logout ${name} leaves no token in memory`, async () => {
  const w = world({})
  prepare(w)
  const logout = () => { w.stored.delete('a'); w.tokens.forget('a') }
  const renewal = w.tokens.session('a').catch(() => undefined)
  if (during) { while (w.sent.length === 0) await Promise.resolve(); logout() }
  await renewal
  if (!during) logout()
  assert.doesNotMatch(inspect(w.tokens.tokensFor('a'), { depth: Infinity, showHidden: true }), /[ar]t-a/)
})

test('a login that lands during a rejected renewal is kept, also when it is announced meanwhile', async () => {
  const w = world({ 'rt-a': http(400, 'invalid_grant') })
  const renewal = w.tokens.session('a')
  while (w.sent.length === 0) await Promise.resolve()
  w.stored.set('a', fresh('a-new'))
  w.tokens.forget('a')
  assert.equal((await renewal).accessToken, 'at-a-new')
  assert.equal(w.stored.get('a')?.accessToken, 'at-a-new')
})

// The access token is renewed once no more than the lead of one minute is left of it.
for (const [leftMs, served, spent] of [[MINUTE + 1, 'at-a+', []], [MINUTE, 'at-a++', ['rt-a+']], [-1, 'at-a++', ['rt-a+']]] as const) {
  test(`an unsaved session with ${leftMs} ms left is saved, then serves as ${served}`, async () => {
    const w = world({})
    w.disk.error = DISK_FULL
    await failure(w.tokens.session('a'))
    at(30 * DAY - leftMs)
    assertUnsaved(await failure(w.tokens.session('a')))
    delete w.disk.error
    w.disk.tried.length = 0
    assert.equal((await w.tokens.session('a')).accessToken, served)
    assert.deepEqual({ sent: w.sent, tried: w.disk.tried, stored: w.stored.get('a')?.accessToken },
      { sent: ['rt-a', ...spent], tried: ['at-a+', ...spent.length > 0 ? [served] : []], stored: served })
  })
}

test('an unsaved session that has expired is not handed out when its own renewal fails', async () => {
  const w = world({ 'rt-a+': REFUSED })
  w.disk.error = DISK_FULL
  await failure(w.tokens.session('a'))
  delete w.disk.error
  at(31 * DAY)
  assertTemporary(await failure(w.tokens.session('a')), /ECONNREFUSED/)
  assert.equal(w.stored.get('a')?.refreshToken, 'rt-a+')
  delete w.failures['rt-a+']
  at(31 * DAY + MINUTE + 1)
  assert.equal((await w.tokens.session('a')).accessToken, 'at-a++')
  assert.deepEqual(w.sent, ['rt-a', 'rt-a+', 'rt-a+'])
})

for (const cooldown of [true, false]) {
  test(`the only account cannot be saved: no request names a wait (cooldown ${cooldown})`, async () => {
    const w = world({}, { a: expired('a') })
    const pool = chatPool(w, ['a'], { cooldown })
    w.disk.error = DISK_FULL
    for (let request = 0; request < 2; request++) assertUnsaved(await failure(pool.ask()))
    delete w.disk.error
    assert.equal(await pool.ask(), 'a')
    assert.deepEqual(w.sent, ['rt-a'])
  })
}

/** One image request; answers with the access token that served. The image endpoint answers `refused` with `status`. */
async function draw(pool: ImageAccountPool, { tokens }: World, refused?: string, status = 401): Promise<string> {
  const response = await pool.request({
    provider: 'codex', tokens, signal: new AbortController().signal, rateLimitReset: codexRateLimitReset,
    send: async ({ accessToken }) => new Response(accessToken, { status: refused !== undefined && accessToken.startsWith(refused) ? status : 200 }),
  })
  return response.text()
}

for (const { name, error, blockMs, stale = expired } of [
  { name: 'connection refused', error: REFUSED, blockMs: MINUTE },
  { name: 'connection refused after the image endpoint answered 401', error: REFUSED, blockMs: MINUTE, stale: fresh },
  { name: 'HTTP 429 with Retry-After', error: http(429, undefined, 2 * MINUTE), blockMs: 2 * MINUTE },
  { name: 'revoked', error: REVOKED, blockMs: DAY },
  { name: 'HTTP 401', error: http(401), blockMs: DAY },
]) {
  test(`image pool, refresh fails (${name}): the next account serves, block ${blockMs} ms`, async () => {
    const w = world({ 'rt-a': error }, { a: stale('a'), b: fresh('b') })
    const pool = new ImageAccountPool()
    assert.equal(await draw(pool, w, 'at-a'), 'at-b')
    assert.deepEqual(w.sent, ['rt-a'])
    // A working login under the same key leaves the pool's own block as the only obstacle.
    w.stored.clear()
    for (const account of ['a', 'b']) w.stored.set(account, fresh(account))
    at(blockMs - 1)
    assert.equal(await draw(pool, w), 'at-b', 'before the block ends')
    at(blockMs + 1)
    assert.equal(await draw(pool, w), 'at-a', 'after the block ended')
  })
}

function imagePool({ onRenewed }: World): ImageAccountPool {
  const pool = new ImageAccountPool()
  onRenewed.push(account => { pool.clearRefreshBlocks('codex', account) })
  return pool
}

/** Both pools, asked in the same way: which of the accounts a, c and b, tried in this order, served? */
const POOLS: Record<string, (w: World) => () => Promise<string>> = {
  chat: w => { const pool = chatPool(w, ['a', 'c', 'b']); return () => pool.ask() },
  image: w => { const pool = imagePool(w); return async () => (await draw(pool, w))['at-'.length] },
}

for (const [kind, open] of Object.entries(POOLS)) test(`${kind} pool: a login that was renewed but not saved blocks nobody`, async () => {
  const w = world({}, { a: expired('a'), b: fresh('b') })
  const ask = open(w)
  w.disk.error = DISK_FULL
  for (let request = 1; request <= 2; request++) {
    assert.equal(await ask(), 'b')
    assert.equal(w.disk.tried.length, request, 'each request tries once to save')
  }
  delete w.disk.error
  assert.equal(await ask(), 'a')
  assert.deepEqual(w.sent, ['rt-a'])
})

const RENEWALS: Record<string, (w: World) => void> = {
  'with the same token': w => { delete w.failures['rt-a']; w.tokens.tokensFor('a').releaseHold() },
  // Another process may have logged in again since the failure.
  'with the token of another login': w => { w.stored.set('a', expired('a2')) },
}
for (const [kind, open] of Object.entries(POOLS)) for (const [how, renew] of Object.entries(RENEWALS)) {
  for (const [name, error] of Object.entries({ 'for now': REFUSED, 'for five minutes': http(429, undefined, 5 * MINUTE), 'as a refused login': http(401) })) {
    test(`${kind} pool: an account whose refresh failed ${name} serves at once after a renewal ${how}, others stay blocked`, async () => {
      const w = world({ 'rt-a': error, 'rt-c': error }, { a: expired('a'), c: expired('c'), b: fresh('b') })
      const ask = open(w)
      for (let request = 0; request < 2; request++) assert.equal(await ask(), 'b')
      assert.deepEqual(w.sent, ['rt-a', 'rt-c'])
      renew(w)
      await w.tokens.session('a')
      assert.equal(await ask(), 'a')
      // With a working login, only the block of the pool still keeps c out.
      w.stored.delete('a')
      w.stored.set('c', fresh('c'))
      assert.equal(await ask(), 'b')
    })
  }
}

test('a renewal is reported once it has succeeded, and only then', async () => {
  const w = world({ 'rt-a': REFUSED, 'rt-b': http(401) }, { a: expired('a'), b: expired('b') })
  const renewed: string[] = []
  w.onRenewed.push(account => { renewed.push(account) })
  for (const account of ['a', 'b']) await failure(w.tokens.session(account))
  assert.deepEqual(renewed, [])
  delete w.failures['rt-a']
  at(MINUTE + 1)
  await w.tokens.session('a')
  assert.deepEqual(renewed, ['a'])
})

for (const status of [401, 403, 404, 429]) {
  test(`image pool: a renewed login does not lift the block after HTTP ${status} from the image endpoint`, async () => {
    const w = world({}, { a: fresh('a'), b: fresh('b') })
    const pool = imagePool(w)
    assert.equal(await draw(pool, w, 'at-a', status), 'at-b')
    await w.tokens.session('a', true)
    assert.equal(await draw(pool, w), 'at-b')
  })
}

/** A quota park that another session caused while the refresh was running. */
const PARKS: { name: string; park?: { key: string; ms: number }; other: string }[] = [
  { name: 'no park', other: 'a' },
  { name: 'a longer park of the model', park: { key: memberKey('codex', 'a', 'm'), ms: 4 * HOUR }, other: 'a' },
  { name: 'a longer park of the account', park: { key: accountKey('codex', 'a'), ms: HOUR }, other: 'b' },
]
for (const { name, park, other } of PARKS) test(`a refresh that fails for now after a 401 blocks one model of the account (${name})`, async () => {
  const w = world({ 'rt-a': REFUSED }, { a: fresh('a'), b: fresh('b') })
  const pool = chatPool(w, ['a', 'b'], {
    refused: ['a/m'], onRefused: () => { if (park !== undefined) pool.health.markUnavailable(park.key, park.ms, 'RATE_LIMIT') },
  })
  assert.equal(await pool.ask('m'), 'b')
  assert.equal(pool.blockMs('a', 'm'), park?.ms ?? MINUTE)
  assert.equal(await pool.ask('n'), other, 'the access token still works for the other model')
  assert.deepEqual(w.sent, ['rt-a'])
  delete w.failures['rt-a']
  w.tokens.tokensFor('a').releaseHold()
  await w.tokens.session('a', true)
  assert.equal(pool.blockMs('a', 'm'), park?.ms ?? 0, 'only the block of the failed refresh ends with it')
})

const watchdog = (expired: boolean) => ({ timedOut: () => expired }) as IdleWatchdog
for (const [name, error, unsaved] of [['for now', REFUSED], ['as a refused login', http(401)], ['as a revoked login', REVOKED], ['while saving', undefined, DISK_FULL]] as const) {
  test(`a refresh that failed ${name} is not reported as an idle stream`, async () => {
    const w = world({ 'rt-a': error })
    if (unsaved !== undefined) w.disk.error = unsaved
    const failed = await failure(w.tokens.session('a'))
    for (const expired of [true, false]) assert.equal(mapFetchFailure('Test', failed, watchdog(expired), undefined), failed)
  })
}

test('any other failure after the idle timeout is an idle stream', () => {
  const codes = ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'RATE_LIMIT', 'TRANSPORT', 'ABORTED'] as const
  for (const error of [...codes.map(code => new LlmError('failed', code)), REFUSED, http(401), undefined]) {
    assert.equal(mapFetchFailure('Test', error, watchdog(true), undefined).code, 'TIMEOUT', String(error))
  }
})

test('image pool: a connection lost while drawing is not repeated on another account', async () => {
  const w = world({}, { a: fresh('a'), b: fresh('b') })
  const send = mock.fn(async () => { throw new LlmError('connection lost', 'TRANSPORT') })
  await failure(new ImageAccountPool().request({
    provider: 'codex', tokens: w.tokens, signal: new AbortController().signal, rateLimitReset: codexRateLimitReset, send,
  }))
  assert.equal(send.mock.callCount(), 1)
})

type Reply = () => Response
const reply = (status: number, body: object = {}, headers: Record<string, string> = {}): Reply => () => Response.json(body, { status, headers })
/** A firewall or maintenance page in place of the answer. */
const page = (status: number, headers: Record<string, string> = {}): Reply => () => new Response('<html>Blocked</html>', { status, headers: { 'content-type': 'text/html', ...headers } })
/** One token answer that every provider's refresh understands. */
const granted: Reply = () => Response.json({
  access_token: 'at-next', refresh_token: 'rt-next', expires_in: 7 * DAY / SECOND, token: 'at-next', expires_at: (NOW + 7 * DAY) / SECOND,
  code: 200, success: true, data: { apiKey: 'at-next', secretKey: 'secret', organizations: [{ organizationId: 'org', projects: [{ projectId: 'project' }] }] },
})

interface ProviderRow {
  provider: ProviderId
  refresh: (session: never) => Promise<Session>
  isPermanent: (error: unknown) => boolean
  /** How this provider says that the login itself is no longer good. */
  rejections: Reply[]
  /** Session fields its refresh needs. */
  extra?: object
}
const INVALID_GRANT = reply(400, { error: 'invalid_grant' })
/** GLM names the rejection in the envelope; the HTTP status differs between its services. */
const GLM_REJECTIONS = [200, 401, 403].flatMap(status => [1000, '1001', 401].map(code => reply(status, { code, msg: 'denied', success: false })))
const GOOGLE_CLIENT: GoogleAiUltraCredentials = { clientId: 'client', clientSecret: 'client-secret', source: 'config' }
const PROVIDERS: ProviderRow[] = [
  { provider: 'codex', refresh: refreshCodex, isPermanent: isCodexPermanentRefreshError, rejections: [INVALID_GRANT, reply(401, { error: { code: 'refresh_token_reused' } })], extra: { accountId: 'a' } },
  { provider: 'claude', refresh: refreshClaude, isPermanent: isClaudePermanentRefreshError, rejections: [INVALID_GRANT], extra: { scopes: 'scope' } },
  { provider: 'grok', refresh: refreshGrok, isPermanent: isGrokPermanentRefreshError, rejections: [INVALID_GRANT], extra: { tokenEndpoint: 'https://auth.example.invalid/token' } },
  { provider: 'copilot', refresh: refreshCopilot, isPermanent: isCopilotPermanentRefreshError, rejections: [reply(401, { message: 'Bad credentials', status: '401' })] },
  { provider: 'google-ai-ultra', refresh: session => refreshGoogleAiUltra(session, GOOGLE_CLIENT), isPermanent: isGoogleAiUltraPermanentRefreshError, rejections: [INVALID_GRANT], extra: { sub: 'a', dpopKey: await generateDpopKey() } },
  { provider: 'kimi', refresh: refreshKimi, isPermanent: isKimiPermanentRefreshError, rejections: [400, 401, 403].map(status => reply(status, { error: 'invalid_grant' })) },
  { provider: 'glm', refresh: refreshGlm, isPermanent: isGlmPermanentRefreshError, rejections: GLM_REJECTIONS, extra: { station: 'bigmodel' } },
]

/** Stub the network for one provider; `sent` counts the requests that carried the refresh token. */
function provide({ provider, refresh, isPermanent, extra }: ProviderRow, answer: Reply) {
  const network = { answer, sent: 0 }
  mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const carried = `${new Headers(init?.headers).get('authorization')} ${String(init?.body ?? '')}`
    if (carried.includes('rt-a')) network.sent++
    return network.answer()
  })
  return { network, ...memoryTokens(provider, { a: { ...expired('a'), ...extra } }, { refresh: session => refresh(session as never), isPermanent }) }
}

/** What the token request failed with, and how long the account is blocked for it. */
function verdict(error: LlmError, provider: ProviderId) {
  const action = classifyPoolFailure(error, provider)
  return { code: error.code, blockMs: 'cooldownMs' in action ? action.cooldownMs : 0 }
}

for (const row of PROVIDERS) {
  test(`${row.provider}: its own rejection ends the login`, async () => {
    for (const rejection of row.rejections) {
      const { tokens, stored } = provide(row, rejection)
      const error = await failure(tokens.session('a'))
      const answer = await rejection().text()
      assert.deepEqual({ ...verdict(error, row.provider), kept: stored.has('a') }, { code: 'INVALID_CREDENTIAL', blockMs: DAY, kept: false }, answer)
      assert.match(error.message, /log in again/i)
    }
  })

  test(`${row.provider}: HTTP 401 without its rejection code is a refused login, which is kept`, async () => {
    for (const refusal of [reply(401), page(401), reply(401, { error: 'denied', message: 'Requires authentication' })]) {
      const { tokens, stored } = provide(row, refusal)
      const error = await failure(tokens.session('a'))
      assert.deepEqual({ ...verdict(error, row.provider), kept: stored.has('a') }, { code: 'INVALID_CREDENTIAL', blockMs: DAY, kept: true }, await refusal().text())
      assert.match(error.message, REFUSED_LOGIN)
    }
  })
}

/** Every way to say when the token may be sent again; the account is blocked for between one and five minutes. */
const RETRY_AFTER: [header: string | undefined, blockMs: number][] = [
  [undefined, MINUTE], ['120', 2 * MINUTE], ['3600', 5 * MINUTE],
  [new Date(NOW + 4 * MINUTE).toUTCString(), 4 * MINUTE], [new Date(NOW + HOUR).toUTCString(), 5 * MINUTE],
  [new Date(NOW - 4 * MINUTE).toUTCString(), MINUTE], ['soon', MINUTE],
]
type Answer = (headers: Record<string, string>) => Reply
const FOR_NOW: Record<string, Answer> = {
  'HTTP 403': headers => reply(403, {}, headers),
  // A firewall in front of the provider knows nothing about the login.
  'HTTP 403 with a web page': headers => page(403, headers),
  'HTTP 429': headers => reply(429, {}, headers),
  'HTTP 503 with a web page': headers => page(503, headers),
}
const glm = PROVIDERS.find(row => row.provider === 'glm')!
const TEMPORARY: { row: ProviderRow; name: string; answer: Answer; cause: RegExp; retryAfter?: typeof RETRY_AFTER }[] = [
  ...PROVIDERS.flatMap(row => [
    { row, name: 'connection refused', answer: () => () => { throw REFUSED }, cause: /ECONNREFUSED/, retryAfter: RETRY_AFTER.slice(0, 1) },
    ...Object.entries(FOR_NOW).map(([name, answer]) => ({ row, name, answer, cause: new RegExp(name.slice(0, 'HTTP 403'.length)) })),
  ]),
]
for (const { row, name, answer, cause, retryAfter = RETRY_AFTER } of TEMPORARY) {
  test(`${row.provider}: ${name} is temporary, however long the provider asks to wait`, async () => {
    for (const [header, blockMs] of retryAfter) {
      at(0)
      const { network, tokens, stored } = provide(row, answer(header === undefined ? {} : { 'retry-after': header }))
      const error = await failure(tokens.session('a'))
      assertTemporary(error, cause, blockMs)
      assert.deepEqual({ ...verdict(error, row.provider), kept: stored.has('a'), sent: network.sent }, { code: 'TRANSPORT', blockMs, kept: true, sent: 1 }, `Retry-After: ${header}`)
      network.answer = granted
      at(blockMs + 1)
      assert.match((await tokens.session('a')).accessToken, /^at-next/)
    }
  })
}
