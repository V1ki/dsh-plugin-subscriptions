/**
 * What an exhausted pool tells the host: no wait while an account can serve,
 * otherwise the right wait, code and text; and which account serves after a
 * reset that usage shows late, never, or cannot confirm. Clock, accounts and
 * usage are scripted; every case also checks what was sent to the provider.
 */

import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import type { LlmError } from '@deepseek-ai/dsh-llm'
import { HOUR, limited, MINUTE, rejection, Scenario, SECOND, settle, START, TIER, usageOf, used } from './pool-scenario.js'
import type { Code, Lookup, ScenarioOptions, Session } from './pool-scenario.js'
import { en, zh } from '../src/client/locales.js'
import { OAuthEndpointError } from '../src/providers/common.js'
import type { ProviderUsage } from '../src/providers/common.js'
import { GOOGLE_ALLOWANCE_LIMIT_CODE } from '../src/providers/google-ai-ultra-errors.js'

// Restated from the requirements, so a changed constant fails here.
const GRACE = 2 * SECOND
const SPREAD = 10 * SECOND
const RETRY_LIMIT = 10
const LONGEST_WAIT = 6 * HOUR
const RETRYABLE: ReadonlySet<string> = new Set(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
const RESET = 30 * MINUTE
const QUOTA_LEFT = usageOf(used(40))
const BROKEN = new Error('network down')

/** Exhausted windows with their reset times; undefined when usage names none. */
const usedUp = (...resets: (number | undefined)[]): ProviderUsage =>
  usageOf(...resets.map(reset => ({ ...used(100), ...reset === undefined ? {} : { resetsAt: START + reset } })))

/** Usage that changes over time: each phase starts at an elapsed time. */
const phases = (...steps: [from: number, answer: ProviderUsage | Error][]) => async (): Promise<ProviderUsage> => {
  const [, answer] = steps.findLast(([from]) => Date.now() - START >= from)!
  if (answer instanceof Error) throw answer
  return answer
}

/** A Codex scenario, unless told otherwise. */
const scenarioOf = (t: TestContext, quota: Record<string, Lookup | undefined>, options: ScenarioOptions = {}): Scenario =>
  new Scenario(t, quota, { provider: 'codex', ...options })

const waitOf = ({ error }: Session): number | undefined => error?.failure.providerRetryAfterMs
const accountsSent = (scenario: Scenario): string => scenario.adapter.sent.map(sent => sent.split('/')[0]).join('')

/** The error carries this code and wait; a millisecond may be lost to rounding. */
function assertError(session: Session, code: string, waitMs: number | undefined): void {
  const actual = waitOf(session)
  assert.equal(session.error?.code, code, session.outcome)
  if (waitMs === undefined) return assert.equal(actual, undefined, session.outcome)
  assert.ok(actual !== undefined && Math.abs(actual - waitMs) <= 1, `${session.outcome}: ${actual} ms instead of ${waitMs} ms`)
}

interface Ended { outcome: string | undefined; waits: number[]; at: number }

/** One step of a session under the host's retry rule; other sessions may send a request every `othersEvery` ms of its waits. */
async function runHost(scenario: Scenario, othersEvery = Infinity): Promise<Ended> {
  const waits: number[] = []
  for (;;) {
    const session = await scenario.request()
    // Selection may itself wait a moment for a usage lookup.
    for (let second = 0; second < 120 && session.outcome === undefined; second++) await scenario.advance(SECOND)
    const waitMs = Math.ceil(waitOf(session) ?? SECOND)
    if (!RETRYABLE.has(session.error?.code ?? '') || waitMs > LONGEST_WAIT || waits.length === RETRY_LIMIT) {
      return { outcome: session.outcome, waits, at: scenario.elapsed }
    }
    waits.push(waitMs)
    const wakesAt = scenario.elapsed + waitMs
    while (scenario.elapsed < wakesAt) {
      await scenario.advance(Math.min(othersEvery, wakesAt - scenario.elapsed))
      if (scenario.elapsed < wakesAt) await scenario.request()
    }
  }
}

// W1: no wait while an account can serve the next request at once.

const DROPPED = rejection('TRANSPORT')
for (const [name, first, last, code] of [
  ['a parked account, then a dropped connection', limited(4 * HOUR), DROPPED, 'TRANSPORT'],
  ['a dropped connection, then a 429 with a wait', DROPPED, limited(3 * HOUR), 'RATE_LIMIT'],
  ['a dropped connection, then a QUOTA', DROPPED, rejection('QUOTA'), 'RATE_LIMIT'],
  ['a dropped connection, then a QUOTA with a wait', DROPPED, rejection('QUOTA', 3 * HOUR), 'RATE_LIMIT'],
  ['a dropped connection, then an AUTH', DROPPED, rejection('AUTH'), 'RATE_LIMIT'],
] as const) {
  for (const cooldowns of [true, false]) {
    test(`able to serve, ${name}, cooldowns ${cooldowns ? 'on' : 'off'}: ${code} without a wait`, async t => {
      const scenario = scenarioOf(t, { a: undefined, b: undefined }, { cooldowns })
      scenario.adapter.replies.push(first, last)
      assertError(await scenario.request(), code, undefined)
      assert.equal(accountsSent(scenario), 'ab')
    })
  }
}

/** B answers a request that skipped A, at a time relative to the end of A's cooldown. */
async function answerAround(scenario: Scenario, offset: number, failure: LlmError): Promise<Session> {
  scenario.adapter.replies.push(rejection('SERVER'))
  await scenario.expectAfter(0, 'served by b')
  const answer = Promise.withResolvers<LlmError>()
  scenario.adapter.replies.push(answer.promise)
  await scenario.advance(30 * SECOND)
  const session = await scenario.request()
  await scenario.advance(30 * SECOND + offset)
  answer.resolve(failure)
  await settle()
  return session
}

test('able to serve: an account whose cooldown ends 1 s later is waited for', async t => {
  const scenario = scenarioOf(t, { a: undefined, b: undefined })
  assertError(await answerAround(scenario, -SECOND, limited(3 * HOUR)), 'RATE_LIMIT', SECOND)
  assert.equal(accountsSent(scenario), 'abb')
})

for (const [failure, offset] of [
  [limited(3 * HOUR), 0],
  [limited(3 * HOUR), SECOND],
  [rejection('QUOTA'), SECOND],
  [rejection('QUOTA', 3 * HOUR), SECOND],
  [rejection('AUTH'), SECOND],
] as const) {
  test(`able to serve, ${failure.code} (wait ${waitOf({ error: failure })}) ${offset} ms after the other cooldown ended: the other account serves the request`, async t => {
    const scenario = scenarioOf(t, { a: undefined, b: undefined })
    assert.equal((await answerAround(scenario, offset, failure)).outcome, 'served by a')
    assert.equal(accountsSent(scenario), 'abba')
  })
}

test('able to serve: not an account that usage shows used up, although its cooldown ended', async t => {
  const scenario = scenarioOf(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
  scenario.adapter.replies.push(rejection('SERVER'))
  await scenario.request()
  scenario.quota.a = usedUp(RESET)
  await scenario.usage.snapshotFor('codex', 'a', true)
  await scenario.advance(MINUTE + SECOND)
  scenario.adapter.replies.push(limited(3 * HOUR))
  assertError(await scenario.request(), 'RATE_LIMIT', RESET + GRACE - scenario.elapsed)
  assert.equal(accountsSent(scenario), 'abb')
})

// W2: sessions stopped by the same named wait do not all resume at once.

for (const provider of ['claude', 'codex'] as const) {
  for (const accounts of ['a', 'ab']) {
    for (const [code, named] of [['RATE_LIMIT', 3 * HOUR], ['QUOTA', 40 * MINUTE]] as const) {
      for (const cooldowns of [true, false]) {
        test(`spread, ${provider} ${code}, accounts ${accounts}, cooldowns ${cooldowns ? 'on' : 'off'}: every request draws its own extra wait`, async t => {
          let random = 0.5
          const scenario = scenarioOf(t, Object.fromEntries([...accounts].map(name => [name, undefined])), { provider, cooldowns, random: () => random })
          scenario.adapter.replies.push(...[...accounts].map(() => rejection(code, named)))
          const session = await scenario.request()
          assertError(session, 'RATE_LIMIT', named + SPREAD / 2)
          if (accounts === 'a' && code === 'RATE_LIMIT') assert.equal(session.error!.message, limited().message)
          for (random of cooldowns ? [0, 0.25, 0.999999] : []) {
            await scenario.advance(5 * SECOND)
            assertError(await scenario.request(), 'RATE_LIMIT', named - scenario.elapsed + random * SPREAD)
          }
          assert.equal(accountsSent(scenario), accounts)
        })
      }
    }
  }
}

for (const [name, waitMs, ...failures] of [
  ['a SERVER cooldown', MINUTE, rejection('SERVER')],
  ['a TIMEOUT cooldown', MINUTE, rejection('TIMEOUT')],
  ['a 429 without a wait', 5 * MINUTE, limited()],
  ['a SERVER cooldown ending before a named wait', MINUTE, limited(3 * HOUR), rejection('SERVER')],
  ['a default backoff ending before a named wait', 5 * MINUTE, limited(3 * HOUR), limited()],
] as [string, number, ...LlmError[]][]) {
  test(`spread: ${name} is not extended`, async t => {
    const scenario = scenarioOf(t, Object.fromEntries(failures.map((_, index) => ['ab'[index], undefined])), { random: () => 0.9 })
    scenario.adapter.replies.push(...failures)
    for (const code of [failures.at(-1)!.code, undefined]) {
      const session = await scenario.request()
      assertError(session, code ?? session.error!.code, waitMs - scenario.elapsed)
      await scenario.advance(15 * SECOND)
    }
    assert.equal(scenario.adapter.sent.length, failures.length)
  })
}

test('spread: a reset known from usage keeps its grace and gets the same extra', async t => {
  const scenario = scenarioOf(t, { a: usedUp(RESET), b: QUOTA_LEFT }, { random: () => 0.5 })
  scenario.adapter.replies.push(limited(3 * HOUR))
  assertError(await scenario.request(), 'RATE_LIMIT', RESET + GRACE + SPREAD / 2)
})

// W3: the reset has passed, but the lookup that should confirm it fails.

const REFUSED = new OAuthEndpointError('limited', 429, undefined, 10 * MINUTE)
for (const [provider, strategy, failure] of [
  ['codex', 'priority', BROKEN], ['codex', 'quota_aware', REFUSED], ['claude', 'quota_normalized', BROKEN], ['claude', 'priority', REFUSED],
] as const) {
  test(`failed lookup after the reset, ${provider} ${strategy}, ${failure.message}: the account is tried and serves`, async t => {
    const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, failure]) }, { provider, strategy })
    const { outcome, waits } = await runHost(scenario)
    assert.equal(outcome, 'served by a')
    assert.deepEqual(waits, [RESET + GRACE])
    assert.equal(accountsSent(scenario), 'a')
  })
}

for (const cooldowns of [true, false]) {
  test(`failed lookup after the reset, cooldowns ${cooldowns ? 'on' : 'off'}: a new rejection is waited out before the next try`, async t => {
    const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, BROKEN]) }, { cooldowns })
    scenario.adapter.replies.push(limited(40 * MINUTE))
    const { outcome, waits } = await runHost(scenario)
    assert.equal(outcome, 'served by a')
    assert.deepEqual(waits, [RESET + GRACE, 40 * MINUTE])
    assert.equal(accountsSent(scenario), 'aa')
  })
}

test('failed lookup after the reset: a rejection without a wait parks the account for 5 minutes', async t => {
  const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET, BROKEN]) })
  await scenario.request()
  await scenario.advance(RESET + GRACE)
  scenario.adapter.replies.push(limited())
  for (let passed = 0; passed < 5 * MINUTE; passed += 20 * SECOND) {
    await scenario.request()
    assert.equal(accountsSent(scenario), 'a', `${passed} ms after the rejection`)
    await scenario.advance(20 * SECOND)
  }
  await scenario.expectAfter(0, 'served by a')
})

for (const [name, usage, at, code] of [
  ['1 ms before the reset', usedUp(RESET), RESET - 1, 'RATE_LIMIT'],
  ['between the resets of two windows', usedUp(RESET, 2 * HOUR), RESET + MINUTE, 'RATE_LIMIT'],
  ['without a known reset', usedUp(undefined), 2 * HOUR, 'QUOTA'],
  ['with one of two resets unknown', usedUp(RESET, undefined), 2 * HOUR, 'QUOTA'],
] as const) {
  test(`failed lookup ${name}: the account stays blocked`, async t => {
    const scenario = scenarioOf(t, { a: phases([0, usage], [SECOND, BROKEN]) })
    await scenario.request()
    await scenario.expectAfter(at, `exhausted ${code}`)
    assert.equal(scenario.lookups.length, 2)
    assert.deepEqual(scenario.adapter.sent, [])
  })
}

// W4: usage shows the reset late, or never.

for (const [later, othersEvery] of [[2 * HOUR, Infinity], [5 * HOUR, Infinity], [5 * HOUR, 50 * SECOND]]) {
  test(`reset never shown${othersEvery === Infinity ? '' : ', other sessions also asking'}: the other account serves at its reset ${later} ms later`, async t => {
    const resetB = RESET + later
    const scenario = scenarioOf(t, { a: usedUp(RESET), b: phases([0, usedUp(resetB)], [resetB, QUOTA_LEFT]) })
    const { outcome, waits, at } = await runHost(scenario, othersEvery)
    assert.equal(outcome, 'served by b', `after waits of ${waits.join(', ')} ms`)
    assert.ok(at >= resetB && at <= resetB + GRACE + SPREAD, `served at ${at} ms`)
    assert.match(accountsSent(scenario), /^b+$/)
    if (othersEvery !== Infinity) return
    // The first wait ends at A's reset and the last at B's; those between are re-checks.
    const rechecks = waits.slice(1, -1)
    assert.ok(Math.abs(rechecks[0] - MINUTE) <= 15 * SECOND, rechecks.join(', '))
    assert.ok(rechecks.every((waitMs, index) => index === 0 || waitMs >= rechecks[index - 1]), rechecks.join(', '))
    assert.ok(rechecks.at(-1)! > 2 * rechecks[0], rechecks.join(', '))
  })
}

test('reset never shown: frequent new requests cause at most one lookup a minute', async t => {
  const scenario = scenarioOf(t, { a: usedUp(RESET) })
  await scenario.request()
  await scenario.advance(RESET + GRACE)
  for (let passed = 0; passed < 20 * MINUTE; passed += 7 * SECOND) {
    await scenario.request()
    await scenario.advance(7 * SECOND)
  }
  const times = scenario.lookups.map(lookup => Number(lookup.split('@')[1]))
  assert.ok(times.length > 2, 'usage is still looked up after the reset')
  assert.ok(times.every((at, index) => index === 0 || at - times[index - 1] >= MINUTE), times.join(', '))
  assert.deepEqual(scenario.adapter.sent, [])
})

for (const lateness of [90 * SECOND, 20 * MINUTE]) {
  test(`reset shown ${lateness} ms late: a later re-check serves the session`, async t => {
    const scenario = scenarioOf(t, { a: phases([0, usedUp(RESET)], [RESET + lateness, QUOTA_LEFT]) })
    const { outcome, at } = await runHost(scenario)
    assert.equal(outcome, 'served by a')
    assert.ok(at >= RESET + lateness && at <= RESET + 3 * lateness + 2 * MINUTE + SPREAD, `served at ${at} ms`)
    assert.equal(accountsSent(scenario), 'a')
  })
}

// W5: "recovery" is only promised when a provider or a reset stands behind it.

for (const [name, a, failure, recovers, time] of [
  ['a SERVER cooldown', usedUp(undefined), rejection('SERVER'), false, '08:01'],
  ['a TIMEOUT cooldown', usedUp(undefined), rejection('TIMEOUT'), false, '08:01'],
  ['a 429 without a wait', usedUp(undefined), limited(), false, '08:05'],
  ['a 429 with a wait', usedUp(undefined), limited(40 * MINUTE), true, '08:40'],
  ['a known reset', usedUp(RESET), limited(40 * MINUTE), true, '08:30'],
] as const) {
  test(`message, ${name}: ${recovers ? 'expected recovery' : 'next attempt'} at ${time}`, async t => {
    const scenario = scenarioOf(t, { a, b: QUOTA_LEFT })
    scenario.adapter.replies.push(failure)
    await scenario.request()
    await scenario.advance(15 * SECOND)
    const { error, outcome } = await scenario.request()
    assert.equal(outcome, 'exhausted RATE_LIMIT')
    const recovery = [/expected recovery/i, /预计/]
    const attempt = [/next attempt/i, /下次尝试/]
    for (const text of recovers ? recovery : attempt) assert.match(error!.message, text)
    for (const text of recovers ? attempt : recovery) assert.doesNotMatch(error!.message, text)
    assert.equal(error!.message.split(`2027-01-15 ${time} UTC`).length, 3, 'the time is given in both languages')
  })
}

// W6: one account's monthly allowance does not hide when another one recovers.

const ALLOWANCE = GOOGLE_ALLOWANCE_LIMIT_CODE as Code
for (const cooldowns of [true, false]) {
  for (const allowanceWait of [undefined, 240 * HOUR]) {
    const setting = `allowance wait ${allowanceWait}, cooldowns ${cooldowns ? 'on' : 'off'}`
    const spent = rejection(ALLOWANCE, allowanceWait)
    for (const [name, b, failures, waitMs] of [
      ['after a named 429', undefined, [limited(40 * MINUTE), spent], 40 * MINUTE],
      ['before a named 429', undefined, [spent, limited(40 * MINUTE)], 40 * MINUTE],
      ['beside a known reset', usedUp(RESET), [spent], RESET + GRACE],
      // Without cooldowns, a server failure leaves no recovery time.
      ...cooldowns ? [['after a SERVER cooldown', undefined, [rejection('SERVER'), spent], MINUTE] as const] : [],
    ] as const) {
      test(`Google, ${setting}: an allowance limit ${name} waits for the other account`, async t => {
        const scenario = scenarioOf(t, { a: undefined, b }, { provider: 'google-ai-ultra', cooldowns })
        scenario.adapter.replies.push(...failures)
        assertError(await scenario.request(), 'RATE_LIMIT', waitMs)
        assert.equal(scenario.adapter.sent.length, failures.length)
      })
    }

    test(`Google, ${setting}: accounts that are all at their allowance keep its code`, async t => {
      const scenario = scenarioOf(t, { a: undefined, b: undefined }, { provider: 'google-ai-ultra', cooldowns })
      scenario.adapter.replies.push(spent, spent)
      assertError(await scenario.request(), ALLOWANCE, allowanceWait)
      assert.equal(accountsSent(scenario), 'ab')
    })
  }
}

// W7: a second model of an account that was rejected as a whole cannot serve.

const TWO_MODELS = ['first', 'second'].map(model => ({ account: 'a', model }))
for (const cooldowns of [true, false]) {
  for (const [failure, resetB, waitMs] of [
    [rejection('QUOTA', 40 * MINUTE), undefined, 40 * MINUTE],
    [limited(40 * MINUTE), undefined, 40 * MINUTE],
    [rejection('QUOTA', 40 * MINUTE), RESET, RESET + GRACE],
    [limited(10 * MINUTE), RESET, 10 * MINUTE],
    [rejection('AUTH'), RESET, RESET + GRACE],
  ] as const) {
    test(`two models of one account, ${failure.code} (wait ${waitOf({ error: failure })}), other reset ${resetB}, cooldowns ${cooldowns ? 'on' : 'off'}: waits ${waitMs} ms`, async t => {
      const other = resetB === undefined ? {} : { b: usedUp(resetB) }
      const tier = [...TWO_MODELS, ...Object.keys(other).map(account => ({ account, model: 'first' }))]
      const scenario = scenarioOf(t, { a: undefined, ...other }, { cooldowns, tier })
      scenario.adapter.replies.push(failure)
      assertError(await scenario.request(TIER), 'RATE_LIMIT', waitMs)
      assert.deepEqual(scenario.adapter.sent, ['a/first'])
    })
  }

  test(`two models of one Claude account, cooldowns ${cooldowns ? 'on' : 'off'}: a quota rejection of one leaves the other`, async t => {
    const scenario = scenarioOf(t, { a: undefined }, { provider: 'claude', cooldowns, tier: TWO_MODELS })
    scenario.adapter.replies.push(limited(40 * MINUTE))
    assert.equal((await scenario.request(TIER)).outcome, 'served by a')
    assert.deepEqual(scenario.adapter.sent, ['a/first', 'a/second'])
  })
}

// W8: the badge describes the pool's behaviour.

test('the exhausted badge says in both languages that sessions wait', () => {
  assert.match(en.usageBadgeAllCodexExhausted, /wait/i)
  assert.doesNotMatch(en.usageBadgeAllCodexExhausted, /stops if no candidate/)
  assert.match(zh.usageBadgeAllCodexExhausted, /等待/)
  assert.doesNotMatch(zh.usageBadgeAllCodexExhausted, /停止请求/)
})
