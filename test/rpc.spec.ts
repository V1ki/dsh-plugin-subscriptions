/**
 * Unit tests for the `/subscriptions-auth` `image` endpoint: payload
 * validation, the base64 round trip through a fake attachment store, and the
 * no-service / read-failure error results. Drives the real plugin wiring with
 * a fake host connection; DSH_HOME is redirected to a temp dir. Also covers
 * the `status` endpoint degrading per provider when one store entry is corrupt.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { SubscriptionsRpcHandler as ConnectionRpcHandler } from '../src/auth/rpc.js'
import type { RpcResult } from '../src/compat.js'
import { createFakeConnection } from './fake-connection.js'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'router-rpc-test-'))

// Imports after the env override so the store path resolves under the temp home.
const plugin = await import('../src/index.js')

interface FakeStore {
  readImage(ref: unknown, signal?: AbortSignal): Promise<{ ref: unknown; data: Uint8Array }>
}

/** Mount the plugin with fake llm/connection (and optional attachments); return the RPC handler. */
async function mount(attachments?: FakeStore, provider: 'codex' | 'grok' = 'codex'): Promise<ConnectionRpcHandler> {
  const ctx = new Context()
  ctx.provide('llm', { registerAdapter: () => Object.assign(() => {}, { replace: () => {} }) })
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  if (attachments !== undefined) ctx.provide('attachments', attachments)
  ctx.plugin(plugin, { providers: [provider] })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(fake.registered(), 'the subscriptions-auth routes were registered')
  return fake.handler
}

const REF = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 2, width: 1, height: 1 }

async function call(
  handler: ConnectionRpcHandler,
  payload: unknown,
): Promise<RpcResult<unknown>> {
  return handler('image', payload, new AbortController().signal)
}

test('image endpoint: base64 round trip through the attachment store', async () => {
  const seen: unknown[] = []
  const handler = await mount({
    readImage: (ref) => {
      seen.push(ref)
      return Promise.resolve({ ref, data: new Uint8Array([104, 105]) })
    },
  })
  const result = await call(handler, REF)
  assert.deepEqual(result, { ok: true, value: { mediaType: 'image/png', dataBase64: 'aGk=' } })
  assert.deepEqual(seen, [REF], 'the full validated reference reaches readImage')
})

test('image endpoint: no attachment service → internal error result', async () => {
  const handler = await mount()
  const result = await call(handler, REF)
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.error.code, 'internal')
    assert.match(result.error.message, /no attachment service/)
  }
})

test('image endpoint: read failure → internal error result with the message', async () => {
  const handler = await mount({
    readImage: () => Promise.reject(new Error('digest mismatch')),
  })
  const result = await call(handler, REF)
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.error.code, 'internal')
    assert.match(result.error.message, /digest mismatch/)
  }
})

test('image endpoint: payload validation', async () => {
  const handler = await mount({ readImage: () => Promise.reject(new Error('unused')) })
  const bad = [
    [{}, /attachmentId/],
    [{ ...REF, attachmentId: '' }, /attachmentId/],
    [{ ...REF, mediaType: 'image/tiff' }, /mediaType/],
    [{ ...REF, bytes: 0 }, /bytes/],
    [{ ...REF, width: 1.5 }, /width/],
    [{ ...REF, name: 7 }, /name/],
    ['nope', /object/],
  ] as const
  for (const [payload, pattern] of bad) {
    const result = await call(handler, payload)
    assert.equal(result.ok, false, JSON.stringify(payload))
    if (!result.ok) {
      assert.equal(result.error.code, 'bad-request')
      assert.match(result.error.message, pattern)
    }
  }
})

test('video endpoint: base64 round trip from the videos directory', async () => {
  const videosDir = join(process.env.DSH_HOME as string, 'plugins', 'subscriptions', 'videos')
  mkdirSync(videosDir, { recursive: true })
  writeFileSync(join(videosDir, 'clip.mp4'), Buffer.from('hi'))
  const handler = await mount()
  const result = await handler('video', { name: 'clip.mp4' }, new AbortController().signal)
  assert.deepEqual(result, { ok: true, value: { mediaType: 'video/mp4', dataBase64: 'aGk=' } })
})

test('video endpoint: name validation and missing file', async () => {
  const handler = await mount()
  const bad = [
    {},
    { name: '' },
    { name: 'clip.webm' },
    { name: '../escape.mp4' },
    { name: 'a/b.mp4' },
    'nope',
  ]
  for (const payload of bad) {
    const result = await handler('video', payload, new AbortController().signal)
    assert.equal(result.ok, false, JSON.stringify(payload))
    if (!result.ok) assert.equal(result.error.code, 'bad-request')
  }
  const missing = await handler('video', { name: 'absent.mp4' }, new AbortController().signal)
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.error.code, 'internal')
})

test('speed endpoints: per-session tier round trip and payload validation', async () => {
  const handler = await mount()
  const signal = new AbortController().signal
  // Logged out and undiscovered: standard tier, no fast-capable models.
  assert.deepEqual(await handler('speed', { sessionId: 's1' }, signal), {
    ok: true,
    value: { tier: 'standard', fastModels: [] },
  })
  assert.deepEqual(await handler('setSpeed', { sessionId: 's1', tier: 'fast' }, signal), {
    ok: true,
    value: { ok: true },
  })
  assert.deepEqual(await handler('speed', { sessionId: 's1' }, signal), {
    ok: true,
    value: { tier: 'fast', fastModels: [] },
  })
  // Another session is unaffected; Standard is an explicit session choice.
  assert.deepEqual(await handler('speed', { sessionId: 's2' }, signal), {
    ok: true,
    value: { tier: 'standard', fastModels: [] },
  })
  await handler('setSpeed', { sessionId: 's1', tier: 'standard' }, signal)
  assert.deepEqual(await handler('speed', { sessionId: 's1' }, signal), {
    ok: true,
    value: { tier: 'standard', fastModels: [] },
  })

  const bad = [
    ['speed', {}, /sessionId/],
    ['speed', 'nope', /object/],
    ['setSpeed', { sessionId: 's1' }, /tier/],
    ['setSpeed', { sessionId: 's1', tier: 'ludicrous' }, /tier/],
  ] as const
  for (const [endpoint, payload, pattern] of bad) {
    const result = await handler(endpoint, payload, signal)
    assert.equal(result.ok, false, JSON.stringify(payload))
    if (!result.ok) {
      assert.equal(result.error.code, 'bad-request')
      assert.match(result.error.message, pattern)
    }
  }
})

test('cooldown RPC: a failed save preserves both live pools and a later save can still succeed', async t => {
  const { PoolHealthRegistry } = await import('../src/providers/pool-health.js')
  const handler = await mount(undefined, 'grok')
  const signal = new AbortController().signal
  const save = (enabled: boolean) => handler('setPoolCooldown', { enabled }, signal)
  const status = async () => {
    const result = await handler('status', {}, signal)
    assert.ok(result.ok)
    return (result.value as { poolCooldown: boolean }).poolCooldown
  }
  const changes = t.mock.method(PoolHealthRegistry.prototype, 'setEnabled')
  const path = join(process.env.DSH_HOME as string, 'plugins', 'subscriptions', 'pool-cooldown.json')
  // A directory at the destination makes rename fail even when tests run as root.
  mkdirSync(path, { recursive: true })
  try {
    assert.equal((await save(false)).ok, false)
    assert.equal(await status(), true)
    assert.equal(changes.mock.callCount(), 0, 'even a temporary disable would clear existing cooldowns')
  } finally {
    rmdirSync(path)
  }
  assert.equal((await save(false)).ok, true)
  assert.equal(await status(), false)
  const pools = new Set(changes.mock.calls.map(call => {
    assert.ok(call.this instanceof PoolHealthRegistry)
    return call.this
  }))
  assert.equal(pools.size, 2, 'chat and images')
  for (const pool of pools) {
    pool.markUnavailable('member', 60_000, 'SERVER')
    assert.equal(pool.isAvailable('member'), true)
  }
  assert.equal((await save(true)).ok, true)
  assert.equal(await status(), true)
  for (const pool of pools) {
    pool.markUnavailable('member', 60_000, 'SERVER')
    assert.equal(pool.isAvailable('member'), false)
  }
})

test('status endpoint: one corrupt provider entry degrades alone, others still report', async () => {
  // The exact corruption seen in the wild: empty tokens under a claude key.
  // Before the fix this rejected the WHOLE status call and the UI sat on
  // "Checking…" forever with every provider blind.
  const { mkdirSync: mkDir } = await import('node:fs')
  const home = process.env.DSH_HOME as string
  mkDir(join(home, 'plugins', 'subscriptions'), { recursive: true })
  writeFileSync(join(home, 'plugins', 'subscriptions', 'auth.json'), JSON.stringify({
    codex: { default: 'acct-1', accounts: { 'acct-1': {
      accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600_000, accountId: 'acct-1',
    } } },
    claude: { default: 'corrupt', accounts: { corrupt: { accessToken: '', refreshToken: '', expiresAt: 0 } } },
  }), { mode: 0o600 })
  const handler = await mount()
  const result = await handler('status', {}, new AbortController().signal)
  assert.ok(result.ok, 'the status call itself must succeed')
  if (!result.ok) return
  const providers = (result.value as { providers: Record<string, { accounts: unknown[]; detail?: string }> }).providers
  assert.equal(providers.codex.accounts.length, 1, 'codex still reports its account')
  assert.equal(providers.claude.accounts.length, 0, 'the corrupt claude entry is skipped')
})
