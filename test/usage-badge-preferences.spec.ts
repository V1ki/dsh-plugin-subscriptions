import './host-ui-hook.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  readUsageBadgeMode, setUsageBadgeMode, subscribeUsageBadgeMode, readQuotaDisplayMode, setQuotaDisplayMode, subscribeQuotaDisplayMode,
  readSidebarEntry, setSidebarEntry, subscribeSidebarEntry,
  readUsageBadgeStyle, setUsageBadgeStyle, subscribeUsageBadgeStyle, readBudgetTargetLine, setBudgetTargetLine, subscribeBudgetTargetLine,
} from '../src/client/usage-badge-preferences.js'
const { UsageBadgeDisplaySetting } = await import('../src/client/UsageBadgeDisplaySetting.js')
import { en, zh } from '../src/client/locales.js'

const key = 'dsh.subscriptions.usageBadgeMode'

class Browser extends EventTarget {
  values = new Map<string, string>()
  localStorage = {
    getItem: (name: string): string | null => this.values.get(name) ?? null,
    setItem: (name: string, value: string): void => { this.values.set(name, value) },
  }
}

function withBrowser(run: (browser: Browser) => void): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const browser = new Browser()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  try { run(browser) } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', original)
  }
}

test('display preference defaults safely without a browser and renders bilingual settings', () => {
  assert.equal(readUsageBadgeMode(), 'recent')
  assert.equal(readSidebarEntry(), 'shown')
  for (const dictionary of [en, zh]) {
    const html = renderToStaticMarkup(createElement(UsageBadgeDisplaySetting, { t: key => dictionary[key] }))
    assert.ok(html.includes(dictionary.usageBadgeDisplay))
    assert.ok(html.includes(dictionary.usageBadgeDisplayRecent))
    assert.ok(html.includes(dictionary.sidebarEntry))
    assert.ok(html.includes(dictionary.sidebarEntryShown))
    // Host menus, not native selects: badge, visual style, quota, sidebar launcher.
    assert.equal((html.match(/aria-haspopup="menu"/g) ?? []).length, 4)
    assert.doesNotMatch(html, /<select/)
    assert.doesNotMatch(html, /role="switch"/)
    for (const [title, value] of [
      [dictionary.usageBadgeDisplay, dictionary.usageBadgeDisplayRecent],
      [dictionary.usageBadgeStyle, dictionary.usageBadgeStyleText],
      [dictionary.quotaDisplay, dictionary.quotaUsed],
      [dictionary.sidebarEntry, dictionary.sidebarEntryShown],
    ]) assert.ok(html.includes(`aria-label="${title} · ${value}"`))
    // The dashboard button belongs to the Settings host, which injects it.
    assert.ok(!html.includes(dictionary.openUsageDashboard))
    assert.ok(html.includes('<label'))
  }
  for (const dictionary of [en, zh]) {
    const html = renderToStaticMarkup(createElement(UsageBadgeDisplaySetting, {
      t: key => dictionary[key],
      onOpenUsageDashboard: () => {},
    }))
    assert.ok(html.includes(dictionary.openUsageDashboard))
    assert.ok(html.includes('type="button"'))
  }
})

test('saving persists only the display mode and notifies same-tab subscribers', () => withBrowser(browser => {
  let updates = 0
  const unsubscribe = subscribeUsageBadgeMode(() => { updates++ })
  assert.equal(readUsageBadgeMode(), 'recent')
  setUsageBadgeMode('hidden')
  assert.equal(readUsageBadgeMode(), 'hidden')
  assert.deepEqual([...browser.values], [[key, 'hidden']])
  assert.equal(updates, 1)
  setUsageBadgeMode('recent')
  assert.equal(readUsageBadgeMode(), 'recent')
  assert.equal(updates, 2)
  unsubscribe()
  setUsageBadgeMode('hidden')
  assert.equal(updates, 2)
}))

test('cross-tab changes and clear notify; unrelated storage writes do not', () => withBrowser(browser => {
  let updates = 0
  const unsubscribe = subscribeUsageBadgeMode(() => { updates++ })
  const storageEvent = (name: string | null): void => {
    const event = new Event('storage')
    Object.defineProperty(event, 'key', { value: name })
    browser.dispatchEvent(event)
  }
  storageEvent('unrelated')
  assert.equal(updates, 0)
  browser.values.set(key, 'hidden')
  storageEvent(key)
  assert.equal(updates, 1)
  assert.equal(readUsageBadgeMode(), 'hidden')
  browser.values.clear()
  storageEvent(null)
  assert.equal(updates, 2)
  assert.equal(readUsageBadgeMode(), 'recent')
  unsubscribe()
  storageEvent(key)
  assert.equal(updates, 2)
}))

test('unknown stored modes default to recent; invalid writes are rejected', () => withBrowser(browser => {
  browser.values.set(key, 'all')
  assert.equal(readUsageBadgeMode(), 'recent')
  assert.throws(() => Reflect.apply(setUsageBadgeMode, undefined, ['all']), TypeError)
  assert.equal(browser.values.get(key), 'all')
}))

test('blocked storage reads fall back; failed writes do not announce false success', () => withBrowser(browser => {
  browser.localStorage.getItem = () => { throw new DOMException('denied', 'SecurityError') }
  assert.equal(readUsageBadgeMode(), 'recent')
  let updates = 0
  const unsubscribe = subscribeUsageBadgeMode(() => { updates++ })
  browser.localStorage.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
  assert.throws(() => setUsageBadgeMode('hidden'), { name: 'QuotaExceededError' })
  assert.equal(updates, 0)
  browser.localStorage.getItem = () => { throw new Error('unexpected') }
  assert.throws(() => readUsageBadgeMode(), /unexpected/)
  unsubscribe()
}))

const quotaKey = 'dsh.subscriptions.quotaDisplayMode'
test('quota mode defaults to used and remains independent from legacy hiding', () => withBrowser(browser => {
  assert.equal(readQuotaDisplayMode(), 'used')
  setUsageBadgeMode('hidden')
  let updates = 0
  const unsubscribe = subscribeQuotaDisplayMode(() => { updates++ })
  setQuotaDisplayMode('remaining')
  assert.equal(readQuotaDisplayMode(), 'remaining')
  assert.equal(readUsageBadgeMode(), 'hidden')
  assert.equal(updates, 1)
  setUsageBadgeMode('recent')
  assert.equal(readQuotaDisplayMode(), 'remaining')
  browser.values.set(quotaKey, 'invalid')
  assert.equal(readQuotaDisplayMode(), 'used')
  assert.throws(() => Reflect.apply(setQuotaDisplayMode, undefined, ['invalid']), TypeError)
  const storage = new Event('storage')
  Object.defineProperty(storage, 'key', { value: quotaKey })
  browser.dispatchEvent(storage)
  assert.equal(updates, 2)
  browser.localStorage.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
  assert.throws(() => setQuotaDisplayMode('remaining'), { name: 'QuotaExceededError' })
  assert.equal(updates, 2)
  unsubscribe()
}))

const sidebarKey = 'dsh.subscriptions.sidebarEntry'
test('sidebar launcher defaults to shown and toggles independently of the badge', () => withBrowser(browser => {
  assert.equal(readSidebarEntry(), 'shown')
  let updates = 0
  const unsubscribe = subscribeSidebarEntry(() => { updates++ })
  setSidebarEntry('hidden')
  assert.equal(readSidebarEntry(), 'hidden')
  assert.equal(browser.values.get(sidebarKey), 'hidden')
  assert.equal(readUsageBadgeMode(), 'recent')
  assert.equal(updates, 1)
  setUsageBadgeMode('hidden')
  assert.equal(readSidebarEntry(), 'hidden')
  assert.equal(updates, 1)
  browser.values.set(sidebarKey, 'collapsed')
  assert.equal(readSidebarEntry(), 'shown')
  assert.throws(() => Reflect.apply(setSidebarEntry, undefined, ['collapsed']), TypeError)
  const storage = new Event('storage')
  Object.defineProperty(storage, 'key', { value: sidebarKey })
  browser.dispatchEvent(storage)
  assert.equal(updates, 2)
  unsubscribe()
}))

const styleKey = 'dsh.subscriptions.usageBadgeStyle'
test('text visual style is the local default and can be changed independently', () => withBrowser(browser => {
  assert.equal(readUsageBadgeStyle(), 'text')
  let updates = 0
  const unsubscribe = subscribeUsageBadgeStyle(() => { updates++ })
  setUsageBadgeStyle('text')
  assert.equal(readUsageBadgeStyle(), 'text')
  assert.equal(browser.values.get(styleKey), 'text')
  assert.equal(updates, 1)
  setUsageBadgeStyle('compact')
  assert.equal(readUsageBadgeStyle(), 'compact')
  assert.equal(updates, 2)
  assert.throws(() => Reflect.apply(setUsageBadgeStyle, undefined, ['bad']), TypeError)
  assert.equal(updates, 2)
  unsubscribe()
}))

test('sidebar launcher reads fall back to shown when storage is blocked', () => withBrowser(browser => {
  browser.localStorage.getItem = () => { throw new DOMException('denied', 'SecurityError') }
  assert.equal(readSidebarEntry(), 'shown')
  browser.localStorage.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
  assert.throws(() => setSidebarEntry('hidden'), { name: 'QuotaExceededError' })
}))

const budgetKey = 'dsh.subscriptions.budgetTargetLine'
test('budget target marker defaults to on, can be disabled and reacts to changes', () => withBrowser(browser => {
  assert.equal(readBudgetTargetLine(), true)
  let changes = 0
  const unsubscribe = subscribeBudgetTargetLine(() => { changes++ })
  setBudgetTargetLine(false)
  assert.equal(readBudgetTargetLine(), false)
  assert.equal(browser.values.get(budgetKey), 'off')
  setBudgetTargetLine(true)
  assert.equal(readBudgetTargetLine(), true)
  assert.equal(changes, 2)
  assert.throws(() => Reflect.apply(setBudgetTargetLine, undefined, ['maybe']), TypeError)
  browser.values.set(budgetKey, 'unknown')
  assert.equal(readBudgetTargetLine(), true)
  unsubscribe()
}))
