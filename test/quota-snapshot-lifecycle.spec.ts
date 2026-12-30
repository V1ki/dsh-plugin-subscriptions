/**
 * Offline L2 lifecycle for the read-only quota snapshot: the real plugin is
 * mounted on a Cordis Context with a fake connection, a temporary DSH_HOME,
 * and a stubbed global fetch. No real account or network is involved.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as plugin from '../src/index.js'
import { QUOTA_SNAPSHOT_SERVICE } from '../src/index.js'
import type { ProviderId } from '../src/auth/store.js'
import type { QuotaSnapshot } from '../src/usage/quota-snapshot.js'
import { resetModelDefaultsForTests } from '../src/model-defaults.js'
import { createFakeConnection, type FakeConnection } from './fake-connection.js'
import './keep-alive.js'

const DAY = 24 * 60 * 60_000
const PROVIDER: ProviderId = 'codex'
const CANON = 'acct-workspace'
const SECOND = 'acct-secondary'
const ALIAS = 'legacy-alias'

interface SnapshotService {
  getSnapshot(options?: { now?: number }): QuotaSnapshot
  getProviderSnapshot(provider: ProviderId, options?: { now?: number }): QuotaSnapshot
}

interface Mounted {
  ctx: Context
  connection: FakeConnection
  service: SnapshotService
  useFetch(fn: typeof fetch): void
  dispose(): Promise<void>
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function usageResponse(sessionPercent: number, weeklyPercent: number): Response {
  const now = Date.now()
  return json({
    plan_type: 'pro',
    rate_limit: {
      primary_window: {
        used_percent: sessionPercent,
        limit_window_seconds: 18000,
        reset_at: Math.floor((now + 3_600_000) / 1000),
      },
      secondary_window: {
        used_percent: weeklyPercent,
        limit_window_seconds: 604800,
        reset_at: Math.floor((now + 5 * DAY) / 1000),
      },
    },
  })
}

function availableCredit(): Record<string, unknown> {
  return {
    id: 'credit-1',
    reset_type: 'codex_rate_limits',
    status: 'available',
    granted_at: new Date(Date.now() - DAY).toISOString(),
    expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
  }
}

async function mount(): Promise<Mounted> {
  const home = await mkdtemp(join(tmpdir(), 'quota-lifecycle-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const originalFetch = globalThis.fetch
  const far = Date.now() + 30 * DAY
  await mkdir(join(home, 'plugins', 'subscriptions'), { recursive: true })
  await writeFile(join(home, 'plugins', 'subscriptions', 'auth.json'), JSON.stringify({
    codex: {
      default: CANON,
      accounts: {
        [CANON]: { accessToken: 'codex-at', refreshToken: 'codex-rt', expiresAt: far, accountId: CANON },
        [SECOND]: { accessToken: 'codex-at-2', refreshToken: 'codex-rt-2', expiresAt: far, accountId: SECOND },
      },
      aliases: { [ALIAS]: CANON },
    },
  }))
  const ctx = new Context()
  new LlmRuntime(ctx)
  const connection = createFakeConnection()
  ctx.provide('connection', connection.connection)
  ctx.provide('tools', { register: () => () => {} })
  const runtime = ctx.plugin(plugin, {
    providers: ['codex'],
    pool: { enabled: false },
    codexClientVersion: '0.0.0-test',
  })
  let service: SnapshotService | undefined
  try {
    const deadline = Date.now() + 2000
    while (!connection.registered()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for auth RPC routes')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    service = (ctx as unknown as { get(name: string): SnapshotService }).get(QUOTA_SNAPSHOT_SERVICE)
    if (service === undefined) throw new Error('quota snapshot service was not provided')
  } catch (error) {
    await runtime.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
    throw error
  }
  return {
    ctx,
    connection,
    service,
    useFetch(fn) { globalThis.fetch = fn },
    async dispose() {
      await runtime.dispose()
      globalThis.fetch = originalFetch
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(home, { recursive: true, force: true })
      await resetModelDefaultsForTests()
    },
  }
}

function signal(): AbortSignal {
  return new AbortController().signal
}

/** A fetch stub answering Codex usage, reset credits, and reset consume. */
function codexFetch(options: { session?: number; weekly?: number; credits?: unknown[] } = {}): typeof fetch {
  const { session = 25, weekly = 40, credits = [] } = options
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/backend-api/wham/usage')) return usageResponse(session, weekly)
    if (url.includes('/rate-limit-reset-credits/consume')) {
      assert.equal(init?.method, 'POST')
      return json({ code: 'reset' })
    }
    if (url.includes('/rate-limit-reset-credits')) return json({ credits })
    return new Response('{}', { status: 404 })
  }) as typeof fetch
}

test('L2: real apply() provides subscriptionQuotaSnapshot and a usage call is observed', async () => {
  const host = await mount()
  try {
    assert.equal(typeof host.service.getSnapshot, 'function')
    assert.equal(typeof host.service.getProviderSnapshot, 'function')
    host.useFetch(codexFetch())
    const result = await host.connection.handler('usage', { provider: PROVIDER, account: CANON, force: true }, signal())
    assert.equal(result.ok, true)
    const snapshot = host.service.getProviderSnapshot(PROVIDER, { now: Date.now() })
    assert.equal(snapshot.schemaVersion, 1)
    assert.equal(snapshot.entries.length, 1)
    const [entry] = snapshot.entries
    assert.equal(entry?.status, 'available')
    assert.equal(entry?.exact, true)
    assert.equal(entry?.stale, false)
    assert.deepEqual(entry?.windows.map(window => [window.kind, window.usedPercent]), [
      ['session', 25],
      ['weekly', 40],
    ])
  } finally {
    await host.dispose()
  }
})

test('L2: switching the default account keeps a still-valid quota snapshot', async () => {
  const host = await mount()
  try {
    host.useFetch(codexFetch())
    assert.equal((await host.connection.handler('usage', { provider: PROVIDER, account: CANON, force: true }, signal())).ok, true)
    assert.equal(host.service.getSnapshot({ now: Date.now() }).entries.length, 1)
    assert.equal((await host.connection.handler('setDefault', { provider: PROVIDER, account: SECOND }, signal())).ok, true)
    let snapshot = host.service.getSnapshot({ now: Date.now() })
    assert.equal(snapshot.entries.length, 1)
    assert.equal(snapshot.entries[0]?.status, 'available')
    assert.equal(snapshot.entries[0]?.exact, true)
    // Switching via a recorded alias resolves to the same canonical account
    // and still must not drop the snapshot.
    assert.equal((await host.connection.handler('setDefault', { provider: PROVIDER, account: ALIAS }, signal())).ok, true)
    snapshot = host.service.getSnapshot({ now: Date.now() })
    assert.equal(snapshot.entries.length, 1)
    assert.equal(snapshot.entries[0]?.status, 'available')
  } finally {
    await host.dispose()
  }
})

test('L2: logout through an alias immediately removes the canonical snapshot only', async () => {
  const host = await mount()
  try {
    host.useFetch(codexFetch())
    assert.equal((await host.connection.handler('usage', { provider: PROVIDER, account: CANON, force: true }, signal())).ok, true)
    assert.equal((await host.connection.handler('usage', { provider: PROVIDER, account: SECOND, force: true }, signal())).ok, true)
    assert.equal(host.service.getSnapshot({ now: Date.now() }).entries.length, 2)

    assert.equal((await host.connection.handler('logout', { provider: PROVIDER, account: ALIAS }, signal())).ok, true)
    const remaining = host.service.getSnapshot({ now: Date.now() }).entries
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0]?.status, 'available')
    assert.equal(remaining[0]?.windows[0]?.usedPercent, 25)
  } finally {
    await host.dispose()
  }
})

test('L2: a confirmed reset invalidates the account snapshot', async () => {
  const host = await mount()
  try {
    host.useFetch(codexFetch({ session: 25, weekly: 90, credits: [availableCredit()] }))
    const prepared = await host.connection.handler('prepareReset', { account: ALIAS }, signal())
    assert.equal(prepared.ok, true)
    const ticket = (prepared.value as { ticket: string }).ticket
    assert.equal(host.service.getSnapshot({ now: Date.now() }).entries.length, 1)

    const consumed = await host.connection.handler('consumeReset', { account: ALIAS, ticket }, signal())
    assert.equal(consumed.ok, true)
    assert.deepEqual(consumed.value, { ok: true, outcome: 'reset' })
    assert.deepEqual(host.service.getSnapshot({ now: Date.now() }).entries, [])
  } finally {
    await host.dispose()
  }
})

test('L2: a usage fetch that succeeds after logout does not revive the snapshot', async () => {
  const host = await mount()
  try {
    let release!: (response: Response) => void
    let started!: () => void
    const startedPromise = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<Response>(resolve => { release = resolve })
    host.useFetch((async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/backend-api/wham/usage')) {
        started()
        return gate
      }
      if (url.includes('/rate-limit-reset-credits')) return json({ credits: [] })
      return new Response('{}', { status: 404 })
    }) as typeof fetch)

    const pending = host.connection.handler('usage', { provider: PROVIDER, account: ALIAS, force: true }, signal())
    await startedPromise
    assert.equal((await host.connection.handler('logout', { provider: PROVIDER, account: CANON }, signal())).ok, true)
    assert.deepEqual(host.service.getSnapshot({ now: Date.now() }).entries, [])

    release(usageResponse(25, 40))
    await pending
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(host.service.getSnapshot({ now: Date.now() }).entries, [])
  } finally {
    await host.dispose()
  }
})

test('L2: a usage fetch that fails after logout does not revive the snapshot', async () => {
  const host = await mount()
  try {
    let reject!: (error: unknown) => void
    let started!: () => void
    const startedPromise = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<Response>((_resolve, fail) => { reject = fail })
    host.useFetch((async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/backend-api/wham/usage')) {
        started()
        return gate
      }
      if (url.includes('/rate-limit-reset-credits')) return json({ credits: [] })
      return new Response('{}', { status: 404 })
    }) as typeof fetch)

    const pending = host.connection.handler('usage', { provider: PROVIDER, account: CANON, force: true }, signal())
    await startedPromise
    assert.equal((await host.connection.handler('logout', { provider: PROVIDER, account: CANON }, signal())).ok, true)
    assert.deepEqual(host.service.getSnapshot({ now: Date.now() }).entries, [])

    reject(new Error('upstream failed after logout'))
    const result = await pending
    assert.equal(result.ok, false)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(host.service.getSnapshot({ now: Date.now() }).entries, [])
  } finally {
    await host.dispose()
  }
})
