/**
 * Corrections to the pool's quota checks: accounts that become free while others
 * are checked, the one retry after every Claude account was rejected, what a
 * lookup may prove, waits served in full, and bounded waiting. Requests go
 * through `PoolAdapter.stream` on a mocked clock; accounts, replies and usage
 * lookups are scripted, so each outcome is checked together with what was sent.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import {
  HOUR, limited, LONG, MINUTE, modelOf, OPUS, rejection, Scenario, SECOND, settle, START, usageOf, used,
} from './pool-scenario.js'
import type { Lookup, Reply, Session } from './pool-scenario.js'
import { accountKey, memberKey } from '../src/providers/pool-health.js'
import type { LlmError } from '@deepseek-ai/dsh-llm'
import { fetchClaudeUsage } from '../src/providers/claude.js'
import type { FetchFn, ProviderUsage } from '../src/providers/common.js'

/** Restated from the requirements, so a changed constant fails here. */
const SPACING = 15 * SECOND
const USAGE_TTL = 5 * MINUTE
/** The longest waits served in full: the provider's own limit plus the adapters' 2 s grace. */
const SHORT_CLAUDE = 302_000
const SHORT_CODEX = 3_602_000
const STEP = 100
const SONNET = modelOf('sonnet')
const EXHAUSTED = 'exhausted QUOTA'
/** The same with a known time to wait for. */
const WAITING = 'exhausted RATE_LIMIT'
const QUOTA_LEFT = usageOf(used(40))
const USED_UP = usageOf(used(100))
const STRATEGIES = ['priority', 'quota_aware', 'quota_normalized'] as const
const PROVIDERS = ['claude', 'codex'] as const

/** An answer that arrives `ms` later on the mocked clock. */
const later = <T>(ms: number, value: T): Promise<T> => new Promise(resolve => { setTimeout(() => { resolve(value) }, ms) })

/** Step the clock until the session ends or `limitMs` passed; returns the time waited. */
async function finish(scenario: Scenario, session: Session, limitMs: number): Promise<number> {
  let waited = 0
  for (; session.outcome === undefined && waited < limitMs; waited += STEP) await scenario.advance(STEP)
  return waited
}

function assertFailed(session: Session): void {
  assert.ok(session.error !== undefined, `expected an error, got: ${session.outcome}`)
}

// R1: an account that becomes free while the others are checked.

const LOOKUP_MS = 700
for (const provider of PROVIDERS) {
  for (const strategy of STRATEGIES) {
    for (const parked of [true, false]) {
      for (const [leftMs, outcome] of [
        [400, 'served by b'],
        [LOOKUP_MS - 1, 'served by b'],
        [LOOKUP_MS + 1, parked ? 'cooling SERVER 1' : WAITING],
      ] as const) {
        test(`${provider} (${strategy}): B free after ${leftMs} ms, A ${parked ? 'parked' : 'expired'} and still used up after ${LOOKUP_MS} ms: ${outcome}`, async t => {
          const scenario = new Scenario(t, { a: USED_UP, b: QUOTA_LEFT }, { provider, strategy })
          if (parked) {
            const key = provider === 'claude' ? memberKey(provider, 'a', OPUS) : accountKey(provider, 'a')
            scenario.health.markUnavailable(key, LONG, 'RATE_LIMIT')
          } else {
            await scenario.usage.snapshotFor(provider, 'a', true)
            await scenario.advance(USAGE_TTL + 1)
          }
          scenario.quota.a = () => later(LOOKUP_MS, USED_UP)
          scenario.park('b', OPUS, leftMs, 'SERVER')
          const session = await scenario.request()
          await finish(scenario, session, LOOKUP_MS)
          assert.equal(session.outcome, outcome)
          assert.deepEqual(scenario.adapter.sent, outcome === 'served by b' ? [`b/${OPUS}`] : [])
        })
      }
    }
  }
}

// R2: every Claude account rejected within one request.

type Quota = Record<string, Lookup | undefined>
const DOWN = new Error('network down')
const AGAIN = limited(3 * HOUR)
const ERROR = /^(rejected|cooling|exhausted) /
/** `quota` is what the check after the rejections finds; every account had quota left before. */
const ALL_REJECTED: [name: string, quota: Quota, outcome: RegExp, resent: string[], waitMs?: number][] = [
  ['the only account has quota', { a: QUOTA_LEFT }, /^served by a$/, ['a']],
  ['the only account has quota after a wait just over the short limit', { a: QUOTA_LEFT }, /^served by a$/, ['a'], SHORT_CLAUDE + 1],
  ['only the first account has quota', { a: QUOTA_LEFT, b: USED_UP, c: USED_UP }, /^served by a$/, ['a']],
  ['only the last account has quota', { a: USED_UP, b: DOWN, c: QUOTA_LEFT }, /^served by c$/, ['c']],
  ['one account has quota and one no usage endpoint', { a: undefined, b: QUOTA_LEFT }, /^served by b$/, ['b']],
  ['the only account rejects again', { a: QUOTA_LEFT }, /^rejected RATE_LIMIT 10800000$/, ['a']],
  ['both of two accounts with quota reject again', { a: QUOTA_LEFT, b: QUOTA_LEFT }, /^rejected RATE_LIMIT 10800000$/, ['a', 'b']],
  ['the only account is used up', { a: USED_UP }, ERROR, []],
  ['the only lookup fails', { a: DOWN }, ERROR, []],
  ['one account is used up and one lookup fails', { a: USED_UP, b: DOWN }, ERROR, []],
  ['there is no usage endpoint', { a: undefined }, ERROR, []],
]
for (const strategy of STRATEGIES) {
  for (const [name, quota, outcome, resent, waitMs = LONG] of ALL_REJECTED) {
    test(`claude all rejected (${strategy}), then ${name}: resent to ${resent.join(', ') || 'nobody'}`, async t => {
      const accounts = Object.keys(quota)
      const checkable = accounts.filter(account => quota[account] !== undefined)
      const before = checkable.map(account => [account, QUOTA_LEFT])
      const scenario = new Scenario(t, { ...quota, ...Object.fromEntries(before) as Quota }, { strategy })
      const lastReply = Promise.withResolvers<LlmError>()
      scenario.adapter.replies.push(...accounts.slice(1).map(() => limited(waitMs)), lastReply.promise)
      if (outcome.source.startsWith('^rejected')) scenario.adapter.replies.push(AGAIN, AGAIN)
      const session = await scenario.request()
      Object.assign(scenario.quota, quota)
      lastReply.resolve(limited(waitMs))
      await settle()
      await finish(scenario, session, SPACING)
      assert.match(session.outcome ?? 'still waiting', outcome)
      const [, failed] = /(\d+) of \d+ member/.exec(session.error?.message ?? '') ?? []
      assert.ok(failed === undefined || Number(failed) === accounts.length, session.error?.message)
      await finish(scenario, {}, MINUTE)
      const sent = scenario.adapter.sent.map(request => request.replace(`/${OPUS}`, ''))
      assert.deepEqual([...sent.slice(0, accounts.length).sort(), ...sent.slice(accounts.length)], [...accounts, ...resent])
      // Once one account can serve, the others need no check.
      for (const account of resent.length === 0 ? checkable : resent) {
        assert.deepEqual(scenario.lookups.filter(lookup => lookup.startsWith(account)), [`${account}@0`, `${account}@${SPACING}`])
      }
    })
  }
}

for (const [requests, rejectedAt, servedAt] of [[1, 20 * SECOND, 20 * SECOND], [2, 5 * SECOND, SPACING]]) {
  test(`claude all rejected ${rejectedAt} ms after the last lookup: ${requests} request(s) served by one check at ${servedAt} ms`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    const sessions: Session[] = []
    for (let sent = 0; sent < requests; sent++) {
      scenario.adapter.replies.push(later(rejectedAt, limited(LONG)))
      sessions.push(await scenario.request())
    }
    for (const session of sessions) await finish(scenario, session, servedAt)
    assert.deepEqual(sessions.map(session => session.outcome), sessions.map(() => 'served by a'))
    assert.equal(scenario.adapter.sent.length, 2 * requests)
    assert.deepEqual(scenario.lookups, ['a@0', `a@${servedAt}`])
  })
}

const TRANSPORT = rejection('TRANSPORT')
for (const [name, options, replies, outcome] of [
  ['at the short limit', {}, [limited(SHORT_CLAUDE), limited(SHORT_CLAUDE)], `rejected RATE_LIMIT ${SHORT_CLAUDE}`],
  ['without a named wait', {}, [limited(), limited()], 'rejected RATE_LIMIT'],
  ['by server failures', {}, [rejection('SERVER'), rejection('SERVER')], 'rejected SERVER'],
  ['last by a failure without a cooldown', {}, [limited(LONG), TRANSPORT], 'rejected TRANSPORT'],
  ['first by a failure without a cooldown', {}, [TRANSPORT, limited(LONG)], 'rejected RATE_LIMIT'],
  ['with cooldowns turned off', { cooldowns: false }, [limited(LONG), limited(LONG)], `rejected RATE_LIMIT ${LONG}`],
  ['after output', {}, [limited(LONG), { cutOff: limited(LONG) }], 'cut off RATE_LIMIT after b'],
  ['on codex', { provider: 'codex' }, [limited(LONG), limited(LONG)], `rejected RATE_LIMIT ${LONG}`],
] as [string, ConstructorParameters<typeof Scenario>[2], Reply[], string][]) {
  test(`all rejected ${name}: the error is reported at once, without a check`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT, b: QUOTA_LEFT }, options)
    scenario.adapter.replies.push(...replies)
    const session = await scenario.request()
    assert.ok(session.outcome?.startsWith(outcome), `got: ${session.outcome}`)
    await finish(scenario, {}, MINUTE)
    assert.deepEqual(scenario.adapter.sent, [`a/${OPUS}`, `b/${OPUS}`])
    assert.deepEqual(scenario.lookups, ['a@0', 'b@0'])
  })
}

// R3: a sibling model's rejection does not devalue a lookup for Opus.

for (const running of [true, false]) {
  test(`claude lanes: a lookup ${running ? 'running' : 'finished'} when Sonnet is rejected counts for Opus, not for Sonnet`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    const sonnetReply = Promise.withResolvers<LlmError>()
    scenario.adapter.replies.push(sonnetReply.promise)
    const sonnet = await scenario.request(SONNET)
    await scenario.advance(SECOND)
    scenario.park('a', OPUS)
    await scenario.advance(SPACING)
    const check = Promise.withResolvers<ProviderUsage>()
    scenario.quota.a = () => check.promise
    let opus = running ? await scenario.request(OPUS) : undefined
    if (!running) {
      check.resolve(QUOTA_LEFT)
      await scenario.usage.snapshotFor('claude', 'a', true)
    }
    await scenario.advance(SECOND)
    sonnetReply.resolve(limited(LONG))
    await settle()
    scenario.quota.a = USED_UP
    check.resolve(QUOTA_LEFT)
    await settle()
    opus ??= await scenario.request(OPUS)
    assert.equal(opus.outcome, 'served by a')
    assert.deepEqual(scenario.lookups, ['a@0', `a@${SECOND + SPACING}`])
    const next = await scenario.request(SONNET)
    for (const session of [sonnet, next]) {
      await finish(scenario, session, SPACING)
      assertFailed(session)
    }
    assert.deepEqual(scenario.adapter.sent, [`a/${SONNET}`, `a/${OPUS}`])
  })
}

// R4: joining a lookup that began before the rejection proves nothing.

for (const provider of PROVIDERS) {
  for (const sameRequest of [true, false]) {
    // Claude spaces its lookups: only the later check meets the old lookup while a new one is due.
    for (const checkedAfter of [0, SPACING]) {
      test(`${provider}: a joined lookup started by ${sameRequest ? 'the rejected request' : 'a refresh'} before the rejection never releases ${checkedAfter} ms after it`, async t => {
        const scenario = new Scenario(t, { a: QUOTA_LEFT }, { provider })
        const slow = Promise.withResolvers<ProviderUsage>()
        const reply = Promise.withResolvers<LlmError>()
        scenario.adapter.replies.push(reply.promise)
        if (sameRequest) {
          // An expired snapshot is still used for the choice while its refresh runs.
          await scenario.usage.snapshotFor(provider, 'a', true)
          await scenario.advance(USAGE_TTL + 1)
          scenario.quota.a = () => slow.promise
          await scenario.request()
        } else {
          await scenario.request()
          await scenario.advance(SECOND)
          scenario.quota.a = () => slow.promise
          void scenario.usage.snapshotFor(provider, 'a', true)
        }
        await scenario.advance(SECOND)
        reply.resolve(limited(LONG))
        await settle()
        await scenario.advance(checkedAfter)
        const joined = await scenario.request()
        assert.equal(joined.outcome, undefined)
        assert.equal(scenario.lookups.length, 2, 'the parked account is checked while the old lookup runs')
        scenario.quota.a = USED_UP
        slow.resolve(QUOTA_LEFT)
        await settle()
        for (const session of [joined, await scenario.request()]) {
          await finish(scenario, session, SPACING)
          assertFailed(session)
        }
        assert.equal(scenario.adapter.sent.length, 1)
        scenario.quota.a = QUOTA_LEFT
        await scenario.expectAfter(USAGE_TTL, 'served by a')
      })
    }
  }
}

// R5: short waits are served in full, including the adapters' grace.

for (const [provider, shortMs, blockedMs] of [
  ['claude', SHORT_CLAUDE, SHORT_CLAUDE],
  // The pool itself parks a whole account for at most one hour and may retry then.
  ['codex', SHORT_CODEX, HOUR],
] as const) {
  for (const code of ['RATE_LIMIT', 'QUOTA'] as const) {
    test(`${provider} ${code}: a wait of ${shortMs} ms is not released before ${blockedMs} ms`, async t => {
      const scenario = new Scenario(t, { a: QUOTA_LEFT }, { provider })
      scenario.adapter.replies.push(rejection(code, shortMs))
      await scenario.expectAfter(0, `rejected RATE_LIMIT ${shortMs}`)
      for (const at of [SPACING, blockedMs / 2, blockedMs - 1]) {
        await scenario.advance(at - scenario.elapsed)
        const session = await scenario.request()
        assert.equal(scenario.adapter.sent.length, 1, `sent at ${at} ms`)
        assertFailed(session)
      }
      await scenario.expectAfter(shortMs - scenario.elapsed, 'served by a')
    })

    test(`${provider} ${code}: a wait of ${shortMs + 1} ms can be released early`, async t => {
      const scenario = new Scenario(t, { a: QUOTA_LEFT }, { provider })
      scenario.adapter.replies.push(rejection(code, shortMs + 1))
      await scenario.request()
      await scenario.expectAfter(SPACING, 'served by a')
    })
  }
}

// R6: waiting for a lookup that is not due yet, never longer than needed.

for (const strategy of STRATEGIES) {
  for (const [due, notDue] of [['a', 'b'], ['b', 'a']]) {
    for (const [name, answer, servedBy, waitMs] of [
      ['quota left', QUOTA_LEFT, due, 0],
      ['quota left after a slow lookup', () => later(LOOKUP_MS, QUOTA_LEFT), due, LOOKUP_MS],
      ['no quota left', USED_UP, notDue, SPACING - SECOND],
    ] as [string, Lookup, string, number][]) {
      test(`claude wait (${strategy}): ${due} can be checked now and has ${name}, ${notDue} cannot: served by ${servedBy} after ${waitMs} ms`, async t => {
        const scenario = new Scenario(t, { a: QUOTA_LEFT, b: QUOTA_LEFT }, { strategy })
        await scenario.usage.snapshotFor('claude', notDue, true)
        await scenario.advance(SECOND)
        for (const account of ['a', 'b']) scenario.park(account)
        scenario.quota[due] = answer
        const session = await scenario.request()
        assert.equal(await finish(scenario, session, SPACING), waitMs)
        assert.equal(session.outcome, `served by ${servedBy}`)
        assert.deepEqual(scenario.adapter.sent, [`${servedBy}/${OPUS}`])
      })
    }
  }

  for (const reason of ['SERVER', 'RATE_LIMIT']) {
    test(`claude wait (${strategy}): another account's short ${reason} cooldown ends first and that account serves`, async t => {
      const scenario = new Scenario(t, { a: QUOTA_LEFT, b: QUOTA_LEFT }, { strategy })
      await scenario.usage.snapshotFor('claude', 'a', true)
      await scenario.advance(SECOND)
      scenario.park('a')
      scenario.park('b', OPUS, 3 * SECOND, reason)
      const session = await scenario.request()
      assert.equal(await finish(scenario, session, SPACING), 3 * SECOND)
      assert.equal(session.outcome, 'served by b')
      assert.deepEqual(scenario.adapter.sent, [`b/${OPUS}`])
    })
  }
}

for (const parkedFirst of [true, false]) {
  test(`claude wait: a clock set back an hour ${parkedFirst ? 'after' : 'before'} the rejection neither delays nor skips the lookup`, async t => {
    const scenario = new Scenario(t, { a: QUOTA_LEFT })
    await scenario.usage.snapshotFor('claude', 'a', true)
    await scenario.advance(SECOND)
    if (parkedFirst) scenario.park()
    t.mock.timers.setTime(START - HOUR)
    if (!parkedFirst) scenario.park()
    const session = await scenario.request()
    await finish(scenario, session, SPACING)
    assert.ok(session.outcome !== undefined, 'the request ends within 15 s')
    assert.equal(scenario.lookups.length, 2)
  })
}

test('claude wait: a lookup and a new rejection during the wait do not extend it beyond 15 s', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  await scenario.usage.snapshotFor('claude', 'a', true)
  await scenario.advance(SECOND)
  scenario.park()
  const session = await scenario.request()
  await scenario.advance(10 * SECOND)
  scenario.quota.a = USED_UP
  await scenario.usage.snapshotFor('claude', 'a', true)
  await scenario.advance(SECOND)
  scenario.park()
  // What the pool reports for a rejection: that lookup does not count for it.
  scenario.usage.expire('claude', 'a', memberKey('claude', 'a', OPUS))
  await finish(scenario, session, SPACING - 11 * SECOND)
  assertFailed(session)
  assert.deepEqual(scenario.adapter.sent, [])
})

test('claude wait: a request that waited for its release and is rejected again does not wait a second time', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  await scenario.usage.snapshotFor('claude', 'a', true)
  await scenario.advance(SECOND)
  scenario.park()
  scenario.adapter.replies.push(AGAIN)
  const session = await scenario.request()
  await finish(scenario, session, SPACING)
  assert.equal(session.outcome, `rejected RATE_LIMIT ${3 * HOUR}`)
  assert.equal(scenario.adapter.sent.length, 1)
})

// R7: the usage endpoint's response through the tracker into the pool.

/** The real Claude lookup over a scripted endpoint. */
function claudeLookup(payload: object): () => Promise<ProviderUsage> {
  const login = { accessToken: 'at', refreshToken: 'rt', expiresAt: Number.MAX_SAFE_INTEGER, scopes: 'scope' }
  const fetchFn = (() => Promise.resolve(new Response(JSON.stringify(payload)))) as FetchFn
  return () => fetchClaudeUsage(login, fetchFn, undefined, () => Promise.resolve('1.0.0'))
}
const flat = (buckets: object) => ({ five_hour: { utilization: 6 }, seven_day: { utilization: 35 }, ...buckets })
const ACCOUNT_WIDE = { kind: 'weekly_all', percent: 12 }
const scoped = (percent: number, model: string | null, surface: unknown) =>
  ({ kind: 'weekly_scoped', percent, scope: { model: model === null ? null : { display_name: model }, surface } })
const COWORK = { display_name: 'Cowork' }
const SERVED = 'served by a'
const COOLING = `cooling RATE_LIMIT ${LONG}`
/** What a request gets from a healthy Opus, a parked Opus and a parked Sonnet. */
const RESPONSES: [name: string, payload: object, healthyOpus: string, parkedOpus: string, parkedSonnet: string][] = [
  ['an unknown bucket at 100%', flat({ seven_day_fable: { utilization: 100 } }), SERVED, COOLING, COOLING],
  ['an unreadable unknown bucket', flat({ seven_day_fable: { utilization: 'n/a' } }), SERVED, COOLING, COOLING],
  ['an unknown bucket at 99%', flat({ seven_day_fable: { utilization: 99 } }), SERVED, SERVED, SERVED],
  ['a null unknown bucket', flat({ seven_day_fable: null }), SERVED, SERVED, SERVED],
  ['an unknown bucket with null utilization', flat({ seven_day_fable: { utilization: null } }), SERVED, SERVED, SERVED],
  ['paid overage at 100%', flat({ extra_usage: { is_enabled: true, utilization: 100 } }), SERVED, SERVED, SERVED],
  ['unreadable paid overage', flat({ extra_usage: { is_enabled: true, utilization: 'n/a' } }), SERVED, SERVED, SERVED],
  ['a surface at 100%', { limits: [ACCOUNT_WIDE, scoped(100, null, COWORK)] }, SERVED, COOLING, COOLING],
  ['a surface at 99%', { limits: [ACCOUNT_WIDE, scoped(99, null, COWORK)] }, SERVED, SERVED, SERVED],
  ['only a surface limit', { limits: [scoped(12, null, COWORK)] }, SERVED, COOLING, COOLING],
  ['Opus on a surface at 100%', { limits: [ACCOUNT_WIDE, scoped(100, 'Opus', COWORK)] }, SERVED, COOLING, SERVED],
  ['Opus on a surface at 99%', { limits: [ACCOUNT_WIDE, scoped(99, 'Opus', COWORK)] }, SERVED, SERVED, SERVED],
  ['Opus with a null surface at 100%', { limits: [ACCOUNT_WIDE, scoped(100, 'Opus', null)] }, EXHAUSTED, WAITING, SERVED],
  ['Opus with a null surface at 99%', { limits: [ACCOUNT_WIDE, scoped(99, 'Opus', null)] }, SERVED, SERVED, SERVED],
]
for (const [name, payload, ...outcomes] of RESPONSES) {
  for (const [index, [state, model]] of [['healthy', OPUS], ['parked', OPUS], ['parked', SONNET]].entries()) {
    test(`claude usage response with ${name}: a ${state} ${model} is ${outcomes[index]}`, async t => {
      const scenario = new Scenario(t, { a: claudeLookup(payload) })
      if (state === 'parked') scenario.park('a', model)
      await scenario.expectAfter(0, outcomes[index], model)
      assert.deepEqual(scenario.adapter.sent, outcomes[index] === SERVED ? [`a/${model}`] : [])
    })
  }
}
