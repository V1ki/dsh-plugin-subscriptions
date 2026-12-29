import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LlmAdapter, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'
import type { ProviderUsage, UsageWindow } from '../src/providers/common.js'
import { PoolAdapter } from '../src/providers/pool.js'
import { PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import { validatePreferences } from '../src/provider-settings.js'
import type { UsageLimits } from '../src/usage-limits.js'

const HOUR = 60 * 60_000
const window = (kind: UsageWindow['kind'], usedPercent: number, resetsIn = HOUR): UsageWindow =>
  ({ kind, usedPercent, resetsAt: Date.now() + resetsIn })

/** Two Codex accounts in priority order; each request reports who served it. */
function pool(limits: Record<string, UsageLimits>, windows: Record<string, UsageWindow[]>, credits = false, ttlMs?: number) {
  const failing = new Set<string>()
  class Adapter extends LlmAdapter {
    async *streamAccount(_options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
      yield { type: 'text', text: account } as unknown as StreamChunk
    }
    async *stream(): AsyncIterable<StreamChunk> {}
  }
  const usage = new PoolUsageTracker((_provider, account) => async (): Promise<ProviderUsage> => {
    if (failing.has(account)) throw new Error('usage endpoint down')
    return {
      supported: true,
      windows: windows[account] ?? [],
      ...credits ? { credits: { hasCredits: true, unlimited: true } } : {},
    }
  }, ttlMs)
  const members = ['a', 'b'].map(account => ({ provider: 'codex' as const, account, model: 'm' }))
  const adapter = new PoolAdapter({
    adapters: { codex: new Adapter() as unknown as AccountAwareAdapter },
    health: new PoolHealthRegistry(),
    usage,
    strategy: 'priority',
    switchMargin: 2,
    defaultAccount: async () => 'a',
    families: async () => new Map([['codex/m', { members }]]),
    tiers: {},
    usageLimits: (_provider, account) => limits[account],
    onWarn: () => {},
  })
  const served = async (): Promise<string> => {
    for await (const chunk of adapter.stream({ provider: 'codex', model: 'm', messages: [] } as unknown as GenerateOptions)) {
      return (chunk as unknown as { text: string }).text
    }
    return ''
  }
  return { served, failing }
}

test('an account at its 5-hour or weekly limit is left to the others', async () => {
  for (const kind of ['session', 'weekly'] as const) {
    const { served } = pool({ a: { [kind]: 70 } }, { a: [window(kind, 70)], b: [window(kind, 90)] })
    assert.equal(await served(), 'b')
  }
})

test('below the limit, on another window, or with no limit, the account keeps serving', async () => {
  assert.equal(await pool({ a: { session: 70 } }, { a: [window('session', 69)] }).served(), 'a')
  assert.equal(await pool({ a: { session: 70 } }, { a: [window('weekly', 90)] }).served(), 'a')
  assert.equal(await pool({}, { a: [window('session', 90)] }).served(), 'a')
})

test('a limit is not overridden by Codex credits', async () => {
  const { served } = pool({ a: { weekly: 80 } }, { a: [window('weekly', 100)] }, true)
  assert.equal(await served(), 'b')
})

test('a monthly window reported as `other` is governed by the monthly limit', async () => {
  const monthly = { ...window('other', 60), durationMs: 30 * 24 * HOUR }
  assert.equal(await pool({ a: { monthly: 50 } }, { a: [monthly] }).served(), 'b')
})

test('the request stops when every account is at its limit', async () => {
  const { served } = pool({ a: { session: 70 }, b: { weekly: 50 } },
    { a: [window('session', 80)], b: [window('weekly', 50)] })
  await assert.rejects(served, { code: QUOTA_EXCEEDED_CODE, message: /configured usage limit.*returns in/ })
})

test('the account returns once its window resets', async () => {
  const windows = { a: [window('session', 80)] }
  const { served } = pool({ a: { session: 70 } }, windows, false, 0)
  assert.equal(await served(), 'b')
  windows.a = [window('session', 5)]
  assert.equal(await served(), 'a')
})

test('a passed reset time releases the reserve even while usage lookups fail', async () => {
  const { served, failing } = pool({ a: { session: 70 } }, { a: [window('session', 80, 30)] }, false, 0)
  assert.equal(await served(), 'b')
  failing.add('a')
  assert.equal(await served(), 'b')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await served(), 'a')
})

test('usage limits are whole percentages per known window', () => {
  const parse = (usageLimits: unknown) => validatePreferences('codex', { accounts: { a: { usageLimits } } }).accounts!.a
  assert.deepEqual(parse({ session: 70, weekly: 100 }), { usageLimits: { session: 70, weekly: 100 } })
  assert.deepEqual(parse({}), {})
  for (const bad of [{ session: 0 }, { session: 101 }, { weekly: 70.5 }, { weekly: '70' }, { daily: 5 }, 70]) {
    assert.throws(() => parse(bad))
  }
})
