import type { AccountPreferences, ProviderPreferences } from '../provider-settings.js'

export interface AccountCatalogRow {
  key: string
  label: string
  models: { id: string; name: string }[]
  unavailable?: boolean
}

export type AccountPreferencePatch = {
  [K in keyof AccountPreferences]?: AccountPreferences[K] | undefined
}

/** Missing allowlist follows discovery; explicit [] must remain empty. */
export function accountPoolSelection(account: AccountPreferences, models: readonly { id: string }[]): Set<string> {
  const selected = account.poolModels ?? models.map(model => model.id)
  return new Set(selected)
}

/** Retain unavailable saved IDs so a temporary catalog failure cannot erase them. */
export function accountModelRows(account: AccountCatalogRow, preferences: AccountPreferences) {
  const known = new Set(account.models.map(model => model.id))
  return [
    ...account.models.map(model => ({ ...model, unavailable: false })),
    ...[...accountPoolSelection(preferences, account.models)].filter(id => !known.has(id)).map(id => ({ id, name: id, unavailable: true })),
  ]
}

/** The model editor owns everything except the separately managed accounts. */
export function mergeLatestAccounts(draft: ProviderPreferences, latest: ProviderPreferences): ProviderPreferences {
  const { accounts: _stale, ...settings } = draft
  return { ...settings, ...(latest.accounts === undefined ? {} : { accounts: latest.accounts }) }
}

/** Apply per-field account edits over the latest account map; explicit undefined deletes a field. */
export function applyAccountPatch(
  base: AccountPreferences | undefined,
  patch: AccountPreferencePatch,
): AccountPreferences {
  const next: AccountPreferences = { ...base }
  if (Object.hasOwn(patch, 'alias')) {
    if (patch.alias === undefined || !patch.alias.trim()) delete next.alias
    else next.alias = patch.alias
  }
  if (Object.hasOwn(patch, 'poolEnabled')) {
    if (patch.poolEnabled === undefined) delete next.poolEnabled
    else next.poolEnabled = patch.poolEnabled
  }
  if (Object.hasOwn(patch, 'independentEntry')) {
    if (patch.independentEntry === undefined) delete next.independentEntry
    else next.independentEntry = patch.independentEntry
  }
  if (Object.hasOwn(patch, 'poolModels')) {
    if (patch.poolModels === undefined) delete next.poolModels
    else next.poolModels = patch.poolModels
  }
  return next
}

/** Only touched accounts and touched fields patch their latest preferences; other settings survive. */
export function mergeAccountChanges(
  latest: ProviderPreferences,
  changes: Record<string, AccountPreferencePatch>,
): ProviderPreferences {
  const accounts: Record<string, AccountPreferences> = { ...latest.accounts }
  for (const [key, patch] of Object.entries(changes)) {
    accounts[key] = applyAccountPatch(accounts[key], patch)
  }
  return { ...latest, accounts }
}

/**
 * Build a minimal delta payload for setProviderSettings when the route is not
 * owned (`catalogAvailable: false`). Never spreads existing settings or writes
 * restricted model-catalog fields back to the server.
 */
export function buildDeltaSettingsPayload(input: {
  nameDirty: boolean
  displayName: string
  cacheTtlDirty: boolean
  cacheTtl: ProviderPreferences['promptCacheTtl'] | ''
  contextDirty: boolean
  contextWindow: number | undefined
  reserveDirty: boolean
  defaultMaxTokens: number | undefined
  changes: Record<string, AccountPreferencePatch>
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  if (input.nameDirty) payload.displayName = input.displayName.trim()
  if (input.cacheTtlDirty) payload.promptCacheTtl = input.cacheTtl === '' || input.cacheTtl === undefined ? null : input.cacheTtl
  if (input.contextDirty) payload.contextWindow = input.contextWindow ?? null
  if (input.reserveDirty) payload.defaultMaxTokens = input.defaultMaxTokens ?? null
  const accounts: Record<string, Record<string, unknown>> = {}
  for (const [key, patch] of Object.entries(input.changes)) {
    const entry: Record<string, unknown> = {}
    if (Object.hasOwn(patch, 'alias')) entry.alias = (patch.alias ?? '').trim()
    if (Object.hasOwn(patch, 'poolEnabled') && patch.poolEnabled !== undefined) entry.poolEnabled = patch.poolEnabled
    if (Object.hasOwn(patch, 'independentEntry') && patch.independentEntry !== undefined) entry.independentEntry = patch.independentEntry
    if (Object.keys(entry).length > 0) accounts[key] = entry
  }
  if (Object.keys(accounts).length > 0) payload.accounts = accounts
  return payload
}
