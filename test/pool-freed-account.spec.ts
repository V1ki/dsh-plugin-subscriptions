/**
 * Accounts that become free while a request is under way, how many requests one
 * usage check may cause, and cancelling while waiting for it. Requests go through
 * `PoolAdapter.stream` on a mocked clock with scripted accounts, replies and lookups.
 */

import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { HOUR, limited, LONG, MINUTE, OPUS, rejection, Scenario, SECOND, settle, usageOf, used } from './pool-scenario.js'
import type { Reply, Session } from './pool-scenario.js'
import type { LlmError } from '@deepseek-ai/dsh-llm'

/** Restated from the requirements: the time between two Claude lookups of one account. */
const SPACING = 15 * SECOND
const QUOTA_LEFT = usageOf(used(40))
const USED_UP = usageOf(used(100))
const ERROR = /^(rejected|cooling|exhausted) /
const SERVED = /^served /
const REASON = new Error('cancelled by the user')
const LONG_WAITS = { '4 h': limited(LONG), '72 h': limited(72 * HOUR) }
const NEVER_TWICE = { '60 s': limited(MINUTE), TRANSPORT: rejection('TRANSPORT') }
const FAILURES: Record<string, LlmError> = { ...LONG_WAITS, ...NEVER_TWICE, SERVER: rejection('SERVER'), AUTH: rejection('AUTH') }

/** An answer that arrives `ms` later on the mocked clock. */
const later = <T>(ms: number, value: T): Promise<T> => new Promise(resolve => { setTimeout(() => { resolve(value) }, ms) })

/** Step the clock until every session ended or `limitMs` passed; without sessions, all of it passes. */
async function finish(scenario: Scenario, limitMs: number, sessions: Session[] = [{}]): Promise<void> {
  const end = scenario.elapsed + limitMs
  while (scenario.elapsed < end && sessions.some(session => session.outcome === undefined)) await scenario.advance(100)
}

/** Let the provider answer by account; returns every request as `account@elapsed`. */
function answerWith(scenario: Scenario, reply: (account: string) => Reply | Promise<Reply | undefined> | undefined): string[] {
  const sent: string[] = []
  scenario.adapter.replies.shift = () => {
    const account = scenario.adapter.sent.at(-1)!.split('/')[0]
    sent.push(`${account}@${scenario.elapsed}`)
    return reply(account) as Reply
  }
  return sent
}
const of = (account: string, records: string[]): string[] => records.filter(record => record.startsWith(`${account}@`))

// R1: an account freed during a request is tried in the same request.

// A cannot serve at first: parked until a check that takes `freeMs`, or in a SERVER cooldown of that length.
// Codex finishes its checks before the first request, so there only a cooldown can end meanwhile.
for (const [provider, strategy, state, quota, freeMs, failMs, failures] of [
  ['claude', 'priority', 'a check finds quota on A', QUOTA_LEFT, 700, 2000, { ...FAILURES, output: { cutOff: limited(LONG) } }],
  ['claude', 'quota_aware', 'a check finds A used up', USED_UP, 700, 2000, FAILURES],
  ['claude', 'quota_normalized', 'a check still running finds quota on A', QUOTA_LEFT, 3000, 1000, LONG_WAITS],
  ['claude', 'priority', 'a check still running finds A used up', USED_UP, 3000, 1000, LONG_WAITS],
  ['claude', 'quota_aware', 'the SERVER cooldown of A ends', undefined, 1000, 2000, FAILURES],
  ['codex', 'priority', 'the SERVER cooldown of A ends', undefined, 1000, 2000, { ...FAILURES, output: { cutOff: limited(LONG) } }],
] as const) {
  for (const [nameB, b] of Object.entries<Reply>(failures)) {
    const askedA = quota !== USED_UP && nameB !== 'output'
    for (const [nameA, a] of Object.entries<LlmError | undefined>({ served: undefined, ...askedA ? FAILURES : {} })) {
      test(`${provider} (${strategy}): B fails (${nameB}), ${state}: A ${askedA ? `is asked (${nameA})` : 'is not asked'}`, async t => {
        const scenario = new Scenario(t, { a: quota === undefined ? QUOTA_LEFT : () => later(freeMs, quota), b: QUOTA_LEFT }, { provider, strategy })
        if (quota === undefined) scenario.park('a', OPUS, freeMs, 'SERVER')
        else scenario.park('a')
        const sent = answerWith(scenario, account => later(failMs, account === 'b' ? b as LlmError : a))
        const session = await scenario.request()
        assert.deepEqual(sent, ['b@0'], 'B is asked at once')
        // Then a later check of B cannot serve the request either.
        if (quota === USED_UP) scenario.quota.b = USED_UP
        await finish(scenario, MINUTE, [session])
        assert.match(session.outcome ?? 'still waiting', nameB === 'output' ? /^cut off .* after b$/ : askedA && a === undefined ? /^served by a$/ : ERROR)
        assert.deepEqual(sent.slice(0, 2), askedA ? ['b@0', `a@${Math.max(freeMs, failMs)}`] : ['b@0'])
        for (const [account, name] of [['a', nameA], ['b', nameB]]) {
          assert.ok(of(account, sent).length <= (name in NEVER_TWICE ? 1 : 2), sent.join(' '))
        }
      })
    }
  }
}

test('claude: the check of another session frees A before B rejects: served by A', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
  await scenario.usage.snapshotFor('claude', 'a', true)
  await scenario.advance(SECOND)
  // A was looked up just now, so the first session cannot check it itself.
  scenario.park('a')
  scenario.adapter.replies.push(later(SPACING + 5 * SECOND, limited(LONG)))
  const session = await scenario.request()
  await scenario.advance(SPACING)
  const other = await scenario.request()
  await finish(scenario, MINUTE, [session, other])
  assert.match(other.outcome ?? 'still waiting', SERVED)
  assert.equal(session.outcome, 'served by a')
  assert.equal(scenario.adapter.sent.length, 3)
  assert.deepEqual(of('a', scenario.lookups), ['a@0', `a@${SECOND + SPACING}`])
})

// R2: the check after every account rejected frees one account 500 ms after the other.

for (const [early, late] of ['ab', 'ba']) {
  for (const againMs of [200, 1000]) {
    for (const served of [true, false]) {
      test(`claude all rejected: ${early} is freed and rejects again after ${againMs} ms, ${late} is freed after 500 ms and ${served ? 'serves' : 'rejects'}`, async t => {
        const scenario = new Scenario(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
        const sent = answerWith(scenario, account => scenario.elapsed < SPACING ? limited(LONG)
          : account === early ? later(againMs, limited(LONG)) : served ? undefined : limited(LONG))
        const session = await scenario.request()
        scenario.quota[late] = () => later(500, QUOTA_LEFT)
        await finish(scenario, MINUTE, [session])
        assert.deepEqual(sent, ['a@0', 'b@0', `${early}@${SPACING}`, `${late}@${SPACING + Math.max(againMs, 500)}`])
        assert.match(session.outcome ?? 'still waiting', served ? SERVED : ERROR)
      })
    }
  }
}

test('claude: an account whose second rejection takes longer than its hold of five minutes is not tried a third time', async t => {
  const scenario = new Scenario(t, { a: QUOTA_LEFT })
  const sent = answerWith(scenario, () => scenario.elapsed < SPACING ? limited(LONG) : later(6 * MINUTE, limited(LONG)))
  const session = await scenario.request()
  await finish(scenario, 20 * MINUTE, [session])
  assert.match(session.outcome ?? 'still waiting', ERROR)
  assert.deepEqual(sent, ['a@0', `a@${SPACING}`])
})

// R3: one check must not send every waiting session to accounts that still reject.

/** Start `count` sessions `gapMs` apart; every answer takes a second, and from the check on it is `back` or a rejection. */
async function crowd(t: TestContext, count: number, gapMs: number, back: boolean, signals: (AbortSignal | undefined)[] = []) {
  const scenario = new Scenario(t, { a: QUOTA_LEFT, b: QUOTA_LEFT })
  const sent = answerWith(scenario, () => later(SECOND, back && scenario.elapsed >= SPACING ? undefined : limited(LONG)))
  const sessions: Session[] = []
  for (; sessions.length < count; await scenario.advance(gapMs)) {
    const signal = signals[sessions.length]
    sessions.push(await (signal === undefined ? scenario.request() : cancellable(scenario, signal)))
  }
  return { scenario, sessions, resent: () => sent.filter(request => Number(request.split('@')[1]) >= SPACING) }
}

for (const [count, gapMs] of [[1, 0], [2, 0], [40, 0], [40, 20]]) {
  for (const back of [true, false]) {
    test(`claude: ${count} session(s) ${gapMs} ms apart, all rejected, then usage ${back ? 'rightly' : 'wrongly'} shows quota`, async t => {
      const { scenario, sessions, resent } = await crowd(t, count, gapMs, back)
      await finish(scenario, (back ? SPACING + 5 * SECOND : 25 * SECOND) - scenario.elapsed, sessions)
      for (const { outcome } of sessions) assert.match(outcome ?? 'still waiting', back ? SERVED : ERROR)
      for (const account of ['a', 'b']) {
        if (!back) assert.ok(of(account, resent()).length <= 2, `${account} got ${of(account, resent()).length} more requests`)
        assert.ok(of(account, scenario.lookups).length <= 2, 'the check is shared')
      }
      assert.equal(resent()[0].split('@')[0], 'a', 'the check allows a retry')
      if (count === 1) assert.deepEqual(resent()[0], `a@${SPACING}`, 'a lone session is not delayed')
    })
  }
}

// R4: a cancelled request ends at once with the abort reason and sends nothing more.

/** Like `Scenario.request`, with an abort signal. */
async function cancellable(scenario: Scenario, signal: AbortSignal): Promise<Session> {
  const session: Session = {}
  void (async () => {
    for await (const chunk of scenario.pool.stream({ provider: 'claude', model: OPUS, messages: [], signal })) assert.ok(chunk)
  })().then(() => { session.outcome = 'served' }, (error: unknown) => { session.outcome = error === REASON ? 'cancelled' : String(error) })
  await settle()
  return session
}

for (const [state, cancelAt] of [['waits for', 5 * SECOND], ['runs', SPACING + SECOND]] as const) {
  test(`claude all rejected: a request is cancelled while it ${state} the check, another one is served`, async t => {
    const controller = new AbortController()
    const { scenario, sessions: [cancelled, other] } = await crowd(t, 2, 0, true, [controller.signal])
    scenario.quota.a = scenario.quota.b = () => later(2 * SECOND, QUOTA_LEFT)
    await finish(scenario, cancelAt)
    assert.equal(cancelled.outcome, undefined)
    controller.abort(REASON)
    await settle()
    assert.equal(cancelled.outcome, 'cancelled')
    await finish(scenario, MINUTE)
    assert.equal(other.outcome, 'served by a')
    assert.equal(scenario.adapter.sent.length, 5, 'both by both accounts, then only the other session')
  })
}

test('claude: 20 of 40 sessions are cancelled just after the check: those held back end at once, the others are served', async t => {
  const controller = new AbortController()
  const signals = Array.from({ length: 40 }, (_, index) => index % 2 === 0 ? controller.signal : undefined)
  const { scenario, sessions, resent } = await crowd(t, signals.length, 0, true, signals)
  await finish(scenario, SPACING + SECOND / 2)
  controller.abort(REASON)
  await settle()
  // At most 2 requests per account are under way, and the scripted provider ignores the signal.
  const ended = sessions.filter(({ outcome }) => outcome === 'cancelled').length
  assert.ok(ended >= 16, `${ended} of 20 ended at once`)
  await finish(scenario, 5 * SECOND, sessions)
  for (const [index, { outcome }] of sessions.entries()) if (signals[index] === undefined) assert.match(outcome ?? 'still waiting', SERVED)
  assert.ok(resent().length <= 24, `${resent().length} more requests`)
})
