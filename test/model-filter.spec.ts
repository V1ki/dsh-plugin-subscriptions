import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  contextWindowChoice, contextWindowTiers, formatWindowLabel,
  modelEditorNotice, modelEditorState, modelListState, pruneDefaultContextOverrides, savedModelIds,
} from '../src/client/model-filter.js'
import { refreshFailureText } from '../src/client/account-preferences.js'
import { en, zh } from '../src/client/locales.js'

test('a provider without rows reports provider-empty, not an empty filter result', () => {
  assert.equal(modelListState(0, 0), 'provider-empty')
})

test('a query that matches nothing keeps the existing filter message', () => {
  assert.equal(modelListState(3, 0), 'filter-empty')
})

test('matches render rows, including the single-match and all-match cases', () => {
  assert.equal(modelListState(3, 1), 'rows')
  assert.equal(modelListState(3, 3), 'rows')
})

test('the empty-provider check is the FIRST branch, so a query cannot outrank it', () => {
  // Same input as the first case on purpose: what this pins is the ORDER of the two
  // checks. Swapping them (asking 'did the query match?' first) turns the reported
  // symptom back on — an empty provider would print the filter message again.
  assert.equal(modelListState(0, 0), 'provider-empty')
  // The signature cannot express 'a query outranks an empty provider' any other way:
  // `matched` can never exceed `total`, so the only overlapping input is (0, 0).
})

test('saved visibility and display names are rows too, so they are never swallowed', () => {
  assert.deepEqual(savedModelIds(['a'], { b: 'Bee' }), ['a', 'b'])
  assert.deepEqual(savedModelIds(['a', 'a'], undefined), ['a'])
  assert.deepEqual(savedModelIds(undefined, undefined), [])
  // The editor feeds discovered + saved into the total: with a saved row (and a matching
  // query) the editor must show rows, not the empty-provider notice.
  const discovered: string[] = []
  const saved = savedModelIds(['saved-model'], undefined)
  assert.equal(modelListState(discovered.length + saved.length, saved.length), 'rows')
  assert.equal(modelListState(discovered.length + saved.length, 0), 'filter-empty')
  assert.equal(modelListState(discovered.length + saved.length, saved.length + saved.length), 'rows')
})

test('the notice names the reason the payload proves, not a guess', () => {
  // No account connected at all.
  assert.equal(modelEditorNotice([]), 'noAccount')
  // Accounts exist but every discovery failed or timed out: retry, do not tell them to log in.
  assert.equal(modelEditorNotice([{ key: 'a', label: 'A', models: [], unavailable: true }]), 'discoveryFailed')
  assert.equal(
    modelEditorNotice([
      { key: 'a', label: 'A', models: [], unavailable: true },
      { key: 'b', label: 'B', models: [], unavailable: true },
    ]),
    'discoveryFailed',
  )
  // A connected account answered (even with nothing in it): neutral copy, not "log in".
  assert.equal(modelEditorNotice([{ key: 'a', label: 'A', models: [] }]), 'noModels')
  assert.equal(
    modelEditorNotice([
      { key: 'a', label: 'A', models: [], unavailable: true },
      { key: 'b', label: 'B', models: [] },
    ]),
    'noModels',
  )
})

test('saved subagent speeds keep undiscovered models editable without duplicating rows', () => {
  const saved = savedModelIds(undefined, undefined, { 'saved-codex': 'fast' })
  assert.deepEqual(saved, ['saved-codex'])
  assert.equal(modelEditorState({ discovered: 0, saved: saved.length, matched: saved.length, accounts: [] }).listState, 'rows')
  assert.deepEqual(savedModelIds(['shared'], { shared: 'Shared' }, { shared: 'standard', extra: 'fast' }), ['shared', 'extra'])
})

test('the combined decision counts saved rows and picks the honest notice', () => {
  // Nothing discovered, nothing saved: no rows, and the reason is "no account yet".
  assert.deepEqual(modelEditorState({ discovered: 0, saved: 0, matched: 0, accounts: [] }), {
    listState: 'provider-empty',
    noticeKey: 'modelDefaultsNoAccount',
  })
  // Saved rows keep the editor useful even with an empty catalog.
  assert.deepEqual(modelEditorState({ discovered: 0, saved: 2, matched: 2, accounts: [] }), {
    listState: 'rows',
    noticeKey: 'modelDefaultsNoAccount',
  })
  // Discovered rows plus a query that excludes them keeps the filter message.
  assert.deepEqual(modelEditorState({ discovered: 3, saved: 0, matched: 0, accounts: [{ key: 'a', label: 'A', models: [] }] }), {
    listState: 'filter-empty',
    noticeKey: 'modelDefaultsNoModels',
  })
  // Every connected account failed discovery: say so instead of asking them to log in.
  assert.deepEqual(
    modelEditorState({ discovered: 0, saved: 0, matched: 0, accounts: [{ key: 'a', label: 'A', models: [], unavailable: true }] }),
    { listState: 'provider-empty', noticeKey: 'modelDefaultsDiscoveryFailed' },
  )
})
test('every notice has copy in both dictionaries, and the Chinese one is Chinese', () => {
  const keys = ['modelDefaultsNoModels', 'modelDefaultsNoAccount', 'modelDefaultsDiscoveryFailed'] as const
  for (const key of keys) {
    assert.ok(en[key].length > 0, key)
    assert.ok(zh[key].length > 0, key)
    assert.match(zh[key], /[\u4e00-\u9fff]/, key + ' must be translated, not left in English')
  }
  assert.match(en.modelDefaultsNoAccount, /account/i)
  assert.match(en.modelDefaultsDiscoveryFailed, /refresh/i)
})

test('window labels stay compact and exact', () => {
  assert.equal(formatWindowLabel(256_000), '256K')
  assert.equal(formatWindowLabel(500_000), '500K')
  assert.equal(formatWindowLabel(1_000_000), '1M')
  assert.equal(formatWindowLabel(872_500), '872500')
  assert.equal(formatWindowLabel(undefined), '')
})

test('the grok window picker offers catalog tiers minus the followed default', () => {
  assert.deepEqual(contextWindowTiers({ defaultContextWindow: 256_000, contextWindowOptions: [256_000, 500_000] }), [500_000])
  assert.deepEqual(contextWindowTiers({ defaultContextWindow: 256_000 }), [])
})

test('the window picker keeps an unoffered saved tier visible instead of rewriting it', () => {
  const model = { defaultContextWindow: 256_000, contextWindowOptions: [256_000, 500_000] }
  // Follow provider: empty value, both real choices offered.
  assert.deepEqual(contextWindowChoice('', model), { value: '', tiers: [500_000] })
  // A saved tier the picker offers selects it.
  assert.deepEqual(contextWindowChoice('500000', model), { value: '500000', tiers: [500_000] })
  // Saving the default explicitly is the same choice as following the provider.
  assert.deepEqual(contextWindowChoice('256000', model), { value: '', tiers: [500_000] })
  // A tier the catalog stopped offering stays visible but disabled (issue #149).
  assert.deepEqual(contextWindowChoice('500000', { defaultContextWindow: 256_000 }), {
    value: '500000', tiers: [], unavailable: 500_000,
  })
  // Garbage never reaches the wire.
  for (const bad of ['-1', '1.5', 'abc', '  ']) {
    assert.deepEqual(contextWindowChoice(bad, model), { value: '', tiers: [500_000] }, bad)
  }
})

test('the grok window picker copy exists in both languages', () => {
  for (const key of ['modelsContextWindow', 'modelsContextFollow', 'modelsContextUnavailableOption', 'modelsContextGrokHint'] as const) {
    assert.ok(en[key].length > 0, `en.${key}`)
    assert.ok(zh[key].length > 0, `zh.${key}`)
  }
  assert.match(en.modelsContextFollow, /\{default\}/)
  assert.match(zh.modelsContextUnavailableOption, /\{value\}/)
})

test('an explicit override equal to the advertised default is not persisted', () => {
  const models = [
    { id: 'grok-4.7', defaultContextWindow: 500_000 },
    { id: 'codex-model', defaultContextWindow: 400_000 },
  ]
  const kept = pruneDefaultContextOverrides({ 'grok-4.7': 500_000, 'codex-model': 872_000, missing: 123 }, models)
  assert.equal(Object.getPrototypeOf(kept), null)
  assert.deepEqual({ ...kept }, { 'codex-model': 872_000, missing: 123 })
  // Nothing to drop when every saved window differs from its default.
  assert.deepEqual({ ...pruneDefaultContextOverrides({}, models) }, {})
  // Prototype keys stay own properties rather than mutating Object.prototype.
  const protoInput = JSON.parse('{"__proto__":500000,"toString":256000}') as Record<string, number>
  const protoKept = pruneDefaultContextOverrides(protoInput, models)
  assert.equal(Object.hasOwn(protoKept, '__proto__'), true)
  assert.equal(protoKept['__proto__'], 500_000)
  assert.equal(protoKept['toString'], 256_000)
})

test('a refresh that cleared the list says so and suggests a login, in both languages', () => {
  const row = { key: 'a', label: 'A', models: [], refreshError: 'HTTP 401' }
  assert.equal(refreshFailureText(row), 'modelsRefreshFailed')
  assert.equal(refreshFailureText({ ...row, listCleared: true }), 'modelsRefreshRefused')
  assert.match(en.modelsRefreshFailed, /stay in use/)
  assert.doesNotMatch(en.modelsRefreshRefused, /stay in use/)
  assert.match(en.modelsRefreshRefused, /cleared.*log in/i)
  assert.match(zh.modelsRefreshRefused, /清除.*重新登录/)
  for (const text of [en.modelsRefreshRefused, zh.modelsRefreshRefused]) for (const slot of ['{account}', '{message}']) assert.ok(text.includes(slot), slot)
})
