import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { PromptCacheTtlSetting, ProviderPreferences } from '../provider-settings.js'
import type { SubscriptionProvider } from './SubscriptionsSection.js'
import type { SubscriptionsKey } from './locales.js'
import { callSubscriptionsAuth } from './subscriptions-rpc.js'
import { accountModelRows, accountPoolSelection, applyAccountPatch, buildDeltaSettingsPayload, mergeAccountChanges, mergeLatestAccounts } from './account-preferences.js'
import type { AccountCatalogRow, AccountPreferencePatch } from './account-preferences.js'
import { ProviderModelEditor } from './ProviderModelEditor.js'
import type { ProviderModelEditorHandle } from './ProviderModelEditor.js'
import { notifyDisplayNameChange } from './display-name-events.js'
import { dialogLayout, providerSettingsCss } from './provider-settings-styles.js'
import { SubscriptionTabs } from './SubscriptionTabs.js'
import { SettingHelp } from './SettingHelp.js'
import { CODEX_DEFAULT_MAX_TOKENS } from '../codex-budget-defaults.js'

interface Catalog {
  catalogAvailable?: boolean
  settings: ProviderPreferences
  accounts: AccountCatalogRow[]
  /** Claude only: what "follow config" currently resolves to. */
  promptCacheTtlDefault?: PromptCacheTtlSetting
}
const PROMPT_CACHE_TTLS: readonly PromptCacheTtlSetting[] = ['5m', '1h']
interface Props {
  provider: SubscriptionProvider
  name: string
  /** Changes when the connected account set changes while the dialog is open. */
  accountsVersion?: string
  rpc: ConnectionHandle['rpc']
  t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string
  onClose: () => void
}
const { border, stack, actions } = dialogLayout

/** Native top-layer dialog provides keyboard containment, Escape and focus restoration. */
export function ProviderAccountManager({ provider, name, accountsVersion, rpc, t, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const description = useId()
  const cacheTtlId = useId()
  const displayNameId = useId()
  const tabIdPrefix = useId()
  const [selectedAccount, setSelectedAccount] = useState<string>()
  const selectedAccountRef = useRef<string | undefined>(undefined)
  selectedAccountRef.current = selectedAccount
  const tabRefs = useRef<Record<string, HTMLButtonElement>>({})
  const restoreAccountFocus = useRef(false)
  const initialized = useRef(false)
  const contextWindowId = useId()
  const outputReserveId = useId()
  const [catalog, setCatalog] = useState<Catalog>()
  const [changes, setChanges] = useState<Record<string, AccountPreferencePatch>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [modelsDirty, setModelsDirty] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const [nameDirty, setNameDirty] = useState(false)
  /** '' follows the plugin config; otherwise an explicit TTL. */
  const [cacheTtl, setCacheTtl] = useState<PromptCacheTtlSetting | ''>('')
  const [cacheTtlDirty, setCacheTtlDirty] = useState(false)
  const [contextWindow, setContextWindow] = useState('')
  const [outputReserve, setOutputReserve] = useState('')
  const [contextDirty, setContextDirty] = useState(false)
  const [reserveDirty, setReserveDirty] = useState(false)
  const [budgetSubmitted, setBudgetSubmitted] = useState(false)
  const alive = useRef(true)
  const saveLock = useRef(false)
  const editor = useRef<ProviderModelEditorHandle>(null)
  useEffect(() => {
    alive.current = true
    const element = dialog.current!
    const previous = document.activeElement
    element.showModal()
    return () => {
      alive.current = false
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])
  useEffect(() => {
    let current = true
    setLoading(true)
    setError('')
    void callSubscriptionsAuth<Catalog>(rpc, 'providerSettings', { provider }).then(data => {
      if (current) {
        // Keep all drafts when another client connects or disconnects an account.
        if (!initialized.current) {
          setDisplayName(data.settings.displayName ?? '')
          setCacheTtl(data.settings.promptCacheTtl ?? '')
          setContextWindow(data.settings.contextWindow?.toString() ?? '')
          setOutputReserve(data.settings.defaultMaxTokens?.toString() ?? '')
          initialized.current = true
        }
        const previous = selectedAccountRef.current
        if (previous !== undefined && !data.accounts.some(account => account.key === previous)) {
          const focus = document.activeElement
          const oldTab = tabRefs.current[previous]
          const oldPanel = oldTab?.getAttribute('aria-controls')
          restoreAccountFocus.current = focus === oldTab || !!(oldPanel && document.getElementById(oldPanel)?.contains(focus))
          setSelectedAccount(data.accounts[0]?.key)
        } else if (previous === undefined) setSelectedAccount(data.accounts[0]?.key)
        setCatalog(data)
      }
    }).catch(error => {
      if (current) setError(t('accountsLoadFailed', { message: error instanceof Error ? error.message : String(error) }))
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [provider, rpc, attempt, accountsVersion])
  useLayoutEffect(() => {
    if (!restoreAccountFocus.current) return
    restoreAccountFocus.current = false
    if (selectedAccount !== undefined && tabRefs.current[selectedAccount]) tabRefs.current[selectedAccount].focus()
    else dialog.current?.querySelector<HTMLButtonElement>('header button')?.focus()
  }, [catalog, selectedAccount])

  // Empty means no override. Reject exponents, decimals, signs and unsafe integers.
  function parseBudget(value: string): number | undefined {
    if (!/^[0-9]+$/.test(value)) return undefined
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
  }
  const contextInvalid = contextWindow !== '' && parseBudget(contextWindow) === undefined
  const reserveInvalid = outputReserve !== '' && parseBudget(outputReserve) === undefined

  const catalogAvailable = catalog?.catalogAvailable !== false
  function editField(key: string, patch: AccountPreferencePatch) {
    setChanges(current => ({ ...current, [key]: { ...current[key], ...patch } }))
  }
  /**
   * One submit for both drafts: the model editor's (visibility, effort,
   * context, tools) and this dialog's account edits. A failure keeps the
   * dialog open with every edit intact.
   */
  async function save() {
    if (saveLock.current) return
    if (provider === 'codex' && (contextInvalid || reserveInvalid)) {
      setBudgetSubmitted(true)
      return
    }
    // An invalid model draft (e.g. a malformed context window) blocks the
    // whole submit; the editor shows the reason next to the field.
    const models = !catalogAvailable || editor.current === null ? { efforts: [] } : editor.current.collect()
    if (models === undefined) return
    saveLock.current = true
    setSaving(true)
    setSaveError('')
    let savedEfforts = 0
    try {
      if (!catalogAvailable) {
        const settings = buildDeltaSettingsPayload({
          nameDirty,
          displayName,
          cacheTtlDirty,
          cacheTtl,
          contextDirty,
          contextWindow: parseBudget(contextWindow),
          reserveDirty,
          defaultMaxTokens: parseBudget(outputReserve),
          changes,
        })
        await callSubscriptionsAuth(rpc, 'setProviderSettings', { provider, settings })
        if (nameDirty) notifyDisplayNameChange(provider, displayName.trim() || undefined)
        if (alive.current) onClose()
        return
      }
      for (const { model, effort } of models.efforts) {
        await callSubscriptionsAuth(rpc, 'setModelDefault', { provider, model, ...(effort ? { effort } : {}) })
        savedEfforts++
        if (!alive.current) return
      }
      // Re-read before writing: another client may have saved since this
      // dialog loaded, and a stale snapshot must never be written back.
      const latest = await callSubscriptionsAuth<Catalog>(rpc, 'providerSettings', { provider })
      if (!alive.current) return
      const base = models.settings === undefined ? latest.settings : mergeLatestAccounts(models.settings, latest.settings)
      const { displayName: _staleName, promptCacheTtl: _staleTtl, contextWindow: _staleContext, defaultMaxTokens: _staleReserve, ...rest } = mergeAccountChanges(base, changes)
      const savedName = nameDirty ? displayName.trim() : latest.settings.displayName
      const savedTtl = cacheTtlDirty ? cacheTtl : latest.settings.promptCacheTtl
      const savedContext = contextDirty ? parseBudget(contextWindow) : latest.settings.contextWindow
      const savedReserve = reserveDirty ? parseBudget(outputReserve) : latest.settings.defaultMaxTokens
      const settings = {
        ...rest,
        ...(savedName ? { displayName: savedName } : {}),
        ...(savedTtl ? { promptCacheTtl: savedTtl } : {}),
        ...(savedContext === undefined ? {} : { contextWindow: savedContext }),
        ...(savedReserve === undefined ? {} : { defaultMaxTokens: savedReserve }),
      }
      await callSubscriptionsAuth(rpc, 'setProviderSettings', { provider, settings })
      notifyDisplayNameChange(provider, settings.displayName)
      if (alive.current) onClose()
    } catch (error) {
      if (alive.current) {
        const message = error instanceof Error ? error.message : String(error)
        setSaveError((savedEfforts ? t('modelsPartialSave') + ' ' : '') + t('accountsSaveFailed', { message }))
      }
    } finally {
      saveLock.current = false
      if (alive.current) setSaving(false)
    }
  }
  const activeAccount = catalog?.accounts.some(account => account.key === selectedAccount)
    ? selectedAccount : catalog?.accounts[0]?.key
  // Encode UTF-16 units rather than using raw account identifiers in DOM ids.
  const accountId = (key: string) => Array.from({ length: key.length }, (_, index) => key.charCodeAt(index).toString(16).padStart(4, '0')).join('') || 'empty'
  return <dialog className="dsh-subscription-manager" ref={dialog} aria-labelledby={title} aria-describedby={description}
    onCancel={event => { if (saveLock.current) event.preventDefault() }} onClose={onClose}
    style={{ width: 900, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100dvh - 32px)', overflow: 'auto' }}>
    <style>{providerSettingsCss}</style>
    <div style={{ ...stack, padding: 20 }}>
      <header style={{ ...actions, justifyContent: 'space-between' }}>
        <h2 id={title} style={{ margin: 0 }}>{t('accountsTitle', { provider: name })}</h2>
        <button type="button" autoFocus disabled={saving} onClick={onClose}>{t('imageClose')}</button>
      </header>
      <p id={description} className="dsh-subscription-hint">{t('accountsHint')}</p>
      {error && <p role="alert">{error}</p>}
      {loading && <p role="status" className="dsh-subscription-hint">{t('accountsLoading')}</p>}
      {!loading && (!catalog || !!error) && <button type="button" onClick={() => setAttempt(value => value + 1)}>{t('modelDefaultsRetry')}</button>}
      {catalog && <fieldset disabled={saving} style={{ ...stack, border: 0, margin: 0, padding: 0 }}>
        <section style={{ ...stack, gap: 6, paddingBottom: 8 }}>
          <div style={{ ...actions, gap: 4 }}>
            <label htmlFor={displayNameId}><strong>{t('subscriptionDisplayName')}</strong></label>
            <SettingHelp title={t('subscriptionDisplayName')} hint={t('subscriptionDisplayNameHint')} t={t} portal={false} />
          </div>
          <div style={actions}>
            <input id={displayNameId} maxLength={80} value={displayName} placeholder={name} style={{ flex: '1 1 200px' }}
              onChange={event => { setDisplayName(event.target.value); setNameDirty(true) }} />
            <button type="button" disabled={!displayName}
              onClick={() => { setDisplayName(''); setNameDirty(true) }}>{t('displayNameReset')}</button>
          </div>
        </section>
        {provider === 'claude' && <section style={{ ...stack, gap: 6, paddingBottom: 8 }}>
          {/* Not a wrapping label: a select's accessible name would otherwise repeat its selected option. */}
          <label htmlFor={cacheTtlId}><strong>{t('claudePromptCacheTtl')}</strong></label>
          <select id={cacheTtlId} value={cacheTtl} style={{ justifySelf: 'start' }}
            onChange={event => { setCacheTtl(event.target.value as PromptCacheTtlSetting | ''); setCacheTtlDirty(true) }}>
            <option value="">{t('claudePromptCacheTtlDefault', { ttl: catalog.promptCacheTtlDefault ?? '5m' })}</option>
            {PROMPT_CACHE_TTLS.map(ttl => <option key={ttl} value={ttl}>{t(`claudePromptCacheTtl${ttl}`)}</option>)}
          </select>
          <small className="dsh-subscription-hint">{t('claudePromptCacheTtlHint')}</small>
        </section>}
        {catalog.accounts.length === 0 && <p className="dsh-subscription-hint">{t('accountsEmpty')}</p>}
        {catalog.accounts.length > 0 && <SubscriptionTabs prefix={tabIdPrefix} label={t('accountsTabs')}
          scrollLeftLabel={t('scrollAccountsLeft')} scrollRightLabel={t('scrollAccountsRight')}
          active={activeAccount} onSelect={setSelectedAccount} tabRefs={tabRefs} tabs={catalog.accounts.map(account => {
            const alias = applyAccountPatch(catalog.settings.accounts?.[account.key], changes[account.key] ?? {}).alias?.trim()
            return { key: account.key, id: accountId(account.key), label: alias || account.label,
              ariaLabel: alias ? alias + ' — ' + account.label : account.label }
          })} />}
        {catalog.accounts.map(account => {
          const preferences = applyAccountPatch(catalog.settings.accounts?.[account.key], changes[account.key] ?? {})
          const selected = accountPoolSelection(preferences, account.models)
          const models = accountModelRows(account, preferences).sort((a, b) =>
            b.name.localeCompare(a.name, undefined, { sensitivity: 'base', numeric: true }) || b.id.localeCompare(a.id))
          return <div key={account.key} role="tabpanel" id={`${tabIdPrefix}-panel-${accountId(account.key)}`}
            aria-labelledby={`${tabIdPrefix}-tab-${accountId(account.key)}`} hidden={activeAccount !== account.key} tabIndex={0}>
          <fieldset style={{ ...stack, border, borderRadius: 'var(--dsw-radius-lg, 12px)', padding: 14, margin: 0 }}>
            <legend style={{ padding: '0 6px', overflowWrap: 'anywhere', maxWidth: '100%' }}>{account.label}</legend>
            {account.unavailable && <p className="dsh-subscription-hint">{t('accountsCatalogUnavailable')}</p>}
            <label style={{ ...stack, gap: 6 }}>
              <span className="dsh-subscription-label">{t('accountsAlias')}</span>
              <input value={preferences.alias ?? ''} placeholder={account.label}
                onChange={event => editField(account.key, { alias: event.target.value.trim() ? event.target.value : undefined })} />
            </label>
            <label><input type="checkbox" checked={preferences.poolEnabled !== false}
              onChange={event => editField(account.key, { poolEnabled: event.target.checked })} /> {t('accountsPoolEnabled')}</label>
            <label><input type="checkbox" checked={preferences.independentEntry === true}
              onChange={event => editField(account.key, { independentEntry: event.target.checked })} /> {t('accountsIndependent')}</label>
            <p className="dsh-subscription-hint">{t('accountsIndependentHint')}</p>
            <details>
              <summary style={{ cursor: 'pointer', fontSize: 13 }}>{t('accountsModels')} · {preferences.poolModels === undefined
                ? t('accountsModelsAll') : t('accountsModelsCount', { count: selected.size })}</summary>
              <fieldset disabled={!catalogAvailable} style={{ ...stack, border: 0, padding: 0, margin: '12px 0 0' }}>
                <p className="dsh-subscription-hint">{t('accountsModelsHint')}</p>
                <label><input type="checkbox" checked={preferences.poolModels === undefined} onChange={event => {
                  editField(account.key, { poolModels: event.target.checked ? undefined : account.models.map(model => model.id) })
                }} /> {t('accountsModelsAutomatic')}</label>
                <div style={actions}>
                  <button type="button" onClick={() => editField(account.key, { poolModels: models.map(model => model.id) })}>{t('modelsSelectAll')}</button>
                  <button type="button" onClick={() => editField(account.key, { poolModels: [] })}>{t('modelsSelectNone')}</button>
                </div>
                <div style={{ ...stack, gap: 8, maxHeight: 240, overflowY: 'auto' }}>
                  {models.map(model => <label key={model.id} style={{ overflowWrap: 'anywhere' }}>
                    <input type="checkbox" checked={selected.has(model.id)} onChange={event => {
                      const next = new Set(selected)
                      if (event.target.checked) next.add(model.id); else next.delete(model.id)
                      editField(account.key, { poolModels: [...next] })
                    }} /> {model.name}{model.unavailable && ` (${t('modelsUnavailable')})`}
                  </label>)}
                  {models.length === 0 && <p className="dsh-subscription-hint">{t('accountsNoModels')}</p>}
                </div>
              </fieldset>
            </details>
          </fieldset>
          </div>
        })}
        {provider === 'codex' && <section style={{ ...stack, gap: 10, paddingBottom: 8 }}>
          <h3 style={{ margin: 0 }}>{t('codexModelDefaults')}</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: 12, alignItems: 'start' }}>
            <div style={{ ...stack, gap: 6 }}>
              <div style={{ ...actions, gap: 4 }}>
                <label htmlFor={contextWindowId}>{t('codexGlobalContext')}</label>
                <SettingHelp title={t('codexGlobalContext')} hint={t('codexGlobalContextHint')} t={t} portal={false} />
              </div>
              <input id={contextWindowId} type="text" inputMode="numeric" value={contextWindow} placeholder={t('codexContextDefault')}
                aria-describedby={budgetSubmitted && contextInvalid ? contextWindowId + '-error' : undefined}
                aria-invalid={budgetSubmitted && contextInvalid || undefined}
                onChange={event => { setContextWindow(event.target.value); setContextDirty(true) }} />
              {budgetSubmitted && contextInvalid && <small id={contextWindowId + '-error'} role="alert">{t('codexBudgetInvalid')}</small>}
            </div>
            <div style={{ ...stack, gap: 6 }}>
              <div style={{ ...actions, gap: 4 }}>
                <label htmlFor={outputReserveId}>{t('codexOutputReserve')}</label>
                <SettingHelp title={t('codexOutputReserve')} hint={t('codexOutputReserveHint')} t={t} portal={false} />
              </div>
              <input id={outputReserveId} type="text" inputMode="numeric" value={outputReserve} placeholder={t('codexBudgetDefault', { value: CODEX_DEFAULT_MAX_TOKENS.toLocaleString() })}
                aria-describedby={budgetSubmitted && reserveInvalid ? outputReserveId + '-error' : undefined}
                aria-invalid={budgetSubmitted && reserveInvalid || undefined}
                onChange={event => { setOutputReserve(event.target.value); setReserveDirty(true) }} />
              {budgetSubmitted && reserveInvalid && <small id={outputReserveId + '-error'} role="alert">{t('codexBudgetInvalid')}</small>}
            </div>
          </div>
        </section>}
      </fieldset>}
      {catalogAvailable
        ? <ProviderModelEditor ref={editor} provider={provider} rpc={rpc} t={t} disabled={saving} globalContextWindow={parseBudget(contextWindow)} onDirtyChange={setModelsDirty} />
        : <p className="dsh-subscription-hint" style={{ borderTop: border, marginTop: 12, paddingTop: 12 }}>{t('accountsCatalogUnavailable')}</p>}
      <footer style={{ ...stack, gap: 8, borderTop: border, padding: '14px 0 8px',
        position: 'sticky', bottom: 0, background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1))' }}>
        {saveError && <p role="alert">{saveError}</p>}
        <div style={{ ...actions, justifyContent: 'flex-end' }}>
          <button type="button" disabled={saving} onClick={onClose}>{t('cancel')}</button>
          <button type="button" className="dsh-subscription-primary" disabled={loading || saving || (!Object.keys(changes).length && !modelsDirty && !nameDirty && !cacheTtlDirty && !contextDirty && !reserveDirty)}
            onClick={() => { void save() }}>{saving ? t('modelDefaultsSaving') : t('modelsSave')}</button>
        </div>
      </footer>
    </div>
  </dialog>
}
