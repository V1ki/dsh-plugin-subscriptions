/**
 * Same-subscription account pools: aggregation by catalog wire id, member
 * selection (priority failover and quota-aware urgency with sticky
 * hysteresis), stream failover (switch before the first chunk, never after),
 * extra tier listing, and capability intersection. Members are fake adapters.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, ProviderRequestId, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PoolAdapter } from '../src/providers/pool.js'
import { unionAccountCatalogs } from '../src/providers/accounts.js'
import { buildAccountPools, poolKey } from '../src/providers/pool-family.js'
import type { PoolDefinition, PoolMemberRef, ProviderPoolSource } from '../src/providers/pool-family.js'
import { accountKey, DEFAULT_QUOTA_COOLDOWN_MS, MAX_QUOTA_COOLDOWN_MS, memberKey, PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker, RECHECK_SPACING_MS } from '../src/providers/pool-usage.js'
import { OAuthEndpointError } from '../src/providers/common.js'
import { allowanceDecision, GOOGLE_ALLOWANCE_LIMIT_CODE, googleAiUltraLlmError } from '../src/providers/google-ai-ultra-errors.js'
import type { ProviderUsage } from '../src/providers/common.js'
import type { ProviderId } from '../src/auth/store.js'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'

/** Brand a string as a GenerateOptions sessionId (the loop-stamped session identity). */
const SessionId = (id: string): NonNullable<GenerateOptions['sessionId']> =>
  id as NonNullable<GenerateOptions['sessionId']>

const OPTIONS: GenerateOptions = { provider: 'codex', model: 'm', messages: [] }

test('prepared pools dispatch only members whose capabilities were resolved', async () => {
  const adapter = new FakeAdapter(() => serveOk())
  adapter.resolveOwnModel = async (provider, model, account?: string) => {
    if (account === 'a1') throw new Error('capabilities unavailable')
    return { provider, id: model, name: model, context: { contextWindow: 100 } }
  }
  let families = freshAccounts()
  const { pool } = makePool({ codex: adapter }, { familiesFn: async () => families })
  const prepared = await pool.prepareCall('codex', 'm')
  families = new Map([[poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'new', model: 'm' }] }]])
  pool.invalidate()
  await collect(prepared.stream(OPTIONS))
  assert.deepEqual(adapter.accounts, ['a2'])
})

for (const withUsage of [false, true]) test(`pool handles terminal failure before content (usage=${withUsage}) like a thrown failure`, async () => {
  const adapter = new FakeAdapter(async function* (_options, account) {
    if (account === 'a1') {
      if (withUsage) yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'empty' } } }
    } else yield* serveOk()
  })
  const { pool } = makePool({ codex: adapter })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.deepEqual(adapter.accounts, ['a1', 'a2'])
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hi'))
})

test('pool preserves external terminal failure code and provider facts', async () => {
  const adapter = new FakeAdapter(async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: {
      code: 'EXTERNAL_PROVIDER_FAILURE', message: 'provider failed', status: 418, providerRetryAfterMs: 1234,
    } } }
  })
  const { pool } = makePool({ codex: adapter })
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'EXTERNAL_PROVIDER_FAILURE')
    assert.equal(error.failure.status, 418)
    assert.equal(error.failure.providerRetryAfterMs, 1234)
    return true
  })
  assert.deepEqual(adapter.accounts, ['a1'])
})

test('pool canonicalizes legacy aliases before deduplication', async () => {
  const adapter = new FakeAdapter(() => serveOk())
  const pool = new PoolAdapter({
    adapters: { codex: adapter }, health: new PoolHealthRegistry(),
    usage: new PoolUsageTracker(() => undefined), strategy: 'priority', switchMargin: 2,
    defaultAccount: async () => 'canonical',
    resolveAccount: async (_provider, account) => account === 'legacy' ? 'canonical' : account,
    families: async () => new Map([[poolKey('codex', 'm'), { members: [
      { provider: 'codex', model: 'm', account: 'legacy' },
      { provider: 'codex', model: 'm', account: 'canonical' },
    ] }]]), tiers: {}, onWarn: () => {},
  })
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(adapter.accounts, ['canonical'])
})

test('pool context intersects each account and each model, including same-provider tiers', async () => {
  const adapter = new FakeAdapter(() => serveOk())
  const visited: string[] = []
  adapter.resolveOwnModel = async (provider: string, model: string, account?: string) => {
    visited.push(`${model}/${account}`)
    return { provider, id: model, name: model, context: { contextWindow: account === 'small' ? 300000 : 872000 } }
  }
  const pool = new PoolAdapter({
    adapters: { codex: adapter }, health: new PoolHealthRegistry(),
    usage: new PoolUsageTracker(() => undefined), strategy: 'priority', switchMargin: 2,
    defaultAccount: async () => 'large', onWarn: () => {},
    families: async () => new Map([[poolKey('codex', 'm'), { members: [
      { provider: 'codex', model: 'm', account: 'large' },
      { provider: 'codex', model: 'm', account: 'small' },
    ] }]]),
    tiers: {},
  })
  assert.equal((await pool.resolveModel('codex', 'm')).context?.contextWindow, 300000)
  assert.deepEqual(visited, ['m/large', 'm/small'])
})

/** A scripted member adapter: serves chunks from `serve`, counts calls and the accounts used. */
class FakeAdapter extends LlmAdapter implements AccountAwareAdapter {
  calls = 0
  readonly accounts: string[] = []
  /** resolveModel calls that bypassed the own-model seam (must stay zero from the pool). */
  directResolves = 0

  constructor(
    private readonly serve: (options: GenerateOptions, account: string) => AsyncIterable<StreamChunk>,
    private readonly resolved: Partial<LlmResolvedModelInfo> = {},
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.directResolves += 1
    return this.resolveOwnModel(provider, model)
  }

  resolveOwnModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, ...this.resolved })
  }

  listOwnModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  clearAccountCatalog(): void {}

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* this.streamCore(options, 'default')
  }

  streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    return this.streamCore(options, account)
  }

  private async *streamCore(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    this.calls += 1
    this.accounts.push(account)
    yield* this.serve(options, account)
  }
}

async function* serveOk(text = 'hi'): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* serveFail(error: LlmError): AsyncIterable<StreamChunk> {
  throw error
}

async function* servePartial(error: LlmError): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text: 'partial' }
  throw error
}

async function* serveEmpty(): AsyncIterable<StreamChunk> {
  // A stream that ends without a single chunk.
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

/** Two Codex accounts of one catalog model (the default account-pool shape). */
const freshAccounts = (): Map<string, PoolDefinition> =>
  new Map([[poolKey('codex', 'm'), {
    members: [
      { provider: 'codex', account: 'a1', model: 'm' },
      { provider: 'codex', account: 'a2', model: 'm' },
    ],
  }]])

interface PoolHarness {
  pool: PoolAdapter
  health: PoolHealthRegistry
  usage: PoolUsageTracker
  warnings: string[]
}

function makePool(
  adapters: Partial<Record<ProviderId, FakeAdapter>>,
  options: {
    strategy?: 'priority' | 'quota_aware' | 'quota_normalized'
    switchMargin?: number
    usage?: (provider: ProviderId, account: string) => (() => Promise<ProviderUsage>) | undefined
    families?: Map<string, PoolDefinition>
    tiers?: Record<string, PoolMemberRef[]>
    defaultAccount?: string
    familiesFn?: () => Promise<Map<string, PoolDefinition>>
    cooldown?: boolean
  } = {},
): PoolHarness {
  const health = new PoolHealthRegistry({ enabled: options.cooldown !== false })
  const usage = new PoolUsageTracker(options.usage ?? (() => undefined))
  const warnings: string[] = []
  const pool = new PoolAdapter({
    adapters,
    health,
    usage,
    strategy: options.strategy ?? 'priority',
    switchMargin: options.switchMargin ?? 2,
    defaultAccount: () => Promise.resolve(options.defaultAccount ?? 'a1'),
    families: options.familiesFn ?? (() => Promise.resolve(options.families ?? freshAccounts())),
    tiers: options.tiers ?? {},
    onWarn: message => { warnings.push(message) },
  })
  return { pool, health, usage, warnings }
}

/** A one-or-more-account pool source (every account sees the same catalog). */
function source(provider: ProviderId, ids: string[], accounts: readonly string[] = ['a1']): ProviderPoolSource {
  const models = ids.map(id => ({ provider, id, name: id }))
  return { catalogs: accounts.map(account => ({ account, models })) }
}

test('unionAccountCatalogs keeps the first account\'s row and appends unique ids', async () => {
  const models = await unionAccountCatalogs(['plus', 'max'], account => Promise.resolve(
    account === 'plus'
      ? [{ provider: 'claude', id: 'sonnet', name: 'Sonnet' }]
      : [
          { provider: 'claude', id: 'sonnet', name: 'Sonnet from Max' },
          { provider: 'claude', id: 'opus', name: 'Opus' },
        ],
  ))
  assert.deepEqual(models.map(model => model.id), ['sonnet', 'opus'])
  assert.equal(models[0].name, 'Sonnet')
})

test('unionAccountCatalogs reorders by catalog priority after the merge', async () => {
  const models = await unionAccountCatalogs(['plus', 'pro'], account => Promise.resolve(
    account === 'plus'
      ? [
          { provider: 'codex', id: 'gpt-5.6-terra', name: 'Terra', priority: 2 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.6-luna', name: 'Luna', priority: 3 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.5', name: 'GPT-5.5', priority: 7 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.4-mini', name: 'Mini', priority: 23 } as LlmModelInfo,
        ]
      : [
          { provider: 'codex', id: 'gpt-5.6-sol', name: 'Sol', priority: 1 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.6-terra', name: 'Terra', priority: 2 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.4', name: 'GPT-5.4', priority: 8 } as LlmModelInfo,
        ],
  ))
  assert.deepEqual(models.map(model => model.id), [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-5.5',
    'gpt-5.4',
    'gpt-5.4-mini',
  ])
})

test('unionAccountCatalogs sits out an account that throws so siblings still list', async () => {
  const models = await unionAccountCatalogs(
    ['expired', 'ok'],
    account => account === 'ok'
      ? Promise.resolve([{ provider: 'codex', id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }])
      : Promise.reject(new Error('refresh failed')),
  )
  assert.deepEqual(models.map(model => model.id), ['gpt-5.6-sol'])
})

for (const [code, name, lookedFor] of [['MISSING_CREDENTIAL', 'is logged out', false], ['INVALID_CREDENTIAL', 'has a refused login', true]] as const) {
  test(`a member that ${name} is ${lookedFor ? 'looked for' : 'neither waited for nor named'} before another one's known reset`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
    t.mock.method(Math, 'random', () => 0)
    const resetMs = 2 * 60 * 60_000
    const adapter = new FakeAdapter(() => serveFail(new LlmError('limited', 'RATE_LIMIT', { providerRetryAfterMs: resetMs })))
    const resolve = adapter.resolveOwnModel.bind(adapter)
    adapter.resolveOwnModel = async (provider: string, model: string, account?: string) => {
      if (account === 'a2') throw new LlmError('the login of a2', code)
      return resolve(provider, model)
    }
    const { pool } = makePool({ codex: adapter })
    const { stream } = await pool.prepareCall('codex', 'm')
    await assert.rejects(collect(stream({ provider: 'codex', model: 'm', messages: [] })), (error: LlmError) => {
      assert.equal(error.code, 'RATE_LIMIT')
      assert.equal(error.failure.providerRetryAfterMs, lookedFor ? 60_000 : resetMs)
      assert.equal(error.message.includes('a2'), lookedFor, error.message)
      return true
    })
  })
}

test('unionAccountCatalogs lists the fallback for accounts without an answer', async () => {
  const lists: Record<string, () => Promise<{ provider: string; id: string; name: string }[]>> = {
    hangs: () => new Promise(() => {}), throws: () => Promise.reject(new Error('aborted')), answers: async () => [],
  }
  for (const [account, expected] of [['hangs', ['builtin']], ['throws', ['builtin']], ['answers', []]] as const) {
    const models = await unionAccountCatalogs([account], name => lists[name](), { timeoutMs: 5, fallback: [{ provider: 'codex', id: 'builtin', name: 'Built-in' }] })
    assert.deepEqual(models.map(({ id }) => id), expected, account)
  }
})

test('unionAccountCatalogs sits out an account that exceeds the timeout', async () => {
  const started = Date.now()
  const models = await unionAccountCatalogs(
    ['plus', 'max'],
    (account, signal) => {
      if (account === 'plus') {
        return Promise.resolve([{ provider: 'claude', id: 'sonnet', name: 'Sonnet' }])
      }
      return new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      })
    },
    { timeoutMs: 20 },
  )
  assert.deepEqual(models.map(model => model.id), ['sonnet'])
  assert.ok(Date.now() - started < 500)
})

test('buildAccountPools pools two accounts of one provider under the wire id', () => {
  const pools = buildAccountPools({
    claude: source('claude', ['claude-sonnet-4-5-20250929'], ['alice', 'bob']),
  })
  assert.deepEqual(pools.get(poolKey('claude', 'claude-sonnet-4-5-20250929'))?.members, [
    { provider: 'claude', account: 'alice', model: 'claude-sonnet-4-5-20250929' },
    { provider: 'claude', account: 'bob', model: 'claude-sonnet-4-5-20250929' },
  ])
})

test('buildAccountPools does not cross providers or invent a family key', () => {
  const pools = buildAccountPools({
    copilot: source('copilot', ['gpt-5.4', 'claude-sonnet-4.5']),
    codex: source('codex', ['gpt-5.4']),
    claude: source('claude', ['claude-sonnet-4-5-20250929']),
  })
  // Each model stays on its own provider — even when the wire id matches.
  assert.deepEqual(pools.get(poolKey('codex', 'gpt-5.4'))?.members.map(member => member.provider), ['codex'])
  assert.deepEqual(pools.get(poolKey('copilot', 'gpt-5.4'))?.members.map(member => member.provider), ['copilot'])
  assert.equal(pools.has(poolKey('claude', 'claude-sonnet-4.5')), false)
  assert.equal(pools.has(poolKey('claude', 'claude-sonnet-4-5-20250929')), true)
})

test('buildAccountPools only pools accounts whose catalog lists the model', () => {
  const pools = buildAccountPools({
    claude: {
      catalogs: [
        { account: 'plus', models: [{ provider: 'claude', id: 'sonnet', name: 'Sonnet' }] },
        { account: 'max', models: [
          { provider: 'claude', id: 'sonnet', name: 'Sonnet' },
          { provider: 'claude', id: 'opus', name: 'Opus' },
        ] },
      ],
    },
  })
  assert.deepEqual(pools.get(poolKey('claude', 'sonnet'))?.members, [
    { provider: 'claude', account: 'plus', model: 'sonnet' },
    { provider: 'claude', account: 'max', model: 'sonnet' },
  ])
  // Only the Max account lists Opus — pinned to Max, still in the picker.
  assert.deepEqual(pools.get(poolKey('claude', 'opus'))?.members, [
    { provider: 'claude', account: 'max', model: 'opus' },
  ])
})

test('buildAccountPools records a single-account model as a one-member route', () => {
  const pools = buildAccountPools({
    claude: source('claude', ['claude-sonnet-5'], ['alice']),
    codex: source('codex', ['gpt-5.4'], ['a1', 'a2']),
  })
  assert.deepEqual(pools.get(poolKey('claude', 'claude-sonnet-5'))?.members, [
    { provider: 'claude', account: 'alice', model: 'claude-sonnet-5' },
  ])
  assert.equal(pools.get(poolKey('codex', 'gpt-5.4'))?.members.length, 2)
})

test('modelsForProvider lists only extra tiers, not account pools', async () => {
  const { pool } = makePool(
    { codex: new FakeAdapter(() => serveOk()) },
    { tiers: { smart: [{ provider: 'codex', account: 'a1', model: 'other' }] } },
  )
  const extras = await pool.modelsForProvider('codex')
  assert.deepEqual(extras.map(model => model.id), ['smart'])
  assert.equal(extras[0].provider, 'codex')
  // The account pool reuses the catalog row — it is not listed again.
  assert.equal(extras.some(model => model.id === 'm'), false)
  assert.deepEqual(await pool.modelsForProvider('claude'), [])
})

test('a model listed by one account is pinned to that account', async () => {
  const family = new Map<string, PoolDefinition>([
    [poolKey('codex', 'pro-only'), {
      members: [{ provider: 'codex', account: 'max', model: 'pro-only' }],
    }],
  ])
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, { families: family })
  assert.equal(await pool.owns('codex', 'pro-only'), true)
  const chunks = await collect(pool.stream({ provider: 'codex', model: 'pro-only', messages: [] }))
  assert.equal((chunks[0] as { text: string }).text, 'max')
  assert.deepEqual(codex.accounts, ['max'])
})

test('owns recognizes the account pool on its provider and catalog id', async () => {
  const { pool } = makePool({ codex: new FakeAdapter(() => serveOk()) })
  assert.equal(await pool.owns('codex', 'm'), true)
  assert.equal(await pool.owns('claude', 'm'), false)
  assert.equal(await pool.owns('codex', 'unknown'), false)
})

test('a tier overriding an account-pool id wins with a single warning', async () => {
  const { pool, warnings } = makePool(
    { codex: new FakeAdapter(() => serveOk()), claude: new FakeAdapter(() => serveOk()) },
    { tiers: { m: [{ provider: 'codex', account: 'a1', model: 'other' }] } },
  )
  const extras = await pool.modelsForProvider('codex')
  assert.deepEqual(extras.map(model => model.id), ['m'])
  await pool.modelsForProvider('codex')
  assert.equal(warnings.filter(message => message.includes('overrides')).length, 1)
})

test('invalidate drops the pools snapshot so the next read reassembles', async () => {
  let reads = 0
  const familiesFn = async (): Promise<Map<string, PoolDefinition>> => {
    reads += 1
    return freshAccounts()
  }
  const { pool } = makePool({ codex: new FakeAdapter(() => serveOk()) }, { familiesFn })
  await pool.owns('codex', 'm')
  await pool.owns('codex', 'm')
  assert.equal(reads, 1)
  pool.invalidate()
  await pool.owns('codex', 'm')
  assert.equal(reads, 2)
})

test('priority: the first healthy account serves', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.deepEqual(codex.accounts, ['a1'])
  assert.equal(codex.calls, 1)
})

test('priority: a configured member without an account uses the default account', async () => {
  const codex = new FakeAdapter(() => serveOk('codex'))
  const family = new Map<string, PoolDefinition>([
    [poolKey('codex', 'm'), { members: [{ provider: 'codex', model: 'm' }, { provider: 'codex', account: 'bob', model: 'm' }] }],
  ])
  const { pool } = makePool({ codex }, { families: family, defaultAccount: 'alice' })
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['alice'])
})

test('priority: a cooling account is skipped', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex })
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'QUOTA')
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a2'])
})

test('priority: a sticky session keeps its account after the leader recovers', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex })
  const options = { ...OPTIONS, sessionId: SessionId('s1') }
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'QUOTA')
  await collect(pool.stream(options))
  assert.deepEqual(codex.accounts, ['a2'])
  health.clear('codex')
  const chunks = await collect(pool.stream(options))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a2', 'a2'])
})

test('select: a quota park the usage snapshot contradicts is released, not waited out', async () => {
  // The reported outage: one 429 carried the weekly window's rollover, so the
  // account was parked for 40+ hours while its usage endpoint still reported
  // quota. The snapshot is authoritative — the park must not outlive it.
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health, warnings } = makePool({ codex }, {
    usage: usageFetchers({
      'codex/a1': windowUsage(30, 4 * 24 * 60 * 60_000),
      'codex/a2': windowUsage(80, 4 * 24 * 60 * 60_000),
    }),
  })
  health.markUnavailable(accountKey('codex', 'a1'), 45 * 3_600_000, 'RATE_LIMIT')
  await collect(pool.stream(OPTIONS))
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), true, 'the contradicted record was dropped')
  assert.ok(warnings.some(w => w.includes('released') && w.includes('a1')), 'the release is reported')
})

test('select: once released, a contradicted account rejoins failover', async () => {
  // Same park, but the healthy account cannot serve: the released one must
  // pick the request up instead of the pool failing outright.
  const codex = new FakeAdapter(async function* (_options, account) {
    if (account === 'a2') {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'link down' } } }
      return
    }
    yield* serveOk(account)
  })
  const { pool, health } = makePool({ codex }, {
    usage: usageFetchers({
      'codex/a1': windowUsage(30, 4 * 24 * 60 * 60_000),
      'codex/a2': windowUsage(10, 4 * 24 * 60 * 60_000),
    }),
  })
  health.markUnavailable(accountKey('codex', 'a1'), 45 * 3_600_000, 'RATE_LIMIT')
  const chunks = await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a2', 'a1'])
  assert.equal((chunks[0] as { text: string }).text, 'a1')
})

test('select: a quota park the snapshot corroborates is kept', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex }, {
    usage: usageFetchers({
      'codex/a1': windowUsage(100, 3 * 24 * 60 * 60_000),
      'codex/a2': windowUsage(10, 3 * 24 * 60 * 60_000),
    }),
  })
  health.markUnavailable(accountKey('codex', 'a1'), 45 * 3_600_000, 'RATE_LIMIT')
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a2'], 'an exhausted window still keeps the account out')
})

test('select: an auth park is never released by a healthy usage snapshot', async () => {
  // A rejected credential is a verdict about the account; the usage endpoint
  // answering proves nothing about the login the inference call needs.
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex }, {
    usage: usageFetchers({ 'codex/a1': windowUsage(0, 5 * 60 * 60_000) }),
  })
  health.markUnavailable(accountKey('codex', 'a1'), 12 * 3_600_000, 'AUTH')
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a2'])
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false, 'the auth record survives')
})

test('select: a member parked by a non-quota record alongside a quota one stays parked', async () => {
  // Only a park that is quota-derived all the way down may be re-checked:
  // the account-level SERVER record here is not something usage can contradict.
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex }, {
    usage: usageFetchers({ 'codex/a1': windowUsage(0, 5 * 60 * 60_000) }),
  })
  health.markUnavailable(accountKey('codex', 'a1'), 60_000, 'SERVER')
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 45 * 3_600_000, 'RATE_LIMIT')
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a2'])
})

test('select: unsupported providers, usage errors, and empty/non-applicable windows never lift a cooldown', async () => {
  for (const [label, usage] of [
    ['no fetcher (unsupported provider)', () => undefined],
    ['usage fetch error', () => () => Promise.reject(new OAuthEndpointError('usage 429', 429, undefined, 60_000))],
    ['supported: false', () => () => Promise.resolve({ supported: false } as ProviderUsage)],
    ['empty windows', () => () => Promise.resolve({ supported: true, windows: [] } as ProviderUsage)],
    ['non-applicable scoped window', () => () => Promise.resolve({
      supported: true,
      windows: [{ kind: 'weekly', scope: 'other-model', usedPercent: 10 }],
    } as ProviderUsage)],
  ] as const) {
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const single = new Map<string, PoolDefinition>([
      [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'a1', model: 'm' }] }],
    ])
    const { pool, health } = makePool({ codex }, { families: single, usage })
    health.markUnavailable(accountKey('codex', 'a1'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', Date.now(), {
      retryAfterMs: 41 * 3_600_000,
    })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError, label)
      assert.equal(error.code, 'RATE_LIMIT', label)
      return true
    })
    assert.equal(codex.calls, 0, `${label}: cooldown must not be lifted`)
    assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false, `${label}: park stays active`)
  }
})

test('select: remaining quota never defeats a short 429 Retry-After or default burst backoff', async () => {
  for (const retryAfterMs of [90_000, undefined]) {
    let calls = 0
    const codex = new FakeAdapter((_options, account) => {
      calls += 1
      if (account === 'a1' && calls === 1) {
        return serveFail(new LlmError('burst limited', 'RATE_LIMIT',
          retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs }))
      }
      return serveOk(account)
    })
    const { pool, health } = makePool({ codex }, {
      usage: usageFetchers({
        'codex/a1': windowUsage(15, 7 * 24 * 60 * 60_000),
        'codex/a2': windowUsage(50, 7 * 24 * 60 * 60_000),
      }),
    })
    // First call: a1 hits 429 and fails over to a2.
    await collect(pool.stream(OPTIONS))
    assert.deepEqual(codex.accounts, ['a1', 'a2'])
    assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
    // Second call: real remaining weekly quota on a1 must NOT lift the 90s / 5m backoff.
    await collect(pool.stream(OPTIONS))
    assert.deepEqual(codex.accounts, ['a1', 'a2', 'a2'])
    assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
    const cooling = health.coolingRecord(accountKey('codex', 'a1'))
    assert.ok(cooling !== undefined)
    assert.ok(cooling.unavailableUntil - Date.now() <= (retryAfterMs ?? DEFAULT_QUOTA_COOLDOWN_MS))
  }
})

test('select: a contradicted long account park still recovers via Codex credit fallback', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const single = new Map<string, PoolDefinition>([
    [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'a1', model: 'm' }] }],
  ])
  const { pool, health } = makePool({ codex }, {
    families: single,
    usage: usageFetchers({
      'codex/a1': {
        ...windowUsage(100, 4 * 24 * 60 * 60_000),
        credits: { hasCredits: true, unlimited: false, balance: '50' },
      },
    }),
  })
  health.markUnavailable(accountKey('codex', 'a1'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', Date.now(), {
    retryAfterMs: 41 * 3_600_000,
  })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), true)
})

test('select: same-account tier keeps all models when reconciling a shared account cooldown', async () => {
  const seenModels: string[] = []
  const codex = new FakeAdapter((options, account) => {
    seenModels.push(`${account}/${options.model}`)
    return options.model === 'gpt-5.4'
      ? serveFail(new LlmError('transient', 'TRANSPORT'))
      : serveOk(options.model)
  })
  const { pool, health } = makePool({ codex }, {
    tiers: {
      smart: [
        { provider: 'codex', account: 'a1', model: 'gpt-5.4' },
        { provider: 'codex', account: 'a1', model: 'gpt-5.4-mini' },
      ],
    },
    usage: usageFetchers({ 'codex/a1': windowUsage(20, 4 * 24 * 60 * 60_000) }),
  })
  health.markUnavailable(accountKey('codex', 'a1'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', Date.now(), {
    retryAfterMs: 41 * 3_600_000,
  })
  const chunks = await collect(pool.stream({ ...OPTIONS, model: 'smart' }))
  assert.deepEqual(seenModels, ['a1/gpt-5.4', 'a1/gpt-5.4-mini'])
  assert.equal((chunks[0] as { text: string }).text, 'gpt-5.4-mini')
})

test('select: concurrent requests reconciling the same cooldown both succeed without NO_ADAPTER', async () => {
  let resolveUsage: ((usage: ProviderUsage) => void) | undefined
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const single = new Map<string, PoolDefinition>([
    [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'a1', model: 'm' }] }],
  ])
  const { pool, health } = makePool({ codex }, {
    families: single,
    usage: () => () => new Promise<ProviderUsage>(resolve => { resolveUsage = resolve }),
  })
  health.markUnavailable(accountKey('codex', 'a1'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', Date.now(), {
    retryAfterMs: 41 * 3_600_000,
  })
  const first = collect(pool.stream(OPTIONS))
  const second = collect(pool.stream(OPTIONS))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(resolveUsage)
  resolveUsage(windowUsage(25, 4 * 24 * 60 * 60_000))
  const [chunks1, chunks2] = await Promise.all([first, second])
  assert.equal((chunks1[0] as { text: string }).text, 'a1')
  assert.equal((chunks2[0] as { text: string }).text, 'a1')
  assert.deepEqual(codex.accounts, ['a1', 'a1'])
})

test('select: reconciliation does not erase a newer block recorded while awaiting usage', async () => {
  for (const newer of [
    { key: accountKey('codex', 'a1'), duration: 24 * 3_600_000, reason: 'AUTH' },
    { key: accountKey('codex', 'a1'), duration: 90_000, reason: 'RATE_LIMIT', clearFirst: true },
    { key: memberKey('codex', 'a1', 'm'), duration: 60_000, reason: 'SERVER' },
  ]) {
    let resolveUsage: ((usage: ProviderUsage) => void) | undefined
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const single = new Map<string, PoolDefinition>([
      [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'a1', model: 'm' }] }],
    ])
    const { pool, health } = makePool({ codex }, {
      families: single,
      usage: () => () => new Promise<ProviderUsage>(resolve => { resolveUsage = resolve }),
    })
    health.markUnavailable(accountKey('codex', 'a1'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', Date.now(), {
      retryAfterMs: 41 * 3_600_000,
    })
    const pending = collect(pool.stream(OPTIONS))
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.ok(resolveUsage)
    if (newer.clearFirst) health.clear('codex', 'a1')
    health.markUnavailable(newer.key, newer.duration, newer.reason)
    resolveUsage(windowUsage(10, 4 * 24 * 60 * 60_000))
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, newer.reason)
      return true
    })
    assert.equal(codex.calls, 0, `${newer.reason} recorded during await must keep member blocked`)
    assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
  }
})

test('select: Claude per-model cooldowns stay isolated and respect model-scoped provider resets', async t => {
  t.mock.method(Math, 'random', () => 0)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const opusResetMs = 4 * 3_600_000
  const claude = new FakeAdapter((options, account) =>
    options.model === 'claude-opus-5'
      ? serveFail(new LlmError('opus lane reset', 'RATE_LIMIT', { providerRetryAfterMs: opusResetMs }))
      : serveOk(`${account}/${options.model}`))
  const families = new Map<string, PoolDefinition>([
    [poolKey('claude', 'claude-opus-5'), { members: [{ provider: 'claude', account: 'a1', model: 'claude-opus-5' }] }],
    [poolKey('claude', 'claude-sonnet-5'), { members: [{ provider: 'claude', account: 'a1', model: 'claude-sonnet-5' }] }],
  ])
  const { pool, health } = makePool({ claude }, {
    families,
    usage: usageFetchers({
      'claude/a1': {
        supported: true,
        windows: [
          { kind: 'session', usedPercent: 10 },
          { kind: 'weekly', scope: 'opus', usedPercent: 40 },
          { kind: 'weekly', scope: 'sonnet', usedPercent: 15 },
        ],
      },
    }),
  })
  // Opus hits a 4h model-scoped reset. A lookup made after that still shows
  // Opus quota, so it is retried once; the rejection restores its full reset.
  const rejected = collect(pool.stream({ provider: 'claude', model: 'claude-opus-5', messages: [] }))
  for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(claude.calls, 1)
  t.mock.timers.tick(RECHECK_SPACING_MS)
  await assert.rejects(
    rejected,
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'RATE_LIMIT')
      assert.equal(error.failure.providerRetryAfterMs, opusResetMs)
      return true
    },
  )
  // Sibling Sonnet on the same account serves normally without disturbing Opus.
  const sonnetChunks = await collect(pool.stream({ provider: 'claude', model: 'claude-sonnet-5', messages: [] }))
  assert.equal((sonnetChunks[0] as { text: string }).text, 'a1/claude-sonnet-5')
  assert.equal(health.isMemberAvailable('claude', 'a1', 'claude-opus-5'), false)

  // Later requests get one more try whenever that check may be made again.
  t.mock.timers.tick(10 * 60_000)
  for (const sinceRetryMs of [0, RECHECK_SPACING_MS]) {
    t.mock.timers.tick(sinceRetryMs)
    await assert.rejects(
      collect(pool.stream({ provider: 'claude', model: 'claude-opus-5', messages: [] })),
      (error: unknown) => {
        assert.ok(error instanceof LlmError)
        assert.equal(error.code, 'RATE_LIMIT')
        assert.equal(error.failure.providerRetryAfterMs, opusResetMs - sinceRetryMs)
        return true
      },
    )
    assert.equal(claude.calls, 4, 'Opus is retried once and not re-called right after its rejection')
  }
})

test('stream: 41h 429 reports genuine ~41h hint on first and subsequent exhaustion while re-probing after 1h', async t => {
  t.mock.method(Math, 'random', () => 0)
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const longResetMs = 41 * 3_600_000
  let recovered = false
  const codex = new FakeAdapter((_options, account) =>
    recovered
      ? serveOk(account)
      : serveFail(new LlmError('usage limit reached', 'RATE_LIMIT', {
        providerRetryAfterMs: account === 'a1' ? longResetMs : longResetMs + 4 * 3_600_000,
      })))
  const { pool, health } = makePool({ codex })

  // First exhaustion: genuine earliest upstream reset (~41h), NOT capped 1h.
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(error.failure.providerRetryAfterMs, longResetMs)
    assert.match(error.message, /earliest member recovers in 41h00m/)
    return true
  })
  assert.equal(codex.calls, 2)

  // Subsequent exhaustion 15m later: still cooling internally, reports ~40h45m with 0 adapter calls.
  t.mock.timers.tick(15 * 60_000)
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(error.failure.providerRetryAfterMs, longResetMs - 15 * 60_000)
    assert.match(error.message, /recovers in 40h45m/)
    return true
  })
  assert.equal(codex.calls, 2)

  // Past the 1h internal re-probe ceiling, the pool re-probes and recovers.
  t.mock.timers.tick(45 * 60_000)
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), true)
  recovered = true
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.equal(codex.calls, 3)
})

test('stream: exhausted reports earliest applicable recovery across members even with shorter same-member blocker', async t => {
  t.mock.method(Math, 'random', () => 0)
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const codex = new FakeAdapter(() => serveOk())
  const { pool, health } = makePool({ codex })
  // a1 has both a 41h account park and a 60s member SERVER park: a1 still cannot recover for 41h.
  health.markUnavailable(accountKey('codex', 'a1'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', now, {
    retryAfterMs: 41 * 3_600_000,
  })
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'SERVER', now)
  health.markUnavailable(accountKey('codex', 'a2'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', now, {
    retryAfterMs: 2 * 3_600_000,
  })
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(error.failure.providerRetryAfterMs, 2 * 3_600_000)
    return true
  })
  assert.equal(codex.calls, 0)
})

test('select: all quota-parked members confirmed 100% without credits return an actionable wait without adapter calls', async () => {
  for (const parkMs of [41 * 3_600_000, 90_000]) {
    const codex = new FakeAdapter(() => serveOk('should not run'))
    const { pool, health, warnings } = makePool({ codex }, {
      usage: usageFetchers({
        'codex/a1': windowUsage(100, 3 * 24 * 60 * 60_000),
        'codex/a2': windowUsage(100, 4 * 24 * 60 * 60_000),
      }),
    })
    health.markUnavailable(accountKey('codex', 'a1'), Math.min(parkMs, MAX_QUOTA_COOLDOWN_MS), 'RATE_LIMIT', Date.now(), {
      retryAfterMs: parkMs,
    })
    health.markUnavailable(accountKey('codex', 'a2'), Math.min(parkMs, MAX_QUOTA_COOLDOWN_MS), 'RATE_LIMIT', Date.now(), {
      retryAfterMs: parkMs,
    })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'RATE_LIMIT')
      assertWaitsUntilReset(error, 3 * 24 * 60 * 60_000)
      assert.match(error.message, /exhausted subscription quota/)
      assert.match(error.message, /Settings > Subscriptions/)
      return true
    })
    assert.equal(codex.calls, 0)
    assert.ok(warnings.some(message => message.includes('exhausted subscription quota')))
  }
})

test('select: non-quota cooldowns stay meaningful even when another member is quota-parked at 100%', async () => {
  for (const nonQuota of [
    { key: memberKey('codex', 'a1', 'm'), duration: 60_000, reason: 'SERVER' },
    { key: accountKey('codex', 'a1'), duration: 24 * 3_600_000, reason: 'AUTH' },
  ]) {
    const codex = new FakeAdapter(() => serveOk('should not run'))
    const { pool, health } = makePool({ codex }, {
      usage: usageFetchers({
        'codex/a1': windowUsage(10, 4 * 24 * 60 * 60_000),
        'codex/a2': windowUsage(100, 4 * 24 * 60 * 60_000),
      }),
    })
    health.markUnavailable(nonQuota.key, nonQuota.duration, nonQuota.reason)
    health.markUnavailable(accountKey('codex', 'a2'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', Date.now(), {
      retryAfterMs: 41 * 3_600_000,
    })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      // A rejected login never recovers by itself, so the other account's reset decides.
      assert.equal(error.code, nonQuota.reason === 'AUTH' ? 'RATE_LIMIT' : nonQuota.reason)
      return true
    })
    assert.equal(codex.calls, 0)
  }
})

/** The wait ends 2 to 12 seconds after the reset; the test itself may take a moment. */
function assertWaitsUntilReset(error: LlmError, resetInMs: number): void {
  const waitMs = error.failure.providerRetryAfterMs
  assert.ok(waitMs !== undefined && waitMs > resetInMs && waitMs <= resetInMs + 12_000, String(waitMs))
}

/** Usage fetchers reading a mutable snapshot, keyed by provider or provider/account. */
function usageFetchers(data: Record<string, ProviderUsage>) {
  return (provider: ProviderId, account: string): (() => Promise<ProviderUsage>) | undefined => {
    const snapshot = data[`${provider}/${account}`] ?? data[provider]
    return snapshot === undefined ? undefined : () => Promise.resolve(snapshot)
  }
}

/** A usage snapshot with one session window of `usedPercent`, resetting in `horizonMs`. */
function windowUsage(usedPercent: number, horizonMs: number): ProviderUsage {
  return {
    supported: true,
    windows: [{ kind: 'session', usedPercent, resetsAt: Date.now() + horizonMs }],
  }
}

test('quota_aware: the most urgent window (soon reset, plenty left) wins', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, {
    strategy: 'quota_aware',
    usage: usageFetchers({
      'codex/a1': windowUsage(50, 5 * 60 * 60_000),
      'codex/a2': windowUsage(10, 30 * 60_000),
    }),
  })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
})

for (const strategy of ['quota_aware', 'quota_normalized'] as const) test(`${strategy}: independently selects across mixed session and weekly windows`, async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  // a1: Session window has 3h left (ratio ~1.33), weekly window has 6d left (ratio ~1.05)
  // a2: Session window has 5h left (ratio 1.0), weekly window has 36h (~1.5d) left with 95% quota (ratio ~4.4)
  // Under absolute ms scoring, a1's 3h session would dwarf a2's 36h weekly window.
  // Under normalized burn rate ratios, a2's expiring weekly quota correctly outranks a1.
  const { pool } = makePool({ codex }, {
    strategy,
    usage: usageFetchers({
      'codex/a1': {
        supported: true,
        windows: [
          { kind: 'session', durationMs: 18000000, usedPercent: 20, resetsAt: Date.now() + 3 * 60 * 60_000 },
          { kind: 'weekly', durationMs: 604800000, usedPercent: 10, resetsAt: Date.now() + 6 * 24 * 60 * 60_000 },
        ],
      },
      'codex/a2': {
        supported: true,
        windows: [
          { kind: 'session', durationMs: 18000000, usedPercent: 0, resetsAt: Date.now() + 5 * 60 * 60_000 },
          { kind: 'weekly', durationMs: 604800000, usedPercent: 5, resetsAt: Date.now() + 36 * 60 * 60_000 },
        ],
      },
    }),
  })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, strategy === 'quota_aware' ? 'a1' : 'a2')
})

for (const strategy of ['quota_aware', 'quota_normalized'] as const) test(`${strategy}: a near-full account is deferred behind a healthy account`, async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, {
    strategy,
    usage: usageFetchers({
      'codex/a1': windowUsage(50, 5 * 60 * 60_000),
      'codex/a2': windowUsage(96, 30 * 60_000),
    }),
  })
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a1'])
})

for (const strategy of ['priority', 'quota_aware', 'quota_normalized'] as const) {
  for (const full of [100, 105]) test(`${strategy}: ${full}% never spends credits ahead of 95%`, async () => {
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool } = makePool({ codex }, { strategy, usage: usageFetchers({
      'codex/a1': windowUsage(full, 60_000),
      'codex/a2': windowUsage(95, 86_400_000),
    }) })
    for (let i = 0; i < 3; i++) await collect(pool.stream({ ...OPTIONS, sessionId: SessionId('credits') }))
    assert.deepEqual(codex.accounts, ['a2', 'a2', 'a2'])
  })

  test(`${strategy}: all exhausted accounts stop with actionable quota notice, without requests`, async () => {
    const codex = new FakeAdapter(() => serveOk('would spend credits'))
    const { pool, warnings } = makePool({ codex }, { strategy, usage: usageFetchers({
      'codex/a1': windowUsage(100, 60_000),
      'codex/a2': windowUsage(105, 120_000),
    }) })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'RATE_LIMIT')
      assertWaitsUntilReset(error, 60_000)
      assert.match(error.message, /all currently usable accounts.*exhausted subscription quota/)
      assert.match(error.message, /no remaining Codex credits/)
      assert.match(error.message, /Settings > Subscriptions/)
      return true
    })
    assert.deepEqual(codex.accounts, [])
    assert.ok(warnings.some(message => message.includes('exhausted subscription quota')))
  })

  test(`${strategy}: remaining credits keep a fully used account available after included quota`, async () => {
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const funded = { ...windowUsage(100, 60_000), credits: { hasCredits: true, unlimited: false, balance: '13677.11' } }
    const { pool } = makePool({ codex }, { strategy, usage: usageFetchers({
      'codex/a1': funded,
      'codex/a2': windowUsage(100, 120_000),
    }) })
    await collect(pool.stream(OPTIONS))
    assert.deepEqual(codex.accounts, ['a1'])
  })

  test(`${strategy}: included quota is spent before a credit-funded account`, async () => {
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const funded = { ...windowUsage(100, 60_000), credits: { hasCredits: true, unlimited: false, balance: '9' } }
    const { pool } = makePool({ codex }, { strategy, usage: usageFetchers({
      'codex/a1': funded,
      'codex/a2': windowUsage(50, 86_400_000),
    }) })
    await collect(pool.stream(OPTIONS))
    assert.deepEqual(codex.accounts, ['a2'])
  })

  test(`${strategy}: sticky credit-funded account yields when another account still has near-full included quota`, async () => {
    const funded = { ...windowUsage(100, 60_000), credits: { hasCredits: true, unlimited: false, balance: '12.5' } }
    const data: Record<string, ProviderUsage> = {
      'codex/a1': funded,
      'codex/a2': windowUsage(100, 60_000),
    }
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool, usage } = makePool({ codex }, { strategy, usage: usageFetchers(data) })
    const options = { ...OPTIONS, sessionId: SessionId('sticky-credits-yields') }
    await collect(pool.stream(options))
    data['codex/a2'] = windowUsage(96, 60_000)
    usage.invalidate('codex', 'a2')
    await collect(pool.stream(options))
    assert.deepEqual(codex.accounts, ['a1', 'a2'])
  })

  test(`${strategy}: sticky credit-funded account holds when all included quota is exhausted`, async () => {
    const funded = { ...windowUsage(100, 60_000), credits: { hasCredits: true, unlimited: false, balance: '12.5' } }
    const data: Record<string, ProviderUsage> = {
      'codex/a1': windowUsage(100, 60_000),
      'codex/a2': funded,
      'codex/a3': windowUsage(100, 60_000),
    }
    const family = new Map<string, PoolDefinition>([
      [poolKey('codex', 'm'), {
        members: [
          { provider: 'codex', account: 'a1', model: 'm' },
          { provider: 'codex', account: 'a2', model: 'm' },
          { provider: 'codex', account: 'a3', model: 'm' },
        ],
      }],
    ])
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool, usage } = makePool({ codex }, { strategy, families: family, usage: usageFetchers(data) })
    const options = { ...OPTIONS, sessionId: SessionId('sticky-credits-holds') }
    await collect(pool.stream(options))
    data['codex/a1'] = funded
    usage.invalidate('codex', 'a1')
    await collect(pool.stream(options))
    await collect(pool.stream({ ...OPTIONS, sessionId: SessionId('fresh-credits') }))
    assert.deepEqual(codex.accounts, ['a2', 'a2', 'a1'])
  })

  test(`${strategy}: sticky account loses eligibility once exhausted and returns after reset`, async () => {
    let firstUsed = 10
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool, usage } = makePool({ codex }, { strategy,
      usage: (_provider, account) => async () => windowUsage(account === 'a1' ? firstUsed : 96, 60_000),
    })
    const options = { ...OPTIONS, sessionId: SessionId('sticky-reset') }
    await collect(pool.stream(options))
    firstUsed = 100
    usage.invalidate('codex', 'a1')
    await collect(pool.stream(options))
    assert.deepEqual(codex.accounts, ['a1', 'a2'])
    firstUsed = 0
    usage.invalidate('codex', 'a1')
    // A new session has no priority stickiness to the second account.
    await collect(pool.stream({ ...OPTIONS, sessionId: SessionId('after-reset') }))
    assert.equal(codex.accounts.at(-1), 'a1')
  })
}

test('quota_aware: near-full accounts rank by remaining quota rather than pool order', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, { strategy: 'quota_aware', usage: usageFetchers({
    'codex/a1': windowUsage(99, 86_400_000),
    'codex/a2': windowUsage(95, 86_400_000),
  }) })
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a2'])
})

test('quota_aware: fallback failure never falls through to a known exhausted account', async () => {
  const codex = new FakeAdapter((_options, account) => account === 'a1'
    ? serveOk('would spend credits') : serveFail(new LlmError('offline', 'TRANSPORT')))
  const { pool } = makePool({ codex }, { strategy: 'quota_aware', usage: usageFetchers({
    'codex/a1': windowUsage(100, 60_000),
    'codex/a2': windowUsage(95, 60_000),
  }) })
  await assert.rejects(collect(pool.stream(OPTIONS)))
  assert.deepEqual(codex.accounts, ['a2'])
})

test('quota_aware: an account without telemetry sinks behind a measured one', async () => {
  const copilot = new FakeAdapter((_options, account) => serveOk(account))
  const family = new Map<string, PoolDefinition>([
    [poolKey('copilot', 'm'), {
      members: [
        { provider: 'copilot', account: 'a1', model: 'm' },
        { provider: 'copilot', account: 'a2', model: 'm' },
      ],
    }],
  ])
  const { pool } = makePool({ copilot }, {
    strategy: 'quota_aware',
    families: family,
    // a1 has no fetcher (urgency 0); a2 is measured — even 90% used wins.
    usage: usageFetchers({ 'copilot/a2': windowUsage(90, 60 * 60_000) }),
  })
  await collect(pool.stream({ ...OPTIONS, provider: 'copilot' }))
  assert.deepEqual(copilot.accounts, ['a2'])
})

test('quota_aware: hysteresis holds the sticky account until the margin is beaten', async () => {
  const data: Record<string, ProviderUsage> = {
    'codex/a1': windowUsage(0, 100 * 60_000),
    'codex/a2': windowUsage(0, 10 * 60_000),
  }
  const usage = usageFetchers(data)
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, usage: tracker } = makePool({ codex }, { strategy: 'quota_aware', switchMargin: 2, usage })
  const options = { ...OPTIONS, sessionId: SessionId('s1') }

  await collect(pool.stream(options))
  assert.deepEqual(codex.accounts, ['a2'])

  data['codex/a2'] = windowUsage(0, 100 * 60_000)
  data['codex/a1'] = windowUsage(0, 60 * 60_000)
  tracker.invalidate('codex')
  const chunks = await collect(pool.stream(options))
  assert.equal((chunks[0] as { text: string }).text, 'a2')

  data['codex/a1'] = windowUsage(0, 30 * 60_000)
  tracker.invalidate('codex')
  const switched = await collect(pool.stream(options))
  assert.equal((switched[0] as { text: string }).text, 'a1')
})

test('stream: a pre-chunk quota failure cools the whole account and fails over', async () => {
  const usageCalls: string[] = []
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('limited', 'RATE_LIMIT', { providerRetryAfterMs: 42_000 }))
      : serveOk('a2'))
  const { pool, health, usage, warnings } = makePool({ codex }, {
    usage: (provider, account) => {
      if (provider !== 'codex' || account !== 'a1') return undefined
      return () => {
        usageCalls.push(account)
        return Promise.resolve(windowUsage(10, 60 * 60_000))
      }
    },
  })
  const member = { provider: 'codex' as const, account: 'a1', model: 'm' }
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 1)
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a1', 'a2'])
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
  assert.equal(health.isMemberAvailable('codex', 'a1', 'other-model'), false)
  assert.equal(health.isMemberAvailable('codex', 'a2', 'm'), true)
  assert.equal(warnings.some(message => message.includes('trying the next member')), true)
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 2)
})

test('stream: a claude quota failure cools only the failing member', async () => {
  const claude = new FakeAdapter((_options, account) =>
    account === 'a1' ? serveFail(new LlmError('lane full', 'QUOTA')) : serveOk('a2'))
  const family = new Map<string, PoolDefinition>([
    [poolKey('claude', 'claude-opus-5'), {
      members: [
        { provider: 'claude', account: 'a1', model: 'claude-opus-5' },
        { provider: 'claude', account: 'a2', model: 'claude-opus-5' },
      ],
    }],
  ])
  const { pool, health } = makePool({ claude }, { families: family })
  await collect(pool.stream({ provider: 'claude', model: 'claude-opus-5', messages: [] }))
  assert.equal(health.isMemberAvailable('claude', 'a1', 'claude-opus-5'), false)
  assert.equal(health.isMemberAvailable('claude', 'a1', 'claude-sonnet-5'), true)
})

test('stream: a transient failure does not invalidate the usage snapshot', async () => {
  const usageCalls: string[] = []
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1' ? serveFail(new LlmError('boom', 'SERVER')) : serveOk('a2'))
  const { pool, usage } = makePool({ codex }, {
    usage: (provider, account) => {
      if (provider !== 'codex' || account !== 'a1') return undefined
      return () => {
        usageCalls.push(account)
        return Promise.resolve(windowUsage(10, 60 * 60_000))
      }
    },
  })
  const member = { provider: 'codex' as const, account: 'a1', model: 'm' }
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 1)
  await collect(pool.stream(OPTIONS))
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 1)
})

test('stream: quota_aware selection never re-hits a usage endpoint still cooling down from a 429 (issue #46)', async () => {
  // Every quota_aware stream() re-consults quotaFor for every usable member
  // (see select() above), so a real completion loop calls it once per
  // request. Anthropic's usage endpoint rate-limits progressively — each hit
  // inside the retry-after window pushes the next one further out — so
  // retrying it on every request permanently locks the account out.
  const usageCalls: string[] = []
  const error = new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000)
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, {
    strategy: 'quota_aware',
    usage: (provider, account) => {
      if (provider !== 'codex' || account !== 'a1') return undefined
      return () => { usageCalls.push(account); return Promise.reject(error) }
    },
  })
  await collect(pool.stream(OPTIONS))
  await collect(pool.stream(OPTIONS))
  await collect(pool.stream(OPTIONS))
  assert.equal(usageCalls.length, 1, 'three requests in a row must cost at most one usage-endpoint hit')
})

test('stream: a caller abandoning the stream closes the member stream', async () => {
  let closed = false
  async function* longServe(): AsyncIterable<StreamChunk> {
    try {
      yield { type: 'text-delta', index: 0, text: 'a' }
      yield { type: 'text-delta', index: 0, text: 'b' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      closed = true
    }
  }
  const { pool } = makePool({ codex: new FakeAdapter(() => longServe()) })
  for await (const chunk of pool.stream(OPTIONS)) {
    void chunk
    break
  }
  assert.equal(closed, true)
})

test('stream: a post-chunk failure propagates without switching accounts', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1' ? servePartial(new LlmError('boom', 'SERVER')) : serveOk('a2'))
  const { pool } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => error instanceof LlmError && error.code === 'SERVER',
  )
  assert.deepEqual(codex.accounts, ['a1'])
})

test('stream: request-fault failures rethrow without trying other accounts', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('too long', 'CONTEXT_WINDOW_EXCEEDED'))
      : serveOk('a2'))
  const { pool, health } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => error instanceof LlmError && error.code === 'CONTEXT_WINDOW_EXCEEDED',
  )
  assert.deepEqual(codex.accounts, ['a1'])
  assert.equal(health.isAvailable(memberKey('codex', 'a1', 'm')), true)
})

test('stream: an empty completion fails over without parking the member', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('model returned a completed response with no content', 'EMPTY_RESPONSE'))
      : serveOk('a2'))
  const { pool, health } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), true)
})

test('stream: empty completions in one session do not stall another session', async () => {
  const codex = new FakeAdapter((options, account) =>
    options.sessionId === SessionId('poison')
      ? serveFail(new LlmError('model returned a completed response with no content', 'EMPTY_RESPONSE'))
      : serveOk(account))
  const { pool } = makePool({ codex })
  await assert.rejects(collect(pool.stream({ ...OPTIONS, sessionId: SessionId('poison') })), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'EMPTY_RESPONSE')
    assert.equal(error.failure.providerRetryAfterMs, undefined)
    return true
  })
  const chunks = await collect(pool.stream({ ...OPTIONS, sessionId: SessionId('healthy') }))
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.deepEqual(codex.accounts, ['a1', 'a2', 'a1'])
})

for (const strategy of ['priority', 'quota_aware', 'quota_normalized'] as const) test(`stream: ${strategy} gives no wait when the member with an empty completion can retry at once`, async () => {
  for (const limitMs of [60 * 60_000, 3 * 24 * 60 * 60_000]) {
    let empties = 0
    const codex = new FakeAdapter((_options, account) => {
      if (account === 'a1') return serveFail(new LlmError('usage limit', 'RATE_LIMIT', { providerRetryAfterMs: limitMs }))
      return empties++ === 0
        ? serveFail(new LlmError('model returned a completed response with no content', 'EMPTY_RESPONSE'))
        : serveOk(account)
    })
    const { pool, health } = makePool({ codex }, { strategy })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'EMPTY_RESPONSE')
      assert.equal(error.failure.providerRetryAfterMs, undefined, `a1's ${limitMs} ms limit must not set the wait`)
      return true
    })
    assert.equal(health.isMemberAvailable('codex', 'a2', 'm'), true)
    const chunks = await collect(pool.stream(OPTIONS))
    assert.equal((chunks[0] as { text: string }).text, 'a2')
    assert.deepEqual(codex.accounts, ['a1', 'a2', 'a2'])
  }
})

test('stream: an empty first stream counts as a transient failure', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1' ? serveEmpty() : serveOk('a2'))
  const { pool } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
})

test('stream: an exhausted pool throws RATE_LIMIT with the earliest recovery hint', async t => {
  t.mock.method(Math, 'random', () => 0)
  const codex = new FakeAdapter((_options, account) =>
    serveFail(new LlmError(account, 'RATE_LIMIT', {
      providerRetryAfterMs: account === 'a1' ? 42_000 : 90_000,
    })))
  const { pool } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'RATE_LIMIT')
      const retryAfter = error.failure.providerRetryAfterMs
      assert.ok(retryAfter !== undefined && retryAfter > 0 && retryAfter <= 42_000)
      assert.match(error.message, /2 of 2 member\(s\) failed; last codex\/a2\/m \(RATE_LIMIT: a2\)/)
      assert.match(error.message, /earliest member recovers in \d+s/)
      return true
    },
  )
})

test('Google pool skips exhausted accounts across models and preserves monthly allowance guidance', async t => {
  t.mock.method(Math, 'random', () => 0)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const provider = 'google-ai-ultra'
  const waitSeconds = 3 * 86_400 + 4 * 3600
  let lastAccountExhausted = false
  const adapter = new FakeAdapter((_options, account) => account === 'a1' || lastAccountExhausted
    ? serveFail(googleAiUltraLlmError(allowanceDecision(waitSeconds))) : serveOk())
  const families = new Map<string, PoolDefinition>(['primary-model', 'sibling-model'].map(model => [
    poolKey(provider, model), { members: ['a1', 'a2'].map(account => ({ provider, account, model })) },
  ]))
  const { pool, health } = makePool({ [provider]: adapter }, { families })
  await collect(pool.stream({ ...OPTIONS, provider, model: 'primary-model' }))
  assert.deepEqual(adapter.accounts, ['a1', 'a2'])
  assert.equal(health.isMemberAvailable(provider, 'a1', 'sibling-model'), false)
  assert.equal(health.isMemberAvailable(provider, 'a2', 'sibling-model'), true)
  health.markUnavailable(memberKey(provider, 'a1', 'sibling-model'), 60_000, 'SERVER')
  lastAccountExhausted = true

  for (const model of ['sibling-model', 'primary-model']) {
    await assert.rejects(collect(pool.stream({ ...OPTIONS, provider, model })), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, GOOGLE_ALLOWANCE_LIMIT_CODE)
      assert.equal(error.failure.status, 429)
      assert.equal(error.failure.providerRetryAfterMs, waitSeconds * 1000)
      assert.match(error.message, /You've reached your monthly Google AI Ultra allowance in third-party apps\./)
      assert.match(error.message, /It resets in 3d 4h\./)
      assert.match(error.message, /Use a Gemini API key \(https:\/\/aistudio\.google\.com\/apikey\) or wait for it to reset\./)
      assert.doesNotMatch(error.message, /switch.*model|https:\/\/ai\.dev\/ultra|upgrade/i)
      return true
    })
  }
  assert.deepEqual(adapter.accounts, ['a1', 'a2', 'a2'], 'cooling members are skipped before contacting the adapter')
})

test('Codex stream overload preserves the reported seconds through pool exhaustion', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const { ResponsesStreamTranslator } = await import('../src/translate/responses.js')
  const codex = new FakeAdapter(async function* () {
    new ResponsesStreamTranslator().push({ type: 'response.failed', response: { error: {
      code: 'server_is_overloaded', message: 'busy', headers: { 'retry-after-ms': null, 'retry-after': '120' },
    } } })
  })
  const { pool } = makePool({ codex })
  for (const expected of [120000, 30000]) {
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'SERVER')
      assert.equal(error.failure.providerRetryAfterMs, expected)
      return true
    })
    assert.deepEqual(codex.accounts, ['a1', 'a2'])
    t.mock.timers.tick(90000)
  }
})

test('stream: a transport failure on a single-member pool is reported as TRANSPORT, not RATE_LIMIT (issue #139)', async () => {
  const transport = new LlmError('codex API request failed: ECONNRESET', 'TRANSPORT')
  const codex = new FakeAdapter(() => serveFail(transport))
  const single = new Map<string, PoolDefinition>([
    [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'only', model: 'm' }] }],
  ])
  const { pool, health, warnings } = makePool({ codex }, { families: single })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'TRANSPORT', 'no member is cooling, so the code must be the member\'s own')
      assert.equal(error.failure.providerRetryAfterMs, undefined)
      assert.equal(error, transport, 'a one-member pool passes the member\'s own error through untouched')
      assert.equal(error.message, 'codex API request failed: ECONNRESET', 'no pool wrapper is added')
      return true
    },
  )
  assert.equal(health.isMemberAvailable('codex', 'only', 'm'), true, 'a transport blip records no cooldown')
  assert.ok(
    warnings.some(message => message === 'pool "m": codex/only/m failed (TRANSPORT: codex API request failed: ECONNRESET)'),
    'the attempt is still logged',
  )
})

test('stream: a pool whose every member is already cooling reports the cooling reason (issue #139)', async () => {
  const codex = new FakeAdapter(() => serveOk())
  const { pool, health } = makePool({ codex })
  const now = Date.now()
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 90_000, 'SERVER', now)
  health.markUnavailable(accountKey('codex', 'a2'), 24 * 3_600_000, 'AUTH', now)
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'SERVER', 'the earliest-recovering record names the code')
      const retryAfter = error.failure.providerRetryAfterMs
      assert.ok(retryAfter !== undefined && retryAfter > 0 && retryAfter <= 90_000)
      assert.match(error.message, /^pool "m" exhausted: every member is cooling down; codex\/a1\/m \(SERVER\) recovers in 1m\d\ds$/)
      return true
    },
  )
  assert.equal(codex.calls, 0)
})

test('stream: a mixed failover keeps the last member\'s code and names no wait while that member can serve', async () => {
  const codex = new FakeAdapter((_options, account) =>
    serveFail(account === 'a1'
      ? new LlmError('quota', 'QUOTA', { providerRetryAfterMs: 300_000 })
      : new LlmError('socket hang up', 'TRANSPORT')))
  const { pool } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'TRANSPORT')
      assert.equal(error.failure.providerRetryAfterMs, undefined, 'a dropped connection does not keep a2 from serving the next attempt')
      assert.match(error.message, /last codex\/a2\/m \(TRANSPORT: socket hang up\)$/)
      return true
    },
  )
})

test('stream: a single-member pool rethrows the member\'s own error, not the pool wrapper', async () => {
  const upstream = new LlmError('upstream overloaded', 'SERVER', {
    status: 503,
    requestId: 'req_abc' as ProviderRequestId,
    providerRetryAfterMs: 7_000,
  })
  const codex = new FakeAdapter(() => serveFail(upstream))
  const single = new Map<string, PoolDefinition>([
    [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'only', model: 'm' }] }],
  ])
  const { pool, warnings } = makePool({ codex }, { families: single })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.equal(error, upstream, 'the caller gets the upstream error object itself')
      assert.ok(error instanceof LlmError)
      assert.equal(error.message, 'upstream overloaded', 'no pool jargon is prepended')
      assert.equal(error.code, 'SERVER')
      assert.equal(error.failure.status, 503)
      assert.equal(error.failure.requestId, 'req_abc')
      assert.equal(error.failure.providerRetryAfterMs, 7_000, 'the upstream retry hint survives')
      return true
    },
  )
  assert.ok(
    warnings.some(message => message === 'pool "m": codex/only/m failed (SERVER: upstream overloaded)'),
    'the attempt is still logged for diagnostics',
  )
})

test('stream: a disabled cooldown keeps a single account retryable after a transient failure', async () => {
  let attempt = 0
  const codex = new FakeAdapter(() => {
    attempt += 1
    return attempt === 1 ? serveFail(new LlmError('overloaded', 'SERVER')) : serveOk('recovered')
  })
  const single = new Map<string, PoolDefinition>([
    [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'only', model: 'm' }] }],
  ])
  const { pool, health } = makePool({ codex }, { families: single, cooldown: false })
  await assert.rejects(collect(pool.stream(OPTIONS)))
  assert.equal(health.isMemberAvailable('codex', 'only', 'm'), true, 'nothing was parked')
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal(codex.calls, 2, 'the next request reaches the account again')
  assert.equal((chunks[0] as { text?: string }).text, 'recovered')
})

test('stream: the default cooldown still parks a single account after a transient failure', async () => {
  const codex = new FakeAdapter(() => serveFail(new LlmError('overloaded', 'SERVER')))
  const single = new Map<string, PoolDefinition>([
    [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'only', model: 'm' }] }],
  ])
  const { pool, health } = makePool({ codex }, { families: single })
  await assert.rejects(collect(pool.stream(OPTIONS)))
  assert.equal(health.isMemberAvailable('codex', 'only', 'm'), false, 'the default parks the member')
  await assert.rejects(collect(pool.stream(OPTIONS)), /every member is cooling down/)
  assert.equal(codex.calls, 1, 'the second request never reaches the provider')
})

test('resolveModel uses the pool display name', async () => {
  const family = new Map<string, PoolDefinition>([
    [poolKey('codex', 'm'), {
      members: [
        { provider: 'codex', account: 'a1', model: 'm' },
        { provider: 'codex', account: 'a2', model: 'm' },
      ],
      name: 'GPT-5.4',
      description: 'Latest frontier model.',
    }],
  ])
  const { pool } = makePool({ codex: new FakeAdapter(() => serveOk()) }, { families: family })
  const resolved = await pool.resolveModel('codex', 'm')
  assert.equal(resolved.name, 'GPT-5.4')
  assert.equal(resolved.description, 'Latest frontier model.')
})

test('resolveModel intersects member capabilities conservatively', async () => {
  const first = new FakeAdapter(() => serveOk(), {
    context: { contextWindow: 200_000 },
    defaultMaxTokens: 128_000,
    reasoning: {
      efforts: [
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('medium'), name: 'Medium' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('high'),
    },
    inputModalities: ['text', 'image'],
  })
  const second = new FakeAdapter(() => serveOk(), {
    context: { contextWindow: 100_000 },
    defaultMaxTokens: 64_000,
    reasoning: {
      efforts: [
        { id: ReasoningEffortId('medium'), name: 'Medium' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('medium'),
    },
    inputModalities: ['text'],
  })
  const family = new Map<string, PoolDefinition>([
    [poolKey('codex', 'smart'), {
      members: [
        { provider: 'codex', account: 'a1', model: 'big' },
        { provider: 'claude', account: 'a1', model: 'small' },
      ],
      extra: true,
    }],
  ])
  const { pool } = makePool({ codex: first, claude: second }, { families: family })
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.context?.contextWindow, 100_000)
  assert.equal(resolved.defaultMaxTokens, 64_000)
  assert.deepEqual(resolved.reasoning?.efforts.map(effort => effort.id), ['medium', 'high'])
  assert.equal(resolved.reasoning?.defaultEffort, 'high')
  assert.deepEqual(resolved.inputModalities, ['text'])
})

/** A member whose resolveModel always fails (misconfigured id, logged out). */
class FailingResolveAdapter extends FakeAdapter {
  constructor() {
    super(() => serveOk())
  }

  override resolveOwnModel(): Promise<LlmResolvedModelInfo> {
    return Promise.reject(new LlmError('logged out', 'AUTH'))
  }
}

test('resolveModel skips a member that fails to resolve and warns once', async () => {
  const ok = new FakeAdapter(() => serveOk(), { context: { contextWindow: 200_000 } })
  const family = new Map<string, PoolDefinition>([
    [poolKey('codex', 'smart'), {
      members: [
        { provider: 'codex', account: 'a1', model: 'm' },
        { provider: 'claude', account: 'a1', model: 'm' },
      ],
    }],
  ])
  const { pool, warnings } = makePool({ codex: ok, claude: new FailingResolveAdapter() }, { families: family })
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.context?.contextWindow, 200_000)
  await pool.resolveModel('codex', 'smart')
  assert.equal(warnings.filter(message => message.includes('failed to resolve')).length, 1)
})

test('resolveModel throws NO_ADAPTER only when every member fails to resolve', async () => {
  const { pool } = makePool({
    codex: new FailingResolveAdapter(),
  })
  await assert.rejects(
    pool.resolveModel('codex', 'm'),
    (error: unknown) => error instanceof LlmError && error.code === 'NO_ADAPTER',
  )
})

test('resolveModel reports unknown modalities when members share none', async () => {
  const family = new Map<string, PoolDefinition>([
    [poolKey('codex', 'smart'), {
      members: [
        { provider: 'codex', account: 'a1', model: 'vision' },
        { provider: 'claude', account: 'a1', model: 'text' },
      ],
    }],
  ])
  const { pool } = makePool({
    codex: new FakeAdapter(() => serveOk(), { inputModalities: ['image'] }),
    claude: new FakeAdapter(() => serveOk(), { inputModalities: ['text'] }),
  }, { families: family })
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.inputModalities, undefined)
})

test('resolveModel: a pool id equal to the catalog wire id cannot recurse', async () => {
  const codex = new FakeAdapter(() => serveOk(), { context: { contextWindow: 100_000 } })
  const { pool } = makePool({ codex })
  const resolved = await pool.resolveModel('codex', 'm')
  assert.equal(resolved.context?.contextWindow, 100_000)
  assert.equal(codex.directResolves, 0, 'member resolution went through resolveOwnModel')
})

test('select: a short cooldown that expires during usage lookup no longer blocks routing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const codex = new FakeAdapter(() => serveOk())
  const { pool, health } = makePool({ codex }, {
    usage: () => async () => {
      t.mock.timers.tick(1500)
      return windowUsage(30, 60_000)
    },
  })
  for (const account of ['a1', 'a2']) health.markUnavailable(accountKey('codex', account), 1000, 'RATE_LIMIT')
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a1'])
})

test('select: a slower account lookup cannot hide a new auth block on the first account', async () => {
  const slow = Promise.withResolvers<ProviderUsage>()
  const codex = new FakeAdapter(() => serveOk())
  const { pool, health } = makePool({ codex }, {
    usage: (_, account) => async () => account === 'a1' ? windowUsage(10, 60_000) : slow.promise,
  })
  for (const account of ['a1', 'a2']) health.markUnavailable(accountKey('codex', account), 41 * 3_600_000, 'RATE_LIMIT')
  const request = collect(pool.stream(OPTIONS))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(health.isMemberAvailable('codex', 'a1', 'm'))
  health.markUnavailable(accountKey('codex', 'a1'), 24 * 3_600_000, 'AUTH')
  slow.resolve(windowUsage(30, 60_000))
  await request
  assert.deepEqual(codex.accounts, ['a2'])
})

for (const cooldown of [true, false]) test(`stream: account-wide limits block preselected siblings within a tier (cooldown=${cooldown})`, async () => {
  const codex = new FakeAdapter((_options, account) => account === 'a1'
    ? serveFail(new LlmError('slow down', 'RATE_LIMIT', { providerRetryAfterMs: 90_000 }))
    : serveOk())
  const { pool } = makePool({ codex }, {
    cooldown,
    tiers: { smart: [
      { provider: 'codex', account: 'a1', model: 'first' },
      { provider: 'codex', account: 'a1', model: 'second' },
      { provider: 'codex', account: 'a2', model: 'third' },
    ] },
  })
  await collect(pool.stream({ ...OPTIONS, model: 'smart' }))
  assert.deepEqual(codex.accounts, ['a1', 'a2'])
  await collect(pool.stream({ ...OPTIONS, model: 'smart' }))
  assert.deepEqual(codex.accounts.slice(2), cooldown ? ['a2'] : ['a1', 'a2'])
})

test('stream: with cooldown disabled the host gets the earliest upstream deadline, even after slow failover', async t => {
  t.mock.method(Math, 'random', () => 0)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  for (const firstWait of [42_000, 41 * 3_600_000]) {
    const codex = new FakeAdapter((_, account) => {
      if (account === 'a2') t.mock.timers.tick(3_000)
      return serveFail(new LlmError('limited', 'RATE_LIMIT', {
        providerRetryAfterMs: account === 'a1' ? firstWait : firstWait * 2,
      }))
    })
    const { pool } = makePool({ codex }, { cooldown: false })
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
        assert.ok(error instanceof LlmError)
        assert.equal(error.code, 'RATE_LIMIT')
        assert.equal(error.failure.providerRetryAfterMs, firstWait - 3_000)
        return true
      })
    }
    assert.deepEqual(codex.accounts, ['a1', 'a2', 'a1', 'a2'])
  }
})

test('stream: disabled cooldown does not invent waits or delay an immediately retryable empty member', async () => {
  for (const empty of [true, false]) {
    const codex = new FakeAdapter((_, account) => empty
      ? serveFail(account === 'a1' ? new LlmError('busy', 'RATE_LIMIT', { providerRetryAfterMs: 90_000 })
        : new LlmError('empty', 'EMPTY_RESPONSE'))
      : serveFail(new LlmError('busy', 'SERVER')))
    const { pool } = makePool({ codex }, { cooldown: false })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.failure.providerRetryAfterMs, undefined)
      return true
    })
  }
})

for (const [code, status, delay] of [['SERVER', 503, 60_000], ['RATE_LIMIT', 429, 300_000]] as const) {
  test(`stream: single-member ${code} reports the active cooldown without changing the provider message`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const upstream = new LlmError('busy', code, { status, requestId: 'original' as ProviderRequestId })
    const codex = new FakeAdapter(() => serveFail(upstream))
    const families = new Map<string, PoolDefinition>([
      [poolKey('codex', 'm'), { members: [{ provider: 'codex', account: 'only', model: 'm' }] }],
    ])
    for (const cooldown of [true, false]) {
      const { pool } = makePool({ codex }, { families, cooldown })
      await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
        assert.ok(error instanceof LlmError)
        if (cooldown) {
          assert.deepEqual(error.failure, { ...upstream.failure, providerRetryAfterMs: delay })
          assert.equal(error.cause, upstream)
        } else {
          assert.equal(error, upstream)
          assert.equal(error.failure.providerRetryAfterMs, undefined)
        }
        return true
      })
    }
  })
}
