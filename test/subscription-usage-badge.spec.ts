import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { registerHooks } from 'node:module'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
// The host primitives ship CSS modules; Node needs only their empty class map
// for these pure-logic / server-render tests, not a browser stylesheet loader.
const css = registerHooks({ load(url, context, nextLoad) {
  return url.endsWith('.css')
    ? { format: 'module', source: 'export default {}', shortCircuit: true }
    : nextLoad(url, context)
} })
const { AccountUsageDetails, AccountWindows, CodexExhaustionNotice, compactSegment, createCurrentModelReader, enabledBadgeRoster, previewWindows,
  collapsedDisplays, expandedDisplays, retainSubscriptionSelection, SubscriptionUsageBadge, usageBadgeIcon, compactQuotaRows, budgetTargetRemaining, budgetTargetTone, compactQuotaColor } = await import('../src/client/SubscriptionUsageBadge.js')
const { ImageGenerateToolview } = await import('../src/client/ImageGenerateToolview.js')
const { VideoGenerateToolview } = await import('../src/client/VideoGenerateToolview.js')
const { latestSubagentSubscriptionModel, SubagentSubscriptionUsageBadge } =
  await import('../src/client/SubagentSubscriptionUsageBadge.js')
css.deregister()
import type { ProviderUsageDisplay } from '../src/client/SubscriptionUsageBadge.js'
import type { UsageWindow } from '../src/client/SubscriptionsSection.js'
import { en, zh } from '../src/client/locales.js'

test('media tool views render the preparing phase before arguments are available', () => {
  for (const [Component, name] of [[ImageGenerateToolview, 'image_generate'], [VideoGenerateToolview, 'video_generate']] as const) {
    // `args` is required on every tool-call head since DSH 0.2.1-rc.2; EMPTY is
    // the honest view for a call whose arguments have not arrived yet.
    const block = {
      phase: 'preparing' as const, callId: 'media-call', name, turn: 0, step: 0, time: 0,
      subCalls: [], args: PartialArguments.EMPTY,
    }
    const html = renderToStaticMarkup(createElement(Component, { block }))
    assert.ok(html.includes(name))
  }
})

test('media views observe streaming prompt updates and settled arguments', () => {
  for (const [Component, name] of [[ImageGenerateToolview, 'image_generate'], [VideoGenerateToolview, 'video_generate']] as const) {
    const args = new PartialArguments()
    const block = { phase: 'preparing' as const, callId: 'media-call', name, turn: 0, step: 0, time: 0, subCalls: [], args }
    const render = () => renderToStaticMarkup(createElement(Component, { block }))
    assert.match(render(), new RegExp(name))
    args.append('{"prompt":"Hello')
    assert.equal(args.refresh(), true)
    assert.match(render(), /Hello/)
    args.append(' world","referenceImages":[{},{}]}')
    assert.equal(args.refresh(), true)
    assert.match(render(), /Hello world/)
    if (name === 'image_generate') assert.match(render(), /\(2 ref\)/)
    const settled = { kind: 'tool-result' as const, seq: 1, time: 0, callId: 'media-call', name,
      args: PartialArguments.fromObject({ prompt: 'Finished', referenceImages: [{}, {}] }),
      call: null, callTime: null, content: [], subCalls: [], isError: false }
    assert.match(renderToStaticMarkup(createElement(Component, { block: settled })), /Finished/)
  }
})

test('media views support legacy calls without argument views', () => {
  for (const [Component, name] of [[ImageGenerateToolview, 'image_generate'], [VideoGenerateToolview, 'video_generate']] as const) {
    const raw = JSON.stringify({ prompt: 'Legacy prompt', referenceImages: [{}, {}] })
    const start = { phase: 'start', callId: 'legacy', name, turn: 0, step: 0, time: 0, subCalls: [], argsRaw: raw }
    const result = { kind: 'tool-result', seq: 1, time: 0, callId: 'legacy', name,
      call: { name, argsRaw: raw }, callTime: 0, content: [], subCalls: [], isError: false }
    for (const legacy of [start, result]) {
      const block = legacy as unknown as NonNullable<Parameters<typeof ImageGenerateToolview>[0]['block']>
      const html = renderToStaticMarkup(createElement(Component, { block }))
      assert.match(html, /Legacy prompt/)
      if (name === 'image_generate') assert.match(html, /\(2 ref\)/)
    }
    const malformed = { ...start, argsRaw: 'invalid raw\nsecond line' } as unknown as NonNullable<Parameters<typeof ImageGenerateToolview>[0]['block']>
    assert.match(renderToStaticMarkup(createElement(Component, { block: malformed })), /invalid raw/)
  }
})

const windows: UsageWindow[] = Array.from({ length: 60 }, (_, i) => ({
  kind: 'other', scope: `gemini-model-${i}`, usedPercent: i,
}))
function display(provider: ProviderUsageDisplay['provider'] = 'grok', values = windows): ProviderUsageDisplay {
  return { provider, name: provider === 'grok' ? 'Grok' : 'Codex', accounts: [
    { key: 'default', isDefault: true, windows: values },
  ] }
}

test('Codex exhaustion notice renders localized credits and reset guidance only for all displayed exhausted accounts', () => {
  const d = display('codex', [{ kind: 'weekly', usedPercent: 100 }])
  d.accounts.push({ key: 'second', isDefault: false, windows: [{ kind: 'session', usedPercent: 105 }] })
  for (const dictionary of [en, zh]) {
    const translate = (key: keyof typeof en) => dictionary[key]
    const render = () => renderToStaticMarkup(createElement(CodexExhaustionNotice, { display: d, translate }))
    assert.match(render(), /role="status"/)
    assert.ok(render().includes(dictionary.usageBadgeAllCodexExhausted))
    d.accounts[0]!.usage = { supported: true, credits: { hasCredits: true, unlimited: false, balance: '12.5' } }
    assert.ok(render().includes(dictionary.usageBadgeCodexCreditsFallback))
    assert.ok(!render().includes(dictionary.usageBadgeAllCodexExhausted))
    d.accounts[0]!.usage = { supported: true, credits: { hasCredits: true, unlimited: false, balance: '0' } }
    assert.ok(render().includes(dictionary.usageBadgeAllCodexExhausted))
    delete d.accounts[0]!.usage
    d.accounts[1]!.windows[0]!.usedPercent = 99.99
    assert.equal(render(), '', 'do not treat rounded 100% as exhaustion')
    d.accounts[1]!.windows[0]!.usedPercent = Infinity
    assert.equal(render(), '', 'non-finite telemetry is unknown, not exhaustion')
    d.accounts[1]!.windows = []
    assert.equal(render(), '', 'unknown usage is not known exhaustion')
    d.accounts[1]!.windows = [{ kind: 'session', usedPercent: 105 }]
  }
  assert.equal(renderToStaticMarkup(createElement(CodexExhaustionNotice, {
    display: display('claude', [{ kind: 'weekly', usedPercent: 100 }]), translate: key => en[key],
  })), '')
})

test('the compact readout drops window labels, freshness, overflow and credits', () => {
  const d = display('codex', [{ kind: 'session', usedPercent: 13 }, { kind: 'weekly', usedPercent: 25 }])
  d.accounts[0]!.usage = { supported: true, stale: true, fetchedAt: 1, credits: { hasCredits: true, unlimited: false, balance: '12.5' } }
  const label = compactSegment(d)
  assert.equal(label, 'Codex · 13% used / 25% used')
  assert.doesNotMatch(label, /Default account|Listed account|stale|credits|\+/)
  assert.ok(compactSegment(display('codex')).length < 40, 'a long catalogue never widens the pill')
})

test('compact summary counts signed-in accounts without aggregating their percentages', () => {
  const d = display('codex', [{ kind: 'session', usedPercent: 13 }, { kind: 'weekly', usedPercent: 25 }])
  d.accounts.unshift({ key: 'other', isDefault: false, windows: [{ kind: 'session', usedPercent: 99 }] })
  assert.equal(compactSegment(d), 'Codex · 2 signed-in accounts')
  assert.equal(compactSegment(display('codex', [
    { kind: 'session', usedPercent: 13 }, { kind: 'weekly', usedPercent: 25 }, { kind: 'weekly', usedPercent: 40 },
  ])), 'Codex · 13% used / 25% used', 'extra windows are counted in the dialog, never on the pill')
})

test('preview promotes current-model windows without losing, merging, or mutating data', () => {
  const original = structuredClone(windows)
  const { shown, hidden } = previewWindows(windows, 'gemini-model-59')
  assert.equal(shown.length, 4)
  assert.equal(hidden.length, 56)
  assert.equal(shown[0]?.scope, 'gemini-model-59')
  assert.equal(new Set([...shown, ...hidden]).size, 60)
  assert.deepEqual(windows, original)
  assert.deepEqual(previewWindows([]), { shown: [], hidden: [] })
  assert.deepEqual(previewWindows(windows.slice(0, 2)).hidden, [])
})

test('rendered account keeps other windows in a closed native disclosure with localized labels', () => {
  for (const dictionary of [en, zh]) {
    const translate = (key: keyof typeof en, params?: Record<string, unknown>) =>
      dictionary[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
    const html = renderToStaticMarkup(createElement(AccountWindows, { windows, model: 'gemini-model-59', translate }))
    assert.ok(html.includes('<details'))
    assert.ok(!html.includes('open=""'))
    assert.ok(html.includes(translate('usageBadgeMoreWindows', { count: 56 })))
    assert.ok(html.includes(translate('usageBadgeCurrent')))
    assert.ok(html.indexOf('gemini-model-59') < html.indexOf('<details'))
    assert.ok(html.includes('gemini-model-58'))
  }
})

test('expanded badge renders Kimi and Qwen balances, monthly labels and the Qwen link prompt', () => {
  for (const dictionary of [en, zh]) {
    const translate = (key: keyof typeof en, params?: Record<string, unknown>) =>
      dictionary[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
    const monthly = { kind: 'other', usedPercent: 25, durationMs: 30 * 24 * 60 * 60_000 } as const
    const html = renderToStaticMarkup(createElement(AccountWindows, {
      windows: [monthly, { ...monthly, label: 'Code' }], model: 'k3', translate,
    }))
    assert.ok(html.includes(`>${dictionary.usageMonthly}</dt>`))
    assert.ok(html.includes(`>${dictionary.usageMonthly} · Code</dt>`))
    const kimi = renderToStaticMarkup(createElement(AccountUsageDetails, {
      provider: 'kimi', failed: false, translate,
      usage: { supported: true, credits: { hasCredits: true, unlimited: false, balance: '0.01', unit: 'currency', currency: 'CNY' } },
    }))
    assert.ok(kimi.includes(translate('balanceCurrency', { balance: '0.01', currency: 'CNY' })))
    const qwen = renderToStaticMarkup(createElement(AccountUsageDetails, {
      provider: 'qwen', failed: false, translate,
      usage: { supported: true, credits: { hasCredits: true, unlimited: false, balance: '800' } },
    }))
    assert.ok(qwen.includes(translate('creditsBalance', { balance: '800' })))
    const unlinked = renderToStaticMarkup(createElement(AccountUsageDetails, {
      provider: 'qwen', failed: false, translate, usage: { supported: false },
    }))
    assert.ok(unlinked.includes(dictionary.qwenQuotaShort))
  }
})

test('provider ordering stays independent from model-window filtering', () => {
  const all = [display('codex'), display()]
  assert.deepEqual(collapsedDisplays(all, 'grok'), [all[1]])
  assert.deepEqual(expandedDisplays(all, 'grok'), [all[1], all[0]])
  assert.deepEqual(collapsedDisplays(all, undefined), [])
  assert.deepEqual(collapsedDisplays(all, 'deepseek'), [])
  assert.deepEqual(collapsedDisplays(all, 'google-ai-ultra'), [])
})

test('a non-subscription model clears the badge instead of keeping the last subscription', () => {
  const codex = { provider: 'codex', model: 'gpt-test' }
  const grok = { provider: 'grok', model: 'gemini-model-59' }
  const api = { provider: 'deepseek', model: 'deepseek-chat' }
  assert.equal(retainSubscriptionSelection(undefined, api), undefined)
  assert.equal(retainSubscriptionSelection(undefined, undefined), undefined)
  assert.equal(retainSubscriptionSelection(undefined, codex), codex)
  assert.equal(retainSubscriptionSelection(codex, api), undefined, 'an API model drops the pill')
  assert.equal(retainSubscriptionSelection(codex, grok), grok)
  assert.equal(retainSubscriptionSelection(grok, api), undefined, 'switching away from a subscription drops the pill')
  assert.equal(retainSubscriptionSelection(grok, undefined), grok, 'an unreadable model keeps the pill instead of flickering')
  assert.deepEqual(collapsedDisplays([display('codex'), display()], retainSubscriptionSelection(grok, api)?.provider).map(d => d.provider), [])
  assert.deepEqual(collapsedDisplays([display('codex')], grok.provider), [])
  assert.deepEqual(collapsedDisplays([display('codex'), display('grok')], retainSubscriptionSelection(grok, undefined)?.provider).map(d => d.provider), ['grok'])
})

test('data icon supports both DSH export names without requiring either named import', () => {
  const modern = () => createElement('svg', { 'data-version': 'modern' })
  const legacy = () => createElement('svg', { 'data-version': 'legacy' })
  assert.equal(usageBadgeIcon({ IconDataOutlineRegular: modern, IconDataOutline16: legacy }), modern)
  assert.equal(usageBadgeIcon({ IconDataOutlineRegular: modern }), modern)
  assert.equal(usageBadgeIcon({ IconDataOutline16: legacy }), legacy)
  assert.match(renderToStaticMarkup(createElement(usageBadgeIcon({ IconDataOutlineRegular: modern }))), /data-version="modern"/)
  assert.equal(renderToStaticMarkup(createElement(usageBadgeIcon({}))), '')
})

test('model reader observes switches within the same provider and handles missing directories', async () => {
  let model = 'one'
  const read = createCurrentModelReader(() => ({ directoryFor: sessionId => {
    assert.equal(sessionId, 'session')
    return { load: async () => ({ current: { provider: 'grok', model } }) }
  } }), 'session')
  assert.deepEqual(await read(), { provider: 'grok', model: 'one' })
  model = 'two'
  assert.deepEqual(await read(), { provider: 'grok', model: 'two' })
  assert.equal(await createCurrentModelReader(() => undefined, 'session')(), undefined)
  assert.equal(await createCurrentModelReader(() => ({ directoryFor: () => ({ load: async () => ({ current: null }) }) }), 'session')(), undefined)
})

test('the compact readout keeps the percentage mode and unknown values, and leaves source detail to the dialog', () => {
  const d = display('claude', [{ kind: 'weekly', scope: 'Opus', usedPercent: 28 }])
  d.name = 'Claude'
  d.accounts[0]!.isDefault = false
  d.accounts[0]!.usage = { supported: true, stale: true, fetchedAt: 1 }
  assert.equal(compactSegment(d, undefined, 'remaining'), 'Claude · 72% remaining')
  d.accounts[0]!.windows[0]!.usedPercent = NaN
  assert.equal(compactSegment(d, undefined, 'remaining'), 'Claude · Unknown quota')
  assert.doesNotMatch(compactSegment(d, undefined, 'remaining'), /100%/)
  d.accounts.push({ key: 'unknown', isDefault: false, windows: [] })
  assert.match(compactSegment(d), /2 signed-in accounts/)
  assert.doesNotMatch(compactSegment(d), /%/)
})

function turnTail(anchorSeq: number, routes: { provider: string; model: string }[] | undefined) {
  return { kind: 'turn-tail', anchorSeq, data: { tokenUsage: { routes } } }
}

const previousRoute = { provider: 'claude', model: 'claude-opus-5-5' }
const latestRoute = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }

test('subagent badge uses the last route of the highest-sequence turn-tail regardless of node order', () => {
  const nodes = [
    turnTail(200, [previousRoute, latestRoute]),
    { ...turnTail(300, [previousRoute]), kind: 'message' },
    turnTail(100, [previousRoute]),
  ]
  assert.deepEqual(latestSubagentSubscriptionModel({ nodes: { values: () => nodes } }), latestRoute)
})

test('missing or empty route fields never fall back to an earlier route or turn', () => {
  assert.equal(latestSubagentSubscriptionModel(null), undefined)
  for (const routes of [undefined, [], [previousRoute, { ...latestRoute, provider: '' }],
    [previousRoute, { ...latestRoute, model: '' }]]) {
    const nodes = [turnTail(1, [previousRoute]), turnTail(2, routes)]
    assert.equal(latestSubagentSubscriptionModel({ nodes: { values: () => nodes } }), undefined)
  }
})

function renderHeader(subagent: object | null | undefined, origin: string) {
  const selections: unknown[] = []
  const props = {
    sessionId: 'session',
    useSession: (select: (snapshot: unknown) => unknown) => select({ subagent }),
    useSessions: (select: (state: unknown) => unknown) => select({ byId: { session: { origin } } }),
    useConversation: (select: (state: unknown) => unknown) => {
      const chat = { nodes: { values: () => [turnTail(1, [previousRoute])] } }
      const key = select({ views: new Map([['chat', chat]]) })
      selections.push(key)
      return key
    },
  } as unknown as Parameters<typeof SubagentSubscriptionUsageBadge>[0]
  const html = renderToStaticMarkup(createElement(SubagentSubscriptionUsageBadge, props))
  return { html, selections }
}

test('root headers skip the conversation hook on current and older hosts', () => {
  for (const subagent of [null, undefined]) {
    assert.deepEqual(renderHeader(subagent, 'root'), { html: '', selections: [] })
  }
})

test('addressed and listed subagents mount the inner badge with a primitive route selector', () => {
  for (const { selections } of [renderHeader({}, 'root'), renderHeader(undefined, 'subagent')]) {
    assert.equal(selections.length, 1)
    assert.equal(typeof selections[0], 'string')
  }
})

test('an invisible badge reserves a seat only in the composer dock', () => {
  assert.equal(renderToStaticMarkup(createElement(SubscriptionUsageBadge, { headerPlacement: true })), '')
  assert.match(renderToStaticMarkup(createElement(SubscriptionUsageBadge, {})), /<span[^>]*aria-hidden/)
})

test('Compact rows show only the default account shared windows as remaining quotas', () => {
  const d = display('claude', [
    { kind: 'weekly', usedPercent: 57, resetsAt: 1_900_000_000_000 },
    { kind: 'session', usedPercent: 25, resetsAt: 1_800_000_000_000 },
    { kind: 'weekly', scope: 'Fable', usedPercent: 9 },
  ])
  d.accounts.unshift({ key: 'other', isDefault: false,
    windows: [{ kind: 'session', usedPercent: 99 }, { kind: 'weekly', usedPercent: 100 }] })
  assert.deepEqual(compactQuotaRows(d), [
    { kind: 'session', shortLabel: '5h', usedPercent: 25, remainingPercent: 75, resetsAt: 1_800_000_000_000 },
    { kind: 'weekly', shortLabel: '7d', usedPercent: 57, remainingPercent: 43, resetsAt: 1_900_000_000_000 },
  ])
  assert.deepEqual(compactQuotaRows(display('google-ai-ultra', [{ kind: 'weekly', scope: 'Gemini', usedPercent: 20 }])), [])
  assert.deepEqual(compactQuotaRows(display('codex', [{ kind: 'session', usedPercent: 110 }, { kind: 'weekly', usedPercent: -4 }])), [
    { kind: 'session', shortLabel: '5h', usedPercent: 100, remainingPercent: 0 },
    { kind: 'weekly', shortLabel: '7d', usedPercent: 0, remainingPercent: 100 },
  ])
})

test('compact bars exclude nonstandard durations before picking a shared window', () => {
  const hour = 3600_000
  const d = display('kimi', [
    { kind: 'session', durationMs: 2 * hour, usedPercent: 12 },
    { kind: 'weekly', durationMs: 14 * 24 * hour, usedPercent: 34 },
    { kind: 'session', durationMs: 0, usedPercent: 11 },
    { kind: 'weekly', durationMs: NaN, usedPercent: 22 },
  ])
  assert.deepEqual(compactQuotaRows(d), [])
  d.accounts[0]!.windows.push(
    { kind: 'session', durationMs: 5 * hour - 1_000, usedPercent: 56 },
    { kind: 'weekly', durationMs: 7 * 24 * hour, usedPercent: 78 },
  )
  assert.deepEqual(compactQuotaRows(d).map(row => [row.shortLabel, row.usedPercent]), [['5h', 56], ['7d', 78]])
  d.accounts[0]!.isDefault = false
  assert.deepEqual(compactQuotaRows(d), [], 'never describe a listed account as the default')
})

test('compact bars retain usage without a budget target after expiry or refresh failure', () => {
  const now = 2_000_000_000_000
  const d = display('codex', [{ kind: 'session', usedPercent: 65, resetsAt: now + 2 * 3600_000 }])
  const account = d.accounts[0]!
  account.usage = { supported: true, staleAt: now + 300_000 }
  assert.equal(compactQuotaRows(d, now)[0]?.target, 40)
  assert.equal(compactQuotaRows(d)[0]?.target, undefined, 'disabled')
  assert.equal(compactQuotaRows(d, now + 300_000)[0]?.target, undefined, 'expired before the next poll')
  for (const flags of [{ stale: true }, { refreshFailed: true }]) {
    account.usage = { supported: true, ...flags }
    const row = compactQuotaRows(d, now + 3600_000)[0]!
    assert.equal(row.remainingPercent, 35)
    assert.equal(row.target, undefined)
  }
  account.usage = { supported: true }
  account.loadFailed = true
  assert.equal(compactQuotaRows(d, now)[0]?.target, undefined)
  account.loadFailed = false
  assert.equal(compactQuotaRows(d, now + 3600_000)[0]?.target, 20, 'recovered')
})

test('budget line tracks elapsed time within the reset duration, hiding invalid resets', () => {
  const hour = 3600_000
  const now = 2_000_000_000_000
  assert.equal(budgetTargetRemaining({ kind: 'session', resetsAt: now + 2.5 * hour }, now), 50)
  assert.equal(budgetTargetRemaining({ kind: 'weekly', resetsAt: now + 3.5 * 24 * hour }, now), 50)
  assert.equal(budgetTargetRemaining({ kind: 'session', resetsAt: now + hour, durationMs: 2 * hour }, now), 50)
  assert.equal(budgetTargetRemaining({ kind: 'session', resetsAt: now + 5 * hour }, now), 100)
  assert.equal(budgetTargetRemaining({ kind: 'session', resetsAt: now }, now), 0)
  assert.equal(budgetTargetRemaining({ kind: 'session' }, now), undefined)
  assert.equal(budgetTargetRemaining({ kind: 'session', resetsAt: now - 1 }, now), undefined)
  assert.equal(budgetTargetRemaining({ kind: 'session', resetsAt: now + 6 * hour }, now), undefined)
  assert.equal(budgetTargetRemaining({ kind: 'session', resetsAt: now + hour, durationMs: 0 }, now), undefined)
})

test('budget marker tone is white when safe, orange when near, red when over', () => {
  assert.equal(budgetTargetTone(75, 60), 'safe')
  assert.equal(budgetTargetTone(70.01, 60), 'safe')
  assert.equal(budgetTargetTone(70, 60), 'near')
  assert.equal(budgetTargetTone(60, 60), 'near')
  assert.equal(budgetTargetTone(59.999, 60), 'over')
  assert.equal(budgetTargetTone(40, 50), 'over')
})

test('compact quota fill uses no green and bright warning colors', () => {
  assert.equal(compactQuotaColor(100), '#cbd5e1')
  assert.equal(compactQuotaColor(60), '#cbd5e1')
  assert.equal(compactQuotaColor(40), '#ffda24')
  assert.equal(compactQuotaColor(20), '#ffaa00')
  assert.equal(compactQuotaColor(0), '#ff244c')
})
