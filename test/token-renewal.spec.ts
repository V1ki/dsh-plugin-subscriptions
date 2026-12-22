/**
 * Renewing a login through the installed plugin: what a Refresh button, a
 * renewal in the background and a login change do to an account that a failed
 * renewal had put aside, for chat and for images. No network, a temp DSH_HOME.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod } from 'node:fs/promises'
import { dirname } from 'node:path'
import { authFilePath, deleteAccountSession, listAccounts, saveAccountSession } from '../src/auth/store.js'
import {
  assertServed, CODEX, eventually, freshToken, gated, HOUR_MS, json, listing, offline, PROVIDERS, sessionOf, withPlugin,
} from './plugin-world.js'
import type { MountOptions, ProviderRow, Reply, World } from './plugin-world.js'

/** Accounts with a known model list whose access tokens have run out. */
const expired = (...accounts: string[]): MountOptions => ({
  accounts, saved: Object.fromEntries(accounts.map(account => [account, [CODEX.live]])), expiresAt: Date.now() - HOUR_MS,
  other: (_account, url) => json(url.includes('/images/') ? { created: 1, data: [{ b64_json: 'AQID' }] } : {}),
})
/** Fails for alpha only. */
const refused: Reply = () => json({}, 401)
const alphaFails = (reply: Reply): Reply => (account, url) => (account === 'alpha' ? reply : freshToken)(account, url)

/** Send one request for a text and for an image, and name the account that served each. */
const SURFACES: Record<string, (world: World) => Promise<string>> = {
  chat: async world => {
    assertServed(await world.ask(CODEX.live), 'chat')
    return world.server.hits.findLast(hit => hit.endpoint === 'message')!.account
  },
  images: async world => {
    await world.tools.get('image_generate')!.execute({ prompt: 'a square' } as never, { signal: new AbortController().signal } as never)
    return world.server.hits.findLast(hit => hit.url.includes('/images/'))!.account
  },
}

test('Refresh on the usage page sends a held refresh token again at once, and the account serves', async () => {
  await withPlugin(CODEX, { ...expired('alpha'), token: offline }, async world => {
    const { server } = world
    assert.equal((await world.ask(CODEX.live)).failure?.code, 'TRANSPORT')
    server.token = freshToken
    assert.equal((await world.ask(CODEX.live)).failure?.code, 'TRANSPORT', 'held back')
    const before = server.asked('token')
    // The page may still show why the last lookup failed; the account has to serve either way.
    await world.rpc('usage', { account: 'alpha', force: true }).catch(() => undefined)
    assertServed(await world.ask(CODEX.live), 'after the refresh')
    assert.equal(server.asked('token'), before + 1)
  })
})

for (const [surface, serve] of Object.entries(SURFACES)) for (const [name, reply] of Object.entries({ 'for now': offline, 'as a refused login': refused })) {
  test(`${surface}: an account whose renewal failed ${name} serves again once a refresh of the model lists has renewed it`, async () => {
    await withPlugin(CODEX, { ...expired('alpha', 'beta'), token: alphaFails(reply) }, async world => {
      for (let request = 0; request < 2; request++) assert.equal(await serve(world), 'beta')
      Object.assign(world.server, { token: freshToken, models: () => listing(CODEX.live) })
      assert.equal(await serve(world), 'beta', 'still blocked')
      await world.rpc('modelDefaults', { force: true })
      assert.equal(await serve(world), 'alpha')
    })
  })
}

for (const [surface, serve] of Object.entries(SURFACES)) for (const refresh of ['modelDefaults', 'providerSettings', 'usage']) {
  test(`${surface}: Refresh (${refresh}) ends the block of a brief refusal although the access token needs no renewal`, async () => {
    await withPlugin(CODEX, { ...expired('alpha'), expiresAt: Date.now() + 100 * HOUR_MS, models: () => listing(CODEX.live), token: refused }, async world => {
      const { server } = world
      const { message, other } = server
      Object.assign(server, { message: refused, other: (account: string, url: string) => (url.includes('/images/') ? refused : other)(account, url) })
      await assert.rejects(serve(world))
      Object.assign(server, { token: freshToken, message, other })
      await assert.rejects(serve(world), 'still blocked')
      await world.rpc(refresh, { account: 'alpha', force: true })
      assert.equal(await serve(world), 'alpha')
      assert.equal(server.asked('token'), 1, 'only the refused one')
    })
  })
}

test('Refresh of the model lists leaves a rate limit in place', async () => {
  await withPlugin(CODEX, { ...expired('alpha', 'beta'), expiresAt: Date.now() + 100 * HOUR_MS, models: () => listing(CODEX.live) }, async world => {
    const healthy = world.server.message
    world.server.message = (account, url) => account === 'alpha' ? json({ error: { message: 'slow down' } }, 429, { 'retry-after': '1200' }) : healthy(account, url)
    assert.equal(await SURFACES.chat(world), 'beta')
    world.server.message = healthy
    await world.rpc('providerSettings', { force: true })
    assert.equal(await SURFACES.chat(world), 'beta')
  })
})

/** What the user does while a renewal of the old login is on its way. */
const LOGIN_CHANGES: { name: string; change: (world: World, row: ProviderRow) => Promise<unknown>; left: string[] }[] = [
  { name: 'a logout', change: world => world.rpc('logout', { account: 'alpha' }), left: [] },
  { name: 'a new login', change: (_world, row) => newLogin(row), left: ['at-alpha-login'] },
  { name: 'a logout and a new login', change: async (world, row) => { await world.rpc('logout', { account: 'alpha' }); await newLogin(row) }, left: ['at-alpha-login'] },
]
/** Lasts longer than the day ahead of its end at which GLM renews a key. */
const newLogin = (row: ProviderRow): Promise<void> => saveAccountSession(row.provider, 'alpha',
  { ...sessionOf(row, 'alpha', Date.now() + 100 * HOUR_MS), accessToken: 'at-alpha-login', refreshToken: 'rt-alpha-login' } as never)

// Qwen's key is never renewed.
for (const row of PROVIDERS.filter(({ provider }) => provider !== 'qwen')) for (const { name, change, left } of LOGIN_CHANGES) {
  test(`${row.provider}: ${name} during a renewal wins over the renewed session`, async () => {
    const { reply, release } = gated(freshToken)
    await withPlugin(row, { ...expired('alpha'), saved: { alpha: [row.live] }, savedAgeMs: 1_000, models: () => listing(row.live), token: reply }, async world => {
      const running = world.ask(row.live)
      await eventually(() => world.server.asked('token') > 0, 'no renewal')
      await change(world, row)
      release()
      const outcome = await running
      assert.deepEqual((await listAccounts(row.provider)).map(({ session }) => session.accessToken), left)
      if (left.length === 0) return assert.equal(outcome.text, '', 'served without a login')
      // The new login serves at once, and the failure of the old one does not block it.
      assertServed(outcome, 'the request that was waiting')
      assertServed(await world.ask(row.live), 'the next request')
    })
  })
}

test('a renewed login is kept although another process, whose use of the same token was rejected, removed it', async () => {
  const { reply, release } = gated(freshToken)
  await withPlugin(CODEX, { ...expired('alpha'), savedAgeMs: 1_000, models: () => listing(CODEX.live), token: reply }, async world => {
    const running = world.ask(CODEX.live)
    await eventually(() => world.server.asked('token') > 0, 'no renewal')
    await deleteAccountSession('codex', 'alpha')
    release()
    await running
    assert.deepEqual((await listAccounts('codex')).map(({ session }) => session.accessToken), ['at-alpha-new'])
    assertServed(await world.ask(CODEX.live), 'the renewed login')
  })
})

/** Files of the plugin cannot be written until `work` has ended. */
async function readOnly(work: () => Promise<void>): Promise<void> {
  const folder = dirname(authFilePath())
  await chmod(folder, 0o500)
  try { await work() } finally { await chmod(folder, 0o700) }
}

for (const loginChanges of [false, true]) test(`a renewed login that could not be saved ${loginChanges ? 'ends with a logout' : 'is saved by the next request'}`, async () => {
  await withPlugin(CODEX, { ...expired('alpha'), token: freshToken }, async world => {
    await readOnly(async () => {
      for (let request = 0; request < 2; request++) {
        const { failure } = await world.ask(CODEX.live)
        assert.deepEqual([failure?.code, failure?.providerRetryAfterMs], ['TRANSPORT', undefined], failure?.message)
      }
    })
    assert.equal(world.server.asked('token'), 1)
    if (loginChanges) {
      await world.rpc('logout', { account: 'alpha' })
      // The same refresh token again: only the logout tells this login from the one before.
      await world.login('alpha', Date.now() - HOUR_MS)
      world.server.models = () => listing(CODEX.live)
    }
    assertServed(await world.ask(CODEX.live), 'writable again')
    assert.equal(world.server.asked('token'), loginChanges ? 2 : 1)
  })
})
