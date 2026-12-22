/**
 * A provider that answers a model list or a login renewal with a refusal: what
 * counts as final, what is asked again and when, and what the user is told.
 */

import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { saveAccountSession } from '../src/auth/store.js'
import { accountModelId } from '../src/providers/account-preferences.js'
import {
  assertFinal, assertServed, assertTemporary, CODEX, eventually, freshToken, HOUR_MS, json, listing, notFound, offline, PROVIDERS,
  ROUTES, sessionOf, unavailable, withPlugin,
} from './plugin-world.js'
import type { MountOptions, Outcome, ProviderRow, Reply, World } from './plugin-world.js'

const NOW = Date.UTC(2030, 0, 1)
const MINUTE = 60_000
/** How long a final answer about a list stands. */
const STANDS_MS = 5 * MINUTE
/** Longer than the day ahead of its end at which GLM renews a key. */
const VALID = NOW + 20 * 24 * HOUR_MS
const EXPIRED = NOW - 1_000
const REFRESHES = ['modelDefaults', 'providerSettings'] as const

const forbidden: Reply = () => json({ error: { message: 'request blocked' } }, 403)
const unauthorized: Reply = () => json({ error: { message: 'unauthorized' } }, 401)
/** What a firewall answers in place of any endpoint. */
const firewall: Reply = () => new Response('<html>403 Forbidden</html>', { status: 403, headers: { 'content-type': 'text/html' } })
const consoleLoggedOut: Reply = () => json({ code: 'ConsoleNeedLogin', message: 'please log in' })

/** Qwen's chat key is static, so only the other logins can be renewed. */
const RENEWABLE = PROVIDERS.filter(({ provider }) => provider !== 'qwen')
const rowOf = (provider: string) => PROVIDERS.find(row => row.provider === provider)!

/** Stop the clock, so that only `at` lets time pass. */
function stopClock(t: TestContext): (elapsedMs: number) => void {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  return elapsedMs => { t.mock.timers.setTime(NOW + elapsedMs) }
}

for (const row of PROVIDERS) for (const { name, models, token } of [
  { name: 'the token endpoint works', models: forbidden, token: freshToken },
  { name: 'a firewall blocks the token endpoint too', models: firewall, token: firewall },
]) {
  const { provider, live, builtin } = row
  const assertUntouched = async (world: World, when: string) => {
    assert.equal(world.server.asked('token'), 0, `renewed the login ${when}`)
    assert.deepEqual(await world.logins(), ['alpha'], when)
  }
  test(`${provider}: a 403 leaves the login and the saved list alone when a job or the user refreshes (${name})`, async t => {
    stopClock(t)
    await withPlugin(row, { models, token, saved: { alpha: [live] }, savedAgeMs: 2 * HOUR_MS, expiresAt: VALID }, async world => {
      await world.server.startupLookup()
      for (const refresh of [undefined, ...REFRESHES]) {
        const before = refresh === undefined ? 0 : world.server.asked('models')
        if (refresh !== undefined) await world.rpc(refresh, { force: true })
        assert.ok(world.server.asked('models') > before, `${refresh ?? 'the startup job'} asks for the list`)
        await assertUntouched(world, refresh ?? 'at startup')
        assert.ok(await world.onDisk(live), refresh)
        assertServed(await world.ask(live), refresh ?? 'at startup')
      }
    })
  })
  test(`${provider}: a 403 leaves the login alone when a request asks for the list (${name})`, async t => {
    stopClock(t)
    await withPlugin(row, { token, expiresAt: VALID }, async world => {
      world.server.models = models
      assertFinal(await world.ask(live), 'no list, no model')
      assertServed(await world.ask(builtin), 'built-in')
      await assertUntouched(world, 'by a request')
    })
  })
}

/** Codex offers no model at all once the list refuses the login: its built-in ones would hide that the login is dead. */
function assertBuiltin({ provider }: ProviderRow, models: Reply, outcome: Outcome, context: string): void {
  if (provider === 'codex' && models === unauthorized) assertFinal(outcome, context); else assertServed(outcome, context)
}

for (const row of RENEWABLE) {
  const { provider, live, builtin } = row
  test(`${provider}: a list refused with 401 after a renewal is cleared, and renews nothing more for five minutes`, async t => {
    const at = stopClock(t)
    await withPlugin(row, { models: unauthorized, token: freshToken, saved: { alpha: [live] }, expiresAt: VALID }, async world => {
      const { server } = world
      const useEverything = async () => {
        for (let request = 0; request < 3; request++) assertBuiltin(row, unauthorized, await world.ask(builtin), 'chat')
        for (let read = 0; read < 2; read++) await world.picker()
        for (const refresh of REFRESHES) await world.rpc(refresh, { force: true })
      }
      assertServed(await world.ask(live), 'saved')
      assert.equal(server.asked('token'), 0)
      await world.rpc('modelDefaults', { force: true })
      assert.equal(server.asked('token'), 1)
      await eventually(async () => !await world.onDisk(live), 'the list is still on disk')
      assertFinal(await world.ask(live), 'cleared')
      for (const elapsedMs of [0, MINUTE, STANDS_MS - 1]) {
        at(elapsedMs)
        await useEverything()
        assert.equal(server.asked('token'), 1, `${elapsedMs} ms later`)
      }
      at(STANDS_MS + 1)
      await useEverything()
      assert.ok(server.asked('token') <= 2, 'at most once more')
      server.models = () => listing(live)
      await world.rpc('modelDefaults', { force: true })
      assertServed(await world.ask(live), 'the list works again')
    })
  })
  test(`${provider}: one renewal in all while the list is refused with 401 and chat works`, async t => {
    stopClock(t)
    await withPlugin(row, { models: unauthorized, token: freshToken, expiresAt: VALID }, async world => {
      const outcomes = await Promise.all([1, 2, 3].map(() => world.ask(builtin)))
      for (const outcome of [...outcomes, await world.ask(builtin)]) assertBuiltin(row, unauthorized, outcome, builtin)
      assert.equal(world.server.asked('token'), 1)
    })
  })
}

test('a new login may be renewed at once although the former one was refused', async t => {
  stopClock(t)
  const row = rowOf('kimi')
  await withPlugin(row, { models: unauthorized, token: freshToken, expiresAt: VALID }, async world => {
    assertFinal(await world.ask(row.live), 'the former login')
    assert.equal(world.server.asked('token'), 1)
    await world.signIn('alpha')
    for (let request = 0; request < 3; request++) assertFinal(await world.ask(row.live), 'the new login')
    assert.equal(world.server.asked('token'), 2)
  })
})

interface Answer { name: string; models: Reply; token?: Reply; cause: RegExp }
const REFUSAL: Answer = { name: 'a 403', models: forbidden, cause: /403|blocked/ }
const FINAL_ANSWERS: Answer[] = [
  REFUSAL,
  { name: 'an empty list', models: () => listing(), cause: /\bno\b.*models|empty/i },
  { name: 'a 404', models: notFound, cause: /404/ },
]
/** Final for the request as well, but the next one asks again. */
const REFUSED_LOGIN: Answer = { name: 'a 401 after a renewal', models: unauthorized, cause: /401|unauthorized|log ?in/i }
/** What ends a final answer before or when its time is over. */
const EXITS: { name: string; leave: (world: World, at: (elapsedMs: number) => void) => unknown }[] = [
  { name: 'after five minutes', leave: (_world, at) => { at(STANDS_MS + 1) } },
  { name: 'after a manual refresh', leave: world => world.rpc('providerSettings', { force: true }) },
]
const LOGIN_EXIT: typeof EXITS[number] = { name: 'after a new login', leave: world => world.signIn('alpha') }

for (const row of PROVIDERS) for (const { name, models, token = freshToken, cause } of [
  ...FINAL_ANSWERS,
  ...row.provider === 'qwen' ? [{ name: 'a console login that is gone', models: consoleLoggedOut, token: consoleLoggedOut, cause: /console|log ?in/i }] : [],
]) for (const exit of [...EXITS, ...row.provider === 'kimi' ? [LOGIN_EXIT] : []]) {
  test(`${row.provider}: ${name} is final, and asked again only ${exit.name}`, async t => {
    const at = stopClock(t)
    await withPlugin(row, { models, token, expiresAt: VALID }, async world => {
      const { server } = world
      await server.startupLookup()
      const asked = server.asked('models')
      const assertStands = async (when: string) => {
        const { message } = assertFinal(await world.ask(row.live), when)
        assert.match(message, /alpha/, when)
        assert.match(message, cause, when)
        assertBuiltin(row, models, await world.ask(row.builtin), `built-in, ${when}`)
        await world.picker()
        assert.equal(server.asked('models'), asked, `asked again ${when}`)
      }
      await assertStands('at once')
      server.models = () => listing(row.live, row.builtin)
      at(STANDS_MS - 1)
      await assertStands('just before the time is over')
      await exit.leave(world, at)
      assertServed(await world.ask(row.live), exit.name)
    })
  })
}

for (const row of PROVIDERS) {
  const { name, models, cause } = REFUSED_LOGIN
  // Qwen's list has a login of its own, which every lookup would renew.
  const [when, waitMs] = row.provider === 'qwen' ? ['after five minutes', STANDS_MS + 1] as const : ['by the next request', 10_000] as const
  for (const saved of [true, false]) test(`${row.provider}: ${name} that is over soon is asked again ${when}, ${saved ? 'with' : 'without'} a saved list`, async t => {
    const at = stopClock(t)
    await withPlugin(row, { models, token: freshToken, saved: saved ? { alpha: [row.live] } : {}, savedAgeMs: 2 * HOUR_MS, expiresAt: VALID }, async world => {
      const { server } = world
      await server.startupLookup()
      if (row.provider === 'qwen') { if (saved) return assertServed(await world.ask(row.live), 'saved') }
      else assert.match(assertFinal(await world.ask(row.live), 'refused').message, cause)
      const renewals = server.asked('token')
      server.models = () => listing(row.live, row.builtin)
      at(waitMs)
      assert.ok((await world.picker()).includes(row.live), 'the picker')
      assertServed(await world.ask(row.live), 'the list')
      assertServed(await world.ask(row.builtin), 'a built-in model')
      if (row.provider !== 'qwen') assert.equal(server.asked('token'), renewals, 'no further renewal')
    })
  })
}

for (const { name, config, model } of ROUTES) test(`a refused list is final for every request, ${name}`, async () => {
  await withPlugin(CODEX, { models: forbidden, token: freshToken, config: config?.(CODEX) ?? {}, settings: { accounts: { alpha: { independentEntry: true } } } }, async world => {
    await world.server.startupLookup()
    const asked = world.server.asked('models')
    for (const when of ['first', 'again']) {
      const { message } = assertFinal(await world.ask(model?.(CODEX) ?? CODEX.live), when)
      assert.match(message, /alpha/)
      assert.match(message, REFUSAL.cause)
    }
    assert.equal(world.server.asked('models'), asked)
  })
})

/** Alpha's list is refused; what the request ends in depends on what beta's says. */
const SECOND_LISTS: { name: string; beta: Reply; check: (outcome: Outcome, world: World) => unknown }[] = [
  { name: 'has the model', beta: () => listing(CODEX.live), check: (outcome, { server }) => {
    assertServed(outcome, 'by beta')
    assert.equal(server.asked('message', 'alpha'), 0)
  } },
  { name: 'lacks the model', beta: () => listing('gpt-other'), check: outcome => assertFinal(outcome, 'nobody has it') },
  { name: 'is refused as well', beta: notFound, check: outcome => assertFinal(outcome, 'nobody can say') },
  { name: 'could not be loaded', beta: offline, check: outcome => { assertTemporary(outcome, 'beta', /socket closed/) } },
]
for (const { name, beta, check } of SECOND_LISTS) for (const accounts of [['alpha', 'beta'], ['beta', 'alpha']]) {
  test(`a refused list next to one that ${name}, order ${accounts.join()}`, async () => {
    const models: Reply = (account, url) => (account === 'alpha' ? forbidden : beta)(account, url)
    await withPlugin(CODEX, { accounts, models }, async world => { check(await world.ask(CODEX.live), world) })
  })
}

test('a login refused in the background is what a request for an unlisted model reports, until it is renewed', async t => {
  const at = stopClock(t)
  await withPlugin(CODEX, { models: () => listing(CODEX.live), token: unauthorized, saved: { alpha: [CODEX.live] }, savedAgeMs: 2 * HOUR_MS, expiresAt: EXPIRED }, async world => {
    await eventually(() => world.server.asked('token') > 0, 'the startup job did not renew the login')
    await world.server.idle(12)
    const refused = assertFinal(await world.ask('gpt-unlisted'), 'refused')
    assert.deepEqual({ code: refused.code, advice: /log in again/i.test(refused.message) }, { code: 'INVALID_CREDENTIAL', advice: true })
    world.server.token = freshToken
    at(MINUTE + 1)
    assertServed(await world.ask(CODEX.live), 'the token endpoint works again')
    assert.equal(assertFinal(await world.ask('gpt-unlisted'), 'renewed').code, 'NO_ADAPTER')
  })
})

/** The token endpoint refuses alpha without a reason. These providers do not treat that as a lost login. */
const KEEPS_REFUSED_LOGIN = ['codex', 'claude', 'grok', 'kimi'].map(rowOf)
/** What is known about the requested model when the refusal comes. */
const KNOWLEDGE: { name: string; modelOf: (row: ProviderRow) => string; options: (row: ProviderRow) => MountOptions; listed?: true }[] = [
  { name: 'listed', modelOf: row => row.live, options: () => ({}), listed: true },
  { name: 'saved', modelOf: row => row.live, options: row => ({ saved: { alpha: [row.live] } }) },
  { name: 'built-in', modelOf: row => row.builtin, options: () => ({}) },
  { name: 'unknown', modelOf: row => row.live, options: () => ({}) },
]
const SECOND_ACCOUNT = { name: 'pool whose other account lacks the model' }
for (const row of KEEPS_REFUSED_LOGIN) for (const { name: knowledge, modelOf, options, listed } of KNOWLEDGE) {
  for (const route of [ROUTES[0], ...row === CODEX ? [...ROUTES.slice(1), SECOND_ACCOUNT] : []] as typeof ROUTES) {
    test(`${row.provider}, ${knowledge} model, ${route.name}: a refused renewal says to log in again`, async t => {
      const at = stopClock(t)
      const requested = { ...row, live: modelOf(row) }
      const models: Reply = (account, url) => account === 'beta' ? listing('other-model') : listed ? listing(row.live) : offline(account, url)
      await withPlugin(row, {
        accounts: ['alpha', ...route === SECOND_ACCOUNT ? ['beta'] : []], models,
        token: listed ? freshToken : unauthorized, expiresAt: { alpha: listed ? VALID : EXPIRED, beta: VALID },
        config: route.config?.(requested) ?? {}, settings: { accounts: { alpha: { independentEntry: true } } },
        savedAgeMs: 2 * HOUR_MS, ...options(row),
      }, async world => {
        const { server } = world
        const model = route.model?.(requested) ?? requested.live
        if (listed) {
          assertServed(await world.ask(model), 'before the refusal')
          await world.login('alpha', EXPIRED)
          server.token = unauthorized
        } else {
          await eventually(() => server.asked('token', 'alpha') > 0, 'the login was not refused before anybody asked')
          await server.idle(12)
        }
        for (const elapsedMs of [0, 1_000, HOUR_MS, 23 * HOUR_MS]) {
          at(elapsedMs)
          const { code, message } = assertFinal(await world.ask(model), `${elapsedMs} ms later`)
          assert.equal(code, 'INVALID_CREDENTIAL', message)
          assert.match(message, /log in again/i)
          assert.doesNotMatch(message, /No eligible account/)
        }
        assert.deepEqual((await world.logins())[0], 'alpha', 'the login is kept')
      })
    })
  }
}

/** Token failures that a manual refresh ends once the endpoint works again. */
const ENDED_BY_REFRESH: { name: string; token: Reply; rows: ProviderRow[]; code: string }[] = [
  { name: 'refused login', token: unauthorized, rows: KEEPS_REFUSED_LOGIN, code: 'INVALID_CREDENTIAL' },
  { name: 'rate limit of 300 s', token: () => json({ error: { message: 'slow down' } }, 429, { 'retry-after': '300' }), rows: RENEWABLE, code: 'TRANSPORT' },
]
for (const { name, token, rows, code } of ENDED_BY_REFRESH) for (const row of rows) for (const refresh of REFRESHES) {
  test(`${row.provider}: a renewal through ${refresh} ends the block of a ${name} at once`, async t => {
    stopClock(t)
    await withPlugin(row, { models: () => listing(row.live), token, saved: { alpha: [row.live] }, expiresAt: EXPIRED }, async world => {
      for (const when of ['first', 'blocked']) assert.equal((await world.ask(row.live)).failure?.code, code, when)
      world.server.token = freshToken
      await world.rpc(refresh, { force: true })
      assertServed(await world.ask(row.live), 'after the refresh')
    })
  })
}

for (const row of PROVIDERS) for (const [status, models] of [[503, unavailable], [403, forbidden]] as const) {
  test(`${row.provider}: a list lookup that ended in ${status} is not blamed on the token endpoint`, async () => {
    await withPlugin(row, { models, expiresAt: Date.now() + VALID - NOW }, async world => {
      const { failure } = await world.ask(row.live)
      assert.match(failure!.message, new RegExp(String(status)))
      assert.doesNotMatch(failure!.message, /token endpoint/i)
    })
  })
}

/** Codex keys an account by ids that mean nothing to the user; Settings shows its e-mail address. */
const TUPLE_KEYS = { alpha: 'jane.doe@example.com', beta: 'john.roe@example.com' }
const keyOf = (account: string) => JSON.stringify([`workspace-${account}`, 'user', `user-${account}`])
/** Pools name their members in errors of their own. */
const EXPLICIT_POOLS: Record<string, NonNullable<MountOptions['config']>> = {
  'automatic pool': {},
  'pool.families': { pool: { families: { [CODEX.live]: [{ provider: 'codex', account: keyOf('alpha'), model: CODEX.live }] } } },
  'no pool': { pool: { enabled: false } },
}
const limited: Reply = () => json({ error: { message: 'too many requests' } }, 429, { 'retry-after': '1200' })
for (const { name, models = () => listing(CODEX.live), message, model = CODEX.live } of [
  { name: 'a list that could not be loaded', models: unavailable },
  { name: 'a refused list', models: forbidden },
  { name: 'a refused list of an independent entry', models: forbidden, model: accountModelId(keyOf('alpha'), CODEX.live) },
  { name: 'an exhausted pool', message: unavailable },
  { name: 'a cooling pool', message: limited },
] as { name: string; models?: Reply; message?: Reply; model?: string }[]) test(`${name} names the account as Settings does`, async () => {
  const accounts = Object.fromEntries(Object.keys(TUPLE_KEYS).map(account => [keyOf(account), { independentEntry: true }]))
  await withPlugin(CODEX, { accounts: [], models, settings: { accounts } }, async world => {
    for (const [account, emailAddress] of Object.entries(TUPLE_KEYS)) {
      await saveAccountSession('codex', keyOf(account), { ...sessionOf(CODEX, account), emailAddress } as never)
    }
    if (message !== undefined) world.server.message = message
    for (const when of ['first', 'again']) {
      const text = (await world.ask(model)).failure!.message
      if (message !== undefined) assert.match(text, /pool .* exhausted/, when)
      assert.ok(Object.values(TUPLE_KEYS).some(shown => text.includes(shown)), `${when}: ${text}`)
      assert.doesNotMatch(text, /workspace-|user-/, when)
    }
  })
})

for (const { name, models, token = freshToken, model = CODEX.live, settings } of [
  { name: 'a list that could not be loaded', models: unavailable },
  { name: 'a refused list', models: forbidden },
  { name: 'a refused login', models: unauthorized },
  { name: 'a login that could not be renewed', models: unauthorized, token: unavailable },
  { name: 'a refused list of an independent entry', models: forbidden, model: accountModelId(keyOf('alpha'), CODEX.live), settings: { independentEntry: true } },
  { name: 'an independent entry that is turned off', models: () => listing(CODEX.live), model: accountModelId(keyOf('alpha'), CODEX.live) },
  { name: 'an account barred from the model', models: () => listing(CODEX.live), settings: { poolModels: [] } },
] as { name: string; models: Reply; token?: Reply; model?: string; settings?: object }[]) for (const [route, config] of Object.entries(EXPLICIT_POOLS)) {
  test(`${name}, ${route}: the running model is not told the account's name`, async () => {
    const accounts = settings === undefined ? {} : { [keyOf('alpha')]: settings }
    await withPlugin(CODEX, { accounts: [], models, token, config, settings: { accounts } }, async world => {
      await saveAccountSession('codex', keyOf('alpha'), { ...sessionOf(CODEX, 'alpha'), emailAddress: TUPLE_KEYS.alpha } as never)
      // The id of an independent entry holds the account's key, and the model has seen it already.
      for (const when of ['first', 'again']) assert.doesNotMatch(await world.toolError(model), /example\.com|workspace-|user-/, when)
    })
  })
}

interface AccountRow { key: string; models: { id: string }[]; refreshError?: unknown; listCleared?: boolean }
async function settingsOf(world: World, force: boolean): Promise<{ models: string[]; errors: Record<string, unknown>; lists: Record<string, string[]>; cleared: string[] }> {
  const { models, accounts } = await world.rpc('providerSettings', { force }) as { models: { id: string }[]; accounts: AccountRow[] }
  return {
    models: models.map(({ id }) => id),
    errors: Object.fromEntries(accounts.filter(account => 'refreshError' in account).map(({ key, refreshError }) => [key, refreshError])),
    lists: Object.fromEntries(accounts.map(({ key, models }) => [key, models.map(({ id }) => id)])),
    cleared: accounts.filter(({ listCleared }) => listCleared).map(({ key }) => key),
  }
}
/** Lookups of alpha that fail; `clears` when the answer voids the saved list as well. */
const FAILED_LOOKUPS: { name: string; models: Reply; token?: Reply; rows?: ProviderRow[]; clears?: true }[] = [
  { name: 'a 503', models: unavailable, rows: PROVIDERS },
  { name: 'a network error', models: offline },
  { name: 'a failed renewal', models: unauthorized, token: unavailable },
  ...FINAL_ANSWERS,
  { ...REFUSED_LOGIN, clears: true },
]
for (const { name, models, token = freshToken, rows = [CODEX], clears } of FAILED_LOOKUPS) for (const row of rows) for (const saved of [true, false]) {
  test(`${row.provider}: a manual refresh that ended in ${name} is reported for its account, ${saved ? 'with' : 'without'} a saved list`, async () => {
    const [old, fresh] = [`${row.live}-old`, `${row.live}-beta`]
    const reply: Reply = (account, url) => account === 'alpha' ? models(account, url) : listing(fresh)
    await withPlugin(row, { accounts: ['alpha', 'beta'], models: reply, token, saved: saved ? { alpha: [old] } : {}, expiresAt: Date.now() + VALID - NOW }, async world => {
      assert.deepEqual((await settingsOf(world, false)).errors, {}, 'not a refresh')
      const { errors, models, lists, cleared } = await settingsOf(world, true)
      assert.deepEqual(cleared, clears ? ['alpha'] : [], 'said to be cleared')
      assert.deepEqual(Object.keys(errors), ['alpha'])
      assert.ok(typeof errors.alpha === 'string' && errors.alpha.trim() !== '', `refreshError: ${String(errors.alpha)}`)
      assert.deepEqual(lists.beta, [fresh])
      if (saved && clears === undefined) {
        assert.deepEqual(lists.alpha, [old])
        assert.ok(models.includes(old))
      }
      assert.deepEqual((await settingsOf(world, false)).errors, {}, 'reported once')
      world.server.models = () => listing(fresh)
      assert.deepEqual((await settingsOf(world, true)).errors, {}, 'the lookup works again')
    })
  })
}

for (const { name, row, config, session } of [
  { name: 'configured', row: CODEX, config: { models: { codex: [{ id: 'gpt-configured' }] } } },
  { name: 'configured', row: rowOf('kimi'), config: { models: { kimi: [{ id: 'kimi-configured' }] } } },
  { name: 'fixed', row: rowOf('qwen'), config: {}, session: { console: undefined } },
]) test(`${row.provider}: a manual refresh of a ${name} list has nothing to report`, async () => {
  await withPlugin(row, { config, models: unavailable }, async world => {
    if (session !== undefined) await saveAccountSession(row.provider, 'alpha', { ...sessionOf(row, 'alpha'), ...session } as never)
    assert.deepEqual((await settingsOf(world, true)).errors, {})
  })
})
