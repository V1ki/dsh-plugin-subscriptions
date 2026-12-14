import './host-ui-hook.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
const { GoogleOAuthSettings, sortedSubscriptionProviders } = await import('../src/client/SubscriptionsSection.js')
import type { ProviderStatus } from '../src/client/SubscriptionsSection.js'
import { en, zh } from '../src/client/locales.js'

const connected = (displayName?: string): ProviderStatus => ({
  busy: false, accounts: [{ key: 'account', isDefault: true }], ...(displayName === undefined ? {} : { displayName }),
})
const disconnected = (displayName?: string): ProviderStatus => ({ busy: false, accounts: [], ...(displayName === undefined ? {} : { displayName }) })
const ids = (statuses: Parameters<typeof sortedSubscriptionProviders>[0]) =>
  sortedSubscriptionProviders(statuses).map(provider => provider.id)

test('tabs are alphabetic when no account is connected', () => {
  assert.deepEqual(ids({}), ['claude', 'codex', 'copilot', 'glm', 'google-ai-ultra', 'grok', 'kimi', 'qwen'])
})

test('connected tabs precede disconnected tabs and sort by displayed name', () => {
  assert.deepEqual(ids({
    grok: connected(), copilot: connected('Alpha'), claude: disconnected('Zulu'), codex: disconnected(),
  }), ['copilot', 'grok', 'codex', 'glm', 'google-ai-ultra', 'kimi', 'qwen', 'claude'])
})

test('busy without an account remains disconnected; an empty alias uses the brand name', () => {
  assert.deepEqual(ids({ grok: { ...disconnected(''), busy: true }, 'google-ai-ultra': connected() }),
    ['google-ai-ultra', 'claude', 'codex', 'copilot', 'glm', 'grok', 'kimi', 'qwen'])
})

test('tab list has localized accessible labels', () => {
  assert.ok(en.providerTabs)
  assert.ok(zh.providerTabs)
})

test('Google OAuth settings and terms are accessible before sign-in in English and Chinese', () => {
  for (const dictionary of [en, zh]) {
    const html = renderToStaticMarkup(createElement(GoogleOAuthSettings, {
      status: { busy: false, accounts: [], oauthConfigured: true, oauthSource: 'default' },
      rpc: { call: async () => { throw new Error('render should not call RPC') } },
      t: (key, params) => dictionary[key].replace('{source}', String(params?.source ?? '')),
      refresh: async () => {},
    }))
    assert.ok(html.includes(dictionary.googleOAuthEdit))
    assert.ok(html.includes(dictionary.googleOAuthSourceDefault))
    assert.ok(html.includes(dictionary.googleTerms))
    assert.match(html, /href="https:\/\/ai\.dev\/ultra"/)
  }
})
