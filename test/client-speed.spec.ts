import './host-ui-hook.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import { en, zh, type SubscriptionsKey } from '../src/client/locales.js'
const {
  createSpeedLoader, createSpeedSetter, fastDescriptionKey,
  nextSpeedTier, speedCurrentLabel, speedTierName, SpeedSelect, SpeedToggleButton,
} = await import('../src/client/SpeedSelect.js')

const tEn = (key: SubscriptionsKey, params: Record<string, unknown> = {}) =>
  en[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
const tZh = (key: SubscriptionsKey, params: Record<string, unknown> = {}) =>
  zh[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))

test('Speed selector resolves a child default for the current model and rechecks model switches', async () => {
  const requests: unknown[] = []
  const connection = { rpc: { call: async (_channel: string, _endpoint: string, payload: { model?: string }) => {
    requests.push(payload)
    return { ok: true, value: { tier: payload.model === 'fast-model' ? 'fast' : 'standard', fastModels: ['fast-model'] } }
  } } } as unknown as ConnectionHandle
  let current = { provider: 'codex', model: 'fast-model' }
  const load = createSpeedLoader(connection, () => ({ directoryFor: id => {
    assert.equal(id, 'child')
    return { load: async () => ({ current }) }
  } }), 'child')
  assert.deepEqual(await load(), { visible: true, tier: 'fast', model: 'fast-model', provider: 'codex' })
  current = { provider: 'codex', model: 'plain-model' }
  assert.deepEqual(await load(), { visible: false, tier: 'standard' })
  current = { provider: 'claude', model: 'fast-model' }
  assert.deepEqual(await load(), { visible: true, tier: 'fast', model: 'fast-model', provider: 'claude' })
  current = { provider: 'grok', model: 'fast-model' }
  assert.deepEqual(await load(), { visible: false, tier: 'standard' })
  assert.deepEqual(requests, [
    { sessionId: 'child', model: 'fast-model' },
    { sessionId: 'child', model: 'plain-model' },
    { sessionId: 'child', model: 'fast-model' },
    { sessionId: 'child' },
  ])
  assert.deepEqual(await createSpeedLoader(connection, () => undefined, 'unknown')(), { visible: false, tier: 'standard' })
})

test('Speed setter captures the selected Codex or Claude model for durable per-model choices', async () => {
  const requests: unknown[] = []
  const connection = { rpc: { call: async (_channel: string, _endpoint: string, payload: unknown) => {
    requests.push(payload)
    return { ok: true, value: { ok: true } }
  } } } as unknown as ConnectionHandle
  let current = { provider: 'codex', model: 'first' }
  const set = createSpeedSetter(connection, 'session', () => ({ directoryFor: () => ({ load: async () => ({ current }) }) }))
  assert.equal(await set('fast'), true)
  current = { provider: 'codex', model: 'second' }
  assert.equal(await set('fast', 'first'), false) // stale menu must never write the new model
  assert.equal(await set('standard'), true)
  current = { provider: 'claude', model: 'claude-opus-5-5' }
  assert.equal(await set('fast'), true)
  current = { provider: 'grok', model: 'first' }
  assert.equal(await set('fast'), false)
  assert.deepEqual(requests, [
    { sessionId: 'session', tier: 'fast', model: 'first' },
    { sessionId: 'session', tier: 'standard', model: 'second' },
    { sessionId: 'session', tier: 'fast', model: 'claude-opus-5-5' },
  ])
})

test('Claude fast tier describes its usage-credit billing; Codex keeps its own copy', async () => {
  assert.equal(fastDescriptionKey('fast', 'claude'), 'speedFastDescriptionClaude')
  assert.equal(fastDescriptionKey('fast', 'codex'), 'speedFastDescription')
  assert.equal(fastDescriptionKey('fast', undefined), 'speedFastDescription')
  assert.equal(fastDescriptionKey('standard', 'claude'), 'speedStandardDescription')
})

test('Speed loader rejects a stale model result rather than publishing it after a switch', async () => {
  let current = { provider: 'codex', model: 'a' }
  let release!: () => void
  const started = new Promise<void>(done => { release = done })
  let respond!: () => void
  const response = new Promise<void>(done => { respond = done })
  const connection = { rpc: { call: async () => {
    release()
    await response
    return { ok: true, value: { tier: 'fast', fastModels: ['a', 'b'] } }
  } } } as unknown as ConnectionHandle
  const load = createSpeedLoader(connection, () => ({ directoryFor: () => ({ load: async () => ({ current }) }) }), 'session')
  const pending = load()
  await started
  current = { provider: 'codex', model: 'b' }
  respond()
  await assert.rejects(pending, /Model changed/)
})

test('speed tooltip and tier helpers localize Standard/Fast in English and Chinese', () => {
  assert.equal(nextSpeedTier('standard'), 'fast')
  assert.equal(nextSpeedTier('fast'), 'standard')
  assert.equal(speedTierName('standard', tEn), 'Standard')
  assert.equal(speedTierName('fast', tEn), 'Fast')
  assert.equal(speedTierName('standard', tZh), '标准')
  assert.equal(speedTierName('fast', tZh), '快速')
  assert.equal(speedCurrentLabel('standard', tEn), 'Current speed: Standard')
  assert.equal(speedCurrentLabel('fast', tEn), 'Current speed: Fast')
  assert.equal(speedCurrentLabel('standard', tZh), '当前速度：标准')
  assert.equal(speedCurrentLabel('fast', tZh), '当前速度：快速')
  assert.match(en.speedCurrent, /\{tier\}/)
  assert.match(zh.speedCurrent, /\{tier\}/)
  assert.match(zh.speedCurrent, /[\u4e00-\u9fff]/)
})

test('lightning SpeedToggleButton renders outline/filled states and bilingual tooltips', () => {
  const standard = renderToStaticMarkup(createElement(SpeedToggleButton, {
    tier: 'standard', onToggle() {}, t: tEn,
  }))
  assert.match(standard, /class="dsh-subscription-speed-toggle"/)
  assert.match(standard, /data-speed-tier="standard"/)
  assert.match(standard, /aria-pressed="false"/)
  assert.match(standard, /title="Current speed: Standard"/)
  assert.match(standard, /aria-label="Current speed: Standard"/)
  assert.match(standard, /<svg[^>]*style="fill:none"/)
  assert.doesNotMatch(standard, /role="menu"|速度 ·|Speed ·/)

  const fast = renderToStaticMarkup(createElement(SpeedToggleButton, {
    tier: 'fast', onToggle() {}, t: tEn,
  }))
  assert.match(fast, /data-speed-tier="fast"/)
  assert.match(fast, /aria-pressed="true"/)
  assert.match(fast, /title="Current speed: Fast"/)
  assert.match(fast, /aria-label="Current speed: Fast"/)
  assert.match(fast, /<svg[^>]*style="fill:currentColor"/)

  const zhStandard = renderToStaticMarkup(createElement(SpeedToggleButton, {
    tier: 'standard', onToggle() {}, t: tZh,
  }))
  assert.match(zhStandard, /title="当前速度：标准"/)
  assert.match(zhStandard, /aria-label="当前速度：标准"/)
  const zhFast = renderToStaticMarkup(createElement(SpeedToggleButton, {
    tier: 'fast', onToggle() {}, t: tZh,
  }))
  assert.match(zhFast, /title="当前速度：快速"/)
  assert.match(zhFast, /aria-label="当前速度：快速"/)

  const busy = renderToStaticMarkup(createElement(SpeedToggleButton, {
    tier: 'fast', busy: true, onToggle() {}, t: tEn,
  }))
  assert.match(busy, /aria-disabled="true"/)
})

test('lightning toggle onToggle flips Standard ↔ Fast and refreshes tooltip copy', () => {
  const clicks: Array<'standard' | 'fast'> = []
  function Harness({ t }: { t: typeof tEn }) {
    const [tier, setTier] = useState<'standard' | 'fast'>('standard')
    return createElement(SpeedToggleButton, {
      tier,
      t,
      onToggle: () => {
        const next = nextSpeedTier(tier)
        clicks.push(next)
        setTier(next)
      },
    })
  }

  // Server render captures the initial Standard state; client-like toggles are
  // exercised through the same nextSpeedTier path the button's onClick uses.
  assert.match(renderToStaticMarkup(createElement(Harness, { t: tEn })), /data-speed-tier="standard"/)
  assert.match(renderToStaticMarkup(createElement(Harness, { t: tEn })), /Current speed: Standard/)

  let tier: 'standard' | 'fast' = 'standard'
  const toggle = () => { tier = nextSpeedTier(tier); clicks.push(tier) }
  toggle()
  assert.equal(tier, 'fast')
  assert.equal(speedCurrentLabel(tier, tEn), 'Current speed: Fast')
  assert.equal(speedCurrentLabel(tier, tZh), '当前速度：快速')
  assert.match(renderToStaticMarkup(createElement(SpeedToggleButton, {
    tier, onToggle: toggle, t: tEn,
  })), /data-speed-tier="fast".*Current speed: Fast|title="Current speed: Fast"/s)
  toggle()
  assert.equal(tier, 'standard')
  assert.equal(speedCurrentLabel(tier, tZh), '当前速度：标准')
  assert.deepEqual(clicks, ['fast', 'standard'])
})

test('SpeedSelect stays hidden without inject face or before a visible load', () => {
  assert.equal(renderToStaticMarkup(createElement(SpeedSelect, {} as never)), '')
  // Without a completed load (useEffect does not run under renderToStaticMarkup),
  // the control remains unmounted even when inject callbacks are present.
  assert.equal(renderToStaticMarkup(createElement(SpeedSelect, {
    loadSpeed: async () => ({ visible: true, tier: 'fast' as const, model: 'm', provider: 'codex' }),
    setSpeed: async () => true,
    t: tEn,
  } as never)), '')
})

test('unsupported models keep the loader visibility gate closed', async () => {
  const connection = { rpc: { call: async () => ({
    ok: true, value: { tier: 'fast', fastModels: ['fast-model'] },
  }) } } as unknown as ConnectionHandle
  for (const current of [
    { provider: 'grok', model: 'fast-model' },
    { provider: 'codex', model: 'plain-model' },
    null,
  ] as const) {
    const load = createSpeedLoader(connection, () => ({
      directoryFor: () => ({ load: async () => ({ current }) }),
    }), 'session')
    assert.equal((await load()).visible, false)
  }
})
