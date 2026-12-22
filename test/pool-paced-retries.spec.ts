/**
 * One account is out of quota until a known reset and the other fails for a
 * passing reason: the retries of a waiting session are spread so that they reach
 * the reset and still notice the other account's recovery. Whole turns run as
 * DSH's retry plugin drives them, over the installed plugin on a mocked clock.
 */

import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { Config } from '../src/index.js'
import { answer, CODEX, eventually, freshToken, HELLO, json, listing, notFound, RETRYABLE, unavailable, withPlugin } from './plugin-world.js'
import type { Failure, MountOptions, Reply, World } from './plugin-world.js'

const START = Date.UTC(2030, 0, 1)
const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const NEVER = Infinity

/** The retry plugin's rule for one step of a turn. */
const MAX_RETRIES = 10
const FIRST_BACKOFF_MS = SECOND
const LONGEST_WAIT_MS = 6 * HOUR
/** How soon after a reset its account has to serve. */
const RESET_MARGIN_MS = 15 * SECOND
/** Of ten: what a wait for a reset may use up. */
const RETRY_BUDGET = 8
/** "About a minute", for a wait that may carry some spread. */
const ABOUT_A_MINUTE = { least: 55 * SECOND, most: 75 * SECOND }

interface Session {
  messages: Message[]
  startedAt: number
  /** Elapsed time of the next attempt; none once the turn is over. */
  wakesAt?: number | undefined
  readonly waits: number[]
  readonly failures: Failure[]
  /** The account that served, when the turn ended well. */
  by?: string | undefined
  endedAt?: number
}

const elapsed = () => Date.now() - START
const messageOf = (id: string): Message => ({ ...HELLO[0], id: MessageId(id), content: [{ type: 'text', text: `asked in ${id};` }] })
const session = (id: string, startedAt = 0, history: Message[] = []): Session =>
  ({ messages: [...history, messageOf(id)], startedAt, wakesAt: startedAt, waits: [], failures: [] })

/** Send one attempt, and decide like the retry plugin what comes next. */
async function attempt(world: World, turn: Session, longestWaitMs: number): Promise<void> {
  const { text, failure } = await world.ask(CODEX.live, undefined, turn.messages)
  turn.wakesAt = undefined
  if (failure !== undefined) turn.failures.push(failure)
  const waitMs = failure?.providerRetryAfterMs ?? Math.min(FIRST_BACKOFF_MS * 2 ** turn.waits.length, longestWaitMs)
  if (failure !== undefined && RETRYABLE.has(failure.code) && waitMs <= longestWaitMs && turn.waits.length < MAX_RETRIES) {
    turn.waits.push(waitMs)
    turn.wakesAt = elapsed() + Math.ceil(waitMs)
    return
  }
  turn.endedAt = elapsed()
  const { text: asked } = turn.messages.at(-1)!.content[0] as { text: string }
  if (text !== '') turn.by = world.server.hits.findLast(({ endpoint, body }) => endpoint === 'message' && body.includes(asked))?.account
}

/** Let time pass from one attempt to the next, until every turn is over or `until` is reached. */
async function run(t: TestContext, world: World, turns: Session[], { until = NEVER, longestWaitMs = LONGEST_WAIT_MS } = {}): Promise<void> {
  for (;;) {
    const next = Math.min(...turns.flatMap(({ wakesAt }) => wakesAt ?? []))
    if (next === Infinity || next > until) break
    t.mock.timers.setTime(START + next)
    await Promise.all(turns.filter(({ wakesAt }) => wakesAt === next).map(turn => attempt(world, turn, longestWaitMs)))
  }
  if (until !== NEVER) t.mock.timers.setTime(START + until)
}

/** Why beta cannot serve until `until`. */
interface Trouble { name: string; options: (until: number) => MountOptions; message?: (until: number) => Reply }
const lists: Reply = () => listing(CODEX.live)
const down = (until: number, then: Reply): Reply => (...request) => (elapsed() >= until ? then : unavailable)(...request)
const forBeta = (beta: Reply, alpha: Reply): Reply => (account, ...request) => (account === 'beta' ? beta : alpha)(account, ...request)
const BOTH_SAVED = { alpha: [CODEX.live], beta: [CODEX.live] }
const VALID = START + 10 * 24 * HOUR
const TOKEN_DOWN: Trouble = {
  name: 'the token endpoint is down',
  options: until => ({ models: lists, token: down(until, freshToken), saved: BOTH_SAVED, expiresAt: { alpha: VALID, beta: START - SECOND } }),
}
const TROUBLES: Trouble[] = [
  TOKEN_DOWN,
  { name: 'the model list cannot be loaded', options: until => ({ models: forBeta(down(until, lists), lists) }) },
  { name: 'chat answers 503', options: () => ({ models: lists, saved: BOTH_SAVED }), message: until => down(until, answer) },
]

/** Alpha has no quota left until `returnsAt`; it names `resetAt` for that when `known`. */
function quotaOf(resetAt: number, known: boolean, returnsAt: number): { usage: Reply; message: Reply } {
  const exhausted = () => elapsed() < returnsAt
  return {
    usage: (account, url) => /\/usage(\?|$)/.test(url) ? json({ rate_limit: { primary_window: {
      used_percent: account === 'alpha' && exhausted() ? 100 : 5, limit_window_seconds: 18_000,
      ...known ? { reset_at: (START + resetAt) / SECOND } : {},
    } } }) : notFound(account, url),
    message: (...request) => exhausted() ? json({ error: {
      type: 'usage_limit_reached', message: 'limit reached', ...known ? { resets_in_seconds: Math.max(1, Math.ceil((resetAt - elapsed()) / SECOND)) } : {},
    } }, 429) : answer(...request),
  }
}

interface Setting { resetAt: number; returnsAt?: number; known?: boolean; trouble: Trouble; recoversAt?: number; config?: Config; accounts?: string[] }
async function withTrouble(t: TestContext, { resetAt, returnsAt = resetAt, known = true, trouble, recoversAt = NEVER, config, accounts = ['alpha', 'beta'] }: Setting, check: (world: World) => Promise<void>): Promise<void> {
  t.mock.timers.enable({ apis: ['Date'], now: START })
  // Any spread is taken from here, so that a run can be repeated.
  let seed = 1
  t.mock.method(Math, 'random', () => (seed = seed * 48_271 % 2_147_483_647) / 2_147_483_647)
  const quota = quotaOf(resetAt, known, returnsAt)
  await withPlugin(CODEX, {
    accounts, expiresAt: VALID, other: quota.usage, config: { rateLimit: { wait: true }, pool: { strategy: 'quota_aware' }, ...config }, ...trouble.options(recoversAt),
  }, async world => {
    world.server.message = forBeta(trouble.message?.(recoversAt) ?? answer, quota.message)
    await check(world)
    const renewals = world.server.hits.filter(({ endpoint, account }) => endpoint === 'token' && account === 'beta').map(({ at }) => at)
    for (const [index, at] of renewals.entries()) if (index > 0) assert.ok(at - renewals[index - 1] >= MINUTE, `beta's token was sent again after ${at - renewals[index - 1]} ms`)
  })
}

const describe = ({ waits, by, endedAt, failures }: Session) =>
  `by ${by} at ${endedAt} after ${waits.length} retries (${waits.map(ms => `${Math.round(ms / SECOND)}s`).join(', ')}): ${failures.at(-1)?.code} ${failures.at(-1)?.message}`

function assertServedBy(turn: Session, by: string, from: number, to: number): void {
  assert.equal(turn.by, by, describe(turn))
  assert.ok(turn.endedAt! >= from && turn.endedAt! <= to, `not within ${from}..${to}: ${describe(turn)}`)
}
/** A wait never gets shorter, except for the last one before the reset. */
function assertPaced(turn: Session, resetAt: number, alone = true): void {
  assert.ok(turn.waits.length <= RETRY_BUDGET, describe(turn))
  const before = turn.by === 'alpha' ? turn.waits.slice(0, -1) : turn.waits
  assert.deepEqual(before, before.toSorted((left, right) => left - right), describe(turn))
  // Next to other sessions, beta may be blocked already, for less than a minute more.
  if (alone && resetAt - turn.startedAt >= 2 * HOUR - 10 * MINUTE) assert.ok(turn.waits[0] >= ABOUT_A_MINUTE.least, describe(turn))
}

const RESETS = [30 * MINUTE, 2 * HOUR, LONGEST_WAIT_MS - MINUTE]
const inMinutes = (ms: number) => `${ms / MINUTE} min`

for (const trouble of TROUBLES) for (const resetAt of RESETS) {
  test(`${trouble.name} for good: the other account serves at its reset in ${inMinutes(resetAt)}`, async t => {
    await withTrouble(t, { trouble, resetAt }, async world => {
      const turn = session('turn')
      await run(t, world, [turn])
      assertServedBy(turn, 'alpha', resetAt, resetAt + RESET_MARGIN_MS)
      assertPaced(turn, resetAt)
    })
  })
}

for (const trouble of TROUBLES) for (const [resetAt, recoversAt] of [
  [30 * MINUTE, 5 * MINUTE], [30 * MINUTE, 25 * MINUTE],
  ...[1, 5, 20, 50].map(minutes => [2 * HOUR, minutes * MINUTE]),
  [LONGEST_WAIT_MS - MINUTE, 90 * MINUTE],
]) {
  const noticedBy = 3.5 * recoversAt + MINUTE + RESET_MARGIN_MS
  test(`${trouble.name} for ${inMinutes(recoversAt)}: noticed long before a reset in ${inMinutes(resetAt)}, or the reset comes first`, async t => {
    await withTrouble(t, { trouble, resetAt, recoversAt }, async world => {
      const turn = session('turn')
      await run(t, world, [turn])
      if (noticedBy < resetAt || turn.by === 'beta') assertServedBy(turn, 'beta', recoversAt, Math.min(noticedBy, resetAt + RESET_MARGIN_MS))
      else assertServedBy(turn, 'alpha', resetAt, resetAt + RESET_MARGIN_MS)
      assertPaced(turn, resetAt)
    })
  })
}

const RESET = 2 * HOUR
for (const trouble of TROUBLES) for (const recoversAt of [20 * MINUTE, NEVER]) for (const [name, starts] of [
  ['at once', [0, 0, 0, 0, 0]],
  ['one after the other', [0, 20 * SECOND, 50 * SECOND, 3 * MINUTE, 10 * MINUTE]],
] as const) test(`${trouble.name} for ${recoversAt === NEVER ? 'good' : inMinutes(recoversAt)}: five sessions that start ${name} all survive`, async t => {
  await withTrouble(t, { trouble, resetAt: RESET, recoversAt }, async world => {
    const turns = starts.map((startedAt, index) => session(`turn-${index}`, startedAt))
    await run(t, world, turns)
    for (const turn of turns) {
      // An attempt that falls within the minute after another session's sees that one's failure, so beta may be noticed late.
      assertServedBy(turn, recoversAt === NEVER || turn.endedAt! >= RESET ? 'alpha' : 'beta', Math.min(recoversAt, RESET), RESET + RESET_MARGIN_MS)
      assertPaced(turn, RESET, false)
    }
  })
})

for (const { name, resetAt, known } of [
  { name: 'beyond the longest wait', resetAt: LONGEST_WAIT_MS + MINUTE, known: true },
  { name: 'unknown', resetAt: RESET, known: false },
]) for (const recoversAt of [5 * MINUTE, NEVER]) {
  test(`a reset that is ${name} leaves about one try a minute until the token endpoint is back (${inMinutes(recoversAt)})`, async t => {
    await withTrouble(t, { trouble: TOKEN_DOWN, resetAt, known, recoversAt }, async world => {
      const turn = session('turn')
      await run(t, world, [turn])
      for (const waitMs of turn.waits) assert.ok(waitMs <= ABOUT_A_MINUTE.most, describe(turn))
      if (recoversAt !== NEVER) return assertServedBy(turn, 'beta', recoversAt, recoversAt + ABOUT_A_MINUTE.most)
      assert.equal(turn.by, undefined)
      assert.equal(turn.waits.length, MAX_RETRIES)
    })
  })
}

for (const trouble of TROUBLES) test(`${trouble.name}: no wait above a minute when waiting is turned off`, async t => {
  await withTrouble(t, { trouble, resetAt: RESET, config: { rateLimit: { wait: false } } }, async world => {
    const turn = session('turn')
    await run(t, world, [turn], { longestWaitMs: MINUTE })
    assert.ok(turn.failures.length > 0)
    for (const { providerRetryAfterMs = 0, message } of turn.failures) assert.ok(providerRetryAfterMs <= MINUTE, `${providerRetryAfterMs} ms: ${message}`)
  })
})

for (const trouble of TROUBLES) test(`${trouble.name}: a new user message starts with short waits again`, async t => {
  await withTrouble(t, { trouble, resetAt: LONGEST_WAIT_MS - MINUTE }, async world => {
    const first = session('first')
    await run(t, world, [first], { until: HOUR })
    assert.ok(first.waits.at(-1)! > ABOUT_A_MINUTE.most, describe(first))
    const second = session('second', HOUR, first.messages)
    await run(t, world, [second], { until: HOUR })
    assert.ok(second.waits[0] >= ABOUT_A_MINUTE.least && second.waits[0] <= ABOUT_A_MINUTE.most, describe(second))
  })
})

// DSH sends the changed runtime context, system prompt or tool list as a further message.
for (const [kind, role] of [['runtime-context', 'user'], ['system-prompt', 'system'], ['tool-registry', 'developer']]) {
  test(`a ${kind} message that DSH adds before every retry does not start the waits anew`, async t => {
    await withTrouble(t, { trouble: TOKEN_DOWN, resetAt: RESET }, async world => {
      const turn = session('turn')
      while (turn.wakesAt !== undefined) {
        t.mock.timers.setTime(START + turn.wakesAt)
        await attempt(world, turn, LONGEST_WAIT_MS)
        turn.messages = [...turn.messages, { ...messageOf(`${kind}-${turn.waits.length}`), role, source: { kind } } as unknown as Message]
      }
      assertServedBy({ ...turn, by: world.server.hits.findLast(({ endpoint }) => endpoint === 'message')?.account }, 'alpha', RESET, RESET + RESET_MARGIN_MS)
      const spread = turn.waits.slice(0, -1)
      assert.ok(spread.length > 3 && spread.every((wait, index) => index === 0 || wait > spread[index - 1]), describe(turn))
    })
  })
}

/** Tokens that outlast every wait, so that only a refused list renews one. */
const lastingToken: Reply = account => json({ access_token: `at-${account}-new`, refresh_token: `rt-${account}-new`, expires_in: 10 * 24 * HOUR / SECOND })
const refusedLogin: Reply = () => json({ error: { message: 'token revoked' } }, 401)
/** Answers of the models endpoint about beta, and for how long each one stands. */
const REFUSALS: { name: string; reply: Reply; standsMs: number; cause: RegExp }[] = [
  { name: 'a 403', reply: () => json({ error: { message: 'no access' } }, 403), standsMs: 5 * MINUTE, cause: /403/ },
  { name: 'a 404', reply: notFound, standsMs: 5 * MINUTE, cause: /404/ },
  { name: 'an empty list', reply: () => listing(), standsMs: 5 * MINUTE, cause: /empty/ },
  { name: 'a 401', reply: refusedLogin, standsMs: 0, cause: /401/ },
]
for (const { name, reply, standsMs, cause } of REFUSALS) {
  const refusing = (forMs: number): Trouble => ({ name, options: () => ({ token: lastingToken, models: forBeta((...request) => (elapsed() < forMs ? reply : lists)(...request), lists) }) })
  for (const resetAt of [30 * MINUTE, RESET]) test(`${name} from the other account's list for good: named, and alpha serves at its reset in ${inMinutes(resetAt)}`, async t => {
    await withTrouble(t, { trouble: refusing(NEVER), resetAt }, async world => {
      const turn = session('turn')
      await run(t, world, [turn])
      assertServedBy(turn, 'alpha', resetAt, resetAt + RESET_MARGIN_MS)
      assertPaced(turn, resetAt)
      // Most of the retries are left for a late reset, and none is spent while the list would not be asked for.
      assert.ok(turn.waits.length <= 3 && turn.waits[0] >= standsMs, describe(turn))
      for (const { code, message } of turn.failures) {
        assert.equal(code, 'RATE_LIMIT', message)
        assert.match(message, /codex\/beta/)
        assert.match(message, cause)
      }
      // The first wait ends before the reset, and the user should know about both.
      const [{ message }] = turn.failures
      assert.match(message, new RegExp(`Next attempt in \\d+m.*Expected recovery in ${resetAt === RESET ? '2h00m' : '30m00s'}`))
      assert.match(message, /下次尝试在 .*；预计 .* 后恢复/)
    })
  })
  for (const lateMs of [15 * MINUTE, 2 * HOUR]) test(`${name} from the other account's list for good: the session outlasts a reset that is ${inMinutes(lateMs)} late`, async t => {
    await withTrouble(t, { trouble: refusing(NEVER), resetAt: RESET, returnsAt: RESET + lateMs }, async world => {
      const turn = session('turn')
      await run(t, world, [turn])
      assertServedBy(turn, 'alpha', RESET + lateMs, RESET + lateMs + 3 * HOUR)
    })
  })
  test(`${name} from the other account's list that is over after 10 s: beta serves long before the reset`, async t => {
    await withTrouble(t, { trouble: refusing(10 * SECOND), resetAt: RESET }, async world => {
      const turn = session('turn')
      await run(t, world, [turn])
      assertServedBy(turn, 'beta', 10 * SECOND, 3.5 * standsMs + MINUTE + RESET_MARGIN_MS)
    })
  })
  for (const { when, ...setting } of [
    { when: 'no reset is known', resetAt: RESET, known: false },
    { when: 'waiting is turned off', resetAt: RESET, config: { rateLimit: { wait: false } }, longestWaitMs: MINUTE },
    { when: 'the reset is beyond the longest wait', resetAt: LONGEST_WAIT_MS + MINUTE },
  ]) test(`${name} from the other account's list is no reason to retry when ${when}`, async t => {
    await withTrouble(t, { ...setting, trouble: refusing(NEVER) }, async world => {
      const turn = session('turn')
      await run(t, world, [turn], 'longestWaitMs' in setting ? { longestWaitMs: MINUTE } : {})
      assert.deepEqual([turn.by, turn.waits], [undefined, []], describe(turn))
      assert.match(turn.failures[0].message, /codex\/beta/)
      // A known reset is still what the error is about.
      assert.equal(turn.failures[0].code, 'known' in setting ? 'QUOTA' : 'RATE_LIMIT')
    })
  })
}

test('an account whose known list lacks the model is not waited for, although its login was refused', async t => {
  const trouble: Trouble = { name: 'refused', options: () => ({
    models: lists, token: refusedLogin, saved: { alpha: [CODEX.live], beta: ['gpt-other'] }, savedAgeMs: 2 * HOUR, expiresAt: { alpha: VALID, beta: START - SECOND },
  }) }
  await withTrouble(t, { trouble, resetAt: RESET }, async world => {
    await eventually(() => world.server.asked('token', 'beta') > 0, 'the startup job did not renew the login')
    await world.server.idle(12)
    const turn = session('turn')
    await run(t, world, [turn])
    assertServedBy(turn, 'alpha', RESET, RESET + RESET_MARGIN_MS)
    assert.equal(turn.waits.length, 1, describe(turn))
    assert.doesNotMatch(turn.failures[0].message, /beta/)
  })
})

test('the known reset is named for an account that cools down without usage numbers, too', async t => {
  const trouble: Trouble = { name: 'no access', options: () => ({ other: notFound, models: forBeta(() => json({}, 403), lists) }) }
  await withTrouble(t, { trouble, resetAt: RESET }, async world => {
    await world.ask(CODEX.live)
    const { failure } = await world.ask(CODEX.live, undefined, [messageOf('next')])
    assert.match(failure!.message, /next attempt in 5m00s\. Expected recovery in 2h00m/)
  })
})

test('an account that fails for a passing reason counts before one that was refused', async t => {
  const trouble: Trouble = { name: 'both', options: () => ({ token: lastingToken, models: (account, ...request) => (account === 'alpha' ? lists : account === 'beta' ? refusedLogin : unavailable)(account, ...request) }) }
  await withTrouble(t, { trouble, resetAt: RESET, known: false, accounts: ['alpha', 'beta', 'gamma'] }, async world => {
    const { failure } = await world.ask(CODEX.live)
    assert.equal(failure?.code, 'TRANSPORT', failure?.message)
    assert.match(failure.message, /codex\/gamma/)
  })
})
