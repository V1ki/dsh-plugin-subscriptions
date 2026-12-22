/**
 * A `PoolAdapter` over scripted accounts on a mocked clock: replies and usage
 * lookups are scripted, and every request and lookup is recorded.
 */

import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PoolAdapter } from '../src/providers/pool.js'
import type { PoolAdapterOptions } from '../src/providers/pool.js'
import { poolKey } from '../src/providers/pool-family.js'
import { memberKey, PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import type { ProviderUsage, UsageWindow } from '../src/providers/common.js'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'
import type { ProviderId } from '../src/auth/store.js'

export type Code = ConstructorParameters<typeof LlmError>[1]
/** How the provider answers one request: rejected now or later, or cut off after output. */
export type Reply = LlmError | Promise<LlmError> | { cutOff: LlmError }
export type Lookup = ProviderUsage | Error | (() => Promise<ProviderUsage>)
/** One request; `outcome` stays undefined while it is waiting, `error` when it was served. */
export interface Session { outcome?: string; error?: LlmError }
export interface ScenarioOptions {
  strategy?: PoolAdapterOptions['strategy']
  provider?: ProviderId
  models?: string[]
  /** Stands in for `Math.random`; 0 by default, so that waits are exact. */
  random?: () => number
  /** False turns the pool's cooldowns off. */
  cooldowns?: boolean
  /** Members of an extra pool, requested as `TIER`; it may name several models of one account. */
  tier?: { account: string; model: string }[]
}

export const TIER = 'tier'

/** The wall-clock time at which every scenario starts. */
export const START = 1_800_000_000_000

export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const LONG = 4 * HOUR
export const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'] as const
export const modelOf = (family: string): string => `claude-${family}-5`
export const OPUS = 'claude-opus-5-5'
const MODELS = [OPUS, ...FAMILIES.map(modelOf)]

export const used = (usedPercent: number, scope?: string): UsageWindow =>
  ({ kind: scope === undefined ? 'session' : 'weekly', usedPercent, ...scope === undefined ? {} : { scope } })
export const usageOf = (...windows: UsageWindow[]): ProviderUsage => ({ supported: true, windows })

export const rejection = (code: Code, waitMs?: number): LlmError =>
  new LlmError('rejected upstream', code, waitMs === undefined ? {} : { providerRetryAfterMs: waitMs })
export const limited = (waitMs?: number): LlmError => rejection('RATE_LIMIT', waitMs)

/** Let every settled promise chain run; the mocked clock stands still. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve))
}

export class ScriptedAdapter extends LlmAdapter implements AccountAwareAdapter {
  /** Every request that reached the provider, as `account/model`. */
  readonly sent: string[] = []
  /** Answers in sending order; a request past the end succeeds. */
  readonly replies: Reply[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.resolveOwnModel(provider, model)
  }

  resolveOwnModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  listOwnModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  clearAccountCatalog(): void {}

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamAccount(options, 'default')
  }

  async *streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    this.sent.push(`${account}/${options.model}`)
    const reply = await this.replies.shift()
    if (reply instanceof LlmError) throw reply
    yield { type: 'text-delta', index: 0, text: account }
    if (reply !== undefined) throw reply.cutOff
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** A pool over scripted accounts, starting at elapsed time 0. */
export class Scenario {
  readonly adapter = new ScriptedAdapter()
  readonly health: PoolHealthRegistry
  /** Every usage request, as `account@elapsed`. */
  readonly lookups: string[] = []
  readonly usage: PoolUsageTracker
  readonly provider: ProviderId
  readonly pool: PoolAdapter

  constructor(
    private readonly t: TestContext,
    /** What the usage endpoint answers per account; undefined when it has none. */
    readonly quota: Record<string, Lookup | undefined>,
    options: ScenarioOptions = {},
  ) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START })
    t.mock.method(Math, 'random', options.random ?? (() => 0))
    this.provider = options.provider ?? 'claude'
    this.health = new PoolHealthRegistry({ enabled: options.cooldowns !== false })
    this.usage = new PoolUsageTracker((_provider, account) =>
      this.quota[account] === undefined ? undefined : () => this.lookup(account))
    const members = (model: string) => Object.keys(quota).map(account => ({ provider: this.provider, account, model }))
    this.pool = new PoolAdapter({
      adapters: { [this.provider]: this.adapter },
      health: this.health,
      usage: this.usage,
      strategy: options.strategy ?? 'priority',
      switchMargin: 2,
      defaultAccount: () => Promise.resolve('a'),
      families: () => Promise.resolve(new Map((options.models ?? MODELS).map(model =>
        [poolKey(this.provider, model), { members: members(model) }]))),
      tiers: options.tier === undefined ? {} : { [TIER]: options.tier.map(member => ({ provider: this.provider, ...member })) },
      onWarn: () => undefined,
    })
  }

  get elapsed(): number {
    return Date.now() - START
  }

  private async lookup(account: string): Promise<ProviderUsage> {
    this.lookups.push(`${account}@${this.elapsed}`)
    const answer = this.quota[account]!
    if (answer instanceof Error) throw answer
    return typeof answer === 'function' ? answer() : answer
  }

  /** Start a long quota cooldown now, without a request. */
  park(account = 'a', model = OPUS, waitMs = LONG, reason = 'RATE_LIMIT'): void {
    this.health.markUnavailable(memberKey(this.provider, account, model), waitMs, reason)
  }

  async advance(ms: number): Promise<void> {
    this.t.mock.timers.tick(ms)
    await settle()
  }

  /** Send one request and run it as far as it gets without time passing. */
  async request(model = OPUS): Promise<Session> {
    const session: Session = {}
    void this.run(model, session).then(outcome => { session.outcome = outcome })
    await settle()
    return session
  }

  /** Let `ms` pass, then expect a new request to end this way without waiting. */
  async expectAfter(ms: number, outcome: string, model = OPUS): Promise<void> {
    await this.advance(ms)
    assert.equal((await this.request(model)).outcome, outcome, `${model} at ${this.elapsed} ms`)
  }

  private async run(model: string, session: Session): Promise<string> {
    let served = ''
    try {
      for await (const chunk of this.pool.stream({ provider: this.provider, model, messages: [] })) {
        if (chunk.type === 'text-delta') served += chunk.text
      }
      return `served by ${served}`
    } catch (error: unknown) {
      if (!(error instanceof LlmError)) throw error
      session.error = error
      if (served !== '') return `cut off ${error.code} after ${served}`
      if (error.message.includes('all currently usable accounts have exhausted subscription quota')) return `exhausted ${error.code}`
      const kind = error.message.includes('every member is cooling down') ? 'cooling' : 'rejected'
      return `${kind} ${error.code} ${error.failure.providerRetryAfterMs}`
    }
  }
}
