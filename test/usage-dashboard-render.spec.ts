import assert from 'node:assert/strict'
import test from 'node:test'
import { Profiler, act, createElement, useReducer } from 'react'
import { en, type SubscriptionsKey } from '../src/client/locales.js'
import { UsageDashboardView } from '../src/client/UsageDashboard.js'
import {
  initialUsageDashboardState,
  usageDashboardReducer,
} from '../src/client/usage-dashboard-state.js'
import type {
  DashboardActiveWindow,
  DashboardDailyBucket,
  UsageDashboardResponse,
} from '../src/usage/usage-dashboard.js'

const t = (key: SubscriptionsKey, params: Record<string, unknown> = {}) =>
  en[key].replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''))

function buildSampleResponse(): UsageDashboardResponse {
  const now = Date.UTC(2026, 10, 23, 12, 0)
  const dayMs = 86_400_000
  const heatmap: DashboardDailyBucket[] = []
  for (let i = 181; i >= 0; i--) {
    const date = new Date(now - i * dayMs).toISOString().slice(0, 10)
    const active = i % 2 === 0
    const inputTokens = active ? 50_000 + (i % 7) * 20_000 : 0
    const outputTokens = active ? 15_000 + (i % 5) * 5_000 : 0
    const cacheReadTokens = active ? 120_000 + (i % 4) * 30_000 : 0
    const cacheWriteTokens = active ? 10_000 : 0
    const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    heatmap.push({
      date,
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens: active ? 4_000 : 0,
      byProvider: active ? { codex: Math.round(totalTokens * 0.6), claude: Math.round(totalTokens * 0.4) } : {},
      byModel: active
        ? [
            {
              provider: 'codex',
              model: 'gpt-5.4',
              totalTokens: Math.round(totalTokens * 0.6),
              inputTokens: Math.round(inputTokens * 0.6),
              outputTokens: Math.round(outputTokens * 0.6),
              cacheReadTokens: Math.round(cacheReadTokens * 0.6),
              cacheWriteTokens: Math.round(cacheWriteTokens * 0.6),
              reasoningTokens: 2_400,
            },
            {
              provider: 'claude',
              model: 'claude-opus-4-6',
              totalTokens: Math.round(totalTokens * 0.4),
              inputTokens: Math.round(inputTokens * 0.4),
              outputTokens: Math.round(outputTokens * 0.4),
              cacheReadTokens: Math.round(cacheReadTokens * 0.4),
              cacheWriteTokens: Math.round(cacheWriteTokens * 0.4),
              reasoningTokens: 1_600,
            },
          ]
        : [],
    })
  }
  const daily = heatmap.slice(-30)
  const quotaCycles: DashboardActiveWindow[] = []
  for (let i = 0; i < 24; i++) {
    const start = now - (24 - i) * 5 * 3_600_000
    const isCurrent = i >= 22
    quotaCycles.push({
      id: `cycle-${i}`,
      provider: i % 2 === 0 ? 'codex' : 'claude',
      account: i % 2 === 0 ? 'alice@example.com' : 'work@corp.dev',
      accountLabel: i % 2 === 0 ? 'alice@example.com' : 'work@corp.dev',
      loggedIn: true,
      kind: i % 3 === 0 ? 'weekly' : '5h',
      window0: false,
      isCurrent,
      startsAt: start,
      countedFrom: start,
      endsAt: start + 5 * 3_600_000,
      ...isCurrent ? { resetAt: now + 3 * 3_600_000 } : {},
      status: isCurrent ? 'open' : 'closed',
      ...i === 5 ? {} : { quotaUsedPercent: (i * 11) % 95, quotaPeakPercent: Math.min(100, ((i * 11) % 95) + 6) },
      markers: [],
      totalTokens: 200_000 + i * 35_000,
      inputTokens: 80_000 + i * 10_000,
      outputTokens: 20_000 + i * 5_000,
      cacheReadTokens: 90_000 + i * 15_000,
      cacheWriteTokens: 10_000 + i * 5_000,
      reasoningTokens: 4_000,
      models: [
        {
          model: i % 2 === 0 ? 'gpt-5.4' : 'claude-opus-4-6',
          totalTokens: 200_000 + i * 35_000,
          inputTokens: 80_000 + i * 10_000,
          outputTokens: 20_000 + i * 5_000,
          cacheReadTokens: 90_000 + i * 15_000,
          cacheWriteTokens: 10_000 + i * 5_000,
          reasoningTokens: 4_000,
          share: 1,
        },
      ],
    })
  }
  const totalTokens = daily.reduce((s, d) => s + d.totalTokens, 0)
  return {
    generatedAt: now,
    range: '30d',
    filters: { provider: 'all', account: 'all' },
    providers: [
      {
        provider: 'codex',
        totalTokens: Math.round(totalTokens * 0.6),
        accounts: [{ key: 'alice@example.com', label: 'alice@example.com', loggedIn: true, isDefault: true, totalTokens: Math.round(totalTokens * 0.6) }],
      },
      {
        provider: 'claude',
        totalTokens: Math.round(totalTokens * 0.4),
        accounts: [{ key: 'work@corp.dev', label: 'work@corp.dev', loggedIn: true, isDefault: true, totalTokens: Math.round(totalTokens * 0.4) }],
      },
    ],
    summary: {
      totalTokens,
      inputTokens: daily.reduce((s, d) => s + d.inputTokens, 0),
      outputTokens: daily.reduce((s, d) => s + d.outputTokens, 0),
      cacheReadTokens: daily.reduce((s, d) => s + d.cacheReadTokens, 0),
      cacheWriteTokens: daily.reduce((s, d) => s + d.cacheWriteTokens, 0),
      reasoningTokens: daily.reduce((s, d) => s + d.reasoningTokens, 0),
      activeModels: 2,
      activeDays: daily.filter(d => d.totalTokens > 0).length,
      activeAccounts: 2,
    },
    daily,
    heatmap,
    models: [
      { provider: 'codex', model: 'gpt-5.4', totalTokens: Math.round(totalTokens * 0.6), inputTokens: 400_000, outputTokens: 100_000, cacheReadTokens: 800_000, cacheWriteTokens: 50_000, reasoningTokens: 20_000, share: 0.6 },
      { provider: 'claude', model: 'claude-opus-4-6', totalTokens: Math.round(totalTokens * 0.4), inputTokens: 300_000, outputTokens: 80_000, cacheReadTokens: 500_000, cacheWriteTokens: 30_000, reasoningTokens: 12_000, share: 0.4 },
    ],
    providerBreakdown: [
      { provider: 'codex', totalTokens: Math.round(totalTokens * 0.6), inputTokens: 400_000, outputTokens: 100_000, cacheReadTokens: 800_000, cacheWriteTokens: 50_000, reasoningTokens: 20_000, share: 0.6, activeModels: 1, activeAccounts: 1 },
      { provider: 'claude', totalTokens: Math.round(totalTokens * 0.4), inputTokens: 300_000, outputTokens: 80_000, cacheReadTokens: 500_000, cacheWriteTokens: 30_000, reasoningTokens: 12_000, share: 0.4, activeModels: 1, activeAccounts: 1 },
    ],
    activeWindows: quotaCycles.filter(c => c.isCurrent),
    quotaCycles,
    clearInfo: {
      codex: { provider: 'codex', accounts: 1, from: now - 30 * dayMs, to: now, earlierHistory: false },
      claude: { provider: 'claude', accounts: 1, from: now - 30 * dayMs, to: now, earlierHistory: false },
      grok: { provider: 'grok', accounts: 0, earlierHistory: false },
      kimi: { provider: 'kimi', accounts: 0, earlierHistory: false },
      glm: { provider: 'glm', accounts: 0, earlierHistory: false },
      qwen: { provider: 'qwen', accounts: 0, earlierHistory: false },
    },
    cleared: false,
    trackingStartedAt: now - 180 * dayMs,
    errors: [],
  }
}

type Listener = (event: FakeEvent) => void

class FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  target: FakeNode | null = null
  currentTarget: FakeNode | null = null
  relatedTarget: FakeNode | null = null
  defaultPrevented = false
  propagationStopped = false
  eventPhase = 0

  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean; relatedTarget?: FakeNode | null } = {}) {
    this.type = type
    this.bubbles = init.bubbles ?? false
    this.cancelable = init.cancelable ?? false
    this.relatedTarget = init.relatedTarget ?? null
  }

  preventDefault() {
    this.defaultPrevented = true
  }

  stopPropagation() {
    this.propagationStopped = true
  }

  stopImmediatePropagation() {
    this.propagationStopped = true
  }
}

class FakeNode {
  nodeType: number
  nodeName: string
  ownerDocument: FakeDocument | null
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  private listeners = new Map<string, Set<{ fn: Listener; capture: boolean }>>()

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null) {
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.ownerDocument = ownerDocument
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (ref === null) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentNode = this
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  contains(other: FakeNode | null): boolean {
    let cur = other
    while (cur !== null) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add({ fn, capture })
  }

  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const set = this.listeners.get(type)
    if (!set) return
    for (const entry of set) {
      if (entry.fn === fn && entry.capture === capture) set.delete(entry)
    }
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this
    const chain: FakeNode[] = []
    let cur: FakeNode | null = this
    while (cur) {
      chain.push(cur)
      cur = cur.parentNode
    }
    // Capture phase
    for (let i = chain.length - 1; i >= 0; i--) {
      const node = chain[i]
      event.currentTarget = node
      const set = node.listeners.get(event.type)
      if (set) {
        for (const entry of [...set]) {
          if (entry.capture) entry.fn(event)
        }
      }
      if (event.propagationStopped) return !event.defaultPrevented
    }
    // Target + bubble phase
    const maxIdx = event.bubbles ? chain.length : 1
    for (let i = 0; i < maxIdx; i++) {
      const node = chain[i]
      event.currentTarget = node
      const set = node.listeners.get(event.type)
      if (set) {
        for (const entry of [...set]) {
          if (!entry.capture) entry.fn(event)
        }
      }
      if (event.propagationStopped) return !event.defaultPrevented
    }
    return !event.defaultPrevented
  }

  get textContent(): string {
    return this.childNodes.map(c => c.textContent).join('')
  }

  set textContent(value: string) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    if (value) this.appendChild(new FakeText(value, this.ownerDocument))
  }
}

class FakeText extends FakeNode {
  private _data: string
  constructor(data: string, ownerDocument: FakeDocument | null) {
    super(3, '#text', ownerDocument)
    this._data = String(data)
  }
  get nodeValue(): string { return this._data }
  set nodeValue(v: string) { this._data = String(v) }
  override get textContent(): string { return this._data }
  override set textContent(v: string) { this._data = String(v) }
}

class FakeComment extends FakeNode {
  data: string
  constructor(data: string, ownerDocument: FakeDocument | null) {
    super(8, '#comment', ownerDocument)
    this.data = data
  }
  override get textContent(): string { return '' }
}

class FakeElement extends FakeNode {
  tagName: string
  namespaceURI: string
  attributes = new Map<string, string>()
  style: Record<string, string> = {}
  value = ''
  disabled = false
  selected = false

  get options(): FakeElement[] {
    return this.querySelectorAll('option')
  }

  constructor(tagName: string, namespaceURI: string, ownerDocument: FakeDocument) {
    super(1, tagName.toUpperCase(), ownerDocument)
    this.tagName = namespaceURI.includes('svg') ? tagName : tagName.toUpperCase()
    this.namespaceURI = namespaceURI
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }

  set className(val: string) {
    this.attributes.set('class', val)
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value))
  }

  setAttributeNS(_ns: string | null, name: string, value: string) {
    this.attributes.set(name, String(value))
  }

  removeAttribute(name: string) {
    this.attributes.delete(name)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  matches(selector: string): boolean {
    const tagMatch = /^([a-zA-Z0-9-]+)?(?:\.([a-zA-Z0-9_-]+))?(?:\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\])?$/.exec(selector)
    if (!tagMatch) return false
    const [, tag, cls, attr, attrVal] = tagMatch
    if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
    if (cls && !this.className.split(/\s+/).includes(cls)) return false
    if (attr) {
      const actual = this.getAttribute(attr)
      if (actual === null) return false
      if (attrVal !== undefined && actual !== attrVal) return false
    }
    return true
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this
    while (cur) {
      if (cur instanceof FakeElement && cur.matches(selector)) return cur
      cur = cur.parentNode
    }
    return null
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = []
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown>
  documentElement: FakeElement
  body: FakeElement
  head: FakeElement
  activeElement: FakeElement | null = null

  constructor(defaultView: Record<string, unknown>) {
    super(9, '#document', null)
    this.defaultView = defaultView
    this.documentElement = new FakeElement('html', 'http://www.w3.org/1999/xhtml', this)
    this.head = new FakeElement('head', 'http://www.w3.org/1999/xhtml', this)
    this.body = new FakeElement('body', 'http://www.w3.org/1999/xhtml', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
    this.appendChild(this.documentElement)
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, 'http://www.w3.org/1999/xhtml', this)
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, ns, this)
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this)
  }

  createComment(text: string): FakeComment {
    return new FakeComment(text, this)
  }
}

interface FiberLike {
  flags: number
  actualStartTime?: number
  type: unknown
  child: FiberLike | null
  sibling: FiberLike | null
}

test('hovering heatmap cells and chart bars does not re-render static SVG layers or sibling panels', async () => {
  const counts: Record<string, number> = {}
  const resetCounts = () => {
    for (const key of Object.keys(counts)) delete counts[key]
  }
  let lastCommitEnd = 0

  const fakeWindow: Record<string, unknown> = {
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    FocusEvent: FakeEvent,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    SVGElement: FakeElement,
    Node: FakeNode,
    Text: FakeText,
    navigator: { userAgent: 'node' },
    addEventListener() {},
    removeEventListener() {},
  }
  const fakeDoc = new FakeDocument(fakeWindow)
  fakeWindow.document = fakeDoc

  const g = globalThis as Record<string, unknown>
  const saved = {
    window: g.window,
    document: g.document,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    SVGElement: g.SVGElement,
    Node: g.Node,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    __REACT_DEVTOOLS_GLOBAL_HOOK__: g.__REACT_DEVTOOLS_GLOBAL_HOOK__,
  }

  g.window = fakeWindow
  g.document = fakeDoc
  g.Element = FakeElement
  g.HTMLElement = FakeElement
  g.HTMLIFrameElement = FakeElement
  g.SVGElement = FakeElement
  g.Node = FakeNode
  g.IS_REACT_ACT_ENVIRONMENT = true
  g.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    inject() { return 1 },
    onCommitFiberUnmount() {},
    onCommitFiberRoot(_id: number, root: { current: FiberLike }) {
      const visited = new Set<FiberLike>()
      let maxTime = lastCommitEnd
      const walk = (fiber: FiberLike | null) => {
        if (!fiber || visited.has(fiber)) return
        visited.add(fiber)
        const rendered = (fiber.flags & 1) !== 0
          && typeof fiber.actualStartTime === 'number'
          && fiber.actualStartTime > lastCommitEnd
        if (rendered) {
          if (fiber.actualStartTime! > maxTime) maxTime = fiber.actualStartTime!
          const fiberType = fiber.type as ((...args: unknown[]) => unknown) & { displayName?: string } | { displayName?: string; type?: { displayName?: string; name?: string } } | null
          let name: string | undefined
          if (typeof fiberType === 'function') name = fiberType.displayName || fiberType.name
          else if (fiberType && typeof fiberType === 'object' && fiberType.type) {
            name = fiberType.displayName || fiberType.type.displayName || fiberType.type.name
          }
          if (name) counts[name] = (counts[name] ?? 0) + 1
        }
        walk(fiber.child)
        walk(fiber.sibling)
      }
      walk(root.current)
      lastCommitEnd = Math.max(maxTime, performance.now())
    },
  }

  const { createRoot } = await import('react-dom/client')
  const container = fakeDoc.createElement('div')
  fakeDoc.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)
  const sample = buildSampleResponse()
  let profilerCommits = 0

  function Harness() {
    const [state, dispatch] = useReducer(
      usageDashboardReducer,
      undefined,
      () => usageDashboardReducer(initialUsageDashboardState(), { type: 'loaded', response: sample }),
    )
    return createElement(
      Profiler,
      {
        id: 'usage-dashboard',
        onRender() {
          profilerCommits += 1
        },
      },
      createElement(UsageDashboardView, {
        state,
        t,
        onAction: dispatch,
        onOpenClear() {},
      }),
    )
  }

  try {
    await act(async () => {
      root.render(createElement(Harness))
    })
    assert.ok(profilerCommits >= 1)

    // 1. 20 simulated heatmap cell hovers: HeatmapGrid & sibling panels must NOT re-render
    const heatCells = container.querySelectorAll('button[data-date]')
    assert.equal(heatCells.length, 182)
    resetCounts()
    for (let i = 0; i < 20; i++) {
      const prev = i > 0 ? heatCells[i - 1] : null
      const cell = heatCells[i]
      await act(async () => {
        if (prev) prev.dispatchEvent(new FakeEvent('mouseout', { bubbles: true, relatedTarget: cell }))
        cell.dispatchEvent(new FakeEvent('mouseover', { bubbles: true, relatedTarget: prev }))
      })
    }
    assert.equal(counts.HeatmapGrid ?? 0, 0, 'HeatmapGrid must not re-render on hover')
    assert.equal(counts.UsageCharts ?? 0, 0, 'UsageCharts must not re-render on heatmap hover')
    assert.equal(counts.ActiveWindowsPanel ?? 0, 0, 'ActiveWindowsPanel must not re-render on heatmap hover')
    assert.equal(counts.UsageHeatmap ?? 0, 20, 'UsageHeatmap inspector updates on each hover')

    // Keyboard focus & blur on heatmap cell must update and restore day inspector
    const inspector = container.querySelector('.dsh-usage-day-inspector')
    assert.ok(inspector)
    const targetCell = heatCells[heatCells.length - 1]
    const targetDate = targetCell.getAttribute('data-date')!
    await act(async () => {
      targetCell.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    })
    assert.ok(inspector.textContent.includes(targetDate), 'keyboard focus updates day inspector')
    await act(async () => {
      targetCell.dispatchEvent(new FakeEvent('focusout', { bubbles: true, relatedTarget: null }))
    })
    assert.ok(inspector.textContent.includes(t('usageHeatmapActiveDays')), 'keyboard blur restores summary inspector')

    // 2. 20 simulated DailyTrendChart bar hovers: static SVG layers & sibling panels must NOT re-render
    const trendWrap = container.querySelector('.dsh-usage-chart-wrap')
    assert.ok(trendWrap)
    const trendBars = trendWrap.querySelectorAll('[data-bar-index]')
    assert.equal(trendBars.length, 30)
    resetCounts()
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        trendBars[i].dispatchEvent(new FakeEvent('mouseover', { bubbles: true }))
      })
    }
    assert.equal(counts.DailyTrendPlot ?? 0, 20)
    assert.equal(counts.DailyTrendChart ?? 0, 0, 'DailyTrendChart wrapper must not re-render on hover')
    assert.equal(counts.DailyTrendStaticAxes ?? 0, 0, 'DailyTrendStaticAxes must not re-render on hover')
    assert.equal(counts.DailyTrendStaticBars ?? 0, 0, 'DailyTrendStaticBars must not re-render on hover')
    assert.equal(counts.UsageHeatmap ?? 0, 0, 'UsageHeatmap must not re-render on trend bar hover')
    assert.equal(counts.ActiveWindowsPanel ?? 0, 0, 'ActiveWindowsPanel must not re-render on trend bar hover')
    assert.ok(trendWrap.querySelector('.dsh-usage-tooltip'), 'tooltip visible while hovering trend bar')
    const trendBarsLayer = trendWrap.querySelector('[data-bars-layer]')
    assert.equal(trendBarsLayer?.getAttribute('opacity'), '0.55')

    // Mouse leave clears hoveredIdx, restores default bar opacity, and hides tooltip
    await act(async () => {
      trendWrap.dispatchEvent(new FakeEvent('mouseout', { bubbles: true, relatedTarget: null }))
    })
    assert.equal(trendWrap.querySelector('.dsh-usage-tooltip'), null, 'tooltip hidden after mouseLeave')
    assert.equal(trendBarsLayer?.getAttribute('opacity'), '1', 'default bar opacity restored after mouseLeave')

    // 3. 20 simulated ActiveWindowsPanel bar hovers: active strip, static SVG layers & inspector must NOT re-render
    const comboWrap = container.querySelector('.dsh-usage-combo-wrap')
    assert.ok(comboWrap)
    const comboBars = comboWrap.querySelectorAll('[data-cycle-index]')
    assert.equal(comboBars.length, 24)
    resetCounts()
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        comboBars[i].dispatchEvent(new FakeEvent('mouseover', { bubbles: true }))
      })
    }
    assert.equal(counts.ActiveWindowsComboChart ?? 0, 20)
    assert.equal(counts.ActiveWindowsPanel ?? 0, 0, 'ActiveWindowsPanel root must not re-render on hover')
    assert.equal(counts.ActiveCyclesStrip ?? 0, 0, 'ActiveCyclesStrip must not re-render on hover')
    assert.equal(counts.ComboChartAxes ?? 0, 0, 'ComboChartAxes must not re-render on hover')
    assert.equal(counts.ComboChartBars ?? 0, 0, 'ComboChartBars must not re-render on hover')
    assert.equal(counts.ComboChartQuotaLayer ?? 0, 0, 'ComboChartQuotaLayer must not re-render on hover')
    assert.equal(counts.CycleInspector ?? 0, 0, 'CycleInspector must not re-render on hover')
    assert.ok(comboWrap.querySelector('.dsh-usage-tooltip'), 'tooltip visible while hovering combo bar')
    const comboBarsLayer = comboWrap.querySelector('[data-bars-layer]')
    assert.equal(comboBarsLayer?.getAttribute('opacity'), '0.5')

    // Mouse leave restores default opacity and hides tooltip
    await act(async () => {
      comboWrap.dispatchEvent(new FakeEvent('mouseout', { bubbles: true, relatedTarget: null }))
    })
    assert.equal(comboWrap.querySelector('.dsh-usage-tooltip'), null, 'combo tooltip hidden after mouseLeave')
    assert.equal(comboBarsLayer?.getAttribute('opacity'), '1', 'combo bar opacity restored after mouseLeave')

    // 4. 1 distribution mode toggle: UsageHeatmap, DailyTrendChart, ActiveWindowsPanel must NOT re-render
    const byProviderBtn = container.querySelectorAll('button.dsh-usage-pill').find(b => b.textContent === t('usageByProvider'))
    assert.ok(byProviderBtn)
    resetCounts()
    await act(async () => {
      byProviderBtn.dispatchEvent(new FakeEvent('click', { bubbles: true }))
    })
    assert.equal(counts.DistributionChart ?? 0, 1, 'DistributionChart re-renders on mode toggle')
    assert.equal(counts.UsageHeatmap ?? 0, 0, 'UsageHeatmap skipped on distribution mode toggle')
    assert.equal(counts.DailyTrendChart ?? 0, 0, 'DailyTrendChart skipped on distribution mode toggle')
    assert.equal(counts.ActiveWindowsPanel ?? 0, 0, 'ActiveWindowsPanel skipped on distribution mode toggle')

    // 5. 1 date selection click: UsageCharts and ActiveWindowsPanel must NOT re-render
    resetCounts()
    await act(async () => {
      targetCell.dispatchEvent(new FakeEvent('click', { bubbles: true }))
    })
    assert.equal(counts.UsageHeatmap ?? 0, 1, 'UsageHeatmap re-renders for selectedDate')
    assert.equal(counts.UsageCharts ?? 0, 0, 'UsageCharts skipped on heatmap date selection')
    assert.equal(counts.ActiveWindowsPanel ?? 0, 0, 'ActiveWindowsPanel skipped on heatmap date selection')
  } finally {
    await act(async () => {
      root.unmount()
    })
    g.window = saved.window
    g.document = saved.document
    g.Element = saved.Element
    g.HTMLElement = saved.HTMLElement
    g.HTMLIFrameElement = saved.HTMLIFrameElement
    g.SVGElement = saved.SVGElement
    g.Node = saved.Node
    g.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT
    g.__REACT_DEVTOOLS_GLOBAL_HOOK__ = saved.__REACT_DEVTOOLS_GLOBAL_HOOK__
  }
})
