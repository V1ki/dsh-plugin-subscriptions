import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { ResetRedemption, type ResetConsumeOutcome } from '../src/providers/reset-redemption.js'
import { consumeCodexResetCredit, fetchCodexResetCredits } from '../src/providers/codex.js'
import type { ProviderUsage } from '../src/providers/common.js'
import { registerAuthRpc, type AuthController } from '../src/auth/rpc.js'
import { WINDOW_LENGTH_MS } from '../src/usage/window-length.js'
import { createFakeConnection } from './fake-connection.js'

const DAY = 24 * 60 * 60_000

function usage(percent = 90, plan = 'plus'): ProviderUsage {
  return {
    supported: true,
    plan,
    windows: [{ kind: 'weekly', usedPercent: percent, resetsAt: Date.now() + 60_000 }],
    resetCredits: [{ id: 'later', expiresAt: Date.now() + 60_000 }, { id: 'first', expiresAt: Date.now() + 30_000 }],
  }
}
const signal = new AbortController().signal

test('manual reset blocks low/missing usage and selects earliest expiry', async () => {
  let snapshot = usage(79)
  const calls: string[] = []
  const service = new ResetRedemption(async () => snapshot, async (_, id) => { calls.push(id); return 'reset' }, () => {})
  await assert.rejects(service.prepare('a', signal), /80%/)
  snapshot = usage()
  const confirmation = await service.prepare('a', signal)
  assert.equal(confirmation.planGroup, 'plusBusiness')
  assert.equal(await service.redeem('a', confirmation.ticket, signal), 'reset')
  assert.deepEqual(calls, ['first'])
  await assert.rejects(service.redeem('a', confirmation.ticket, signal), /expired/)
  snapshot = { supported: true, plan: 'plus' }
  await assert.rejects(service.prepare('a', signal), /80%/)
})

test('exhausted 5-hour window redeems a credit expiring within 3 days', async () => {
  let creditExpiry = Date.now() + 4 * DAY
  const snapshot = (): ProviderUsage => ({
    supported: true,
    plan: 'plus',
    windows: [
      { kind: 'session', usedPercent: 100, resetsAt: Date.now() + 60 * 60_000 },
      { kind: 'weekly', usedPercent: 40, resetsAt: Date.now() + 5 * DAY },
    ],
    resetCredits: [{ id: 'soon', expiresAt: creditExpiry }],
  })
  const calls: string[] = []
  const service = new ResetRedemption(async () => snapshot(), async (_, id) => { calls.push(id); return 'reset' }, () => {})
  await assert.rejects(service.prepare('a', signal), /5-hour/)
  creditExpiry = Date.now() + 90 * 60_000
  const confirmation = await service.prepare('a', signal)
  assert.equal(confirmation.planGroup, 'plusBusiness')
  assert.equal(confirmation.basis, 'sessionExhausted')
  assert.equal(confirmation.sessionUsedPercent, 100)
  assert.equal(confirmation.weeklyUsedPercent, 40)
  assert.equal(await service.redeem('a', confirmation.ticket, signal), 'reset')
  assert.deepEqual(calls, ['soon'])
})

test('ID-less or blank-ID card tomorrow plus valid card in 20d cannot enable 3-day exception', async () => {
  const snapshot: ProviderUsage = {
    supported: true,
    plan: 'plus',
    windows: [
      { kind: 'session', usedPercent: 100, resetsAt: Date.now() + 60 * 60_000 },
      { kind: 'weekly', usedPercent: 30, resetsAt: Date.now() + 5 * DAY },
    ],
    resetCredits: [
      { expiresAt: Date.now() + DAY },
      { id: '   ', expiresAt: Date.now() + DAY },
      { id: 'valid-20d', expiresAt: Date.now() + 20 * DAY },
    ],
  }
  const calls: string[] = []
  const service = new ResetRedemption(async () => snapshot, async (_, id) => { calls.push(id); return 'reset' }, () => {})
  await assert.rejects(service.prepare('a', signal), /5-hour/)
  assert.equal(calls.length, 0)

  // Unknown expiry also never qualifies for the 3-day exception.
  snapshot.resetCredits = [{ id: 'unknown-exp' }]
  await assert.rejects(service.prepare('a', signal), /5-hour/)

  // Blank IDs are dropped at the Codex fetch boundary too.
  const fetched = await fetchCodexResetCredits(
    { accessToken: 'fake', refreshToken: 'fake', accountId: 'a', expiresAt: 0 },
    async () => new Response(JSON.stringify({ credits: [
      { id: '   ', reset_type: 'codex_rate_limits', status: 'available', expires_at: '2026-10-20T00:00:00Z' },
    ] }), { status: 200 }),
    signal,
  )
  assert.deepEqual(fetched, [{ expiresAt: Date.parse('2026-10-20T00:00:00Z') }])
})

test('only the ticketed credit and its current expiry can qualify at redemption', async () => {
  let snapshot: ProviderUsage = {
    supported: true,
    plan: 'plus',
    windows: [
      { kind: 'session', usedPercent: 100, resetsAt: Date.now() + 60 * 60_000 },
      { kind: 'weekly', usedPercent: 30, resetsAt: Date.now() + 5 * DAY },
    ],
    resetCredits: [{ id: 'ticket-credit', expiresAt: Date.now() + 2 * DAY }],
  }
  const calls: string[] = []
  const service = new ResetRedemption(async () => snapshot, async (_, id) => { calls.push(id); return 'reset' }, () => {})

  // Ticket credit expiry extends past 3 days while a DIFFERENT card expires tomorrow: must block & require reconfirmation.
  let confirmation = await service.prepare('a', signal)
  snapshot = {
    ...snapshot,
    resetCredits: [
      { id: 'other-tomorrow', expiresAt: Date.now() + DAY },
      { id: 'ticket-credit', expiresAt: Date.now() + 5 * DAY },
    ],
  }
  await assert.rejects(service.redeem('a', confirmation.ticket, signal), /reconfirm/i)
  assert.equal(calls.length, 0)

  // Ticket credit expiry becomes unknown: must block.
  snapshot = { ...snapshot, resetCredits: [{ id: 'ticket-credit', expiresAt: Date.now() + 2 * DAY }] }
  confirmation = await service.prepare('a', signal)
  snapshot = {
    ...snapshot,
    resetCredits: [
      { id: 'other-tomorrow', expiresAt: Date.now() + DAY },
      { id: 'ticket-credit' },
    ],
  }
  await assert.rejects(service.redeem('a', confirmation.ticket, signal), /reconfirm/i)
  assert.equal(calls.length, 0)

  // Plan downgrades/changes from plus to pro before redeem: 5h no longer qualifies.
  snapshot = { ...snapshot, resetCredits: [{ id: 'ticket-credit', expiresAt: Date.now() + 2 * DAY }] }
  confirmation = await service.prepare('a', signal)
  snapshot = { ...snapshot, plan: 'pro' }
  await assert.rejects(service.redeem('a', confirmation.ticket, signal), /Pro.*80%.*reconfirm/i)
  assert.equal(calls.length, 0)

  // Account is not parked after pre-consume re-evaluation failures, so user can reconfirm.
  snapshot = {
    supported: true,
    plan: 'plus',
    windows: [{ kind: 'weekly', usedPercent: 90, resetsAt: Date.now() + 5 * DAY }],
    resetCredits: [{ id: 'fresh-card', expiresAt: Date.now() + 10 * DAY }],
  }
  confirmation = await service.prepare('a', signal)
  await service.redeem('a', confirmation.ticket, signal)
  assert.deepEqual(calls, ['fresh-card'])
})

test('confirmation shows only current, covered windows and blocks unknown plans', async () => {
  const now = Date.now()
  const weekly = { kind: 'weekly', usedPercent: 84, resetsAt: now + 5 * DAY } as const
  const session = { kind: 'session', usedPercent: 100, resetsAt: now + 60_000 } as const
  const monthly = { kind: 'other', durationMs: WINDOW_LENGTH_MS.monthlyMin, usedPercent: 88, resetsAt: now + 10 * DAY } as const
  let snapshot: ProviderUsage = usage()
  const service = new ResetRedemption(async () => snapshot, async () => assert.fail('unexpected consume'), () => {})
  for (const plan of ['pro', 'prolite', 'promax', 'pro100', 'pro200', 'pro500']) {
    snapshot = { ...usage(40, plan), windows: [{ ...weekly, usedPercent: 40 }, session] }
    await assert.rejects(service.prepare('a', signal), /Pro.*80%/)
    snapshot.windows = [weekly, session, monthly]
    const confirmed = await service.prepare('a', signal)
    assert.equal(confirmed.planGroup, 'pro')
    assert.equal(confirmed.basis, 'weekly')
    assert.equal(confirmed.weeklyUsedPercent, 84)
    assert.equal(confirmed.sessionUsedPercent, undefined)
    assert.equal(confirmed.monthlyUsedPercent, undefined)
  }
  snapshot = { ...usage(90, 'go'), windows: [weekly, session, { ...monthly, usedPercent: 50 }] }
  await assert.rejects(service.prepare('a', signal), /Go.*80%/)
  snapshot.windows = [weekly, session, monthly]
  const go = await service.prepare('a', signal)
  assert.equal(go.basis, 'monthly')
  assert.equal(go.monthlyUsedPercent, 88)
  assert.equal(go.weeklyUsedPercent, undefined)
  assert.equal(go.sessionUsedPercent, undefined)

  snapshot = { ...usage(85, 'team'), windows: [weekly, { ...session, resetsAt: now - 1 }] }
  const team = await service.prepare('a', signal)
  assert.equal(team.weeklyUsedPercent, 84)
  assert.equal(team.sessionUsedPercent, undefined)
  snapshot = { ...usage(95, 'business'), windows: [{ ...weekly, resetsAt: now - 1 }, session] }
  const business = await service.prepare('a', signal)
  assert.equal(business.basis, 'sessionExhausted')
  assert.equal(business.weeklyUsedPercent, undefined)
  assert.equal(business.sessionUsedPercent, 100)

  snapshot = usage()
  delete snapshot.plan
  await assert.rejects(service.prepare('a', signal), /plan/)
  snapshot.plan = 'free'
  await assert.rejects(service.prepare('a', signal), /plan/)
})

test('a change in coverage, freshness or scope requires a new confirmation', async () => {
  let snapshot = usage()
  const service = new ResetRedemption(async () => snapshot, async () => assert.fail('unexpected consume'), () => {})
  for (const change of [{ plan: 'pro' }, { stale: true }, { windows: [{ ...usage().windows![0]!, scope: 'Spark' }] }]) {
    snapshot = usage()
    const { ticket } = await service.prepare('a', signal)
    snapshot = { ...snapshot, ...change }
    await assert.rejects(service.redeem('a', ticket, signal), /reconfirm/i)
  }
})

test('manual reset rechecks usage, binds account and parks uncertain submissions', async () => {
  let snapshot = usage()
  let calls = 0
  const service = new ResetRedemption(async () => snapshot, async () => { calls++; throw new Error('timeout') }, () => {})
  let confirmation = await service.prepare('a', signal)
  await assert.rejects(service.redeem('b', confirmation.ticket, signal), /expired/)
  confirmation = await service.prepare('a', signal)
  snapshot = usage(10)
  await assert.rejects(service.redeem('a', confirmation.ticket, signal), /80%/)
  assert.equal(calls, 0)
  snapshot = usage()
  confirmation = await service.prepare('a', signal)
  await assert.rejects(service.redeem('a', confirmation.ticket, signal), /could not be confirmed/)
  await assert.rejects(service.prepare('a', signal), /uncertain/)
  assert.equal(calls, 1)
})

test('expired confirmation and removed credit never submit a reset', async t => {
  let snapshot = usage()
  let calls = 0
  const service = new ResetRedemption(async () => snapshot, async () => { calls++; return 'reset' }, () => {})
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  snapshot = usage()
  const expired = await service.prepare('a', signal)
  t.mock.timers.tick(60_001)
  await assert.rejects(service.redeem('a', expired.ticket, signal), /expired/)
  snapshot = usage()
  const duringRead = await service.prepare('a', signal)
  const late = service.redeem('a', duringRead.ticket, signal)
  t.mock.timers.tick(60_000)
  await assert.rejects(late, /expired/)
  snapshot = usage()
  const removed = await service.prepare('a', signal)
  snapshot.resetCredits = []
  await assert.rejects(service.redeem('a', removed.ticket, signal), /no longer available/)
  assert.equal(calls, 0)
})

test('in-flight redemption blocks another confirmation and invalidates usage once', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let invalidations = 0
  let calls = 0
  const service = new ResetRedemption(async () => usage(), async () => { calls++; await pending; return 'reset' }, () => { invalidations++ })
  const confirmation = await service.prepare('a', signal)
  const redemption = service.redeem('a', confirmation.ticket, signal)
  await assert.rejects(service.prepare('a', signal), /pending/)
  await assert.rejects(service.redeem('a', confirmation.ticket, signal), /expired/)
  release()
  assert.equal(await redemption, 'reset')
  assert.equal(calls, 1)
  assert.equal(invalidations, 1)
})

test('nothing_to_reset is a non-locking no-op that invalidates usage without recording redemption and conveys outcome via RPC', async t => {
  let nextOutcome: ResetConsumeOutcome = 'nothing_to_reset'
  let invalidations = 0
  let redeemed = 0
  const service = new ResetRedemption(
    async () => usage(),
    async () => nextOutcome,
    () => { invalidations++ },
    () => { redeemed++ },
  )

  const ctx = new Context()
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  const controller: AuthController = {
    prepareReset: (account, abort) => service.prepare(account, abort),
    consumeReset: (account, ticket, abort) => service.redeem(account, ticket, abort),
    status: async () => ({ busy: false, accounts: [] }),
    login: async () => ({ authorizeUrl: '' }),
    saveKey: async () => {},
    manual: async () => {},
    cancel: async () => {},
    logout: async () => {},
    setDefault: async () => {},
    usage: async () => ({ supported: false }),
    readImage: async () => ({ mediaType: 'image/png', dataBase64: '' }),
    readVideo: async () => ({ mediaType: 'video/mp4', dataBase64: '' }),
  }
  const runtime = ctx.plugin(child => {
    registerAuthRpc(child, controller, { speed: async () => ({ tier: 'standard', fastModels: [] }), setSpeed: async () => {} })
  })
  t.after(() => runtime.dispose())
  for (let i = 0; i < 100 && !fake.registered(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(fake.registered())

  const prepared1 = await fake.handler('prepareReset', { account: 'a' }, signal)
  assert.equal(prepared1.ok, true)
  if (!prepared1.ok) return
  const ticket1 = (prepared1.value as { ticket: string }).ticket
  const noopResult = await fake.handler('consumeReset', { account: 'a', ticket: ticket1 }, signal)
  assert.deepEqual(noopResult, { ok: true, value: { ok: true, outcome: 'nothing_to_reset' } })
  assert.equal(invalidations, 1)
  assert.equal(redeemed, 0)

  // Future attempt is allowed (not locked in uncertain) and confirmed reset records redeemed.
  nextOutcome = 'reset'
  const prepared2 = await fake.handler('prepareReset', { account: 'a' }, signal)
  assert.equal(prepared2.ok, true)
  if (!prepared2.ok) return
  const ticket2 = (prepared2.value as { ticket: string }).ticket
  const resetResult = await fake.handler('consumeReset', { account: 'a', ticket: ticket2 }, signal)
  assert.deepEqual(resetResult, { ok: true, value: { ok: true, outcome: 'reset' } })
  assert.equal(invalidations, 2)
  assert.equal(redeemed, 1)
})

test('unexpected consume responses are not silently accepted or retried', async () => {
  let calls = 0
  await assert.rejects(consumeCodexResetCredit({ accessToken: 'fake', refreshToken: 'fake', accountId: 'a', expiresAt: 0 }, 'credit', 'request', async () => {
    calls++
    return new Response(JSON.stringify({ code: 'unknown' }), { status: 200 })
  }, signal), /not confirmed/)
  assert.equal(calls, 1)
})

test('consume request returns definite reset or nothing_to_reset and sends explicit IDs', async () => {
  let calls = 0
  const resetOutcome = await consumeCodexResetCredit({ accessToken: 'fake', refreshToken: 'fake', accountId: 'a', expiresAt: 0 }, 'credit', 'request', async (url, init) => {
    calls++
    assert.ok(String(url).endsWith('/rate-limit-reset-credits/consume'))
    assert.equal(init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(init?.body)), { credit_id: 'credit', redeem_request_id: 'request' })
    return new Response(JSON.stringify({ code: 'reset' }), { status: 200 })
  }, signal)
  assert.equal(resetOutcome, 'reset')

  const noopOutcome = await consumeCodexResetCredit({ accessToken: 'fake', refreshToken: 'fake', accountId: 'a', expiresAt: 0 }, 'credit', 'request-2', async () => {
    calls++
    return new Response(JSON.stringify({ code: 'nothing_to_reset' }), { status: 200 })
  }, signal)
  assert.equal(noopOutcome, 'nothing_to_reset')
  assert.equal(calls, 2)
})
