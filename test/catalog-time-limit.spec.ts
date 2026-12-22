/**
 * A models endpoint that accepts the connection and never answers costs one
 * request at most two lookup time limits, and built-in models stay usable. The
 * limit runs at a fraction of its length; the waits are counted, not measured.
 */

import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { assertServed, assertTemporary, barrier, listing, PROVIDERS, withPlugin } from './plugin-world.js'
import type { MountOptions, Outcome, Reply } from './plugin-world.js'

/** Everything up to the 10 s of a lookup is shortened, but not the time between scheduled refreshes. */
const LIMIT_MS = 10_000
const SPEEDUP = 500
/** How long to wait, in real time, before a request counts as stuck. */
const STUCK_MS = 2_000

const realTimeout = globalThis.setTimeout
/** Fail instead of waiting for an answer that never comes. */
const orStuck = <T>(work: Promise<T>): Promise<T> => Promise.race([
  work, new Promise<never>((_resolve, reject) => { realTimeout(() => { reject(new assert.AssertionError({ message: 'waited without a limit' })) }, STUCK_MS) }),
])

function shortenLimits(t: TestContext): void {
  const shorten = (ms = 0) => ms >= 1_000 && ms <= LIMIT_MS ? ms / SPEEDUP : ms
  const abortAfter = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => abortAfter(shorten(ms)))
  t.mock.method(globalThis, 'setTimeout', ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => realTimeout(run, shorten(ms), ...args)) as typeof setTimeout)
}

/** Lookups that end only when the caller gives up. */
class SilentEndpoint {
  /** Lookups that began after an earlier one had been given up: each is another time limit to sit through. */
  limits = 0
  private waiting = false
  private readonly closed = barrier()
  /** Let go of what nobody gave up. */
  readonly close = this.closed.release

  constructor(private readonly gaveUp: () => void) {}

  readonly reply: Reply = async (_account, _url, signal) => {
    if (!this.waiting) { this.waiting = true; this.limits++ }
    await Promise.race([this.closed.gate, new Promise(resolve => {
      if (signal?.aborted) resolve(undefined); else signal?.addEventListener('abort', resolve, { once: true })
    })])
    this.waiting = false
    this.gaveUp()
    throw signal?.reason ?? new TypeError('fetch failed')
  }
}

const ONE_ACCOUNT: MountOptions = {}
for (const row of PROVIDERS.slice(0, 5)) for (const { name, options, live } of [
  { name: 'in a pool', options: ONE_ACCOUNT, live: (outcome: Outcome) => { assertTemporary(outcome, 'alpha') } },
  { name: 'without a pool', options: { config: { pool: { enabled: false } } }, live: (outcome: Outcome) => { assertTemporary(outcome, 'alpha') } },
  { name: 'next to an account that answers', options: { accounts: ['alpha', 'beta'] }, live: (outcome: Outcome) => { assertServed(outcome, 'by beta') } },
]) test(`${row.provider}, ${name}: a models endpoint that never answers`, async t => {
  // The clock shows the time that the shortened limits stand for.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await withPlugin(row, options, async world => {
    const { server } = world
    // A startup lookup that began late would run into the silent endpoint with its full limit.
    await server.startupLookup()
    const silent = new SilentEndpoint(() => { t.mock.timers.setTime(Date.now() + LIMIT_MS) })
    server.models = (account, ...request) => account === 'beta' ? listing(row.builtin, row.live) : silent.reply(account, ...request)
    const within = async <T>(work: () => Promise<T>): Promise<T> => {
      silent.limits = 0
      const result = await orStuck(work())
      assert.ok(silent.limits <= 2, `sat through ${silent.limits} time limits`)
      return result
    }
    try {
      await t.test('a built-in model is served', async t => {
        shortenLimits(t)
        assertServed(await within(() => world.ask(row.builtin)), row.builtin)
      })
      await t.test('another model', async t => {
        shortenLimits(t)
        live(await within(() => world.ask(row.live)))
      })
      await t.test('the picker shows the built-in list', async t => {
        shortenLimits(t)
        assert.ok((await within(() => world.picker())).includes(row.builtin))
      })
    } finally { silent.close() }
  })
})
