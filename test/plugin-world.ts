/**
 * The installed plugin over scripted accounts: the host's LlmRuntime on one side
 * and a stubbed global fetch on the other. DSH_HOME is a temp folder; no network.
 */

import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import './keep-alive.js'
import { Context } from '@deepseek-ai/cordis'
import { errorChain, LlmRuntime, MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmAdapter, Message } from '@deepseek-ai/dsh-llm'
import * as plugin from '../src/index.js'
import type { Config } from '../src/index.js'
import { listAccounts, saveAccountSession } from '../src/auth/store.js'
import type { ClaudeSession, CodexSession, CopilotSession, GrokSession, ProviderId, StoredSession } from '../src/auth/store.js'
import { ProviderSettingsStore } from '../src/provider-settings.js'
import type { ProviderPreferences } from '../src/provider-settings.js'
import { accountModelId } from '../src/providers/account-preferences.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { accountCatalogStore, catalogStore, modelsFilePath } from '../src/providers/catalog-store.js'
import { createFakeConnection } from './fake-connection.js'

export const HOUR_MS = 3_600_000
/** Younger than the five minutes in which a scheduled refresh leaves a list alone. */
export const YOUNG_MS = 60_000
/** Every reasoning effort a session may carry. */
export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
/** The account a stubbed credential belongs to. */
export const ACCOUNT = /(?:at|rt|cli|console)-(alpha|beta)/
export const LIST_FAILED = /model list/i
/** Codes on which DSH sends a failed request again; every other one ends the turn. */
export const RETRYABLE: ReadonlySet<string> = new Set(['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
/** The first request of a login renewal, and every step of it (GLM needs several). Qwen renews its console login only. */
const RENEWAL = /\/(token|getCustomerInfo)(\?|\s|$)|GenerateCLIAccessToken/
const RENEWAL_STEP = /\/api\/biz\//

export type Reply = (account: string, url: string, signal?: AbortSignal | null) => Response | Promise<Response>

export const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
export const notFound: Reply = () => json({}, 404)
export const offline: Reply = () => { throw new TypeError('fetch failed', { cause: new Error('socket closed') }) }
export const unavailable: Reply = () => json({ error: { message: 'upstream down' } }, 503)

export async function eventually(condition: () => boolean | Promise<boolean>, message: string): Promise<void> {
  const deadline = performance.now() + 2_000
  while (!await condition()) {
    if (performance.now() > deadline) assert.fail(message)
    await pause(2)
  }
}

/** Move past the time in which a refresh token is not sent again after a failure. */
export function passRefreshHold(t: TestContext): void {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 })
}

/** The answer must not wait for a lookup that is still running. */
export function atOnce<T>(work: Promise<T>): Promise<T> {
  return Promise.race([work, pause(1_000).then(() => assert.fail('waited for the running lookup'))])
}

export function barrier(): { gate: Promise<void>; release: () => void } {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  return { gate, release }
}

/** Hold a reply back until released. */
export function gated(reply: Reply): { reply: Reply; release: () => void } {
  const { gate, release } = barrier()
  return { reply: async (...request) => { await gate; return reply(...request) }, release }
}

export interface ProviderRow {
  provider: ProviderId
  /** In the built-in list. */
  builtin: string
  /** Listed by the provider only. */
  live: string
  /** An effort the built-in entry does not vouch for. */
  uncheckedEffort: string
  /** An effort the built-in entry does vouch for. */
  builtinEffort?: string
  session: Record<string, unknown>
}

export const CODEX: ProviderRow = { provider: 'codex', builtin: 'gpt-5.1-codex', live: 'gpt-9-live', uncheckedEffort: 'ultra', builtinEffort: 'high', session: {} }
export const PROVIDERS: ProviderRow[] = [
  CODEX,
  { provider: 'claude', builtin: 'claude-opus-5', live: 'claude-live-9', uncheckedEffort: 'high', session: { scopes: 'scope' } },
  { provider: 'grok', builtin: 'grok-4', live: 'grok-9-live', uncheckedEffort: 'high', session: { tokenEndpoint: 'https://auth.example.invalid/token' } },
  { provider: 'copilot', builtin: 'gpt-4.1', live: 'gpt-9-live', uncheckedEffort: 'high', session: {} },
  { provider: 'kimi', builtin: 'k3', live: 'k9-live', uncheckedEffort: 'ultra', builtinEffort: 'high', session: {} },
  { provider: 'glm', builtin: 'glm-5.3', live: 'glm-5.9-live', uncheckedEffort: 'ultra', builtinEffort: 'high', session: { station: 'bigmodel' } },
  { provider: 'qwen', builtin: 'qwen4-max', live: 'qwen9-live', uncheckedEffort: 'ultra', builtinEffort: 'medium', session: {} },
]

export function sessionOf(row: ProviderRow, account: string, expiresAt = Date.now() + 24 * HOUR_MS): StoredSession {
  return {
    accessToken: `at-${account}`, refreshToken: `rt-${account}`, expiresAt, ...row.session,
    ...row.provider === 'codex' ? { accountId: account } : row.provider === 'claude' ? {} : { account },
    ...row.provider === 'qwen' ? { console: { accessToken: `console-${account}`, cliAccessToken: `cli-${account}`, expiresAt } } : {},
  } as unknown as StoredSession
}

/** A token manager for adapters that are tested without the plugin; the first account is the default one. */
export function tokensOf<S extends CodexSession | ClaudeSession | GrokSession | CopilotSession>(row: ProviderRow, accounts = ['alpha']): AccountTokenManager<S> {
  const entries = accounts.map(key => ({ key, session: sessionOf(row, key) as S }))
  return new AccountTokenManager<S>({
    provider: row.provider, displayName: 'Test',
    makeOptions: () => ({ preemptMs: 0, refresh: async value => value, isPermanent: () => false }),
    io: { list: async () => entries, get: async (account = accounts[0]) => entries.find(({ key }) => key === account)?.session, save: async () => {}, remove: async () => {} },
  })
}

/** One models payload that every provider's parser understands. */
export const listing = (...ids: string[]) => json({
  code: '200',
  models: ids.map(slug => ({ slug, visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }] })),
  data: ids.map(id => ({ id, Model: id, display_name: id, name: id, model_picker_enabled: true, policy: { state: 'enabled' }, supported_endpoints: ['/chat/completions'] })),
})

/** One token payload that every provider's refresh understands. */
export const freshToken: Reply = account => json({
  access_token: `at-${account}-new`, refresh_token: `rt-${account}-new`, expires_in: HOUR_MS / 1_000,
  token: `at-${account}-new`, expires_at: (Date.now() + HOUR_MS) / 1_000,
  code: 200, success: true, data: {
    cliAccessToken: `cli-${account}-new`, apiKey: `at-${account}-new`, secretKey: 'secret',
    organizations: [{ organizationId: 'org', projects: [{ projectId: 'project' }] }],
  },
})
/** One rejection of a refresh token that every provider's refresh understands. */
export const revokedToken: Reply = () => json({ error: 'invalid_grant', message: 'Bad credentials', code: 1000 }, 401)

export const frames = (events: object[]) =>
  (events as { type?: string }[]).map(event => `${event.type === undefined ? '' : `event: ${event.type}\n`}data: ${JSON.stringify(event)}\n\n`).join('')
export const RESPONSES_TEXT = [
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm' } },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'm', delta: 'ok' },
]
/** A finished answer saying `ok` in the wire format of the endpoint that was called. */
export const answer: Reply = (_account, url) => new Response(
  url.includes('/messages') ? frames([
    { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]) : url.includes('/responses') ? frames([
    ...RESPONSES_TEXT,
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm', content: [{ type: 'output_text', text: 'ok' }] } },
    { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } },
  ]) : `${frames([
    { choices: [{ index: 0, delta: { content: 'ok' } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ])}data: [DONE]\n\n`,
  { headers: { 'content-type': 'text/event-stream' } },
)

export type Endpoint = 'models' | 'message' | 'token' | 'other'
export interface Hit {
  endpoint: Endpoint
  account: string
  url: string
  body: string
  /** When it was sent, on the clock of the test. */
  at: number
}

/** The provider's side of the wire: scripted replies per endpoint, and what was asked of each. */
export class Server {
  readonly hits: Hit[] = []
  running = 0
  models: Reply = offline
  message: Reply = answer
  other: Reply = notFound
  /** Every step of a login renewal; answered like the rest when absent. */
  token?: Reply

  asked(endpoint: Endpoint, account?: string): number {
    return this.hits.filter(hit => hit.endpoint === endpoint && (account === undefined || hit.account === account)).length
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const body = String(init?.body ?? '')
    const account = ACCOUNT.exec(`${new Headers(init?.headers).get('authorization')} ${body}`)?.[1] ?? ''
    const endpoint: Endpoint = /\/(messages|responses|chat\/completions)(\?|$)/.test(url) ? 'message'
      : (/\/models(\?|$)/.test(url) && !url.includes('cli-chat-proxy')) || body.includes('ListModelSeries') ? 'models'
      : RENEWAL.test(`${url} ${body}`) && !body.includes('device_code') ? 'token' : 'other'
    this.hits.push({ endpoint, account, url, body, at: Date.now() })
    this.running++
    const reply = endpoint === 'token' || RENEWAL_STEP.test(url) ? this.token ?? this.other : this[endpoint]
    try { return await reply.call(this, account, url, init?.signal) } finally { this.running-- }
  }) as typeof fetch

  /** Wait until the startup job and everything else in flight has finished. */
  async idle(rounds = 3): Promise<void> {
    // Under load, file access can leave a gap between two requests of one lookup.
    for (let seen = -1, quiet = 0; quiet < rounds; await pause(5)) {
      quiet = this.running > 0 || seen !== this.hits.length ? 0 : quiet + 1
      seen = this.hits.length
    }
  }

  /** Wait until the startup job, whose lists are due, has looked them up. */
  async startupLookup(): Promise<void> {
    await eventually(() => this.asked('models') > 0, 'the startup job did not ask for a list')
    await this.idle(12)
  }
}

export interface Failure { code: string; message: string; providerRetryAfterMs?: number }
export interface Outcome {
  text: string
  failure?: Failure
  /** `prepare` failures end the turn in DSH; only `stream` failures are retried. */
  stage?: 'prepare' | 'stream'
}

export interface MountOptions {
  /** The first account is the default one. */
  accounts?: string[]
  /** Saved lists by account. */
  saved?: Record<string, string[]>
  savedAgeMs?: number
  /** Write the provider entry as older versions did, without its account. */
  unnamed?: boolean
  /** When the access tokens end: all of them, or by account. */
  expiresAt?: number | Record<string, number>
  config?: Config
  settings?: ProviderPreferences
  models?: Reply
  other?: Reply
  token?: Reply
}

export const HELLO: Message[] = [{ id: MessageId('m'), role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }]

/** The installed plugin with its stubbed provider, over a temp DSH_HOME. */
export class World {
  readonly server = new Server()
  private runtime?: ReturnType<Context['plugin']>
  private llm!: LlmRuntime
  private connection!: ReturnType<typeof createFakeConnection>
  /** The registered tools, by name. */
  readonly tools = new Map<string, { execute: (args: never, exec: never) => Promise<unknown> }>()
  /** The registered route, for the errors DSH folds into a failure chunk. */
  route!: LlmAdapter

  constructor(readonly row: ProviderRow, private readonly config: Config) {}

  async start(): Promise<void> {
    const ctx = new Context()
    this.llm = new LlmRuntime(ctx)
    const register = this.llm.registerAdapter.bind(this.llm)
    this.llm.registerAdapter = (routes: string[], adapter: LlmAdapter) => { this.route = adapter; return register(routes, adapter) }
    this.connection = createFakeConnection()
    ctx.provide('connection', this.connection.connection)
    ctx.provide('tools', { register: (tool: { name: string; execute: never }) => { this.tools.set(tool.name, tool); return () => {} } })
    const { pool, ...config } = this.config
    this.runtime = ctx.plugin(plugin, {
      providers: [this.row.provider], rateLimit: { wait: false }, ...config, pool: { strategy: 'priority', ...pool },
    })
    await eventually(() => this.connection.registered(), 'the plugin did not start')
    await this.server.idle()
  }

  async stop(): Promise<void> {
    await this.runtime?.dispose()
    await this.server.idle()
  }

  login(account: string, expiresAt?: number): Promise<void> {
    return saveAccountSession(this.row.provider, account, sessionOf(this.row, account, expiresAt) as never)
  }

  /** Log in through Settings with the Kimi device flow; the provider names the account in its token. */
  async signIn(account: string): Promise<void> {
    assert.equal(this.row.provider, 'kimi')
    const { other } = this.server
    const claims = Buffer.from(JSON.stringify({ sub: account })).toString('base64url')
    this.server.other = (who, url) => url.endsWith('device_authorization')
      ? json({ device_code: 'device', user_code: 'CODE', verification_uri: 'https://www.kimi.com/device', interval: 0.001 })
      : RENEWAL.test(url) ? json({ access_token: `x.${claims}.at-${account}-login`, refresh_token: `rt-${account}-login`, expires_in: 24 * HOUR_MS / 1_000 })
        : other(who, url)
    await this.rpc('login')
    const loggedIn = async () => (await listAccounts('kimi')).some(({ key, session }) => key === account && session.refreshToken === `rt-${account}-login`)
    await eventually(loggedIn, 'the login did not finish')
    await this.server.idle()
    this.server.other = other
  }

  /** The accounts still logged in. */
  async logins(): Promise<string[]> {
    return (await listAccounts(this.row.provider)).map(({ key }) => key)
  }

  save(account: string, isDefault: boolean, ids: string[], { savedAgeMs = YOUNG_MS, unnamed }: MountOptions = {}): Promise<void> {
    const store = isDefault ? catalogStore(this.row.provider) : accountCatalogStore(this.row.provider, account)
    return store.save({ at: Date.now() - savedAgeMs, models: ids.map(id => ({ id, name: id })), ...isDefault && !unnamed ? { account } : {} })
  }

  /** Whether models.json lists the model anywhere. */
  async onDisk(id: string): Promise<boolean> {
    return (await readFile(modelsFilePath(), 'utf8').catch(() => '')).includes(JSON.stringify(id))
  }

  async rpc(endpoint: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    const result = await this.connection.handler(endpoint, { provider: this.row.provider, ...payload }, new AbortController().signal)
    assert.ok(result.ok, `${endpoint} failed: ${JSON.stringify(result)}`)
    return result.value
  }

  async picker(): Promise<string[]> {
    return (await this.llm.listModels(this.row.provider)).map(model => model.id)
  }

  /** What a tool of DSH, such as `read_image`, tells the running model when it cannot resolve this one. */
  async toolError(model: string): Promise<string> {
    return this.llm.resolveModelInfo(this.row.provider, model).then(() => assert.fail(`${model} was resolved`), errorChain)
  }

  /** Send one request the way DSH does. */
  async ask(model: string, effort?: string, messages: Message[] = HELLO): Promise<Outcome> {
    let prepared: Awaited<ReturnType<LlmRuntime['prepareCall']>>
    try {
      prepared = await this.llm.prepareCall({
        provider: this.row.provider, model, ...effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) },
      })
    } catch (error) { return { text: '', stage: 'prepare', failure: error as Failure } }
    const outcome: Outcome = { text: '' }
    for await (const chunk of prepared.stream({ ...prepared.config, messages })) {
      if (chunk.type === 'text-delta') outcome.text += chunk.text
      if (chunk.type === 'finish' && chunk.reason.kind === 'error') Object.assign(outcome, { stage: 'stream', failure: chunk.reason.failure })
    }
    return outcome
  }
}

export async function withPlugin(row: ProviderRow, options: MountOptions, run: (world: World) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'plugin-world-'))
  const previous = { home: process.env.DSH_HOME, fetch: globalThis.fetch }
  process.env.DSH_HOME = home
  const { accounts = ['alpha'], saved = {}, settings, expiresAt } = options
  const world = new World(row, options.config ?? {})
  globalThis.fetch = world.server.fetch
  if (options.models !== undefined) world.server.models = options.models
  if (options.other !== undefined) world.server.other = options.other
  if (options.token !== undefined) world.server.token = options.token
  try {
    for (const account of accounts) await world.login(account, typeof expiresAt === 'object' ? expiresAt[account] : expiresAt)
    for (const [account, ids] of Object.entries(saved)) await world.save(account, account === accounts[0], ids, options)
    if (settings !== undefined) await new ProviderSettingsStore().set(row.provider, settings)
    await world.start()
    await run(world)
  } finally {
    await world.stop()
    globalThis.fetch = previous.fetch
    if (previous.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous.home
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

/** Every way a request can name one model of alpha. */
export const ROUTES: { name: string; config?: (row: ProviderRow) => Config; model?: (row: ProviderRow) => string }[] = [
  { name: 'automatic pool' },
  { name: 'route without a pool', config: () => ({ pool: { enabled: false } }) },
  { name: 'pool.families member', config: ({ provider, live }) => ({ pool: { families: { [live]: [{ provider, account: 'alpha', model: live }] } } }) },
  { name: 'pool.families member using the default account', config: ({ provider, live }) => ({ pool: { families: { [live]: [{ provider, model: live }] } } }) },
  { name: 'pool.tiers member', config: ({ provider, live }) => ({ pool: { tiers: { smart: [{ provider, model: live }] } } }), model: () => 'smart' },
  { name: 'independent account entry', model: ({ live }) => accountModelId('alpha', live) },
]

export function assertServed(outcome: Outcome, context: string): void {
  assert.deepEqual(outcome, { text: 'ok' }, context)
}

/** The one failure DSH retries: raised by the stream, and saying whose list is missing and why. */
export function assertTemporary({ text, stage, failure }: Outcome, account: string, cause?: RegExp, retryAfterMs?: number): void {
  assert.deepEqual({ text, stage, code: failure?.code }, { text: '', stage: 'stream', code: 'TRANSPORT' }, failure?.message)
  assert.match(failure!.message, LIST_FAILED)
  assert.match(failure!.message, new RegExp(account))
  if (cause !== undefined) assert.match(failure!.message, cause)
  if (retryAfterMs === undefined) return
  // Some providers' readers add a grace of up to two seconds to every reset.
  const grace = (failure!.providerRetryAfterMs ?? -Infinity) - retryAfterMs
  assert.ok(grace >= 0 && grace <= 2_000, `retry delay: ${failure!.providerRetryAfterMs}`)
}

/** DSH ends the turn: the answer will not change by itself. */
export function assertFinal({ text, failure }: Outcome, context: string): Failure {
  assert.equal(text, '', context)
  assert.ok(failure !== undefined, `${context}: the request must fail`)
  assert.ok(!RETRYABLE.has(failure.code), `${context}: ${failure.code} ${failure.message}`)
  return failure
}
