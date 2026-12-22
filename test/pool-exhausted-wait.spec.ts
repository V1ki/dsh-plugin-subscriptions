/**
 * Waiting for quota when every account of a pool is exhausted: which wait the
 * error carries, and what happens across resets. The host is simulated by its
 * retry rule, so whole sessions run on a mocked clock and the number of
 * provider requests, usage lookups and retries is checked with the result.
 */

import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import { HOUR, limited, MINUTE, modelOf, OPUS, rejection, Scenario, SECOND, settle, START, usageOf, used } from './pool-scenario.js'
import type { Code, Lookup, ScenarioOptions, Session } from './pool-scenario.js'
import { ACCOUNT_SUSPENDED_CODE, OAuthEndpointError } from '../src/providers/common.js'
import type { ProviderUsage, UsageWindow } from '../src/providers/common.js'
import { DEFAULT_RETRY, resolveRateLimitWait, subscriptionRetryPolicy } from '../src/providers/rate-limit.js'
import type { RateLimitConfig } from '../src/providers/rate-limit.js'

// Restated from the requirements, so a changed constant fails here.
const DAY = 24 * HOUR
const GRACE = 2 * SECOND
const SPREAD = 10 * SECOND
const LOOKUP_SPACING = MINUTE
const MAX_WAIT = 6 * HOUR
const RETRY_LIMIT = 10
const RETRYABLE: ReadonlySet<string> = new Set(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
/** Codes of an account that cannot serve at all. */
const UNUSABLE = ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', ACCOUNT_SUSPENDED_CODE, 'HTTP_402', 'HTTP_404'] as Code[]
/** The time between the rejections of a setup and the request under test. */
const SINCE = 15 * SECOND
const RESET = 30 * MINUTE

const SONNET = modelOf('sonnet')
const CODEX: ScenarioOptions = { provider: 'codex' }
const QUOTA_LEFT = usageOf(used(40))

/** A window resetting at an elapsed time; without one, usage names no reset. */
const windowAt = (usedPercent: number, resetAt?: number, scope?: string): UsageWindow =>
  ({ ...used(usedPercent, scope), ...resetAt === undefined ? {} : { resetsAt: START + resetAt } })
const full = (resetAt?: number, scope?: string): UsageWindow => windowAt(100, resetAt, scope)
const usedUp = (...resets: (number | undefined)[]): ProviderUsage => usageOf(...resets.map(reset => full(reset)))

/** Usage that changes over time: each phase starts at an elapsed time. */
const phases = (...steps: [from: number, answer: ProviderUsage | Error][]) => async (): Promise<ProviderUsage> => {
  const [, answer] = steps.findLast(([from]) => Date.now() - START >= from)!
  if (answer instanceof Error) throw answer
  return answer
}

const scenarioOf = (t: TestContext, quota: Record<string, Lookup | undefined>, options: ScenarioOptions = CODEX): Scenario => new Scenario(t, quota, options)

interface Account {
  /** What usage reports at the time of the request under test. */
  usage: Lookup
  /** How the provider rejected the account shortly before; it had quota then. */
  failure?: LlmError | undefined
}

/** Reject the accounts that have a failure, let usage catch up, then send the request under test. */
async function requestAfterFailures(t: TestContext, accounts: Record<string, Account>, options?: ScenarioOptions): Promise<[Scenario, Session]> {
  const entries = Object.entries(accounts)
  const scenario = scenarioOf(t, Object.fromEntries(entries.map(([name, { usage, failure }]) => [name, failure ? QUOTA_LEFT : usage])), options)
  const failures = entries.flatMap(([, { failure }]) => failure ?? [])
  if (failures.length > 0) {
    scenario.adapter.replies.push(...failures)
    await scenario.request()
    assert.equal(scenario.adapter.sent.length, failures.length)
    for (const [name, { usage }] of entries) scenario.quota[name] = usage
    scenario.usage.invalidate(scenario.provider)
  }
  await scenario.advance(SINCE)
  return [scenario, await scenario.request()]
}

/** The account is ready when a window resets, or when its cooldown is over. */
interface Ready { reset?: number; cooldown?: number }

/** The wait ends at the reset plus the grace; one for a cooldown may do without the grace, which the provider's wait includes. */
function assertWait(error: LlmError | undefined, ready: Ready | undefined, elapsed: number): void {
  const waitMs = error?.failure.providerRetryAfterMs
  if (ready === undefined) return assert.equal(waitMs, undefined, error?.message)
  if (ready.reset !== undefined) return assert.equal(waitMs, ready.reset + GRACE - elapsed, error?.message)
  const earliest = ready.cooldown! - elapsed
  assert.ok(waitMs !== undefined && waitMs >= earliest && waitMs <= earliest + GRACE, `${waitMs} ms instead of ${earliest} ms: ${error?.message}`)
}

/** RATE_LIMIT with the wait when a time is known, otherwise the final QUOTA. */
function assertExhausted({ error, outcome }: Session, ready: Ready | undefined, elapsed: number): void {
  assert.equal(error?.code, ready === undefined ? 'QUOTA' : 'RATE_LIMIT', outcome)
  assertWait(error, ready, elapsed)
}

// Requirements 1 and 4: one account, its windows and its cooldown.

type Row = [name: string, windows: ProviderUsage, failure: LlmError | undefined, ready: Ready | undefined]
// The longest wait served in full, with the grace the adapters add to it.
for (const [provider, longest] of [['claude', 5 * MINUTE + GRACE], ['codex', HOUR + GRACE]] as const) {
  const rows: Row[] = [
    ['one window', usedUp(RESET), undefined, { reset: RESET }],
    ['more than 100% used', usageOf(windowAt(101, RESET)), undefined, { reset: RESET }],
    ['two windows, the later one last', usedUp(RESET, 2 * HOUR), undefined, { reset: 2 * HOUR }],
    ['two windows, the later one first', usedUp(2 * HOUR, RESET), undefined, { reset: 2 * HOUR }],
    ['a later window at 99%', usageOf(full(RESET), windowAt(99, 2 * HOUR)), undefined, { reset: RESET }],
    ['no reset time', usedUp(undefined), undefined, undefined],
    ['one of two resets unknown', usedUp(RESET, undefined), undefined, undefined],
    ...(['RATE_LIMIT', 'QUOTA'] as const).flatMap((code): Row[] => [
      [`${code} cooldown ending before the reset`, usedUp(RESET), rejection(code, 90 * SECOND), { reset: RESET }],
      [`${code} cooldown ending after the reset`, usedUp(40 * SECOND), rejection(code, 90 * SECOND), { cooldown: 90 * SECOND }],
      [`${code} cooldown of the longest length served in full`, usedUp(2 * MINUTE), rejection(code, longest), { cooldown: longest }],
      [`${code} cooldown 1 ms longer`, usedUp(2 * MINUTE), rejection(code, longest + 1), { reset: 2 * MINUTE }],
      [`${code} cooldown of 5 h`, usedUp(2 * HOUR), rejection(code, 5 * HOUR), { reset: 2 * HOUR }],
      [`${code} without a wait before the reset`, usedUp(RESET), rejection(code), { reset: RESET }],
      [`${code} without a wait after the reset`, usedUp(2 * MINUTE), rejection(code), { cooldown: 5 * MINUTE }],
      [`${code} cooldown served in full, no reset time`, usedUp(undefined), rejection(code, longest), undefined],
      [`${code} without a wait, no reset time`, usedUp(undefined), rejection(code), undefined],
      [`${code} cooldown 1 ms longer, no reset time`, usedUp(undefined), rejection(code, longest + 1), { cooldown: longest + 1 }],
      [`${code} cooldown of 5 h, no reset time`, usedUp(undefined), rejection(code, 5 * HOUR), { cooldown: 5 * HOUR }],
    ]),
  ]
  for (const [name, usage, failure, ready] of rows) {
    test(`${provider} account, ${name}: ${ready === undefined ? 'final QUOTA' : `waits for ${JSON.stringify(ready)}`}`, async t => {
      const [scenario, session] = await requestAfterFailures(t, { a: { usage, failure } }, { provider })
      assert.match(session.outcome!, /^exhausted/)
      assertExhausted(session, ready, SINCE)
      assert.equal(scenario.adapter.sent.length, failure === undefined ? 0 : 1)
    })
  }
}

test('an account just below 100% serves at once', async t => {
  const scenario = scenarioOf(t, { a: usageOf(windowAt(99.9, RESET)) })
  await scenario.expectAfter(0, 'served by a')
})

// Requirements 1 and 4: the earliest known time of all accounts.

const BROKEN = new Error('network down')
const POOLS: [name: string, a: Account, b: Account, ready: Ready | undefined][] = [
  ['two resets', { usage: usedUp(3 * HOUR) }, { usage: usedUp(RESET) }, { reset: RESET }],
  ['a known and an unknown reset', { usage: usedUp(undefined) }, { usage: usedUp(RESET) }, { reset: RESET }],
  ['two unknown resets', { usage: usedUp(undefined) }, { usage: usedUp(undefined) }, undefined],
  ['a reset before a cooldown', { usage: usedUp(RESET) }, { usage: BROKEN, failure: limited(40 * MINUTE) }, { reset: RESET }],
  ['a reset after a cooldown', { usage: usedUp(2 * HOUR) }, { usage: BROKEN, failure: limited(40 * MINUTE) }, { cooldown: 40 * MINUTE }],
  ['an unknown reset and a cooldown', { usage: usedUp(undefined) }, { usage: BROKEN, failure: limited(40 * MINUTE) }, { cooldown: 40 * MINUTE }],
  ['an unknown reset and a QUOTA cooldown', { usage: usedUp(undefined) }, { usage: BROKEN, failure: rejection('QUOTA', 40 * MINUTE) }, { cooldown: 40 * MINUTE }],
  ['an unknown reset and a QUOTA without a wait', { usage: usedUp(undefined) }, { usage: BROKEN, failure: rejection('QUOTA') }, undefined],
  ['a long cooldown with an early reset', { usage: usedUp(RESET), failure: limited(5 * HOUR) }, { usage: BROKEN, failure: limited(97 * MINUTE) }, { reset: RESET }],
]
for (const [name, a, b, ready] of POOLS) {
  for (const [order, accounts] of [['', { a, b }], [' in reverse order', { a: b, b: a }]] as const) {
    test(`pool with ${name}${order}: ${ready === undefined ? 'final QUOTA' : `waits for ${JSON.stringify(ready)}`}`, async t => {
      const [, session] = await requestAfterFailures(t, accounts)
      assertExhausted(session, ready, SINCE)
    })
  }
}

for (const [resetting, cooling] of [['a', 'b'], ['b', 'a']]) {
  test(`message: names account ${resetting}, which the wait comes from, not the other cooling one`, async t => {
    const [, session] = await requestAfterFailures(t, {
      a: { usage: BROKEN, failure: limited(97 * MINUTE) },
      b: { usage: BROKEN, failure: limited(97 * MINUTE) },
      [resetting]: { usage: usedUp(RESET), failure: limited(5 * HOUR) },
    })
    assert.match(session.outcome!, /^cooling/)
    assertExhausted(session, { reset: RESET }, SINCE)
    assert.match(session.error!.message, new RegExp(`codex/${resetting}/`))
    assert.doesNotMatch(session.error!.message, new RegExp(`codex/${cooling}/`))
  })
}

for (const strategy of ['priority', 'quota_aware', 'quota_normalized'] as const) {
  test(`${strategy}: a session waits for the earliest reset and is served by that account`, async t => {
    const scenario = scenarioOf(t, {
      a: usedUp(3 * HOUR), b: phases([0, usedUp(RESET)], [RESET, QUOTA_LEFT]), c: usedUp(2 * HOUR),
    }, { ...CODEX, strategy })
    const session = startSession(scenario)
    await elapse(scenario, RESET + MINUTE, session)
    assert.equal(session.outcome, 'served by b')
    assert.deepEqual(session.waits, [RESET + GRACE])
    assert.deepEqual(scenario.adapter.sent, [`b/${OPUS}`])
    assert.deepEqual(lookupsOf(scenario, 'b'), [0, RESET + GRACE])
  })
}

// Requirement 2: windows of other models.

const SCOPED: [name: string, model: string, windows: UsageWindow[], ready: Ready | 'served'][] = [
  ['an earlier Sonnet reset', OPUS, [full(RESET, 'Opus'), full(10 * MINUTE, 'Sonnet')], { reset: RESET }],
  ['a later Sonnet reset', OPUS, [full(RESET, 'Opus'), full(2 * HOUR, 'Sonnet')], { reset: RESET }],
  ['an unknown Sonnet reset', OPUS, [full(RESET, 'Opus'), full(undefined, 'Sonnet')], { reset: RESET }],
  ['an exhausted session window and a later Sonnet reset', OPUS, [full(RESET), full(2 * HOUR, 'Sonnet')], { reset: RESET }],
  ['only Sonnet exhausted', OPUS, [windowAt(40), full(2 * HOUR, 'Sonnet')], 'served'],
  ['a request for Sonnet', SONNET, [full(RESET, 'Opus'), full(2 * HOUR, 'Sonnet')], { reset: 2 * HOUR }],
]
for (const [name, model, windows, ready] of SCOPED) {
  test(`model windows, ${name}: ${JSON.stringify(ready)}`, async t => {
    const scenario = scenarioOf(t, { a: usageOf(...windows) }, { provider: 'claude' })
    const session = await scenario.request(model)
    if (ready === 'served') assert.equal(session.outcome, 'served by a')
    else assertExhausted(session, ready, 0)
  })
}

// Requirement 3: the message.

/** The English and the Chinese part of a message. */
const languages = (message: string): [string, string] => {
  const chinese = message.search(/\p{Script=Han}/u)
  return [message.slice(0, chinese), message.slice(chinese)]
}

for (const [reset, duration, time] of [
  [RESET, '30m', '2027-01-15 08:30 UTC'],
  [3 * DAY, '72h', '2027-01-18 08:00 UTC'],
] as const) {
  test(`message: names the recovery in ${duration} at ${time} in both languages`, async t => {
    const { error } = await scenarioOf(t, { a: usedUp(reset) }).request()
    for (const part of languages(error!.message)) {
      assert.ok(part.includes(duration), part)
      assert.ok(part.includes(time), part)
      assert.doesNotMatch(part, /Request stopped|已停止请求/)
    }
    assert.match(error!.message, /all currently usable accounts have exhausted subscription quota/)
    assert.match(error!.message, /Settings > Subscriptions/)
    assert.match(error!.message, /设置/)
  })
}

test('message: the final QUOTA says that the request stopped and names no time', async t => {
  const { error } = await scenarioOf(t, { a: usedUp(undefined) }).request()
  const [english, chinese] = languages(error!.message)
  assert.match(english, /Request stopped.*Settings > Subscriptions/)
  assert.match(chinese, /已停止请求.*设置/)
  assert.doesNotMatch(error!.message, /UTC/)
})

// The host's retry rule, and requirement 5: a reset beyond the longest wait.

interface HostSession extends Session {
  /** Every wait before a retry. */
  readonly waits: number[]
  /** Every failure the host saw. */
  readonly errors: LlmError[]
  /** Elapsed time at which the running wait ends. */
  wakesAt?: number | undefined
}

const policyOf = (config?: RateLimitConfig): ResolvedRetryPolicy =>
  subscriptionRetryPolicy(DEFAULT_RETRY, resolveRateLimitWait(config, 'rateLimit'), 'codex')

/** Run one step like the host: prepare, stream, and retry within the route's policy. */
function startSession(scenario: Scenario, policy = policyOf()): HostSession {
  const session: HostSession = { waits: [], errors: [] }
  const attempt = async (): Promise<string | undefined> => {
    let output = ''
    try {
      const call = await scenario.pool.prepareCall(scenario.provider, OPUS)
      for await (const chunk of call.stream({ provider: scenario.provider, model: OPUS, messages: [] })) {
        if (chunk.type === 'text-delta') output += chunk.text
      }
      return `served by ${output}`
    } catch (error: unknown) {
      if (!(error instanceof LlmError)) throw error
      session.errors.push(error)
      const waitMs = error.failure.providerRetryAfterMs ?? Math.min(policy.initialDelayMs * 2 ** session.waits.length, policy.maxDelayMs)
      if (!RETRYABLE.has(error.code) || waitMs > policy.maxDelayMs || session.waits.length === RETRY_LIMIT) return `stopped ${error.code}`
      session.waits.push(waitMs)
      session.wakesAt = scenario.elapsed + Math.ceil(waitMs)
      await new Promise(resolve => setTimeout(resolve, Math.ceil(waitMs)))
      session.wakesAt = undefined
      return undefined
    }
  }
  void (async () => {
    let outcome: string | undefined
    while (outcome === undefined) outcome = await attempt()
    session.outcome = outcome
  })()
  return session
}

/** Let time pass until an elapsed time, stopping at every wake-up on the way. */
async function elapse(scenario: Scenario, until: number, ...sessions: HostSession[]): Promise<void> {
  await settle()
  while (scenario.elapsed < until) {
    const next = Math.min(until, ...sessions.flatMap(session => session.wakesAt ?? []))
    await scenario.advance(next - scenario.elapsed)
  }
}

const lookupsOf = (scenario: Scenario, account: string): number[] => scenario.lookups
  .map(lookup => lookup.split('@')).filter(([name]) => name === account).map(([, at]) => Number(at))

for (const [name, config, longest] of [
  ['the default limit', undefined, MAX_WAIT],
  ['a limit of one hour', { maxWaitMs: HOUR }, HOUR],
  ['waiting turned off', { wait: false }, MINUTE],
] as [string, RateLimitConfig | undefined, number][]) {
  test(`limit, ${name}: a wait of exactly the limit is waited out`, async t => {
    const reset = longest - GRACE
    const scenario = scenarioOf(t, { a: phases([0, usedUp(reset)], [reset, QUOTA_LEFT]) })
    const policy = policyOf(config)
    assert.equal(policy.maxDelayMs, longest)
    const session = startSession(scenario, policy)
    await elapse(scenario, longest, session)
    assert.equal(session.outcome, 'served by a')
    assert.deepEqual(session.waits, [longest])
  })

  for (const reset of [longest - GRACE + 1, 3 * DAY]) {
    test(`limit, ${name}: a reset in ${reset} ms stops the session with the real wait`, async t => {
      const scenario = scenarioOf(t, { a: usedUp(reset) })
      const session = startSession(scenario, policyOf(config))
      await settle()
      assert.equal(session.outcome, 'stopped RATE_LIMIT')
      assert.equal(session.errors[0].failure.providerRetryAfterMs, reset + GRACE)
      assert.equal(scenario.lookups.length, 1)
      assert.deepEqual(scenario.adapter.sent, [])
    })
  }
}

test('session: a final QUOTA is not retried', async t => {
  const scenario = scenarioOf(t, { a: usedUp(undefined) })
  const session = startSession(scenario)
  await elapse(scenario, HOUR, session)
  assert.equal(session.outcome, 'stopped QUOTA')
  assert.deepEqual(session.waits, [])
  assert.deepEqual(scenario.lookups, ['a@0'])
})

// Requirement 6: what the retry after a wait finds.

for (const [name, reset] of [
  ['long after the snapshot', RESET],
  ['within five minutes of the snapshot', 2 * MINUTE],
  ['a moment after the snapshot', 10 * SECOND],
] as const) {
  test(`retry: usage is looked up again when the reset came ${name}`, async t => {
    const scenario = scenarioOf(t, { a: phases([0, usedUp(reset)], [reset, QUOTA_LEFT]) })
    const session = startSession(scenario)
    await elapse(scenario, reset + MINUTE, session)
    assert.equal(session.outcome, 'served by a')
    assert.deepEqual(session.waits, [reset + GRACE])
    assert.deepEqual(lookupsOf(scenario, 'a'), [0, reset + GRACE])
    assert.deepEqual(scenario.adapter.sent, [`a/${OPUS}`])
  })
}

test('retry: a sibling whose window has not reset is not looked up again within five minutes', async t => {
  const scenario = scenarioOf(t, { a: usedUp(3 * HOUR), b: phases([0, usedUp(2 * MINUTE)], [2 * MINUTE, QUOTA_LEFT]) })
  const session = startSession(scenario)
  await elapse(scenario, 3 * MINUTE, session)
  assert.equal(session.outcome, 'served by b')
  assert.deepEqual(lookupsOf(scenario, 'a'), [0])
})

test('retry: a session waits from reset to reset while quota is gone again', async t => {
  const resets = [RESET, 2 * HOUR, 7 * HOUR]
  const scenario = scenarioOf(t, { a: phases(
    [0, usedUp(resets[0])], [resets[0], usedUp(resets[1])], [resets[1], usedUp(resets[2])], [resets[2], QUOTA_LEFT],
  ) })
  const session = startSession(scenario)
  await elapse(scenario, 8 * HOUR, session)
  assert.equal(session.outcome, 'served by a')
  assert.deepEqual(session.waits, [resets[0] + GRACE, resets[1] - resets[0], resets[2] - resets[1]])
  assert.deepEqual(lookupsOf(scenario, 'a'), [0, ...resets.map(reset => reset + GRACE)])
  assert.deepEqual(scenario.adapter.sent, [`a/${OPUS}`])
})

test('retry: when quota is gone again without a reset time, the session stops with the final QUOTA', async t => {
  const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, usedUp(undefined)]) })
  const session = startSession(scenario)
  await elapse(scenario, HOUR, session)
  assert.equal(session.outcome, 'stopped QUOTA')
  assert.equal(session.waits.length, 1)
})

test('retry: an account that is rejected again is waited for again', async t => {
  const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, QUOTA_LEFT]) })
  scenario.adapter.replies.push(rejection('QUOTA', 10 * MINUTE))
  const session = startSession(scenario)
  await elapse(scenario, HOUR, session)
  assert.equal(session.outcome, 'served by a')
  assert.equal(session.waits.length, 2)
  assertWait(session.errors[1], { cooldown: 10 * MINUTE }, 0)
  assert.equal(scenario.adapter.sent.length, 2)
})

for (const code of ['SERVER', 'TIMEOUT'] as const) {
  test(`retry: after a ${code} cooldown, usage shows that quota is gone, and the session waits for the reset`, async t => {
    const scenario = scenarioOf(t, { a: QUOTA_LEFT })
    scenario.adapter.replies.push(rejection(code))
    const session = startSession(scenario)
    await settle()
    scenario.quota.a = phases([0, usedUp(RESET)], [RESET, QUOTA_LEFT])
    scenario.usage.invalidate('codex')
    await elapse(scenario, HOUR, session)
    assert.equal(session.outcome, 'served by a')
    assert.deepEqual(session.errors.map(error => error.code), [code, 'RATE_LIMIT'])
    assertWait(session.errors[0], { cooldown: MINUTE }, 0)
    assertWait(session.errors[1], { reset: RESET }, session.waits[0])
    assert.equal(scenario.adapter.sent.length, 2)
  })
}

test('overlapping rejections: a named wait still counts beside a later QUOTA without one', async t => {
  const scenario = scenarioOf(t, { a: QUOTA_LEFT })
  const answers = [limited(40 * MINUTE), rejection('QUOTA')].map(error => ({ error, reply: Promise.withResolvers<LlmError>() }))
  scenario.adapter.replies.push(...answers.map(({ reply }) => reply.promise))
  for (const _ of answers) await scenario.request()
  for (const { error, reply } of answers) {
    reply.resolve(error)
    await settle()
  }
  assertExhausted(await scenario.request(), { cooldown: 40 * MINUTE }, 0)
})

test('retry: two accounts rejected with a named QUOTA wait resume when the first is over', async t => {
  const scenario = scenarioOf(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
  scenario.adapter.replies.push(rejection('QUOTA', 40 * MINUTE), rejection('QUOTA', RESET))
  const session = startSession(scenario)
  await elapse(scenario, HOUR, session)
  assert.equal(session.outcome, 'served by b')
  assert.equal(session.waits.length, 1)
  assert.deepEqual(scenario.adapter.sent, ['a', 'b', 'b'].map(account => `${account}/${OPUS}`))
})

/** Consecutive lookups of the only account are at least this far apart. */
function assertSpacing(scenario: Scenario, spacing: number, from: number): void {
  const times = lookupsOf(scenario, 'a').filter(at => at >= from)
  for (const [index, at] of times.slice(1).entries()) assert.ok(at - times[index] >= spacing, times.join(', '))
}

test('late usage: the session looks again after a minute, then at growing steps, until usage shows the reset', async t => {
  const shownAt = RESET + 150 * SECOND
  const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [shownAt, QUOTA_LEFT]) })
  const session = startSession(scenario)
  await elapse(scenario, RESET + 10 * MINUTE, session)
  assert.equal(session.outcome, 'served by a')
  // The third wait is twice the 62 seconds between the first two late looks.
  assert.deepEqual(session.waits, [RESET + GRACE, LOOKUP_SPACING + GRACE, 2 * 62 * SECOND + GRACE])
  for (const error of session.errors.slice(1)) {
    assert.equal(error.code, 'RATE_LIMIT')
    const [english, chinese] = languages(error.message)
    assert.match(english, /all currently usable accounts have exhausted subscription quota/)
    assert.match(english, /reset has passed.*usage does not show it yet/)
    assert.match(chinese, /已过.*重置时间.*用量尚未更新/)
    assert.doesNotMatch(error.message, /Request stopped|已停止请求/)
  }
  assert.equal(lookupsOf(scenario, 'a').length, 4)
  assertSpacing(scenario, LOOKUP_SPACING, RESET)
  assert.deepEqual(scenario.adapter.sent, [`a/${OPUS}`])
})

test('late usage: a reset that usage never shows ends the session after hours, not minutes, without a request', async t => {
  const scenario = scenarioOf(t, { a: usedUp(RESET) })
  const session = startSession(scenario)
  await elapse(scenario, DAY, session)
  assert.equal(session.outcome, 'stopped RATE_LIMIT')
  assert.ok(session.waits.length < RETRY_LIMIT)
  const lastLookup = lookupsOf(scenario, 'a').at(-1)!
  assert.ok(lastLookup > RESET + 4 * HOUR, String(lastLookup))
  assertSpacing(scenario, LOOKUP_SPACING, RESET)
  assert.deepEqual(scenario.adapter.sent, [])
})

test('late usage: many new requests share one lookup a minute, and each waits longer the longer the reset is overdue', async t => {
  const scenario = scenarioOf(t, { a: usedUp(RESET) })
  await scenario.request()
  await scenario.advance(RESET + GRACE)
  for (let second = 0; second < 300; second += 7) {
    const { error } = await scenario.request()
    const lookedUpAt = lookupsOf(scenario, 'a').at(-1)!
    assertWait(error, { reset: lookedUpAt + Math.max(LOOKUP_SPACING, 2 * (lookedUpAt - RESET - GRACE)) }, scenario.elapsed)
    await scenario.advance(7 * SECOND)
  }
  assertSpacing(scenario, LOOKUP_SPACING, RESET)
  assert.equal(lookupsOf(scenario, 'a').length, 1 + 5)
})

test('late usage: another account with a known reset is not hidden, and an unknown one adds nothing', async t => {
  for (const [other, waitMs] of [[usedUp(RESET + 20 * SECOND), 20 * SECOND], [usedUp(undefined), LOOKUP_SPACING + GRACE]] as const) {
    await t.test(`next wait ${waitMs} ms`, async t => {
      const scenario = scenarioOf(t, { a: usedUp(RESET), b: other })
      const session = startSession(scenario)
      await elapse(scenario, RESET + GRACE, session)
      assert.equal(session.waits[1], waitMs)
    })
  }
})

for (const [name, failure] of [
  ['its own retry delay', new OAuthEndpointError('limited', 429, undefined, 10 * MINUTE)],
  ['a network failure', BROKEN],
] as const) {
  test(`failed lookup after the reset, ${name}: the account is tried instead of waiting for a lookup`, async t => {
    const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, failure]) })
    const session = startSession(scenario)
    await elapse(scenario, HOUR, session)
    assert.equal(session.outcome, 'served by a')
    assert.deepEqual(session.waits, [RESET + GRACE])
    assert.deepEqual(lookupsOf(scenario, 'a'), [0, RESET + GRACE])
    assert.deepEqual(scenario.adapter.sent, [`a/${OPUS}`])
  })
}

// Requirement 7: sessions do not all wake at once.

for (const [random, extra] of [[0, 0], [0.5, SPREAD / 2], [0.999999, SPREAD]] as const) {
  test(`spread: with the random value ${random} the wait ends ${GRACE + extra} ms after the reset`, async t => {
    const { error } = await scenarioOf(t, { a: usedUp(RESET) }, { ...CODEX, random: () => random }).request()
    const waitMs = error!.failure.providerRetryAfterMs!
    assert.ok(Math.abs(waitMs - RESET - GRACE - extra) <= 1, `${waitMs} ms`)
    assert.ok(waitMs <= RESET + GRACE + SPREAD)
  })
}

test('spread: sessions stopped together wake at different times and share one lookup', async t => {
  let calls = 0
  const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, QUOTA_LEFT]) }, { ...CODEX, random: () => (calls++ * 0.137) % 1 })
  const sessions = Array.from({ length: 30 }, () => startSession(scenario))
  await elapse(scenario, RESET + MINUTE, ...sessions)
  assert.deepEqual(sessions.map(session => session.outcome), sessions.map(() => 'served by a'))
  const waits = sessions.map(session => session.waits[0])
  assert.ok(Math.min(...waits) >= RESET + GRACE && Math.max(...waits) <= RESET + GRACE + SPREAD, waits.join(', '))
  assert.ok(new Set(waits).size > sessions.length / 2, waits.join(', '))
  assert.equal(scenario.lookups.length, 2)
  assert.equal(scenario.adapter.sent.length, sessions.length)
})

test('spread: sessions waking at the same moment share one lookup', async t => {
  const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, usedUp(2 * HOUR)], [2 * HOUR, QUOTA_LEFT]) })
  const sessions = Array.from({ length: 30 }, () => startSession(scenario))
  await elapse(scenario, 2 * HOUR + MINUTE, ...sessions)
  assert.deepEqual(sessions.map(session => session.outcome), sessions.map(() => 'served by a'))
  assert.deepEqual(lookupsOf(scenario, 'a'), [0, RESET + GRACE, 2 * HOUR + GRACE])
})

// Requirements 8, 9 and 10: the last candidate fails while others were skipped as exhausted.

type Expected = [code: string, ready?: Ready]
const LAST_FAILURES: [failure: LlmError, enabled: Expected, disabled?: Expected][] = [
  [limited(97 * MINUTE), ['RATE_LIMIT', { reset: RESET }], ['RATE_LIMIT', { reset: RESET }]],
  [limited(10 * MINUTE), ['RATE_LIMIT', { cooldown: 10 * MINUTE }], ['RATE_LIMIT', { cooldown: 10 * MINUTE }]],
  [rejection('QUOTA', 97 * MINUTE), ['RATE_LIMIT', { reset: RESET }], ['RATE_LIMIT', { reset: RESET }]],
  [rejection('QUOTA', 10 * MINUTE), ['RATE_LIMIT', { cooldown: 10 * MINUTE }], ['RATE_LIMIT', { cooldown: 10 * MINUTE }]],
  [rejection('QUOTA'), ['RATE_LIMIT', { reset: RESET }], ['RATE_LIMIT', { reset: RESET }]],
  [limited(), ['RATE_LIMIT', { cooldown: 5 * MINUTE }], ['RATE_LIMIT']],
  [rejection('SERVER'), ['SERVER', { cooldown: MINUTE }], ['SERVER']],
  [rejection('TIMEOUT'), ['TIMEOUT', { cooldown: MINUTE }]],
  [rejection('TRANSPORT'), ['TRANSPORT'], ['TRANSPORT']],
  [rejection('EMPTY_RESPONSE'), ['EMPTY_RESPONSE'], ['EMPTY_RESPONSE']],
  ...UNUSABLE.map((code): (typeof LAST_FAILURES)[number] =>
    [rejection(code), ['RATE_LIMIT', { reset: RESET }], ['RATE_LIMIT', { reset: RESET }]]),
]
for (const [failure, ...expected] of LAST_FAILURES) {
  for (const [index, outcome] of expected.entries()) {
    for (const [skipped, tried] of [['a', 'b'], ['b', 'a']]) {
      const waitMs = failure.failure.providerRetryAfterMs
      test(`last failure ${failure.code} (wait ${waitMs}), ${skipped} skipped, cooldowns ${index === 0 ? 'on' : 'off'}: ${JSON.stringify(outcome)}`, async t => {
        const quota: Record<string, Lookup> = { a: QUOTA_LEFT, b: QUOTA_LEFT, [skipped]: usedUp(RESET) }
        const scenario = scenarioOf(t, quota, { ...CODEX, cooldowns: index === 0 })
        scenario.adapter.replies.push(failure)
        const { error } = await scenario.request()
        assert.equal(error?.code, outcome![0], error?.message)
        assertWait(error, outcome![1], 0)
        assert.deepEqual(scenario.adapter.sent, [`${tried}/${OPUS}`])
      })
    }
  }
}

test('last failure: a session ends its wait at the skipped account\'s reset', async t => {
  const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, QUOTA_LEFT]), b: QUOTA_LEFT })
  scenario.adapter.replies.push(limited(97 * MINUTE))
  const session = startSession(scenario)
  await elapse(scenario, HOUR, session)
  assert.equal(session.outcome, 'served by a')
  assert.deepEqual(session.waits, [RESET + GRACE])
  assert.deepEqual(scenario.adapter.sent, ['b', 'a'].map(account => `${account}/${OPUS}`))
})

for (const cooldowns of [true, false]) {
  test(`cooldowns ${cooldowns ? 'on' : 'off'}: an exhausted pool waits for the earliest reset`, async t => {
    const scenario = scenarioOf(t, { a: usedUp(2 * HOUR), b: usedUp(RESET) }, { ...CODEX, cooldowns })
    assertExhausted(await scenario.request(), { reset: RESET }, 0)
  })
}

// Requirement 9: accounts that cannot serve at all.

for (const code of UNUSABLE) {
  for (const [name, failures] of [
    ['before', [rejection(code), rejection('QUOTA', RESET)]],
    ['after', [rejection('QUOTA', RESET), rejection(code)]],
  ] as const) {
    test(`${code} ${name} a QUOTA with a wait: the session waits for the other account`, async t => {
      const scenario = scenarioOf(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
      scenario.adapter.replies.push(...failures)
      const [unusable, waiting] = name === 'before' ? ['a', 'b'] : ['b', 'a']
      assertExhausted(await scenario.request(), { cooldown: RESET }, 0)
      await scenario.advance(SECOND)
      const session = await scenario.request()
      assertExhausted(session, { cooldown: RESET }, SECOND)
      assert.match(session.outcome!, /^cooling/)
      const { message } = session.error!
      assert.match(message, new RegExp(`codex/${waiting}/`))
      if (code.startsWith('HTTP')) assert.match(message, new RegExp(`codex/${unusable}/\\S+ \\(${code}\\)`))
      assert.equal(scenario.adapter.sent.length, 2)
    })
  }

  test(`${code} account with an earlier reset does not shorten the wait`, async t => {
    const [, session] = await requestAfterFailures(t, { a: { usage: usedUp(10 * MINUTE), failure: rejection(code) }, b: { usage: usedUp(RESET) } })
    assertExhausted(session, { reset: RESET }, SINCE)
  })

  test(`${code} on every account keeps its code`, async t => {
    const scenario = scenarioOf(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
    scenario.adapter.replies.push(rejection(code), rejection(code))
    const cooldown = code.startsWith('HTTP') ? MINUTE : DAY
    await scenario.expectAfter(0, `rejected ${code} ${cooldown}`)
    await scenario.expectAfter(SECOND, `cooling ${code} ${cooldown - SECOND}`)
  })
}

test('an unusable account beside an unknown reset leaves the final QUOTA', async t => {
  const [, session] = await requestAfterFailures(t, { a: { usage: QUOTA_LEFT, failure: rejection('AUTH') }, b: { usage: usedUp(undefined) } })
  assertExhausted(session, undefined, SINCE)
})

// Requirement 11: unchanged behaviour.

for (const strategy of ['priority', 'quota_aware', 'quota_normalized'] as const) {
  test(`${strategy}: remaining Codex credits serve an exhausted pool at once`, async t => {
    const credits = { hasCredits: true, unlimited: false, balance: '5' }
    const scenario = scenarioOf(t, { a: usedUp(RESET), b: { ...usedUp(2 * HOUR), credits } }, { ...CODEX, strategy })
    await scenario.expectAfter(0, 'served by b')
  })
}

for (const provider of ['claude', 'codex'] as const) {
  test(`${provider}: a single account rejected with a RATE_LIMIT keeps its error and wait`, async t => {
    const scenario = scenarioOf(t, { a: QUOTA_LEFT }, { provider })
    // Short enough for Claude to serve it in full, without a usage check.
    scenario.adapter.replies.push(limited(4 * MINUTE))
    const { error, outcome } = await scenario.request()
    assert.equal(outcome, `rejected RATE_LIMIT ${4 * MINUTE}`)
    assert.equal(error!.message, limited().message)
  })
}

// Requirement 12: cancelling, and no second run after output.

/** Send a request, cancel it while selection is pending, and return what it rejects with. */
async function cancelled(scenario: Scenario, reason: Error): Promise<unknown> {
  const controller = new AbortController()
  let failure: unknown
  void (async () => {
    for await (const _ of scenario.pool.stream({ provider: scenario.provider, model: OPUS, messages: [], signal: controller.signal })) assert.fail('served')
  })().catch((error: unknown) => { failure = error })
  await settle()
  assert.equal(failure, undefined, 'selection is pending')
  controller.abort(reason)
  await settle()
  return failure
}

test('cancel: during a usage lookup, the request rejects with the abort reason', async t => {
  const scenario = scenarioOf(t, { a: () => new Promise<ProviderUsage>(() => undefined) })
  const reason = new Error('cancelled by the user')
  assert.equal(await cancelled(scenario, reason), reason)
  assert.deepEqual(scenario.adapter.sent, [])
})

test('cancel: while waiting for a lookup to become due, the request rejects with the abort reason', async t => {
  const scenario = scenarioOf(t, { a: QUOTA_LEFT }, { provider: 'claude' })
  scenario.adapter.replies.push(limited(5 * HOUR))
  await scenario.request()
  const reason = new Error('cancelled by the user')
  assert.equal(await cancelled(scenario, reason), reason)
  assert.equal(scenario.adapter.sent.length, 1)
})

test('cancel: one cancelled request does not disturb another that shares its lookup', async t => {
  const answer = Promise.withResolvers<ProviderUsage>()
  const scenario = scenarioOf(t, { a: () => answer.promise })
  const other = startSession(scenario)
  await cancelled(scenario, new Error('cancelled by the user'))
  answer.resolve(QUOTA_LEFT)
  await settle()
  assert.equal(other.outcome, 'served by a')
})

test('output: a request cut off by a QUOTA keeps that code and is not run again', async t => {
  const scenario = scenarioOf(t, { a: QUOTA_LEFT, b: usedUp(RESET), c: QUOTA_LEFT })
  scenario.adapter.replies.push({ cutOff: rejection('QUOTA', RESET) })
  const session = startSession(scenario)
  await elapse(scenario, HOUR, session)
  assert.equal(session.outcome, 'stopped QUOTA')
  assert.deepEqual(scenario.adapter.sent, [`a/${OPUS}`])
})
