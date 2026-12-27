/**
 * Subscriptions settings section: one card per subscription provider with an
 * OAuth login/logout flow driven by the node half's `/subscriptions-auth` RPC
 * channel. Login state lives server-side; the page polls `status` only while
 * a login attempt is busy, so an idle page never polls. Usage snapshots also synchronize
 * through a connection-local memory cache shared with the badge.
 *
 * Every color resolves through a `--dsw-alias-*` design token (the ui-theme
 * design-platform.css values flip under `body[data-ds-dark-theme]`), and
 * every user-visible string goes through the locale-bound `t` of the
 * 'settings.subscriptions' namespace. Buttons and inputs take the
 * native settings vocabulary with shared, scoped control states.
 */
import { creditBalanceText, GoogleModelUsage, quotaIsStale, quotaPercent, quotaText, UsageFreshness, useQuotaClock } from './quota-display.js'
import { useQuotaDisplayMode } from './usage-badge-preferences.js'
import { readUsageCache, subscribeUsage } from './usage-cache.js'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { GoogleOAuthView } from '../auth/rpc.js'
import { en } from './locales.js'
import {
  resetActionBlock,
  resetActionTarget,
  resetConfirmationPercents,
  resetConfirmationWarningKey,
  resetConsumeMessageKey,
} from './reset-action.js'
import type { ResetConfirmationDetails } from './reset-action.js'
import { ProviderAccountManager } from './ProviderAccountManager.js'
import { ProviderActionIcon } from './ProviderActionIcon.js'
import { ProviderRefreshButton } from './ProviderRefreshButton.js'
import { SettingHelp } from './SettingHelp.js'
import { SubscriptionTabs } from './SubscriptionTabs.js'
import { providerSettingsCss } from './provider-settings-styles.js'
import { UsageBadgeDisplaySetting } from './UsageBadgeDisplaySetting.js'
import { PoolCooldownSetting } from './PoolCooldownSetting.js'
import type { SubscriptionsKey } from './locales.js'
import type { ProviderUsage as ProviderUsageSnapshot, UsageWindow } from '../providers/common.js'
import { usageWindowLabel } from './usage-format.js'
export type { UsageWindow } from '../providers/common.js'

import { callSubscriptionsAuth, messageOf, SubscriptionsAuthError } from './subscriptions-rpc.js'
export { callSubscriptionsAuth } from './subscriptions-rpc.js'

/** Poll cadence while a provider login attempt is busy. */
const POLL_INTERVAL_MS = 2000

/**
 * Model count above which the expanded default-effort list also offers a name
 * filter; below it the list is short enough to scan.
 */
const MODEL_FILTER_THRESHOLD = 8

/** Subscription provider ids, fixed by the node half's OAuth adapters. */
export type SubscriptionProvider = 'codex' | 'claude' | 'grok' | 'copilot' | 'google-ai-ultra' | 'kimi' | 'glm' | 'qwen'
export type UsageProvider = Exclude<SubscriptionProvider, 'copilot'>

/** One logged-in account as answered by the `status` endpoint. */
export interface AccountStatus {
  key: string
  account?: string
  expiresAt?: number
  plan?: string
  isDefault: boolean
  /** Qwen only: whether this account has a live console session for quota. */
  quotaLinked?: boolean
}

/** One provider's login state as answered by the `status` endpoint. */
export interface ProviderStatus extends GoogleOAuthView {
  /** Picker selection; absent follows discovery, [] hides all model quotas. */
  visibleModels?: string[]
  displayName?: string
  busy: boolean
  accounts: AccountStatus[]
  detail?: string
  /** Qwen only: whether a console session for quota reads is linked. */
  quotaLinked?: boolean
  /** The CLI version the route presents (Codex, Claude), and where it came from. */
  clientVersion?: { version: string; source: ClientVersionSource }
}

export type ClientVersionSource = 'npm' | 'local' | 'fallback' | 'config'

const CLIENT_VERSION_SOURCES: Record<ClientVersionSource, SubscriptionsKey> = {
  npm: 'clientVersionNpm',
  local: 'clientVersionLocal',
  fallback: 'clientVersionFallback',
  config: 'clientVersionConfig',
}

/** `status` endpoint value: the node half owns this shape. */
interface StatusResponse {
  providers: Record<SubscriptionProvider, ProviderStatus>
  /** Effective pool-cooldown switch; absent on a headless/older node half. */
  poolCooldown?: boolean
}

/** Purchased Codex credit balance. Not a usage-limit reset card. */
export interface CreditBalance {
  hasCredits: boolean
  unlimited: boolean
  balance?: string
  overageLimitReached?: boolean
  /** 'currency' renders a money balance (Kimi Extra Usage); absent means credits. */
  unit?: 'credit' | 'currency'
  currency?: string
}

/** `usage` endpoint value: the node half owns this shape. */
export interface ProviderUsage {
  /** Browser receipt time, NOT proof of an upstream quota refresh. Memory-only. */
  receivedAt?: number
  /** Display-only telemetry; does not affect routing or cooldown decisions. */
  fetchedAt?: number
  staleAt?: number
  stale?: boolean
  refreshFailed?: boolean
  retryAt?: number

  supported: boolean
  windows?: UsageWindow[]
  googleModelUsages?: ProviderUsageSnapshot['googleModelUsages']
  plan?: string
  /** Remaining purchased Codex credits from `wham/usage`, when disclosed. */
  credits?: CreditBalance
  resetCredits?: { id?: string; grantedAt?: number; expiresAt?: number }[]
  resetCreditsError?: string
}

/** One model's default-effort picker state as answered by `modelDefaults`. */
export interface ModelDefaultView {
  id: string
  name: string
  /** Advertised effort levels, in catalog order (empty when the model has no reasoning). */
  efforts: { id: string; name: string }[]
  /** The user-configured default effort, when set. */
  configured?: string
}

/** `modelDefaults` endpoint value: one provider's picker state. */
export interface ModelDefaultsCatalog {
  provider: SubscriptionProvider
  models: ModelDefaultView[]
}

/** `proxyGet` endpoint value: the node half owns this shape (no secrets). */
export interface ProxyConfigView {
  mode: 'off' | 'manual' | 'auto'
  enabled: boolean
  url: string
  username?: string
  passwordSet: boolean
  bypass: string[]
  /** The proxy actually in force after resolving `mode` (`auto` asks the OS). */
  effectiveUrl?: string
  /** The system proxy as last detected, present in `auto` mode. */
  system?: {
    found: boolean
    url?: string
    bypass: string[]
    source: 'macos-scutil' | 'windows-registry' | 'env' | 'none'
    error?: string
  }
  error?: string
}

/** `proxyTest` endpoint value. */
export interface ProxyTestResult {
  ok: boolean
  viaProxy: boolean
  status?: number
  latencyMs?: number
  error?: string
}

/** `login` endpoint value: the URL the user completes OAuth at. */
interface LoginResponse {
  authorizeUrl: string
  /** Device-flow providers (copilot): the code the user types at authorizeUrl. */
  userCode?: string
}

/** Injected dependencies of {@link SubscriptionsSection} (slot `inject`). */
export interface SubscriptionsSectionInjected {
  /** Generic logical-RPC caller over the Connection transport. */
  rpc: ConnectionHandle['rpc']
  /** Section copy: translate a 'settings.subscriptions' key with `{name}` template params. */
  t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string
  /** Selects the dashboard page; absent on hosts without the optional layout service. */
  openUsageDashboard?: (() => void) | undefined
}

/**
 * Props delivered by the slot outlet: the inject face spread flat (the
 * renderer erases the share boundary at the render call).
 */
export type SubscriptionsSectionProps = Partial<SubscriptionsSectionInjected> & {
  /** Omit the pointer to the sidebar Usage page when already hosted inside it. */
  hideUsageHint?: boolean
  /** Expand section max-width comfortably when rendered inside the full-width sidebar page. */
  embedded?: boolean
  /** Close the Settings panel; the shell supplies it, embedded renders do not get one. */
  close?: () => void
}

/** Card display metadata, in page order (names are brand names, not translated). */
const PROVIDERS: readonly { id: SubscriptionProvider; name: string }[] = [
  { id: 'codex', name: 'Codex (ChatGPT)' },
  { id: 'claude', name: 'Claude' },
  { id: 'grok', name: 'Grok (X Premium)' },
  { id: 'copilot', name: 'GitHub Copilot' },
  { id: 'google-ai-ultra', name: 'Google AI Ultra' },
  { id: 'kimi', name: 'Kimi Code' },
  { id: 'glm', name: 'GLM Coding Plan' },
  { id: 'qwen', name: 'Qwen 千问AI平台' },
]

/**
 * Providers that finish through a loopback callback can accept a pasted
 * callback URL/code; device-code and server-mediated flows have nothing to
 * paste, so they never render the manual fallback.
 */
const MANUAL_CALLBACK_PROVIDERS: ReadonlySet<SubscriptionProvider> = new Set([
  'codex', 'claude', 'grok', 'google-ai-ultra',
])

/** Sort connected providers first, then by their display names. */
export function sortedSubscriptionProviders(statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>) {
  const rank = (status: ProviderStatus | undefined): number => hasAccount(status) ? 0 : 1
  return [...PROVIDERS].sort((a, b) => {
    const order = rank(statuses[a.id]) - rank(statuses[b.id])
    return order || (statuses[a.id]?.displayName || a.name).localeCompare(statuses[b.id]?.displayName || b.name)
      || a.id.localeCompare(b.id)
  })
}

/** Copy a keyed map without the entries whose key is not in `live`. */
function dropStale<T>(map: Record<string, T>, live: ReadonlySet<string>): Record<string, T> {
  const stale = Object.keys(map).filter(key => !live.has(key))
  if (stale.length === 0) return map
  const next = { ...map }
  for (const key of stale) delete next[key]
  return next
}

/**
 * English-dictionary fallback for a missing inject `t` (standalone renders);
 * the slot inject always supplies the locale-bound one.
 * @param key - dictionary key.
 * @param params - `{name}` template params.
 * @returns the template with params substituted.
 */
function fallbackTranslate(key: SubscriptionsKey, params?: Record<string, unknown>): string {
  let text: string = en[key]
  for (const [name, value] of Object.entries(params ?? {})) {
    text = text.replaceAll(`{${name}}`, String(value))
  }
  return text
}

const styles: Record<string, CSSProperties> = {
  section: {
    display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 560,
    color: 'var(--dsw-alias-label-primary)',
  },
  intro: { margin: 0, color: 'var(--dsw-alias-label-tertiary)', fontSize: 14, lineHeight: '22px' },
  card: {
    border: '0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4))',
    borderRadius: 'var(--dsw-radius-xl, 20px)', background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2))',
    padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 6,
  },
  proxyCard: {
    padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 6,
  },
  separator: { borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
  cardHeader: { display: 'flex', alignItems: 'center', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: '50%', flexShrink: 0 },
  name: { fontWeight: 500, fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-primary)' },
  statusLine: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
  clientVersion: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' },
  errorLine: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)' },
  actions: { display: 'flex', gap: 8, marginTop: 4, alignItems: 'center', flexWrap: 'wrap' },
  usage: {
    display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4,
    borderTop: '0.5px solid var(--dsw-alias-border-l2)', paddingTop: 8,
  },
  usageHeader: { display: 'flex', alignItems: 'center', gap: 8 },
  usageTitle: { fontSize: 12, lineHeight: '18px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' },
  usagePlan: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
  usageRow: { display: 'flex', flexDirection: 'column', gap: 3 },
  usageMeta: {
    display: 'flex', justifyContent: 'space-between', gap: 8,
    fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)',
  },
  accountRow: {
    display: 'flex', flexDirection: 'column', gap: 6,
    border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-lg, 16px)',
    padding: '8px 10px', marginTop: 4,
  },
  accountHeader: { display: 'flex', alignItems: 'center', gap: 8 },
  accountName: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)', userSelect: 'all' },
  starButton: {
    border: 'none', padding: 0, width: 28,
    font: 'inherit', fontSize: 14, lineHeight: '20px', cursor: 'pointer',
    color: 'var(--dsw-alias-state-warn-label)',
  },
  usageTrack: {
    height: 6, borderRadius: 3, overflow: 'hidden',
    background: 'var(--dsw-alias-bg-layer-1)', border: '0.5px solid var(--dsw-alias-border-l2)',
  },
  usageFill: { height: '100%', borderRadius: 3 },
  deviceCode: {
    marginTop: 4, display: 'flex', flexDirection: 'column', gap: 6,
    border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-lg, 16px)',
    padding: '10px 12px', background: 'var(--dsw-alias-bg-layer-1)',
  },
  deviceCodeText: {
    fontFamily: 'monospace', fontSize: 18, lineHeight: '24px', letterSpacing: 2,
    color: 'var(--dsw-alias-label-primary)', userSelect: 'all',
  },
  proxyField: { display: 'flex', flexDirection: 'column', gap: 4 },
  proxyLabel: { fontSize: 13, fontWeight: 500, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)' },
  proxyInput: { width: '100%' },
  manual: { fontSize: 13, lineHeight: '20px' },
  manualRow: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 8 },
  manualInput: { flex: '1 1 200px', minWidth: 0 },
  proxyHint: {
    margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)',
  },
  proxyCheck: {
    display: 'flex', alignItems: 'center', gap: 8,
    fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer',
  },
  proxyMessage: { margin: 0, fontSize: 12, lineHeight: '18px' },
  proxyActions: { display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end', marginTop: 2 },
  modalOverlay: {
    position: 'fixed', inset: 0, zIndex: 1000,
    display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
    background: 'var(--dsw-alias-bg-mask-1, #0006)', backdropFilter: 'var(--dsw-mask-blur, none)',
  },
  modal: {
    width: 460, maxWidth: '100%', maxHeight: '90vh', overflowY: 'auto',
    boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 12,
    padding: '16px 18px', borderRadius: 'var(--dsw-radius-panel, 28px)',
    background: 'var(--dsw-alias-bg-layer-2)', border: 0, boxShadow: 'var(--dsw-elevation-prominent)',
  },
  modalHeader: { display: 'flex', alignItems: 'center', gap: 8 },
  modalTitle: { fontWeight: 500, fontSize: 16, lineHeight: '24px', color: 'var(--dsw-alias-label-primary)' },
  warnBanner: {
    display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4,
    padding: '10px 12px', borderRadius: 'var(--dsw-radius-lg, 12px)',
    border: '0.5px solid var(--dsw-alias-state-warn-label, #d97706)',
    background: 'color-mix(in srgb, var(--dsw-alias-state-warn-label, #d97706) 8%, transparent)',
  },
  warnBannerTitle: {
    fontSize: 12, lineHeight: '18px', fontWeight: 600,
    color: 'var(--dsw-alias-state-warn-label, #b45309)',
  },
  warnBannerBody: {
    margin: 0, fontSize: 12, lineHeight: '18px',
    color: 'var(--dsw-alias-label-secondary)',
  },
}

/** Status dot color for one provider state. */
function dotColor(status: ProviderStatus | undefined): string {
  if (status?.busy === true) return 'var(--dsw-alias-state-warn-label)'
  if ((status?.accounts.length ?? 0) > 0) return 'var(--dsw-alias-state-success-primary)'
  return 'var(--dsw-alias-label-dimmed)'
}

/**
 * Whether a provider has at least one connected account. Multi-account made
 * "logged in" a property of the account list rather than a flag, so every
 * logged-in test goes through this one predicate.
 * @param status - the provider's last reported state, possibly absent.
 * @returns true when the provider serves at least one account.
 */
function hasAccount(status: ProviderStatus | undefined): boolean {
  return (status?.accounts.length ?? 0) > 0
}

export function GoogleOAuthSettings({ status, rpc, t, refresh }: {
  status: ProviderStatus | undefined
  rpc: NonNullable<SubscriptionsSectionInjected['rpc']>
  t: SubscriptionsSectionInjected['t']
  refresh: () => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  useEffect(() => {
    if (open) dialog.current?.showModal()
    else dialog.current?.close()
  }, [open])
  const close = () => { setClientSecret(''); setOpen(false) }
  const save = async (clear = false): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await callSubscriptionsAuth(rpc, 'setGoogleOAuth', {
        provider: 'google-ai-ultra',
        ...(clear ? { clear: true } : { clientId, ...(clientSecret.trim() ? { clientSecret } : {}) }),
      })
      close()
      await refresh()
    } catch (error) {
      setError(messageOf(error))
    } finally {
      setBusy(false)
    }
  }
  const sourceLabels = {
    settings: 'googleOAuthSourceSettings', config: 'googleOAuthSourceConfig',
    env: 'googleOAuthSourceEnv', default: 'googleOAuthSourceDefault',
  } as const
  const source = status?.oauthSource
  const canKeepSecret = status?.oauthClientSecretSet && clientId.trim() === status.oauthClientId
  return <>
    <div role="note" style={styles.warnBanner}>
      <strong style={styles.warnBannerTitle}>{t('googleOAuthTitle')}</strong>
      <p style={styles.warnBannerBody}>{t('googleOAuthNotice')}</p>
      <div style={styles.actions}>
        <a href="https://ai.dev/ultra" target="_blank" rel="noreferrer">{t('googlePlans')}</a>
        <a href="https://ai.google.dev/gemini-api/terms#unpaid-services" target="_blank" rel="noreferrer">{t('googleTerms')}</a>
      </div>
      <div style={styles.actions}>
        {status?.oauthConfigured && source && <span style={styles.statusLine}>
          {t('googleOAuthConfigured', { source: t(sourceLabels[source]) })}
        </span>}
        <button type="button" aria-haspopup="dialog" disabled={status?.busy === true} onClick={() => {
          setClientId(status?.oauthClientId ?? ''); setClientSecret(''); setError(''); setOpen(true)
        }}>{t('googleOAuthEdit')}</button>
      </div>
      {status?.oauthError && <p role="alert" style={styles.errorLine}>{status.oauthError}</p>}
    </div>
    <dialog ref={dialog} className="subscriptions-reset-dialog" aria-labelledby={title}
      onCancel={event => { event.preventDefault(); if (!busy) close() }} onClose={close}
      style={{ ...styles.modal, display: open ? 'flex' : 'none', margin: 'auto', color: 'var(--dsw-alias-label-primary)' }}>
      {open && <form style={{ display: 'grid', gap: 12, width: '100%' }} onSubmit={event => { event.preventDefault(); void save() }}>
        <h3 id={title} style={styles.modalTitle}>{t('googleOAuthTitle')}</h3>
        <p style={styles.statusLine}>{t('googleOAuthOverrideHelp')}</p>
        <label style={{ ...styles.statusLine, display: 'grid', gap: 4 }}>{t('googleOAuthClientId')}
          <input type="text" value={clientId} onChange={event => setClientId(event.target.value)}
            style={styles.manualInput} autoComplete="off" spellCheck={false} disabled={busy} />
        </label>
        <label style={{ ...styles.statusLine, display: 'grid', gap: 4 }}>{t('googleOAuthClientSecret')}
          <input type="password" value={clientSecret} onChange={event => setClientSecret(event.target.value)}
            style={styles.manualInput} autoComplete="new-password" disabled={busy}
            placeholder={canKeepSecret ? t('googleOAuthKeepSecret') : undefined} />
        </label>
        {error && <p role="alert" style={styles.errorLine}>{error}</p>}
        <div className="dsh-subscription-dialog-actions" style={styles.actions}>
          {(status?.oauthClientId || status?.oauthClientSecretSet) && <button type="button" disabled={busy}
            onClick={() => { void save(true) }}>{t('googleOAuthClear')}</button>}
          <button type="button" disabled={busy} onClick={close}>{t('cancel')}</button>
          <button className="dsh-subscription-primary" type="submit" disabled={busy}>{t('googleOAuthSave')}</button>
        </div>
      </form>}
    </dialog>
  </>
}

/** The CLI version a route presents, beside the provider name; nothing for routes without one. */
export function ClientVersionTag({ clientVersion, t }: {
  clientVersion: ProviderStatus['clientVersion']
  t: SubscriptionsSectionInjected['t']
}) {
  if (clientVersion === undefined) return null
  return (
    <span style={styles.clientVersion} title={t('clientVersionHint')}>
      {t('clientVersion', { version: clientVersion.version, source: t(CLIENT_VERSION_SOURCES[clientVersion.source]) })}
    </span>
  )
}

/**
 * One-line status text for one provider state.
 * @param t - section translate.
 * @param status - the provider's last reported state.
 * @returns the localized status line.
 */
function statusText(t: SubscriptionsSectionInjected['t'], status: ProviderStatus | undefined): string {
  if (status === undefined) return t('checking')
  if (status.busy) return t('loginInProgress')
  if (status.accounts.length > 0) return t('loggedInCount', { count: status.accounts.length })
  return t('notLoggedIn')
}

/** Bar fill color: success normally, warn from 80%, error from 95%. Shared with the composer badge. */
export function usageBarColor(usedPercent: number): string {
  if (!Number.isFinite(usedPercent)) return 'var(--dsw-alias-label-dimmed)'
  if (usedPercent >= 95) return 'var(--dsw-alias-state-error-primary)'
  if (usedPercent >= 80) return 'var(--dsw-alias-state-warn-label)'
  return 'var(--dsw-alias-state-success-primary)'
}

function proxySummary({ mode, enabled, url, effectiveUrl, error }: ProxyConfigView): NonNullable<SettingsPreview['proxy']> {
  return { mode, enabled, url, ...(effectiveUrl === undefined ? {} : { effectiveUrl }), ...(error === undefined ? {} : { error }) }
}

/** One-line status text of the proxy config card. */
function proxyStatusText(
  t: SubscriptionsSectionInjected['t'],
  proxy: SettingsPreview['proxy'],
  loadError: string | undefined,
): string {
  if (loadError !== undefined) return t('proxyLoadFailed', { message: loadError })
  if (proxy === undefined) return t('proxyLoading')
  if (proxy.error !== undefined) return t('proxyStatusError', { message: proxy.error })
  if (proxy.mode === 'auto') {
    return proxy.effectiveUrl === undefined
      ? t('proxyStatusAutoMissing')
      : t('proxyStatusAuto', { url: proxy.effectiveUrl })
  }
  if (proxy.enabled) return t('proxyStatusEnabled', { url: proxy.url })
  return t('proxyStatusNone')
}

/** Feedback-line color of the proxy dialog. */
function messageColor(tone: 'success' | 'error'): string {
  return tone === 'error'
    ? 'var(--dsw-alias-state-error-primary)'
    : 'var(--dsw-alias-state-success-primary)'
}

/** What one provider's collapsible default-effort section renders. */
export interface ModelDefaultsView {
  /** Models with reasoning levels, after the name filter — one row each. */
  shown: ModelDefaultView[]
  /** Models with reasoning levels before filtering (the header total). */
  total: number
  /** How many of those carry a user override (the header count). */
  overridden: number
  /** Models without reasoning levels: one count line, never a row each. */
  withoutEfforts: number
  /** Whether the list is long enough to deserve a filter box. */
  showFilter: boolean
}

/**
 * Derive one provider's default-effort section from its catalog and filter.
 * Pure so the collapsed-header counts and the filter stay testable without a
 * DOM: rows come only from models that advertise levels, the count of the rest
 * rides as one line, and the filter matches display name or model id.
 * @param models - the provider's catalog models, or undefined while loading.
 * @param filter - the raw filter input (trimmed and lowercased here).
 * @returns the section's rows and header counts.
 */
export function deriveModelDefaultsView(
  models: readonly ModelDefaultView[] | undefined,
  filter: string,
): ModelDefaultsView {
  const all = models ?? []
  const withEfforts = all.filter(model => model.efforts.length > 0)
  const query = filter.trim().toLowerCase()
  const shown = query === ''
    ? withEfforts
    : withEfforts.filter(model => model.name.toLowerCase().includes(query)
      || model.id.toLowerCase().includes(query))
  return {
    shown,
    total: withEfforts.length,
    overridden: withEfforts.filter(model => model.configured !== undefined).length,
    withoutEfforts: all.length - withEfforts.length,
    showFilter: withEfforts.length > MODEL_FILTER_THRESHOLD,
  }
}

/** Inputs of the default-effort fetch decision (see {@link shouldFetchModelDefaults}). */
export interface ModelDefaultsFetchInput {
  /** Providers that currently have at least one account. */
  loggedIn: readonly SubscriptionProvider[]
  /** Providers whose disclosure is open. */
  open: readonly SubscriptionProvider[]
  /** The account signature the last completed fetch was answered for. */
  loadedFor: string | undefined
  /** The account signature of the current status snapshot. */
  signature: string
  /** Whether the last attempt failed (a failure latches until Retry). */
  failed: boolean
}

/**
 * Whether the default-effort catalog needs (re)fetching.
 *
 * Fetching is gated on an *attempt* signature rather than on the payload
 * being empty: an empty answer is a legitimate result (a narrowed
 * `config.providers`, or a catalog that is momentarily unavailable), and
 * treating it as "not loaded yet" re-ran this effect forever. The signature
 * also covers the accounts, so logging a second provider in refetches
 * instead of leaving that card on the previous answer.
 * @param input - the decision inputs.
 * @returns true when the caller should start a fetch.
 */
export function shouldFetchModelDefaults(input: ModelDefaultsFetchInput): boolean {
  if (input.failed) return false
  if (input.loggedIn.length === 0) return false
  // Only an open disclosure pays for the per-model live resolve.
  if (!input.open.some(provider => input.loggedIn.includes(provider))) return false
  return input.loadedFor !== input.signature
}

/**
 * Stable signature of the accounts a catalog answer depends on. A change
 * means a previous answer is stale (an account arrived or left), so the next
 * open disclosure refetches.
 * @param statuses - the per-provider status snapshot.
 * @returns a signature string, stable across renders with equal accounts.
 */
export function modelDefaultsSignature(
  statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>,
): string {
  return PROVIDERS
    .map(({ id }) => `${id}:${(statuses[id]?.accounts ?? []).map(account => account.key).sort().join(',')}`)
    .join('|')
}

/** Allow one forced read of a previously unsupported account per linked period. */
export function takeLinkedUsageRetry(
  retried: Set<string>, key: string, account: AccountStatus, usage: ProviderUsage | undefined, inflight: boolean,
): boolean {
  if (account.quotaLinked !== true || usage?.supported === true) {
    retried.delete(key)
    return false
  }
  if (usage?.supported !== false || inflight || retried.has(key)) return false
  retried.add(key)
  return true
}

export function AccountAuthActions({ provider, account, busy, t, onQuotaLogin, onLogout }: {
  provider: SubscriptionProvider
  account: AccountStatus
  busy: boolean
  t: SubscriptionsSectionInjected['t']
  onQuotaLogin: () => void
  onLogout: (revoke?: boolean) => void
}) {
  const showQuotaLogin = provider === 'qwen' && !busy
  return <>
    {showQuotaLogin && <button type="button" style={{ marginLeft: 'auto', flexShrink: 0 }} onClick={onQuotaLogin}>
      {t(account.quotaLinked === true ? 'qwenQuotaRelogin' : 'qwenQuotaLogin')}
    </button>}
    <button type="button" style={{ marginLeft: showQuotaLogin ? 8 : 'auto', flexShrink: 0 }} onClick={() => onLogout()}>
      {t('logout')}
    </button>
    {provider === 'google-ai-ultra' && <button type="button" onClick={() => onLogout(true)}>
      {t('googleDisconnect')}
    </button>}
  </>
}

interface SettingsPreview {
  key: number
  providers?: StatusResponse['providers']
  proxy?: Pick<ProxyConfigView, 'mode' | 'enabled' | 'url' | 'effectiveUrl' | 'error'>
}

// The last displayable response belongs to this connection, in browser memory only.
const previews = new WeakMap<SubscriptionsSectionInjected['rpc'], SettingsPreview>()
let nextPreviewKey = 0
const pendingStatuses: Partial<StatusResponse['providers']> = {}

/**
 * The Subscriptions settings page component.
 * @param props - the slot inject face ({@link SubscriptionsSectionInjected}).
 * @returns the section body, or a notice while the RPC face is absent.
 */
export function SubscriptionsSection(props: SubscriptionsSectionProps) {
  if (!props.rpc) return <p style={styles.intro}>{(props.t ?? fallbackTranslate)('unavailable')}</p>
  let preview = previews.get(props.rpc)
  if (!preview) {
    preview = { key: ++nextPreviewKey }
    previews.set(props.rpc, preview)
  }
  return <ConnectedSettings key={preview.key} {...props} rpc={props.rpc} preview={preview} />
}

function ConnectedSettings(props: SubscriptionsSectionProps & { rpc: SubscriptionsSectionInjected['rpc']; preview: SettingsPreview }) {
  const { preview } = props
  const quotaMode = useQuotaDisplayMode()
  const quotaNow = useQuotaClock()
  const { rpc, hideUsageHint = false, embedded = false, close, openUsageDashboard } = props
  const t = props.t ?? fallbackTranslate
  // Settings → Subscriptions must stay a way into the dashboard once the
  // sidebar launcher is hidden; the shell owns the Settings dialog, so the
  // section closes it after asking the layout service for the page.
  const openDashboard = openUsageDashboard === undefined || embedded
    ? undefined
    : (): void => {
        openUsageDashboard()
        close?.()
      }
  const [statuses, setStatuses] = useState(pendingStatuses)
  // Undefined until a status snapshot arrives or the user chooses a tab.
  const [selectedProvider, setSelectedProvider] = useState<SubscriptionProvider>()
  const tabIdPrefix = useId()
  const tabRefs = useRef<Partial<Record<SubscriptionProvider, HTMLButtonElement>>>({})
  const focusToRestore = useRef<{ element: HTMLElement; provider: SubscriptionProvider } | null>(null)
  useLayoutEffect(() => {
    const previous = focusToRestore.current
    focusToRestore.current = null
    if (!previous || (document.activeElement !== document.body && document.activeElement !== previous.element)) return
    if (previous.element.isConnected) previous.element.focus()
    else tabRefs.current[previous.provider]?.focus()
  }, [statuses])
  const statusPending = statuses === pendingStatuses
  const previousStatuses = statusPending ? preview.providers : undefined
  const showingPreview = previousStatuses !== undefined
  const displayedStatuses = previousStatuses ?? statuses
  const sortedProviders = sortedSubscriptionProviders(displayedStatuses)
  const activeProvider = selectedProvider ?? sortedProviders[0].id
  const [errors, setErrors] = useState<Partial<Record<SubscriptionProvider, string>>>({})
  const [manualDrafts, setManualDrafts] = useState<Record<SubscriptionProvider, string>>({
    codex: '', claude: '', grok: '', copilot: '', 'google-ai-ultra': '', kimi: '', glm: '', qwen: '',
  })
  /** Qwen 千问AI平台 inference key draft; saved through the saveKey endpoint. */
  const [qwenKeyDraft, setQwenKeyDraft] = useState('')
  /** Pending device-flow codes (copilot), shown while the attempt polls. */
  const [deviceCodes, setDeviceCodes] = useState<Partial<Record<SubscriptionProvider, { userCode: string; verificationUrl: string }>>>({})
  const [copiedCode, setCopiedCode] = useState<SubscriptionProvider | undefined>(undefined)
  /** Usage snapshots keyed `${provider}:${accountKey}` — every account tracks its own windows. */
  const [usages, setUsages] = useState<Record<string, ProviderUsage>>({})
  const [usageErrors, setUsageErrors] = useState<Record<string, string>>({})
  const [usageLoading, setUsageLoading] = useState<Record<string, boolean>>({})
  const [resetConfirmation, setResetConfirmation] = useState<ResetConfirmationDetails & { account: string; ticket: string; expiresAt: number; creditExpiresAt?: number }>()
  const [resetBusy, setResetBusy] = useState(false)
  const [resetAcknowledged, setResetAcknowledged] = useState(false)
  const [resetMessage, setResetMessage] = useState('')
  const [resetAccount, setResetAccount] = useState<string>()
  const resetDialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (resetConfirmation) resetDialogRef.current?.showModal()
    else resetDialogRef.current?.close()
  }, [resetConfirmation])
  const resetInflight = useRef(false)
  const mountedRef = useRef(true)
  const pollersRef = useRef(new Map<SubscriptionProvider, ReturnType<typeof setInterval>>())
  /** Accounts with a `usage` call in flight; guards the auto-fetch effect against re-entry. */
  const usageInflightRef = useRef(new Set<string>())
  const linkedUsageRetries = useRef(new Set<string>())
  /** Proxy config as last answered by `proxyGet`/`proxySet`. */
  const [proxy, setProxy] = useState<ProxyConfigView | undefined>(undefined)
  const [proxyLoadError, setProxyLoadError] = useState<string | undefined>(undefined)
  /** Proxy dialog state (draft fields; the password never pre-fills). */
  const [proxyOpen, setProxyOpen] = useState(false)
  const [managedProvider, setManagedProvider] = useState<{ id: SubscriptionProvider; name: string }>()
  const [proxyEnabled, setProxyEnabled] = useState(false)
  const [proxyAuto, setProxyAuto] = useState(false)
  const [proxyUrl, setProxyUrl] = useState('')
  const [proxyUsername, setProxyUsername] = useState('')
  const [proxyPassword, setProxyPassword] = useState('')
  const [proxyClearPassword, setProxyClearPassword] = useState(false)
  const [proxyBypass, setProxyBypass] = useState('')
  const [proxySaving, setProxySaving] = useState(false)
  const [proxyTesting, setProxyTesting] = useState(false)
  const [proxyMessage, setProxyMessage] = useState<{ tone: 'success' | 'error'; text: string } | undefined>(undefined)
  const [proxyTestResult, setProxyTestResult] = useState<ProxyTestResult | undefined>(undefined)
  const [poolCooldown, setPoolCooldown] = useState<boolean>()
  // A status poll started before a successful save may return the previous setting.
  const cooldownRevision = useRef(0)
  const [poolCooldownBusy, setPoolCooldownBusy] = useState(false)
  const [poolCooldownFailed, setPoolCooldownFailed] = useState(false)
  const togglePoolCooldown = useCallback(async (enabled: boolean): Promise<void> => {
    if (rpc === undefined) return
    setPoolCooldownBusy(true)
    setPoolCooldownFailed(false)
    try {
      const result = await callSubscriptionsAuth<{ cooldown: boolean }>(rpc, 'setPoolCooldown', { enabled })
      cooldownRevision.current++
      setPoolCooldown(result.cooldown)
    } catch {
      setPoolCooldownFailed(true)
    } finally {
      setPoolCooldownBusy(false)
    }
  }, [rpc])
  const setProviderError = useCallback((provider: SubscriptionProvider, message: string | undefined): void => {
    if (!mountedRef.current) return
    setErrors((prev) => {
      const next = { ...prev }
      if (message === undefined) delete next[provider]
      else next[provider] = message
      return next
    })
  }, [])

  const stopPolling = useCallback((provider: SubscriptionProvider): void => {
    const poller = pollersRef.current.get(provider)
    if (poller !== undefined) {
      clearInterval(poller)
      pollersRef.current.delete(provider)
    }
  }, [])

  /** Refetch every provider's status; stop a provider's poller once its attempt settles. */
  const refresh = useCallback(async (): Promise<void> => {
    if (rpc === undefined) return
    const revision = cooldownRevision.current
    let response: StatusResponse
    try {
      response = await callSubscriptionsAuth<StatusResponse>(rpc, 'status', {})
    } catch (error) {
      // A failed poll must not kill the page; busy providers keep polling and
      // the action paths report their own errors. But staying silent turns a
      // persistent failure into an endless "Checking…" — show it instead.
      const message = error instanceof Error ? error.message : String(error)
      if (!mountedRef.current) return
      delete preview.providers
      for (const { id } of PROVIDERS) setProviderError(id, message)
      return
    }
    if (!mountedRef.current) return
    const focused = document.activeElement
    const provider = focused instanceof HTMLElement ? focused.closest<HTMLElement>('[data-subscription-provider]')?.dataset.subscriptionProvider as SubscriptionProvider | undefined : undefined
    focusToRestore.current = focused instanceof HTMLElement && provider ? { element: focused, provider } : null
    preview.providers = response.providers
    setStatuses(response.providers)
    if (revision === cooldownRevision.current) setPoolCooldown(response.poolCooldown)
    setSelectedProvider(current => current ?? sortedSubscriptionProviders(response.providers)[0].id)
    // The poll recovered: drop any error line a previous failed poll left.
    for (const { id } of PROVIDERS) setProviderError(id, undefined)
    for (const { id } of PROVIDERS) {
      const status = response.providers[id]
      if (status.accounts.length > 0 || !status.busy) {
        stopPolling(id)
        // The attempt settled (success, timeout, or cancel): drop the code card.
        setDeviceCodes((prev) => {
          if (prev[id] === undefined) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
    }
  }, [rpc, preview, stopPolling, setProviderError])

  const startPolling = useCallback((provider: SubscriptionProvider): void => {
    if (pollersRef.current.has(provider)) return
    pollersRef.current.set(provider, setInterval(() => { void refresh() }, POLL_INTERVAL_MS))
  }, [refresh])

  // Initial load; every busy provider (e.g. an attempt started before a page
  // reload) resumes polling. Teardown clears pollers and the mounted guard.
  useEffect(() => {
    mountedRef.current = true
    void refresh().then(() => {
      if (!mountedRef.current) return
      setStatuses((current) => {
        for (const { id } of PROVIDERS) {
          if (current[id]?.busy === true) startPolling(id)
        }
        return current
      })
    })
    return () => {
      mountedRef.current = false
      for (const poller of pollersRef.current.values()) clearInterval(poller)
      pollersRef.current.clear()
    }
  }, [refresh, startPolling])

  const loadUsage = useCallback(async (provider: SubscriptionProvider, account: string, force = false): Promise<void> => {
    const key = `${provider}:${account}`
    if (rpc === undefined || usageInflightRef.current.has(key)) return
    usageInflightRef.current.add(key)
    setUsageLoading(prev => ({ ...prev, [key]: true }))
    try {
      const usage = await callSubscriptionsAuth<ProviderUsage>(rpc, 'usage', { provider, account, ...force ? { force: true } : {} })
      if (!mountedRef.current) return
      setUsages(prev => ({ ...prev, [key]: usage }))
      setUsageErrors((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
    } catch (error) {
      if (mountedRef.current) setUsageErrors(prev => ({ ...prev, [key]: messageOf(error) }))
    } finally {
      usageInflightRef.current.delete(key)
      if (mountedRef.current) setUsageLoading(prev => ({ ...prev, [key]: false }))
    }
  }, [rpc])

  // Synchronize existing telemetry without polling providers or invoking routing.
  useEffect(() => {
    if (!rpc) return
    const sync = (key: string, usage: ProviderUsage) => {
      const live = PROVIDERS.some(({ id }) => statuses[id]?.accounts.some(account => `${id}:${account.key}` === key))
      if (!live) return
      setUsages(previous => ({ ...previous, [key]: usage }))
      if (!usage.refreshFailed) setUsageErrors(previous => {
        const next = { ...previous }; delete next[key]; return next
      })
    }
    const focus = () => {
      for (const { id } of PROVIDERS) for (const account of statuses[id]?.accounts ?? []) {
        const key = `${id}:${account.key}`
        const usage = readUsageCache(rpc, key)
        if (usage) sync(key, usage)
      }
    }
    const unsubscribe = subscribeUsage(rpc, sync)
    focus()
    window.addEventListener('focus', focus)
    return () => { unsubscribe(); window.removeEventListener('focus', focus) }
  }, [rpc, statuses])

  async function prepareReset(account: string): Promise<void> {
    if (!rpc || resetInflight.current) return
    resetInflight.current = true
    setResetBusy(true)
    setResetAccount(account)
    setResetConfirmation(undefined)
    setResetMessage('')
    try {
      const result = await callSubscriptionsAuth<Omit<NonNullable<typeof resetConfirmation>, 'account'>>(rpc, 'prepareReset', { account })
      setResetAcknowledged(false)
      setResetConfirmation({ ...result, account })
    } catch (error) { setResetMessage(messageOf(error)) }
    finally { resetInflight.current = false; setResetBusy(false) }
  }

  async function consumeReset(): Promise<void> {
    if (!rpc || !resetConfirmation || !resetAcknowledged || resetInflight.current) return
    const { account, ticket } = resetConfirmation
    resetInflight.current = true
    setResetBusy(true)
    setResetConfirmation(undefined)
    try {
      const result = await callSubscriptionsAuth<{ ok?: boolean; outcome?: 'reset' | 'nothing_to_reset' }>(rpc, 'consumeReset', { account, ticket })
      setResetMessage(t(resetConsumeMessageKey(result)))
    } catch (error) { setResetMessage(messageOf(error)) }
    finally {
      await loadUsage('codex', account, true)
      resetInflight.current = false; setResetBusy(false)
    }
  }

  // Fetch usage once an account is logged in; drop the snapshots of accounts
  // that vanished so a re-login refetches. A failed lookup does not auto-retry
  // — the per-account Refresh button is the retry path.
  useEffect(() => {
    if (rpc === undefined) return
    const live = new Set<string>()
    const retried = linkedUsageRetries.current
    for (const { id } of PROVIDERS) {
      for (const account of statuses[id]?.accounts ?? []) {
        const key = `${id}:${account.key}`
        live.add(key)
        const usage = usages[key]
        if (takeLinkedUsageRetry(retried, key, account, usage, usageInflightRef.current.has(key))) {
          void loadUsage(id, account.key, true)
        } else if (usage === undefined && usageErrors[key] === undefined) {
          void loadUsage(id, account.key)
        }
      }
    }
    for (const key of retried) if (!live.has(key)) retried.delete(key)
    setUsages(prev => dropStale(prev, live))
    setUsageErrors(prev => dropStale(prev, live))
  }, [rpc, statuses, usages, usageErrors, loadUsage])

  const login = useCallback(async (provider: SubscriptionProvider, method?: 'oauth' | 'keychain', account?: string): Promise<void> => {
    if (rpc === undefined) return
    setProviderError(provider, undefined)
    try {
      const response = await callSubscriptionsAuth<LoginResponse>(rpc, 'login', {
        provider,
        ...method === undefined ? {} : { method },
        ...account === undefined ? {} : { account },
      })
      if (typeof response.authorizeUrl === 'string' && response.authorizeUrl === '') {
        // Instant login (e.g. imported from Claude Code credentials)
        await refresh()
        return
      }
      if (typeof response.authorizeUrl !== 'string') {
        throw new SubscriptionsAuthError(t('loginMissingUrl'))
      }
      if (!mountedRef.current) return
      // Optimistic busy so Cancel and the manual fallback appear before the first poll tick.
      setStatuses(prev => ({
        ...prev,
        [provider]: { accounts: prev[provider]?.accounts ?? [], ...prev[provider], busy: true },
      }))
      if (typeof response.userCode === 'string' && response.userCode.length > 0) {
        // Device flow: show the code card instead of opening the page blind —
        // the user copies the code first, then opens the verification page.
        setDeviceCodes(prev => ({ ...prev, [provider]: { userCode: response.userCode as string, verificationUrl: response.authorizeUrl } }))
      } else {
        window.open(response.authorizeUrl, '_blank', 'noopener')
      }
      startPolling(provider)
    } catch (error) {
      setProviderError(provider, messageOf(error))
    }
  }, [rpc, t, setProviderError, startPolling])

  const cancel = useCallback(async (provider: SubscriptionProvider): Promise<void> => {
    if (rpc === undefined) return
    stopPolling(provider)
    try {
      await callSubscriptionsAuth<{ ok: true }>(rpc, 'cancel', { provider })
    } catch (error) {
      setProviderError(provider, messageOf(error))
    }
    await refresh()
  }, [rpc, stopPolling, setProviderError, refresh])

  const submitManual = useCallback(async (provider: SubscriptionProvider): Promise<void> => {
    if (rpc === undefined) return
    const input = manualDrafts[provider].trim()
    if (input === '') return
    setProviderError(provider, undefined)
    try {
      await callSubscriptionsAuth<{ ok: true }>(rpc, 'manual', { provider, input })
      if (mountedRef.current) setManualDrafts(prev => ({ ...prev, [provider]: '' }))
    } catch (error) {
      setProviderError(provider, messageOf(error))
    }
    await refresh()
  }, [rpc, manualDrafts, setProviderError, refresh])

  const saveQwenKey = useCallback(async (): Promise<void> => {
    if (rpc === undefined) return
    const key = qwenKeyDraft.trim()
    if (key === '') return
    setProviderError('qwen', undefined)
    try {
      await callSubscriptionsAuth<{ ok: true }>(rpc, 'saveKey', { provider: 'qwen', key })
      if (mountedRef.current) setQwenKeyDraft('')
      await refresh()
    } catch (error) {
      setProviderError('qwen', messageOf(error))
    }
  }, [rpc, qwenKeyDraft, setProviderError, refresh])

  const logout = useCallback(async (provider: SubscriptionProvider, account: string, display: string, name: string, revoke = false): Promise<void> => {
    if (rpc === undefined) return
    if (!window.confirm(t(revoke ? 'googleDisconnectConfirm' : 'logoutAccountConfirm', { provider: name, account: display }))) return
    setProviderError(provider, undefined)
    try {
      const result = await callSubscriptionsAuth<{ ok: true; warning?: string }>(rpc, 'logout', { provider, account, ...(revoke ? { revoke } : {}) })
      if (result.warning) setProviderError(provider, t('googleDisconnectWarning'))
    } catch (error) {
      setProviderError(provider, messageOf(error))
    }
    await refresh()
  }, [rpc, t, setProviderError, refresh])

  const setDefault = useCallback(async (provider: SubscriptionProvider, account: string): Promise<void> => {
    if (rpc === undefined) return
    setProviderError(provider, undefined)
    try {
      await callSubscriptionsAuth<{ ok: true }>(rpc, 'setDefault', { provider, account })
    } catch (error) {
      setProviderError(provider, messageOf(error))
    }
    await refresh()
  }, [rpc, setProviderError, refresh])

  const copyDeviceCode = useCallback((provider: SubscriptionProvider, userCode: string): void => {
    void navigator.clipboard?.writeText(userCode).then(() => {
      if (!mountedRef.current) return
      setCopiedCode(provider)
      setTimeout(() => {
        if (mountedRef.current) {
          setCopiedCode(current => current === provider ? undefined : current)
        }
      }, 1500)
    }).catch(() => undefined)
  }, [])

  // Proxy configuration: load once on mount; the dialog drives proxySet/proxyTest.
  useEffect(() => {
    if (rpc === undefined) return
    let alive = true
    void callSubscriptionsAuth<ProxyConfigView>(rpc, 'proxyGet', {}).then((view) => {
      if (!alive) return
      preview.proxy = proxySummary(view)
      setProxy(view)
      setProxyLoadError(undefined)
    }).catch((error) => {
      if (alive) {
        delete preview.proxy
        setProxyLoadError(messageOf(error))
      }
    })
    return () => { alive = false }
  }, [rpc, preview])

  useEffect(() => {
    if (!proxyOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setProxyOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [proxyOpen])

  const openProxyDialog = useCallback((): void => {
    if (proxy === undefined) return
    setProxyAuto(proxy.mode === 'auto')
    setProxyEnabled(proxy.enabled)
    setProxyUrl(proxy.url)
    setProxyUsername(proxy.username ?? '')
    setProxyPassword('')
    setProxyClearPassword(false)
    setProxyBypass(proxy.bypass.join(', '))
    setProxyMessage(undefined)
    setProxyTestResult(undefined)
    setProxyOpen(true)
  }, [proxy])

  const saveProxy = useCallback(async (): Promise<void> => {
    if (rpc === undefined) return
    setProxySaving(true)
    setProxyMessage(undefined)
    try {
      const mode = proxyAuto ? 'auto' : proxyEnabled ? 'manual' : 'off'
      const view = await callSubscriptionsAuth<ProxyConfigView>(rpc, 'proxySet', {
        mode,
        enabled: mode !== 'off',
        url: proxyUrl.trim(),
        username: proxyUsername,
        ...proxyClearPassword ? { password: null } : proxyPassword !== '' ? { password: proxyPassword } : {},
        bypass: proxyBypass.split(/[,\n]/).map(entry => entry.trim()).filter(entry => entry !== ''),
      })
      preview.proxy = proxySummary(view)
      setProxy(view)
      setProxyLoadError(undefined)
      setProxyMessage({ tone: 'success', text: t('proxySaved') })
      setProxyOpen(false)
    } catch (error) {
      setProxyMessage({ tone: 'error', text: t('proxySaveFailed', { message: messageOf(error) }) })
    } finally {
      setProxySaving(false)
    }
  }, [rpc, preview, proxyAuto, proxyEnabled, proxyUrl, proxyUsername, proxyPassword, proxyClearPassword, proxyBypass, t])

  const testProxy = useCallback(async (): Promise<void> => {
    if (rpc === undefined || proxyTesting) return
    setProxyTesting(true)
    setProxyTestResult(undefined)
    try {
      // Test the dialog's current inputs (they do not need to be saved first);
      // the host builds a throwaway agent for the probe.
      // In auto mode there is no URL to draft: probe the stored config, whose
      // route the host resolves through the operating system.
      setProxyTestResult(await callSubscriptionsAuth<ProxyTestResult>(rpc, 'proxyTest', proxyAuto
        ? {}
        : {
            proxy: {
              url: proxyUrl.trim(),
              ...proxyUsername.trim() !== '' ? { username: proxyUsername.trim() } : {},
              ...proxyPassword !== '' ? { password: proxyPassword } : {},
            },
          }))
    } catch (error) {
      setProxyTestResult({ ok: false, viaProxy: false, error: messageOf(error) })
    } finally {
      setProxyTesting(false)
    }
  }, [rpc, proxyTesting, proxyAuto, proxyUrl, proxyUsername, proxyPassword])

  const displayedProxy = proxy ?? preview.proxy

  const providerPanels = sortedProviders.map(({ id, name }) => {
        const status = displayedStatuses[id]
        const busy = status?.busy === true
        const deviceCode = deviceCodes[id]
        const accounts = status?.accounts ?? []
        return (
          <div key={id} role="tabpanel" data-subscription-provider={id} id={`${tabIdPrefix}-panel-${id}`}
            aria-labelledby={`${tabIdPrefix}-tab-${id}`} hidden={activeProvider !== id} tabIndex={0}>
          <fieldset disabled={statusPending} aria-busy={statusPending && errors[id] === undefined} className="dsh-subscription-settings-card" style={{ ...styles.card, minWidth: 0, margin: 0 }}>
            <div className="dsh-subscription-provider-header">
              <div className="dsh-subscription-provider-identity">
                <div style={{ ...styles.cardHeader, flexWrap: 'wrap' }}>
                  <span style={{ ...styles.dot, background: dotColor(status) }} />
                  <span style={styles.name}>{status?.displayName || name}</span>
                  {status?.displayName && <small style={styles.statusLine}>{name}</small>}
                  <ClientVersionTag clientVersion={status?.clientVersion} t={t} />
                </div>
                <p style={styles.statusLine}>{statusText(t, status)}{showingPreview && ` · ${t('checking')}`}</p>
              </div>
              <div className="dsh-subscription-provider-actions">
                  {!busy && id !== 'qwen' && accounts.length === 0 && (
                    <button type="button" onClick={() => { void login(id) }}>
                      {t('login')}
                    </button>
                  )}
                  {!busy && accounts.length > 0 && id === 'claude' && (
                    <>
                      <div className="dsh-subscription-add-account">
                        <SettingHelp title={t('addAccountOAuth')} hint={t('addAccountHint')} t={t} />
                        <button type="button" onClick={() => { void login(id, 'oauth') }}>
                          <ProviderActionIcon icon="add" />{t('addAccountOAuth')}
                        </button>
                      </div>
                      <button type="button" onClick={() => { void login(id, 'keychain') }}>
                        {t('addAccountKeychain')}
                      </button>
                    </>
                  )}
                  {!busy && accounts.length > 0 && id !== 'claude' && id !== 'qwen' && (
                    <div className="dsh-subscription-add-account">
                      <SettingHelp title={t('addAccount')} hint={t('addAccountHint')} t={t} />
                      <button type="button" onClick={() => { void login(id) }}>
                        <ProviderActionIcon icon="add" />{t('addAccount')}
                      </button>
                    </div>
                  )}
                  {/* 与同排其它按钮一致：登录/取消进行中不开第二个写配置的弹窗。 */}
                  {!busy && <button type="button" aria-haspopup="dialog"
                    onClick={() => setManagedProvider({ id, name })}>
                    <ProviderActionIcon icon="manage" />{t('accountsManage')}
                  </button>}
                  {busy && (
                    <button type="button" onClick={() => { void cancel(id) }}>
                      {t('cancel')}
                    </button>
                  )}
              </div>
            </div>
            {!busy && id === 'qwen' && (
              <>
                <div style={styles.manualRow}>
                  <input
                    type="password"
                    autoComplete="off"
                    style={styles.manualInput}
                    value={qwenKeyDraft}
                    placeholder={t('qwenKeyPlaceholder')}
                    onChange={event => setQwenKeyDraft(event.target.value)}
                  />
                  <button type="button" disabled={qwenKeyDraft.trim() === ''} onClick={() => { void saveQwenKey() }}>
                    {accounts.length > 0 ? t('qwenKeyChange') : t('qwenKeySave')}
                  </button>
                </div>
                <p style={styles.statusLine}>
                  {status?.quotaLinked === true ? t('qwenQuotaLinked') : t('qwenKeyHint')}
                </p>
              </>
            )}
            {id === 'google-ai-ultra' && <GoogleOAuthSettings status={status} rpc={rpc} t={t} refresh={refresh} />}
            {status?.detail !== undefined && status.detail !== '' && (
              <p style={styles.statusLine}>{status.detail}</p>
            )}
            {errors[id] !== undefined && <p style={styles.errorLine}>{errors[id]}</p>}
            {accounts.map((account) => {
              const usageKey = `${id}:${account.key}`
              const usage = usages[usageKey] ?? (showingPreview ? readUsageCache(rpc, usageKey) : undefined)
              const shownWindows = usage?.windows ?? []
              const usageError = usageErrors[usageKey]
              const display = account.account ?? account.key
              const now = Date.now()
              const sortedCredits = [...(usage?.resetCredits ?? [])].sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
              const balance = creditBalanceText(usage?.credits, t)
              const resetCount = sortedCredits.length === 1 ? t('resetCreditAvailable') : t('resetCreditsAvailable', { count: sortedCredits.length })
              const nextReset = resetActionTarget(sortedCredits, now)
              const resetBlock = usage ? resetActionBlock(usage, now) : 'resetUseRefresh'
              const resetDisabled = resetBusy || resetBlock !== undefined
              const showUsage = usage !== undefined || usageError !== undefined || usageLoading[usageKey] === true
              return (
                <div key={account.key} style={styles.accountRow}>
                  <div style={styles.accountHeader}>
                    <button
                      type="button"
                      style={styles.starButton}
                      title={account.isDefault ? t('defaultBadge') : t('setDefault')}
                      onClick={() => {
                        if (!account.isDefault) void setDefault(id, account.key)
                      }}
                    >
                      {account.isDefault ? '★' : '☆'}
                    </button>
                    <span style={styles.accountName}>{display}</span>
                    {account.plan !== undefined && (
                      <span style={styles.usagePlan}>{account.plan}</span>
                    )}
                    {account.expiresAt !== undefined && (
                      <span style={styles.statusLine}>
                        {t('accountExpires', { date: new Date(account.expiresAt).toLocaleString() })}
                      </span>
                    )}
                    <AccountAuthActions provider={id} account={account} busy={busy} t={t}
                      onQuotaLogin={() => { void login('qwen', undefined, account.key) }}
                      onLogout={revoke => { void logout(id, account.key, display, name, revoke) }}
                    />
                  </div>
                  {showUsage && (
                    <div style={styles.usage}>
                      <div style={styles.usageHeader}>
                        <span style={styles.usageTitle}>{t('usageTitle')}</span>
                        {usage?.plan !== undefined && (
                          <span style={styles.usagePlan}>{t('usagePlan', { plan: usage.plan })}</span>
                        )}
                        {usage?.supported !== false && <ProviderRefreshButton label={t('usageRefresh')}
                          disabled={usageLoading[usageKey] === true} onClick={() => { void loadUsage(id, account.key, true) }} />}
                      </div>
                      {usage && usage.supported !== false && <UsageFreshness usage={usage} t={t} />}
                      {usage?.supported === false && (
                        <p style={styles.statusLine}>
                          {t(id === 'qwen' ? 'qwenUsageNote' : 'quotaUnsupported')}
                        </p>
                      )}
                      {usage === undefined && usageError === undefined && (
                        <p style={styles.statusLine}>{t('usageLoading')}</p>
                      )}
                      {usageError !== undefined && (
                        <p style={styles.errorLine}>{t('usageError', { message: usageError })}</p>
                      )}
                      {shownWindows.map((window, index) => {
                        const percent = quotaPercent(window.usedPercent, quotaMode, window.kind)
                        return (
                          <div key={index} style={styles.usageRow}>
                            <div style={styles.usageMeta}>
                              <span>{usageWindowLabel(t, window)}</span>
                              <span style={{ color: usageBarColor(window.usedPercent) }}>
                                {quotaText(window.usedPercent, quotaMode, t, window.kind)}
                                {window.resetsAt !== undefined
                                  && ` · ${t('usageResets', { date: new Date(window.resetsAt).toLocaleString() })}${window.resetsAt <= quotaNow ? ` · ${t('quotaExpiredWindow')}` : ''}`}
                              </span>
                            </div>
                            <div style={styles.usageTrack} aria-hidden>
                              <div style={{ ...styles.usageFill, width: `${percent ?? 0}%`, background: usageBarColor(window.usedPercent) }} />
                            </div>
                          </div>
                        )
                      })}
                      {id === 'google-ai-ultra' && usage && usageError === undefined && !quotaIsStale(usage)
                        && <GoogleModelUsage models={usage.googleModelUsages} t={t} />}
                      {(balance !== undefined || usage?.resetCredits !== undefined || (resetAccount === account.key && !!resetMessage)) && (
                        <div className="subscriptions-credit-summary" style={styles.statusLine}>
                          {sortedCredits.length > 0 ? (
                            <details className="subscriptions-reset-credits">
                              <summary>
                                {balance !== undefined && <span>{balance}</span>}
                                <span className="subscriptions-reset-count">
                                  <span>{resetCount}</span>
                                  <span className="subscriptions-reset-disclosure">
                                    <span className="subscriptions-reset-expand">{t('modelsExpand')}</span>
                                    <span className="subscriptions-reset-collapse">{t('modelsCollapse')}</span>
                                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16">
                                      <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                                    </svg>
                                  </span>
                                </span>
                              </summary>
                              <div className="subscriptions-reset-list">
                                {sortedCredits.map((credit, index) => (
                                  <div key={credit.id?.trim() ? credit.id : index} className="subscriptions-reset-row">
                                    <span>{credit.expiresAt === undefined ? t('resetCreditExpiryUnknown') : t('resetCreditExpires', { date: new Date(credit.expiresAt).toLocaleString() })}</span>
                                    {id === 'codex' && credit === nextReset && (
                                      <button type="button" aria-disabled={resetDisabled}
                                        title={t(resetBusy ? 'resetUseChecking' : resetBlock ?? 'resetUseReady')}
                                        style={{ height: 22, minHeight: 22, padding: '0 7px',
                                          opacity: resetDisabled ? 0.35 : 1, cursor: resetDisabled ? 'not-allowed' : 'pointer' }}
                                        onClick={() => { if (!resetDisabled) void prepareReset(account.key) }}>
                                        {resetBusy && resetAccount === account.key ? t('resetUseChecking') : t('resetUseButton')}
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </details>
                          ) : (balance !== undefined || usage?.resetCredits !== undefined) && <div className="subscriptions-credit-line">
                            {balance !== undefined && <span>{balance}</span>}
                            {usage?.resetCredits !== undefined && <span className="subscriptions-reset-count">{resetCount}</span>}
                          </div>}
                          {resetAccount === account.key && resetMessage && <p role="status" style={styles.statusLine}>{resetMessage}</p>}
                        </div>
                      )}
                      {usage?.resetCreditsError !== undefined && (
                        <p style={styles.errorLine}>{t('resetCreditsError', { message: usage.resetCreditsError })}</p>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
            {busy && deviceCode !== undefined && (
              <div style={styles.deviceCode}>
                <span style={styles.statusLine}>{t('deviceCodePrompt')}</span>
                <span style={styles.deviceCodeText}>{deviceCode.userCode}</span>
                <div style={styles.actions}>
                  <button type="button" onClick={() => { copyDeviceCode(id, deviceCode.userCode) }}>
                    {copiedCode === id ? t('deviceCodeCopied') : t('deviceCodeCopy')}
                  </button>
                  <button
                    type="button"
                    onClick={() => { window.open(deviceCode.verificationUrl, '_blank', 'noopener') }}
                  >
                    {t('deviceCodeOpenPage')}
                  </button>
                </div>
              </div>
            )}
            {busy && deviceCode === undefined && MANUAL_CALLBACK_PROVIDERS.has(id) && (
              <details style={styles.manual}>
                <summary>{t('manualSummary')}</summary>
                <div style={styles.manualRow}>
                  <input
                    style={styles.manualInput}
                    value={manualDrafts[id]}
                    placeholder={t(id === 'google-ai-ultra' ? 'googleCallbackHint' : 'manualPlaceholder')}
                    onChange={event => setManualDrafts(prev => ({ ...prev, [id]: event.target.value }))}
                  />
                  <button type="button" onClick={() => { void submitManual(id) }}>
                    {t('submit')}
                  </button>
                </div>
              </details>
            )}
          </fieldset>
          </div>
        )
      })

  const proxyCardNode = (
    <div
      className={embedded ? 'dsh-subscription-settings-card' : undefined}
      style={embedded ? { ...styles.card, padding: '14px 16px', gap: 8 } : styles.proxyCard}
    >
      <div style={styles.cardHeader}>
        <span style={{
          ...styles.dot,
          background: displayedProxy?.enabled === true
            ? 'var(--dsw-alias-state-success-primary)'
            : 'var(--dsw-alias-label-dimmed)',
        }} />
        <span style={styles.name}>{t('proxyTitle')}</span>
        <button
          type="button"
          style={{ marginLeft: 'auto', flexShrink: 0 }}
          disabled={proxy === undefined}
          onClick={openProxyDialog}
        >
          {t('proxyConfigure')}
        </button>
      </div>
      <p style={styles.statusLine}>{proxyStatusText(t, displayedProxy, proxyLoadError)}</p>
    </div>
  )

  const cooldownSetting = poolCooldown === undefined ? null : (
    <PoolCooldownSetting t={t} enabled={poolCooldown} busy={poolCooldownBusy || rpc === undefined}
      failed={poolCooldownFailed} onChange={togglePoolCooldown} />
  )

  const providerTabsNode = (
    <SubscriptionTabs prefix={tabIdPrefix} label={t('providerTabs')} active={activeProvider}
      scrollLeftLabel={t('scrollProvidersLeft')} scrollRightLabel={t('scrollProvidersRight')}
      onSelect={setSelectedProvider} tabRefs={tabRefs} tabs={sortedProviders.map(({ id, name }) => {
        const status = displayedStatuses[id]
        const displayName = status?.displayName || name
        return { key: id, id, label: displayName, provider: id,
          ariaLabel: displayName + ' — ' + statusText(t, status),
          content: <><span aria-hidden="true" style={{ ...styles.dot, background: dotColor(status) }} />{displayName}</> }
      })} />
  )

  return (
    <div
      className={embedded ? 'dsh-subscriptions-settings dsh-subscriptions-settings-embedded' : 'dsh-subscriptions-settings'}
      style={embedded ? { ...styles.section, maxWidth: 'none', width: '100%' } : styles.section}
    >
      <style>{providerSettingsCss}</style>
      <p style={styles.intro}>{t('intro')}</p>
      {!hideUsageHint && <p style={styles.statusLine}>{t('usageSettingsHint')}</p>}
      {embedded ? (
        <>
          <div className="dsh-subscription-provider-area">
            {providerTabsNode}
          </div>
          <div className="dsh-subscriptions-embedded-grid">
            <div className="dsh-subscriptions-embedded-main">
              {providerPanels}
            </div>
            <aside className="dsh-subscriptions-embedded-aside">
              <UsageBadgeDisplaySetting t={t} onOpenUsageDashboard={openDashboard} />
              {cooldownSetting}
              {proxyCardNode}
            </aside>
          </div>
        </>
      ) : (
        <>
          <div className="dsh-subscription-provider-area">
            {providerTabsNode}
            {providerPanels}
          </div>
          <div style={styles.separator} />
          <UsageBadgeDisplaySetting t={t} onOpenUsageDashboard={openDashboard} />
          {cooldownSetting}
          {proxyCardNode}
        </>
      )}
      {managedProvider && <ProviderAccountManager provider={managedProvider.id} name={managedProvider.name}
        rpc={rpc} t={t} accountsVersion={JSON.stringify((statuses[managedProvider.id]?.accounts ?? []).map(account => account.key).sort())}
        onClose={() => { setManagedProvider(undefined); void refresh() }} />}
      <style>{'.subscriptions-reset-dialog::backdrop { background: var(--dsw-alias-bg-mask-1, #0006); backdrop-filter: var(--dsw-mask-blur, none); }'}</style>
      <dialog ref={resetDialogRef} className="subscriptions-reset-dialog"
        aria-labelledby="subscriptions-reset-title" onCancel={() => setResetConfirmation(undefined)}
        onClose={() => setResetConfirmation(undefined)}
        style={{ ...styles.modal, display: resetConfirmation ? 'flex' : 'none', margin: 'auto', color: 'var(--dsw-alias-label-primary)' }}>
        {resetConfirmation && <>
          <h3 id="subscriptions-reset-title" style={{ ...styles.modalTitle, margin: 0 }}>{t('resetUseConfirmTitle')}</h3>
          <p style={{ ...styles.statusLine, overflowWrap: 'anywhere' }}>{statuses.codex?.accounts.find(a => a.key === resetConfirmation.account)?.account ?? resetConfirmation.account}</p>
          {resetConfirmationPercents(resetConfirmation).map(row => (
            <div key={row.labelKey} style={{ ...styles.usageMeta, gap: 12 }}>
              <span>{t(row.labelKey)}</span><strong>{quotaText(row.usedPercent, 'used', t)}</strong>
            </div>
          ))}
          <div style={styles.usageMeta}>
            <span>{resetConfirmation.creditExpiresAt === undefined ? t('resetCreditExpiryUnknown') : t('resetCreditExpires', { date: new Date(resetConfirmation.creditExpiresAt).toLocaleString() })}</span>
          </div>
          <p style={{ ...styles.statusLine, margin: '4px 0' }}>{t(resetConfirmationWarningKey(resetConfirmation))}</p>
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12 }}>
            <input type="checkbox" checked={resetAcknowledged} onChange={e => setResetAcknowledged(e.target.checked)} />
            {t('resetUseAcknowledge')}
          </label>
          <div className="dsh-subscription-dialog-actions" style={{ ...styles.actions, justifyContent: 'flex-end', marginTop: 8 }}>
            <button type="button" autoFocus onClick={() => setResetConfirmation(undefined)}>{t('cancel')}</button>
            <button type="button" className="dsh-subscription-primary"
              style={{ opacity: resetAcknowledged ? 1 : 0.35, cursor: resetAcknowledged ? 'pointer' : 'not-allowed' }}
              disabled={!resetAcknowledged || resetBusy}
              onClick={() => { void consumeReset() }}>{t('resetUseConfirm')}</button>
          </div>
        </>}
      </dialog>
      {proxyOpen && (
        <div style={styles.modalOverlay} onClick={() => setProxyOpen(false)}>
          <div style={styles.modal} onClick={event => event.stopPropagation()}>
            <div style={styles.modalHeader}>
              <span style={styles.modalTitle}>{t('proxyDialogTitle')}</span>
              <button type="button" style={{ marginLeft: 'auto' }} onClick={() => setProxyOpen(false)}>
                {t('proxyDialogClose')}
              </button>
            </div>
            <label style={styles.proxyCheck}>
              <input
                type="checkbox"
                checked={proxyAuto}
                onChange={event => setProxyAuto(event.target.checked)}
              />
              <span>{t('proxyAuto')}</span>
            </label>
            <p style={styles.proxyHint}>{t('proxyAutoHint')}</p>
            {proxyAuto && proxy?.system !== undefined && (
              <p style={styles.proxyHint}>
                {proxy.system.found
                  ? t('proxyAutoDetected', { url: proxy.system.url ?? '' })
                  : t('proxyAutoNotFound', { source: proxy.system.source })}
              </p>
            )}
            <label style={{ ...styles.proxyCheck, opacity: proxyAuto ? 0.5 : 1 }}>
              <input
                type="checkbox"
                checked={proxyEnabled}
                disabled={proxyAuto}
                onChange={event => setProxyEnabled(event.target.checked)}
              />
              <span>{t('proxyEnabled')}</span>
            </label>
            <label style={styles.proxyField}>
              <span style={styles.proxyLabel}>{t('proxyUrl')}</span>
              <input
                style={styles.proxyInput}
                value={proxyUrl}
                disabled={proxyAuto}
                placeholder={t('proxyUrlPlaceholder')}
                onChange={event => setProxyUrl(event.target.value)}
              />
              <p style={styles.proxyHint}>{t('proxyUrlHint')}</p>
            </label>
            <label style={styles.proxyField}>
              <span style={styles.proxyLabel}>{t('proxyUsername')}</span>
              <input
                style={styles.proxyInput}
                value={proxyUsername}
                placeholder={t('proxyUsernamePlaceholder')}
                onChange={event => setProxyUsername(event.target.value)}
              />
            </label>
            <div style={styles.proxyField}>
              <span style={styles.proxyLabel}>{t('proxyPassword')}</span>
              <input
                type="password"
                style={styles.proxyInput}
                value={proxyPassword}
                placeholder={t('proxyPasswordPlaceholder')}
                onChange={event => setProxyPassword(event.target.value)}
              />
              <label style={styles.proxyCheck}>
                <input
                  type="checkbox"
                  checked={proxyClearPassword}
                  onChange={event => setProxyClearPassword(event.target.checked)}
                />
                <span>{t('proxyClearPassword')}</span>
              </label>
            </div>
            <label style={styles.proxyField}>
              <span style={styles.proxyLabel}>{t('proxyBypass')}</span>
              <input
                style={styles.proxyInput}
                value={proxyBypass}
                placeholder={t('proxyBypassPlaceholder')}
                onChange={event => setProxyBypass(event.target.value)}
              />
              <p style={styles.proxyHint}>{t('proxyBypassHint')}</p>
            </label>
            <p style={styles.proxyHint}>{t('proxyNote')}</p>
            {proxyMessage !== undefined && (
              <p style={{ ...styles.proxyMessage, color: messageColor(proxyMessage.tone) }}>{proxyMessage.text}</p>
            )}
            {proxyTestResult !== undefined && (
              <p style={{
                ...styles.proxyMessage,
                color: proxyTestResult.ok
                  ? 'var(--dsw-alias-state-success-primary)'
                  : 'var(--dsw-alias-state-error-primary)',
              }}>
                {proxyTestResult.ok
                  ? (proxyTestResult.viaProxy
                    ? t('proxyTestOk', { status: String(proxyTestResult.status), ms: String(proxyTestResult.latencyMs) })
                    : t('proxyTestOkDirect', { status: String(proxyTestResult.status), ms: String(proxyTestResult.latencyMs) }))
                  : t('proxyTestFail', { message: proxyTestResult.error ?? '' })}
              </p>
            )}
            <div className="dsh-subscription-dialog-actions" style={styles.proxyActions}>
              <button
                type="button"
                disabled={proxyTesting}
                onClick={() => { void testProxy() }}
              >
                {proxyTesting ? t('proxyTesting') : t('proxyTest')}
              </button>
              <button
                type="button"
                className="dsh-subscription-primary"
                disabled={proxySaving}
                onClick={() => { void saveProxy() }}
              >
                {proxySaving ? t('proxySaving') : t('proxySave')}
              </button>
              <button type="button" onClick={() => setProxyOpen(false)}>
                {t('proxyCancel')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
