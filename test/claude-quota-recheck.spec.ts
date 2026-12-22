/**
 * Ending a Claude quota cooldown early: a usage check made after the cooldown
 * began may release the one (account, model) lane it clearly covers. Requests go
 * through `PoolAdapter.stream` on a mocked clock; accounts, replies and usage
 * lookups are scripted, so each outcome is checked together with what was sent.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import type { LlmError } from '@deepseek-ai/dsh-llm'
import {
  FAMILIES, HOUR, limited, LONG, MINUTE, modelOf, OPUS, rejection, Scenario, SECOND, settle, usageOf, used,
} from './pool-scenario.js'
import type { Code, Lookup, Session } from './pool-scenario.js'
import {
  AUTH_COOLDOWN_MS,
  DEFAULT_QUOTA_COOLDOWN_MS,
  MAX_QUOTA_COOLDOWN_MS,
  TRANSIENT_COOLDOWN_MS,
} from '../src/providers/pool-health.js'
import { RECHECK_SPACING_MS, USAGE_TTL_MS } from '../src/providers/pool-usage.js'
import { fetchClaudeUsage } from '../src/providers/claude.js'
import { ACCOUNT_SUSPENDED_CODE, OAuthEndpointError } from '../src/providers/common.js'
import type { FetchFn, ProviderUsage } from '../src/providers/common.js'

/** Restated from the requirement, so a changed constant fails here. */
const FIVE_MINUTES = 5 * MINUTE
/** The adapters add this to the wait a provider names. */
const GRACE = 2 * SECOND
const SONNET = modelOf('sonnet')
const HAIKU = modelOf('haiku')
/** The provider named the cooldown's end, so the session can wait for it. */
const EXHAUSTED = 'exhausted RATE_LIMIT'
const QUOTA_LEFT = usageOf(used(40))
const USED_UP = usageOf(used(100))

/** Two requests already with the provider, rejected one second apart. */
async function rejectInFlight(scenario: Scenario, first: LlmError, second: LlmError): Promise<void> {
  const replies = [Promise.withResolvers<LlmError>(), Promise.withResolvers<LlmError>()]
  scenario.adapter.replies.push(...replies.map(reply => reply.promise))
  for (const _ of replies) await scenario.request()
  replies[0].resolve(first)
  await settle()
  await scenario.advance(SECOND)
  replies[1].resolve(second)
  await settle()
}

// Requirements 1, 2 and 8: what one usage check says about one parked lane.

const COOLING = `cooling RATE_LIMIT ${LONG - SECOND}`
const CHECKS: [name: string, model: string, usage: Lookup | undefined, outcome: string][] = [
  ['0% used', OPUS, usageOf(used(0)), 'served by a'],
  ['99% used', OPUS, usageOf(used(99)), 'served by a'],
  ['100% used', OPUS, usageOf(used(100)), EXHAUSTED],
  ['over 100% used', OPUS, usageOf(used(101)), EXHAUSTED],
  ['second account-wide window at 100%', OPUS, usageOf(used(10), used(100)), EXHAUSTED],
  ['own family at 99%', OPUS, usageOf(used(10), used(99, 'Opus')), 'served by a'],
  ['own family at 100%', OPUS, usageOf(used(10), used(100, 'Opus')), EXHAUSTED],
  ['unclear version scope at 99%', OPUS, usageOf(used(10), used(99, 'Opus 5')), 'served by a'],
  ['unclear version scope at 100%', OPUS, usageOf(used(10), used(100, 'Opus 5')), COOLING],
  ['unknown scope at 99%', OPUS, usageOf(used(10), used(99, 'Nebula')), 'served by a'],
  ['unknown scope at 100%', OPUS, usageOf(used(10), used(100, 'Nebula')), COOLING],
  ['only the own scoped window', OPUS, usageOf(used(10, 'Opus')), COOLING],
  ['only another family\'s window', OPUS, usageOf(used(10, 'Sonnet')), COOLING],
  ['no window', OPUS, usageOf(), COOLING],
  ['unsupported account', OPUS, { supported: false }, COOLING],
  ['a limit that could not be read', OPUS, { ...usageOf(used(10), used(10, 'Opus')), partial: true }, COOLING],
  ['failed check', OPUS, new Error('network down'), COOLING],
  ['rate-limited check', OPUS, new OAuthEndpointError('limited', 429, undefined, MINUTE), COOLING],
  ['check without a login', OPUS, rejection('MISSING_CREDENTIAL'), COOLING],
  ['no usage endpoint', OPUS, undefined, COOLING],
  ...FAMILIES.flatMap(model => FAMILIES.map((scope): (typeof CHECKS)[number] => [
    `${scope} at 100%`, modelOf(model), usageOf(used(10), used(100, scope)), scope === model ? EXHAUSTED : 'served by a',
  ])),
]
for (const [name, model, usage, outcome] of CHECKS) {
  test(`claude check, ${name}: a parked ${model} is ${outcome}`, async t => {
    const scenario = new Scenario(t, { a: usage })
    scenario.park('a', model)
    await scenario.expectAfter(SECOND, outcome, model)
    const released = outcome === 'served by a'
    assert.deepEqual(scenario.adapter.sent, released ? [`a/${model}`] : [])
    assert.equal(scenario.health.isMemberAvailable('claude', 'a', model), released)
  })
}

test('claude check: a QUOTA cooldown is released like a RATE_LIMIT one, and reported as one when it is not', async t => {
  const scenario = new Scenario(t, { a: new Error('network down'), b: undefined })
  for (const account of ['a', 'b']) scenario.park(account, OPUS, LONG, 'QUOTA')
  await scenario.expectAfter(SECOND, `cooling RATE_LIMIT ${LONG - SECOND}`)
  scenario.quota.a = QUOTA_LEFT
  await scenario.expectAfter(USAGE_TTL_MS, 'served by a')
})

test('claude check: a result from before the cooldown never releases it', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  scenario.adapter.replies.push(limited(LONG))
  const rejected = await scenario.request()
  scenario.quota.a = USED_UP
  const session = await scenario.request()
  await scenario.advance(RECHECK_SPACING_MS)
  assert.deepEqual([rejected.outcome, session.outcome], [`rejected RATE_LIMIT ${LONG - RECHECK_SPACING_MS}`, EXHAUSTED])
  assert.equal(scenario.adapter.sent.length, 1)
  assert.deepEqual(scenario.lookups, ['a@0', `a@${RECHECK_SPACING_MS}`])
})

test('claude check: a lookup started before the cooldown never releases it, even when it ends later', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  await scenario.expectAfter(0, 'served by a')
  const slow = Promise.withResolvers<ProviderUsage>()
  scenario.quota.a = () => slow.promise
  const refresh = scenario.usage.snapshotFor('claude', 'a', true)
  scenario.adapter.replies.push(limited(LONG))
  await scenario.advance(SECOND)
  const rejected = await scenario.request()
  scenario.quota.a = USED_UP
  await scenario.advance(SECOND)
  slow.resolve(QUOTA_LEFT)
  await refresh
  const session = await scenario.request()
  await scenario.advance(RECHECK_SPACING_MS)
  assert.deepEqual([rejected.outcome, session.outcome], [`rejected RATE_LIMIT ${LONG - RECHECK_SPACING_MS - SECOND}`, EXHAUSTED])
  assert.equal(scenario.adapter.sent.length, 2)
})

test('claude lanes: releasing one model leaves its siblings parked until their own check', async t => {
  const scenario = new Scenario(t, { a: usageOf(used(10), used(40, 'Opus'), used(100, 'Sonnet')) })
  for (const model of [OPUS, SONNET, HAIKU]) scenario.park('a', model)
  await scenario.expectAfter(SECOND, 'served by a', OPUS)
  for (const model of [SONNET, HAIKU]) assert.equal(scenario.health.isMemberAvailable('claude', 'a', model), false, model)
  await scenario.expectAfter(0, EXHAUSTED, SONNET)
  await scenario.expectAfter(0, 'served by a', HAIKU)
})

// Requirement 3: the reproduced reports.

for (const strategy of ['priority', 'quota_aware', 'quota_normalized'] as const) {
  for (const [name, parked] of [['both parked', ['a', 'b']], ['B healthy at 100%', ['a']]] as const) {
    test(`claude pool (${strategy}): a restored account serves with ${name}`, async t => {
      const scenario = new Scenario(t, { a: QUOTA_LEFT, b: USED_UP }, { strategy })
      for (const account of parked) scenario.park(account)
      await scenario.expectAfter(SECOND, 'served by a')
      assert.deepEqual(scenario.adapter.sent, [`a/${OPUS}`])
    })
  }
}

// Requirement 4: a release the provider contradicts.

test('claude release: each new rejection restores the cooldown and holds it for 5 minutes', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  scenario.park()
  scenario.adapter.replies.push(limited(2 * HOUR), limited(3 * HOUR))
  await scenario.advance(SECOND)
  for (const [round, waitMs] of [2 * HOUR, 3 * HOUR].entries()) {
    await scenario.expectAfter(0, `rejected RATE_LIMIT ${waitMs}`)
    for (let minute = 1; minute < 5; minute++) await scenario.expectAfter(MINUTE, `cooling RATE_LIMIT ${waitMs - minute * MINUTE}`)
    await scenario.expectAfter(MINUTE - 1, `cooling RATE_LIMIT ${waitMs - FIVE_MINUTES + 1}`)
    assert.equal(scenario.adapter.sent.length, round + 1)
    await scenario.advance(1)
  }
  await scenario.expectAfter(0, 'served by a')
})

for (const [offset, outcome] of [
  [FIVE_MINUTES - 1, `rejected RATE_LIMIT ${LONG}`],
  [FIVE_MINUTES + 1, 'served by a'],
] as const) {
  test(`claude release: a rejection ${offset} ms after it is then ${outcome}`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    scenario.park()
    await scenario.expectAfter(0, 'served by a')
    scenario.adapter.replies.push(limited(LONG))
    await scenario.advance(offset)
    const session = await scenario.request()
    await scenario.advance(RECHECK_SPACING_MS)
    assert.equal(session.outcome, outcome)
  })
}

test('claude release: a short rejection within 5 minutes also holds off the next release', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  scenario.park()
  await scenario.expectAfter(0, 'served by a')
  scenario.adapter.replies.push(limited(5 * SECOND), limited(LONG))
  const shortAt = FIVE_MINUTES - 10 * SECOND
  await scenario.expectAfter(shortAt, `rejected RATE_LIMIT ${5 * SECOND}`)
  // The burst limit has run out, so this request is due; no release is involved.
  await scenario.expectAfter(11 * SECOND, `rejected RATE_LIMIT ${LONG}`)
  await scenario.expectAfter(RECHECK_SPACING_MS, `cooling RATE_LIMIT ${LONG - RECHECK_SPACING_MS}`)
  await scenario.expectAfter(shortAt + FIVE_MINUTES - scenario.elapsed, 'served by a')
})

const RESETS: [string, (scenario: Scenario) => void][] = [
  ['clearing the account', ({ health }) => health.clear('claude', 'a')],
  ['clearing the provider', ({ health }) => health.clear('claude')],
  ['a login change', ({ health, usage }) => {
    health.clear('claude', 'a')
    usage.invalidate('claude', 'a')
  }],
]
for (const [name, reset] of RESETS) {
  test(`claude release: ${name} drops the cooldown and the 5-minute hold`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    scenario.park()
    scenario.adapter.replies.push(limited(LONG), limited(LONG))
    await scenario.expectAfter(0, `rejected RATE_LIMIT ${LONG}`)
    reset(scenario)
    const session = await scenario.request()
    await scenario.advance(RECHECK_SPACING_MS)
    assert.equal(session.outcome, 'served by a')
    assert.equal(scenario.adapter.sent.length, 3)
  })
}

// Requirement 5: burst limits, alone and overlapping a long cooldown.

for (const code of ['QUOTA', 'RATE_LIMIT'] as const) {
  for (const disclosed of [undefined, 90 * SECOND, FIVE_MINUTES + GRACE]) {
    test(`claude ${code} with a ${disclosed ?? 'missing'} ms wait is served in full`, async t => {
      const waitMs = disclosed ?? DEFAULT_QUOTA_COOLDOWN_MS
      // Only a wait that the provider named is worth waiting for.
      const reported = disclosed === undefined ? code : 'RATE_LIMIT'
      const scenario = new Scenario(t, { a: QUOTA_LEFT })
      scenario.adapter.replies.push(rejection(code, disclosed))
      await scenario.expectAfter(0, `rejected ${reported} ${waitMs}`)
      await scenario.expectAfter(waitMs - 1, `cooling ${reported} 1`)
      assert.equal(scenario.adapter.sent.length, 1)
      await scenario.expectAfter(1, 'served by a')
    })
  }

  test(`claude ${code} with a wait just over 5 minutes can be released`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    scenario.adapter.replies.push(rejection(code, FIVE_MINUTES + GRACE + 1))
    const session = await scenario.request()
    await scenario.advance(RECHECK_SPACING_MS)
    assert.equal(session.outcome, 'served by a')
  })
}

const SHORT_FAILURES: [name: string, failure: LlmError, waitMs: number][] = [
  ['a 90 s 429', limited(90 * SECOND), 90 * SECOND],
  ['a 429 without a wait', limited(), FIVE_MINUTES],
  ['a server failure', rejection('SERVER'), TRANSIENT_COOLDOWN_MS],
  ['a timeout', rejection('TIMEOUT'), TRANSIENT_COOLDOWN_MS],
]
for (const [name, failure, waitMs] of SHORT_FAILURES) {
  for (const shortFirst of [true, false]) {
    test(`claude overlap: ${name} ${shortFirst ? 'before' : 'after'} a long cooldown is waited out before a release`, async t => {
      const scenario = new Scenario(t, { a: QUOTA_LEFT })
      await rejectInFlight(scenario, ...shortFirst ? [failure, limited(LONG)] as const : [limited(LONG), failure] as const)
      const [shortAt, longAt] = shortFirst ? [0, SECOND] : [SECOND, 0]
      const due = shortAt + waitMs
      await scenario.expectAfter(due - 1 - scenario.elapsed, `cooling RATE_LIMIT ${longAt + LONG - due + 1}`)
      assert.equal(scenario.adapter.sent.length, 2)
      await scenario.expectAfter(1, 'served by a')
    })
  }

  test(`claude overlap: ${name} invalidates a release whose check is already running`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    const inFlight = Promise.withResolvers<LlmError>()
    scenario.adapter.replies.push(inFlight.promise, limited(LONG))
    await scenario.request()
    const session = await scenario.request()
    const check = Promise.withResolvers<ProviderUsage>()
    scenario.quota.a = () => check.promise
    await scenario.advance(RECHECK_SPACING_MS)
    assert.equal(scenario.lookups.length, 2)
    inFlight.resolve(failure)
    await settle()
    scenario.quota.a = QUOTA_LEFT
    check.resolve(QUOTA_LEFT)
    await settle()
    assert.equal(session.outcome, `rejected RATE_LIMIT ${LONG - RECHECK_SPACING_MS}`)
    await scenario.expectAfter(waitMs - 1, `cooling RATE_LIMIT ${LONG - RECHECK_SPACING_MS - waitMs + 1}`)
    assert.equal(scenario.adapter.sent.length, 2)
    await scenario.expectAfter(1, 'served by a')
  })
}

// Requirement 6: bounded, shared usage lookups.

test('claude lookups: concurrent sessions share one, across models', async t => {
  const answer = Promise.withResolvers<ProviderUsage>()
  const scenario = new Scenario(t, { a: () => answer.promise })
  for (const model of [OPUS, SONNET]) scenario.park('a', model)
  const sessions: Session[] = []
  for (const model of [OPUS, SONNET, OPUS, SONNET]) sessions.push(await scenario.request(model))
  answer.resolve(QUOTA_LEFT)
  await settle()
  assert.deepEqual(sessions.map(session => session.outcome), sessions.map(() => 'served by a'))
  assert.deepEqual(scenario.lookups, ['a@0'])
})

test('claude lookups: a result newer than the cooldown is reused for 5 minutes', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  for (const model of [OPUS, SONNET, HAIKU]) scenario.park('a', model)
  await scenario.expectAfter(0, 'served by a', OPUS)
  await scenario.expectAfter(FIVE_MINUTES - 1, 'served by a', SONNET)
  assert.deepEqual(scenario.lookups, ['a@0'])
  await scenario.expectAfter(1, 'served by a', HAIKU)
  assert.deepEqual(scenario.lookups, ['a@0', `a@${FIVE_MINUTES}`])
})

test('claude lookups: sessions rejected one after another keep them 15 seconds apart', async t => {
  assert.equal(RECHECK_SPACING_MS, 15 * SECOND)
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  const models = FAMILIES.map(modelOf)
  for (const [index, model] of models.entries()) {
    // The rejection comes after the last lookup, so that one cannot answer for it.
    scenario.adapter.replies.push(limited(LONG))
    const session = await scenario.request(model)
    await scenario.advance(RECHECK_SPACING_MS - 1)
    assert.equal(scenario.lookups.length, index + 1, 'not due yet')
    assert.equal(session.outcome, undefined, 'the session waits for its turn')
    await scenario.advance(1)
    assert.equal(session.outcome, 'served by a')
  }
  assert.deepEqual(scenario.lookups, ['a@0', ...models.map((_, index) => `a@${(index + 1) * RECHECK_SPACING_MS}`)])
})

test('claude lookups: checks stay 15 seconds apart when another lookup ran while sessions were waiting', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  scenario.adapter.replies.push(...[1, 2, 3].map(() => limited(LONG)))
  await scenario.request(OPUS)
  // Sonnet is healthy: its own lookup only scores the account, then it is rejected too.
  const scoredAt = 10 * SECOND
  await scenario.advance(scoredAt)
  const waiting = await scenario.request(SONNET)
  for (let second = 0; second < 40; second++) await scenario.advance(SECOND)
  assert.equal(waiting.outcome, 'served by a')
  const checks = scenario.lookups.map(lookup => Number(lookup.slice('a@'.length))).filter(at => at > scoredAt)
  for (const [index, at] of checks.slice(1).entries()) assert.ok(at - checks[index] >= RECHECK_SPACING_MS, checks.join(', '))
})

test('claude lookups: a request that a healthy account can serve does not wait', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
  scenario.adapter.replies.push(limited(LONG))
  await scenario.expectAfter(0, 'served by b')
  await scenario.expectAfter(0, 'served by b')
  assert.deepEqual(scenario.lookups, ['a@0', 'b@0'])
})

test('claude lookups: without a healthy account that has quota, all sessions wait and share the result', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT, b: USED_UP })
  scenario.adapter.replies.push(limited(LONG))
  const sessions = [await scenario.request(), await scenario.request()]
  await scenario.advance(RECHECK_SPACING_MS - 1)
  assert.deepEqual(sessions, [{}, {}])
  await scenario.advance(1)
  assert.deepEqual(sessions, [{ outcome: 'served by a' }, { outcome: 'served by a' }])
  assert.deepEqual(scenario.lookups.filter(lookup => lookup.startsWith('a')), ['a@0', `a@${RECHECK_SPACING_MS}`])
})

for (const [name, second, outcome] of [
  ['long rejection is served', limited(LONG), 'served by a'],
  ['burst limit still waits for it', limited(90 * SECOND), `cooling RATE_LIMIT ${LONG - RECHECK_SPACING_MS}`],
] as const) {
  test(`claude lookups: a session waiting for its check through another session's ${name}`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    const inFlight = Promise.withResolvers<LlmError>()
    scenario.adapter.replies.push(inFlight.promise, limited(LONG))
    await scenario.request()
    await scenario.request()
    const waiting = await scenario.request()
    await scenario.advance(5 * SECOND)
    inFlight.resolve(second)
    await settle()
    assert.equal(waiting.outcome, undefined)
    await scenario.advance(RECHECK_SPACING_MS - 5 * SECOND)
    assert.equal(waiting.outcome, outcome)
    assert.deepEqual(scenario.lookups, ['a@0', `a@${RECHECK_SPACING_MS}`])
  })
}

for (const [retryAfterMs, due] of [
  [5 * SECOND, RECHECK_SPACING_MS],
  [20 * SECOND, 20 * SECOND],
  [10 * MINUTE, 10 * MINUTE],
]) {
  test(`claude lookups: a usage endpoint asking for ${retryAfterMs} ms is next asked after ${due} ms`, async t => {
    const scenario = new Scenario(t, { a: new OAuthEndpointError('limited', 429, undefined, retryAfterMs) })
    scenario.adapter.replies.push(limited(LONG))
    await scenario.expectAfter(0, `rejected RATE_LIMIT ${LONG}`)
    scenario.quota.a = QUOTA_LEFT
    await scenario.advance(due - 1)
    await scenario.request()
    assert.deepEqual(scenario.lookups, ['a@0'])
    await scenario.expectAfter(1, 'served by a')
    assert.deepEqual(scenario.lookups, ['a@0', `a@${due}`])
  })
}

// Requirement 7: cooldowns usage says nothing about.

for (const [code, waitMs] of [
  ['AUTH', AUTH_COOLDOWN_MS],
  ['INVALID_CREDENTIAL', AUTH_COOLDOWN_MS],
  ['MISSING_CREDENTIAL', AUTH_COOLDOWN_MS],
  [ACCOUNT_SUSPENDED_CODE, AUTH_COOLDOWN_MS],
  ['SERVER', TRANSIENT_COOLDOWN_MS],
  ['TIMEOUT', TRANSIENT_COOLDOWN_MS],
  ['HTTP_402', TRANSIENT_COOLDOWN_MS],
  ['HTTP_404', TRANSIENT_COOLDOWN_MS],
] as [Code, number][]) {
  test(`claude ${code} cooldown is never released by usage`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    scenario.adapter.replies.push(rejection(code))
    await scenario.expectAfter(0, `rejected ${code} ${waitMs}`)
    await scenario.expectAfter(RECHECK_SPACING_MS, `cooling ${code} ${waitMs - RECHECK_SPACING_MS}`)
    await scenario.expectAfter(waitMs - RECHECK_SPACING_MS - 1, `cooling ${code} 1`)
    assert.equal(scenario.adapter.sent.length, 1)
    await scenario.expectAfter(1, 'served by a')
  })
}

for (const authFirst of [true, false]) {
  test(`claude login error ${authFirst ? 'before' : 'after'} a long quota cooldown blocks its release`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    await rejectInFlight(scenario, ...authFirst ? [rejection('AUTH'), limited(LONG)] as const : [limited(LONG), rejection('AUTH')] as const)
    const authAt = authFirst ? 0 : SECOND
    await scenario.expectAfter(MINUTE, `cooling AUTH ${authAt + AUTH_COOLDOWN_MS - SECOND - MINUTE}`)
    assert.equal(scenario.adapter.sent.length, 2)
  })
}

// Requirement 8: no second run, and the unchanged errors.

test('claude release: a request that already produced output is never run again', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
  for (const account of ['a', 'b']) scenario.park(account)
  scenario.adapter.replies.push({ cutOff: rejection('QUOTA', LONG) })
  await scenario.expectAfter(0, 'cut off QUOTA after a')
  assert.deepEqual(scenario.adapter.sent, [`a/${OPUS}`])
})

for (const [name, a, b, outcome] of [
  ['both confirmed exhausted', USED_UP, USED_UP, EXHAUSTED],
  ['one exhausted, one unknown', USED_UP, new Error('network down'), `cooling RATE_LIMIT ${2 * HOUR}`],
  ['both unknown', new Error('network down'), undefined, `cooling RATE_LIMIT ${2 * HOUR}`],
] as [string, Lookup, Lookup | undefined, string][]) {
  test(`claude pool, ${name}: reports ${outcome}`, async t => {
    const scenario = new Scenario(t, { a, b })
    scenario.park('a', OPUS, 3 * HOUR)
    scenario.park('b', OPUS, 2 * HOUR)
    await scenario.expectAfter(0, outcome)
    assert.deepEqual(scenario.adapter.sent, [])
  })
}

// Requirement 9: account-wide providers keep their rules.

for (const provider of ['codex', 'grok'] as const) {
  const models = ['first', 'second']

  test(`${provider}: a wait of one hour blocks every model and is served in full`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT }, { provider, models })
    scenario.adapter.replies.push(limited(HOUR))
    await scenario.expectAfter(0, `rejected RATE_LIMIT ${HOUR}`, 'first')
    await scenario.expectAfter(HOUR - 1, 'cooling RATE_LIMIT 1', 'second')
    assert.equal(scenario.adapter.sent.length, 1)
    await scenario.expectAfter(1, 'served by a', 'second')
  })

  test(`${provider}: a longer wait is released at once, without spacing or hold`, async t => {
    const waitMs = MAX_QUOTA_COOLDOWN_MS + GRACE + 1
    const scenario = new Scenario(t, { a: QUOTA_LEFT }, { provider, models })
    scenario.adapter.replies.push(limited(waitMs), limited(waitMs))
    await scenario.expectAfter(0, `rejected RATE_LIMIT ${waitMs}`, 'first')
    await scenario.expectAfter(0, `rejected RATE_LIMIT ${waitMs}`, 'second')
    await scenario.expectAfter(0, 'served by a', 'first')
    assert.deepEqual(scenario.lookups, ['a@0', 'a@0', 'a@0'])
  })
}

// End to end: the usage endpoint's response through the tracker into the pool.

/** The real Claude lookup over a scripted endpoint. */
function claudeLookup(respond: () => Response): () => Promise<ProviderUsage> {
  const session = { accessToken: 'at', refreshToken: 'rt', expiresAt: Number.MAX_SAFE_INTEGER, scopes: 'scope' }
  const fetchFn = (() => Promise.resolve(respond())) as FetchFn
  return () => fetchClaudeUsage(session, fetchFn, undefined, () => Promise.resolve('1.0.0'))
}
const respondWith = (payload: unknown) => (): Response => new Response(JSON.stringify(payload))

const limit = (percent: unknown, displayName?: string) => ({
  kind: displayName === undefined ? 'weekly_all' : 'weekly_scoped',
  percent,
  ...displayName === undefined ? {} : { scope: { model: { display_name: displayName } } },
})
const LEGACY = { five_hour: { utilization: 6 }, seven_day: { utilization: 35 } }
const PAYLOADS: [name: string, payload: object, outcome: string, partial?: true][] = [
  ['limits with quota left', { limits: [limit(12), limit(99, 'Opus')] }, 'served by a'],
  ['limits with Opus used up', { limits: [limit(12), limit(100, 'Opus')] }, EXHAUSTED],
  ['limits with Sonnet used up', { limits: [limit(12), limit(100, 'Sonnet')] }, 'served by a'],
  ['limits with an unclear scope used up', { limits: [limit(12), limit(100, 'Opus 5')] }, COOLING],
  ['limits without an account-wide entry', { limits: [limit(12, 'Opus')] }, COOLING],
  ...[null, 'n/a', {}, limit('12'), limit(null, 'Opus')].map((entry): (typeof PAYLOADS)[number] =>
    [`limits with the unreadable entry ${JSON.stringify(entry)}`, { limits: [limit(12), entry] }, COOLING, true]),
  ['only unreadable limits beside readable buckets', { ...LEGACY, limits: [{}] }, COOLING, true],
  ['empty limits beside readable buckets', { ...LEGACY, limits: [] }, 'served by a'],
  ['buckets without model limits', LEGACY, 'served by a'],
  ['buckets with null model limits', { ...LEGACY, seven_day_opus: null, seven_day_sonnet: null }, 'served by a'],
  ['a null account-wide bucket beside a readable one', { ...LEGACY, five_hour: null }, 'served by a'],
  ['buckets with Opus used up', { ...LEGACY, seven_day_opus: { utilization: 100 } }, EXHAUSTED],
  ['buckets with Sonnet used up', { ...LEGACY, seven_day_sonnet: { utilization: 100 } }, 'served by a'],
  ...['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'].map((bucket): (typeof PAYLOADS)[number] =>
    [`the unreadable bucket ${bucket}`, { ...LEGACY, [bucket]: { utilization: 'n/a' } }, COOLING, true]),
  ['a bucket that is not an object', { ...LEGACY, seven_day_opus: 'n/a' }, COOLING, true],
  ['an empty response', {}, COOLING],
]
for (const [name, payload, outcome, partial] of PAYLOADS) {
  test(`claude usage response with ${name}: a parked Opus is ${outcome}`, async t => {
    const lookup = claudeLookup(respondWith(payload))
    assert.equal((await lookup()).partial, partial)
    const scenario = new Scenario(t, { a: lookup })
    scenario.park()
    await scenario.expectAfter(SECOND, outcome)
  })
}

test('claude end to end: rejected, usage endpoint limited, still used up, then restored early', async t => {
  let respond = respondWith({ limits: [limit(100)] })
  const scenario = new Scenario(t, { a: claudeLookup(() => respond()) })
  scenario.park()
  await scenario.expectAfter(0, EXHAUSTED)
  respond = () => new Response('{}', { status: 429, headers: { 'retry-after': '600' } })
  await scenario.expectAfter(FIVE_MINUTES, `cooling RATE_LIMIT ${LONG - FIVE_MINUTES}`)
  respond = respondWith({ limits: [limit(0), limit(0, 'Opus')] })
  await scenario.expectAfter(10 * MINUTE - 1, `cooling RATE_LIMIT ${LONG - 15 * MINUTE + 1}`)
  assert.deepEqual(scenario.adapter.sent, [])
  await scenario.expectAfter(1, 'served by a')
  assert.deepEqual(scenario.lookups, [0, FIVE_MINUTES, 15 * MINUTE].map(at => `a@${at}`))
})
