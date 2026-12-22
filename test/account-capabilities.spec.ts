/**
 * One account's request is prepared with that account's own model list. The same
 * request of a setup without the other account is the reference.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accountModelId } from '../src/providers/account-preferences.js'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'
import { ClaudeAdapter } from '../src/providers/claude.js'
import type { FetchFn } from '../src/providers/common.js'
import { CopilotAdapter } from '../src/providers/copilot.js'
import type { ProviderPreferences } from '../src/provider-settings.js'
import { ACCOUNT, answer, assertServed, json, offline, PROVIDERS, tokensOf, withPlugin } from './plugin-world.js'
import type { ProviderRow, Reply } from './plugin-world.js'

interface Capabilities { context: number; output: number; effort: string; thinking: string; endpoint: string }
const ALPHA: Capabilities = { context: 777_000, output: 50_000, effort: 'high', thinking: 'adaptive', endpoint: '/responses' }
const BETA: Capabilities = { context: 222_000, output: 9_000, effort: 'low', thinking: 'enabled', endpoint: '/chat/completions' }

/** A list with one model, for the parsers of Claude and Copilot. */
const describing = (id: string, { context, output, effort, thinking, endpoint }: Capabilities): Reply => () => json({ data: [{
  id, display_name: id, name: id, max_input_tokens: context, max_tokens: output,
  model_picker_enabled: true, supported_endpoints: [endpoint],
  capabilities: {
    effort: { supported: true, [effort]: { supported: true } }, thinking: { types: { [thinking]: { supported: true } } },
    supports: { reasoning_effort: [effort] }, limits: { max_context_window_tokens: context, max_output_tokens: output },
  },
}] })

const ROWS = PROVIDERS.filter(({ provider }) => provider === 'claude' || provider === 'copilot')
const BETA_LISTS = [
  { name: 'its own list', betaList: (id: string) => describing(id, BETA), efforts: [undefined, BETA.effort] },
  { name: 'an unknown list', betaList: () => offline, efforts: [undefined] },
]
const limited: Reply = () => json({ error: { message: 'too many requests' } }, 429, { 'retry-after': '1200' })

interface Serving { name: string; settings: ProviderPreferences; modelOf: (row: ProviderRow) => string; alphaMessage?: Reply }
const ENTRIES = { alpha: { independentEntry: true }, beta: { independentEntry: true } }
/** The ways a request ends up with beta. */
const SERVING: Serving[] = [
  { name: 'an independent entry', settings: { accounts: ENTRIES }, modelOf: row => accountModelId('beta', row.builtin) },
  { name: 'the only pooled account', settings: { accounts: { alpha: { poolEnabled: false } } }, modelOf: row => row.builtin },
]
const FAILOVER: Serving = { name: 'a pool member after a failover', settings: {}, modelOf: row => row.builtin, alphaMessage: limited }

/** What DSH is told about beta's model, and what beta then sends. */
async function requestOf(row: ProviderRow, accounts: string[], betaList: Reply, { settings, modelOf, alphaMessage = answer }: Serving, effort?: string) {
  let seen: { model: object; url: string; body: unknown } | undefined
  const models: Reply = (account, url) => (account === 'alpha' ? describing(row.builtin, ALPHA) : betaList)(account, url)
  await withPlugin(row, { accounts, models, settings }, async world => {
    world.server.message = (account, url) => (account === 'alpha' ? alphaMessage : answer)(account, url)
    const model = modelOf(row)
    const { model: info } = await world.route.prepareCall(row.provider, model)
    assertServed(await world.ask(model, effort), `${accounts.join()}, effort ${effort}`)
    const { url, body, account } = world.server.hits.findLast(({ endpoint }) => endpoint === 'message')!
    assert.equal(account, 'beta')
    seen = { model: info, url, body: JSON.parse(body) }
  })
  return seen!
}

for (const row of ROWS) for (const { name, betaList, efforts } of BETA_LISTS) for (const serving of [...SERVING, ...name === 'its own list' ? [FAILOVER] : []]) {
  test(`${row.provider}, ${serving.name} with ${name}: another account's list changes nothing`, async () => {
    for (const effort of serving === FAILOVER ? [undefined] : efforts) {
      const [alone, together] = [await requestOf(row, ['beta'], betaList(row.builtin), serving, effort), await requestOf(row, ['alpha', 'beta'], betaList(row.builtin), serving, effort)]
      if (name === 'its own list') assert.equal((alone.model as { context?: { contextWindow?: number } }).context?.contextWindow, BETA.context, 'the reference')
      // DSH prepares a pooled call for every member, so only what beta sends is its own.
      if (serving === FAILOVER) Object.assign(together, { model: alone.model })
      assert.deepEqual(together, alone, `effort ${effort}`)
    }
  })
}

for (const row of ROWS) test(`${row.provider}: resolving a model for one account reads that account's list only`, async () => {
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    const account = ACCOUNT.exec(String(new Headers(init?.headers).get('authorization')))?.[1]
    // ACCOUNT knows alpha and beta only.
    return account === undefined ? offline('', '') : describing(row.builtin, account === 'alpha' ? ALPHA : BETA)('', '')
  }) as FetchFn
  const builtin = { id: row.builtin, contextWindow: 100_000, maxTokens: 8_000 }
  const options = { models: [builtin], discovery: true, streamIdleTimeoutMs: 1_000, fetchFn }
  const adapterOf = (...accounts: string[]): AccountAwareAdapter => row.provider === 'claude'
    ? new ClaudeAdapter({ ...options, tokens: tokensOf(row, accounts), resolveCliVersion: async () => '2.1.999' })
    : new CopilotAdapter({ ...options, tokens: tokensOf(row, accounts) })
  const adapter = adapterOf('alpha', 'beta', 'gamma')
  for (const [account, expected] of [
    ['beta', { context: BETA.context, output: builtin.maxTokens, efforts: [BETA.effort] }],
    ['alpha', { context: ALPHA.context, output: builtin.maxTokens, efforts: [ALPHA.effort] }],
    ['gamma', { context: builtin.contextWindow, output: builtin.maxTokens, efforts: undefined }],
    [undefined, { context: ALPHA.context, output: builtin.maxTokens, efforts: [ALPHA.effort] }],
  ] as const) {
    const { context, defaultMaxTokens: output, reasoning } = await adapter.resolveOwnModel(row.provider, row.builtin, account)
    assert.deepEqual({ context: context?.contextWindow, output, efforts: reasoning?.efforts.map(({ id }) => String(id)) }, expected, account ?? 'no account')
  }
})
