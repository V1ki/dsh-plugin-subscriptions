/**
 * Waits of an exhausted pool, seen from the host: re-checks of a reset that
 * usage does not show, the random extra on short waits, and Google accounts that
 * are all at their monthly allowance. Clock, accounts and usage are scripted.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { HOUR, limited, MINUTE, rejection, Scenario, SECOND, START, usageOf, used } from './pool-scenario.js'
import type { Code, Session } from './pool-scenario.js'
import type { ProviderUsage } from '../src/providers/common.js'
import { GOOGLE_ALLOWANCE_LIMIT_CODE } from '../src/providers/google-ai-ultra-errors.js'

// Restated from the requirements, so a changed constant fails here.
const [GRACE, SPREAD, LONGEST_WAIT, RETRY_LIMIT] = [2 * SECOND, 10 * SECOND, 6 * HOUR, 10]
const ALMOST_ONE = 0.999999

const usedUp = (reset: number): ProviderUsage => usageOf({ ...used(100), resetsAt: START + reset })
const waitOf = ({ error }: Session): number => error?.failure.providerRetryAfterMs ?? Number.NaN
const accountsSent = (scenario: Scenario): string => scenario.adapter.sent.map(sent => sent.split('/')[0]).join('')

/** One step of a session under the host's retry rule, until it ends or was told to wait `rounds` times. */
async function runHost(scenario: Scenario, rounds = RETRY_LIMIT + 1, othersEvery = Infinity) {
  const waits: number[] = []
  for (;;) {
    const last = await scenario.request()
    const waitMs = Math.ceil(waitOf(last))
    if (last.error?.code !== 'RATE_LIMIT' || !(waitMs <= LONGEST_WAIT) || waits.push(waitMs) === rounds) return { last, waits }
    const wakesAt = scenario.elapsed + waitMs
    while (scenario.elapsed < wakesAt) {
      await scenario.advance(Math.min(othersEvery, wakesAt - scenario.elapsed))
      if (scenario.elapsed < wakesAt) await scenario.request()
    }
  }
}

// L1: usage still shows a window as used up after its reset.
/** The first re-check comes after about a minute, however late the first look was; the later ones take longer. */
function assertGrowing(waits: number[]): void {
  assert.ok(waits[0] >= MINUTE && waits[0] <= 75 * SECOND, `first wait of ${waits.join(', ')} ms`)
  assert.ok(waits.every((waitMs, index) => index === 0 || waitMs >= waits[index - 1] - SECOND), waits.join(', '))
  assert.ok(waits.at(-1)! > 2 * waits[0], waits.join(', '))
}

/** At most a second apart, on both sides of a full second. */
const JITTER = [0, -1, 1, 500, -500, 37]
for (const overdue of [MINUTE, 30 * MINUTE, 7 * HOUR]) {
  for (const [name, provider, known, jitter, random, othersEvery] of [
    ['first read then', 'codex', false, [0], 0, Infinity],
    ['known before', 'claude', true, [0], 0, Infinity],
    ['reported with jitter', 'codex', false, JITTER, 0, Infinity],
    ['with the largest random extra', 'claude', false, [0], ALMOST_ONE, Infinity],
    ['other sessions also asking', 'codex', false, JITTER, 0, 50 * SECOND],
  ] as const) {
    test(`reset ${overdue / MINUTE} min overdue, ${name}: re-checks start at a minute and last until the other account's reset`, async t => {
      const firstLook = known ? overdue + 10 * MINUTE : 0
      const resetB = firstLook + 4 * HOUR
      let looks = 0
      const scenario: Scenario = new Scenario(t, {
        a: () => Promise.resolve(usedUp(firstLook - overdue + jitter[looks++ % jitter.length])),
        b: () => Promise.resolve(scenario.elapsed < resetB ? usedUp(resetB) : usageOf(used(40))),
      }, { provider, random: () => random })
      if (known) await scenario.request()
      await scenario.advance(firstLook)
      const { last, waits } = await runHost(scenario, undefined, othersEvery)
      assert.equal(last.outcome, 'served by b', `after waits of ${waits.join(', ')} ms`)
      assert.ok(scenario.elapsed >= resetB && scenario.elapsed <= resetB + GRACE + SPREAD, `served at ${scenario.elapsed} ms`)
      assert.match(accountsSent(scenario), /^b+$/)
      const times = scenario.lookups.filter(lookup => lookup.startsWith('a')).map(lookup => Number(lookup.split('@')[1]))
      assert.ok(times.every((at, index) => index === 0 || at - times[index - 1] >= MINUTE), times.join(', '))
      // The last wait ends at B's reset; the waits of a session among others also depend on their lookups.
      assertGrowing(othersEvery === Infinity ? waits.slice(0, -1) : [waits[0], Math.max(...waits)])
    })
  }
}

for (const known of [true, false]) {
  test(`a later window, ${known ? 'known before its reset' : 'first read when overdue'}: its re-checks start at a minute again`, async t => {
    const scenario = new Scenario(t, { a: usedUp(-30 * MINUTE) }, { provider: 'codex' })
    const { waits } = await runHost(scenario, 5)
    const reset = scenario.elapsed + 3 * HOUR
    await scenario.advance(HOUR)
    scenario.quota.a = usedUp(reset)
    if (known) assert.equal(waitOf(await scenario.request()), 2 * HOUR + GRACE)
    await scenario.advance(2 * HOUR + 40 * MINUTE)
    assertGrowing((await runHost(scenario, 5)).waits)
    assertGrowing(waits)
    assert.deepEqual(scenario.adapter.sent, [])
  })
}

for (const [name, part, sent] of [['during', 0.5, ''], ['at the end of', 1, 'a']] as const) {
  test(`a lookup that fails ${name} a wait does not restart the growth`, async t => {
    const scenario = new Scenario(t, { a: usedUp(-30 * MINUTE) }, { provider: 'codex' })
    const { waits } = await runHost(scenario, 5)
    const looks = scenario.lookups.length
    scenario.quota.a = new Error('network down')
    // Without usage, an account whose re-check is due is tried.
    scenario.adapter.replies.push(limited())
    await scenario.advance(waits.at(-1)! * part)
    await scenario.request()
    assert.equal(scenario.lookups.length, looks + 1)
    scenario.quota.a = usedUp(-30 * MINUTE)
    // A failed lookup and a 429 without a wait both stand for 5 minutes.
    await scenario.advance(Math.max(waits.at(-1)! * (1 - part), 5 * MINUTE + SECOND))
    assertGrowing([...waits, waitOf(await scenario.request())])
    assert.equal(scenario.lookups.length, looks + 2)
    assert.equal(accountsSent(scenario), sent)
  })
}

// L2: the random extra is in proportion to the wait.
/** Waits over 2 minutes get up to 10 s more, short ones at most a tenth; a millisecond may be lost to rounding. */
function assertExtra(session: Session, waitMs: number, random: number): void {
  const extra = waitOf(session) - waitMs
  const exact = random === 0 || waitMs > 2 * MINUTE
  assert.equal(session.error?.code, 'RATE_LIMIT', session.outcome)
  assert.ok(extra >= 0 && (exact ? Math.abs(extra - random * SPREAD) <= 1 : extra > 0 && extra <= waitMs / 10 + 1),
    `${waitMs} ms extended by ${extra} ms at random ${random}`)
}

for (const waitMs of [3 * SECOND, 32 * SECOND, 2 * MINUTE + SECOND, 30 * MINUTE]) {
  for (const [name, provider, accounts, cooldowns, usage] of [
    ['429, one codex account', 'codex', ['a'], true],
    ['429, two claude accounts', 'claude', ['a', 'b'], true],
    ['429, two codex accounts without cooldowns', 'codex', ['a', 'b'], false],
    ['reset known from usage', 'codex', ['a'], true, usedUp(waitMs - GRACE)],
  ] as const) {
    test(`${name}, ${waitMs} ms: the extra is ${waitMs > 2 * MINUTE ? 'up to 10 s' : 'at most a tenth'}`, async t => {
      let random = 0
      const scenario = new Scenario(t, Object.fromEntries(accounts.map(account => [account, usage])), { provider, cooldowns, random: () => random })
      for (random of [0, 0.5, ALMOST_ONE]) {
        // With cooldowns, only the first request reaches the provider.
        if (usage === undefined && (random === 0 || !cooldowns)) scenario.adapter.replies.push(...accounts.map(() => limited(waitMs)))
        assertExtra(await scenario.request(), waitMs, random)
      }
      assert.equal(accountsSent(scenario), usage ? '' : accounts.join('').repeat(cooldowns ? 1 : 3))
    })
  }
}

// L3: every Google account is at its monthly allowance.
const FAR = 240 * HOUR
for (const cooldowns of [true, false]) {
  // The earliest known reset, then what each account names.
  for (const [earliest, ...resets] of [
    ...[40 * MINUTE, LONGEST_WAIT - MINUTE, LONGEST_WAIT + MINUTE].flatMap(first =>
      [[first, first], [first, first, FAR], [first, FAR, first], [first, first, undefined], [first, undefined, first]]),
    [undefined, undefined], [undefined, undefined, undefined],
  ]) {
    const waits = earliest !== undefined && earliest <= LONGEST_WAIT
    const names = resets.map(reset => reset === undefined ? 'unknown' : `${reset / MINUTE} min`).join(' and ')
    test(`Google allowance resets in ${names}, cooldowns ${cooldowns ? 'on' : 'off'}: the session ${waits ? 'waits and is served' : 'stops'}`, async t => {
      const accounts = resets.length === 1 ? 'a' : 'ab'
      const scenario = new Scenario(t, Object.fromEntries([...accounts].map(name => [name, undefined])), { provider: 'google-ai-ultra', cooldowns, random: () => 0.5 })
      scenario.adapter.replies.push(...resets.map(reset => rejection(GOOGLE_ALLOWANCE_LIMIT_CODE as Code, reset)))
      const stopped = [await scenario.request()]
      // Another session finds the accounts cooling down, unless one has no known end.
      if (cooldowns && !resets.includes(undefined)) stopped.push(await scenario.request())
      assert.equal(accountsSent(scenario), accounts)
      for (const session of stopped) {
        if (waits) assertExtra(session, earliest, 0.5)
        else assert.equal(session.error?.code, GOOGLE_ALLOWANCE_LIMIT_CODE, session.outcome)
        if (accounts === 'ab') assert.match(session.error!.message, /monthly Google AI Ultra allowance/)
      }
      if (waits) await scenario.expectAfter(waitOf(stopped[0]), `served by ${cooldowns && resets[0] === FAR ? 'b' : 'a'}`)
    })
  }
}
