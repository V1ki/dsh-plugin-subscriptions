/**
 * Subscription usage badge: a stats pill in the composer's dock
 * (`conversation.composer.dock`), modelled on the host's own token-usage
 * pill. Collapsed, it shows the rate-limit windows of the provider behind the
 * session's CURRENT model (a GPT model → Codex usage, a Claude model → Claude
 * usage); clicking it opens a trigger-anchored dialog listing every logged-in
 * account of every provider, with long window lists collapsed into previews,
 * the current provider first and the default account (starred) first within
 * a provider.
 * Every click also asks for fresh quota past the server's shared cache (see
 * `usage-refresh.ts` for the join/interval policy); while that runs the pill
 * shows a spinner, and a failed round keeps the last values with a warning.
 *
 * Usage rides the `subscriptions-auth` `status` + `usage` endpoints on a slow
 * poll (the server shares its cache across UI surfaces). The composer polls
 * `modelDirectories` more often to detect model switches. Subagent headers
 * receive the route directly from chat history. Renders nothing when
 * the selected provider has no logged-in accounts. Unknown quotas stay explicit.
 *
 * Text mode counts signed-in accounts when there are several. Compact bars
 * show only the default account's shared windows. Details and freshness
 * remain available in the dialog in either mode.
 */
import { creditBalanceText, GoogleModelUsage, quotaIsStale, quotaPercent, quotaText, quotaUnavailableText, UsageFreshness, useQuotaClock } from './quota-display.js'
import { failUsage, markUsageRefreshFailed, readUsageCache, subscribeUsage } from './usage-cache.js'
import { usageWindowLabel } from './usage-format.js'
import { matchesWindow, WINDOW_LENGTH_MS } from '../usage/window-length.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType, CSSProperties } from 'react'
import { subscriptionChromeCss } from './provider-settings-styles.js'
import { createPortal } from 'react-dom'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import { useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import { useBadgePosition } from './use-badge-position.js'
import { callSubscriptionsAuth, usageBarColor } from './SubscriptionsSection.js'
import {
  emptyUsageRefreshErrors,
  reconcileUsageRefreshErrors,
  recordAccountRefreshResults,
  recordStatusRefreshError,
  resolveUsageRefreshFailure,
  SharedUsageRefresh,
  type UsageAccountFailure,
  type UsageRefreshErrorState,
} from './usage-refresh.js'
import type { AccountStatus, ProviderStatus, ProviderUsage, SubscriptionProvider, UsageWindow } from './SubscriptionsSection.js'
import type { ModelDirectoriesLike } from './SpeedSelect.js'
import { en } from './locales.js'
import type { SubscriptionsKey } from './locales.js'
import { hostIcon } from './host-icons.js'
import { useUsageBadgeMode, useUsageBadgeStyle, useBudgetTargetLine, useQuotaDisplayMode, type QuotaDisplayMode } from './usage-badge-preferences.js'
import { DISPLAY_NAME_CHANGED, type DisplayNameChange } from './display-name-events.js'

/** DSH renamed the data icon in 0.1.7; retain older supported hosts too. */
export function usageBadgeIcon(icons: {
  IconDataOutlineRegular?: ComponentType
  IconDataOutline16?: ComponentType
}): ComponentType {
  return hostIcon(icons, 'DataOutline')
}
const UsageBadgeIcon = usageBadgeIcon(primitives)
/** Pill glyphs while a refresh runs and after one fails (both on every supported host). */
const RefreshingIcon = hostIcon(primitives, 'LoadingOutline')
const RefreshFailedIcon = hostIcon(primitives, 'WarningOutline')

/** The pill's refresh feedback, exposed as `data-refresh-state` for styling and tests. */
export type UsageRefreshState = 'idle' | 'refreshing' | 'error'

/** How often the badge re-reads usage; the server also shares its own cache/negative-cache across UI surfaces. */
const USAGE_POLL_INTERVAL_MS = 15 * 60_000

/** How often the badge re-reads the session's current model (model switches arrive only by asking). */
const MODEL_POLL_INTERVAL_MS = 3000

/** Distance between the trigger's top edge and the dialog's bottom (host stat dialogs use the same). */
const PANEL_GAP = 8

/** Distance kept between the dialog and each viewport edge. */
const PANEL_MARGIN = 12

export type ModelSelection = { provider: string; model: string }

/** Injected dependencies (slot `inject`, session-bound). */
export interface SubscriptionUsageBadgeInjected {
  /** Connection RPC caller to reach the `subscriptions-auth` endpoints. */
  rpc: ConnectionHandle['rpc']
  /** Resolve the session's effective provider and model together. */
  currentModel: () => Promise<ModelSelection | undefined>
}

/** Props delivered by the slot outlet + inject + the locale seat. */
export type SubscriptionUsageBadgeProps = PropsRuntime<'conversation.composer.dock'>
  & Partial<SubscriptionUsageBadgeInjected>
  & Partial<PropsLocale<'settings.subscriptions'>>

type BadgeProps = Pick<SubscriptionUsageBadgeProps, 'rpc' | 'currentModel' | 't'> & {
  headerPlacement?: boolean
  /** Reactive selection when no model reader is supplied. */
  selectedModel?: ModelSelection | undefined
}

/** One logged-in account's usage windows, as listed in the expanded dialog. */
export interface AccountUsageDisplay {
  /** Account key (the `usage` endpoint's `account` argument). */
  key: string
  /** Display handle (email / login), when the provider reports one. */
  account?: string
  plan?: string
  /** Configured default, not evidence of which account served a request. */
  isDefault: boolean
  windows: UsageWindow[]
  usage?: ProviderUsage
  loadFailed?: boolean
}

/** Every signed-in account, including those with unknown quota. */
export interface ProviderUsageDisplay {
  provider: SubscriptionProvider
  name: string
  /** Default account first, then the rest in the `status` endpoint's order. */
  accounts: AccountUsageDisplay[]
}

/** Display-only warning; does not infer model eligibility or uncached accounts. */
function accountWindowExhausted(account: AccountUsageDisplay): boolean {
  return account.windows.some(window =>
    window.scope === undefined && Number.isFinite(window.usedPercent) && window.usedPercent >= 100)
}

/** True when the displayed snapshot still has spendable Codex credits. */
export function accountHasSpendableCredits(account: AccountUsageDisplay): boolean {
  const credits = account.usage?.credits
  if (credits === undefined || credits.overageLimitReached === true) return false
  if (credits.unlimited) return true
  if (credits.balance !== undefined) {
    const balance = Number(credits.balance)
    return Number.isFinite(balance) && balance > 0
  }
  return credits.hasCredits
}

export function CodexExhaustionNotice({ display, translate }: {
  display: ProviderUsageDisplay
  translate: (key: SubscriptionsKey) => string
}) {
  if (display.provider !== 'codex' || display.accounts.length === 0
    || !display.accounts.every(accountWindowExhausted)) return null
  const key = display.accounts.some(accountHasSpendableCredits)
    ? 'usageBadgeCodexCreditsFallback'
    : 'usageBadgeAllCodexExhausted'
  return <p role="status">{translate(key)}</p>
}

/** The account the collapsed pill reads: the default one, else the first listed. */
export function pillAccountOf(d: ProviderUsageDisplay): AccountUsageDisplay {
  return d.accounts.find(a => a.isDefault) ?? d.accounts[0]!
}

/** Connected accounts eligible for composer badge polling. */
export function enabledBadgeRoster(
  providers: Partial<Record<SubscriptionProvider, ProviderStatus>>,
): { provider: SubscriptionProvider; account: AccountStatus }[] {
  const roster: { provider: SubscriptionProvider; account: AccountStatus }[] = []
  for (const provider of Object.keys(providers) as SubscriptionProvider[]) {
    const status = providers[provider]
    for (const account of accountsOf(status)) roster.push({ provider, account })
  }
  return roster
}
const PROVIDER_NAMES: Record<SubscriptionProvider, string> = {
  codex: 'Codex',
  claude: 'Claude',
  grok: 'Grok',
  copilot: 'Copilot',
  'google-ai-ultra': 'Google AI Ultra',
  kimi: 'Kimi',
  glm: 'GLM',
  qwen: 'Qwen',
}

/**
 * The `currentModel` half of the inject face: the session's effective
 * model selection through ui-model-selection's `modelDirectories` service,
 * resolved lazily per call (the service may register after this plugin, and
 * a shell without it reports "unknown"; an unknown model keeps whatever
 * subscription this view already showed, while a model that is known and is
 * not a subscription hides the badge).
 */
export function createCurrentModelReader(
  models: () => ModelDirectoriesLike | undefined,
  sessionId: string,
): SubscriptionUsageBadgeInjected['currentModel'] {
  return async () => {
    const directories = models()
    if (directories === undefined) return undefined
    const { current } = await directories.directoryFor(sessionId).load()
    return current ?? undefined
  }
}

/**
 * Compact time-remaining label derived from the window's `resetsAt` timestamp:
 * "6d 18h" (days+hours), "1h 58m" (hours+minutes), or "42m" (minutes only).
 * Falls back to the scope/kind abbreviation when no reset time is known.
 */
export function windowLabel(w: UsageWindow): string {
  if (w.resetsAt === undefined) {
    if (w.scope !== undefined && w.scope !== '') return w.scope
    switch (w.kind) {
      case 'session': return '5h'
      case 'weekly': return 'Wk'
      default: return 'W'
    }
  }
  const ms = Math.max(0, w.resetsAt - Date.now())
  const minutes = Math.floor(ms / 60_000)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days}d ${hours % 24}h`
  if (hours > 0) return `${hours}h ${minutes % 60}m`
  return `${Math.max(1, minutes)}m`
}

/** Keep model quotas separate: matching percentages do not imply a shared pool. */
export function prioritizeWindows(windows: readonly UsageWindow[], model?: string): UsageWindow[] {
  return model === undefined ? [...windows] : [
    ...windows.filter(w => w.scope === model),
    ...windows.filter(w => w.scope !== model),
  ]
}

/** Small previews keep a live model catalog from taking over the dialog. */
export const WINDOW_PREVIEW_LIMIT = 4
export function previewWindows(windows: readonly UsageWindow[], model?: string) {
  const ordered = prioritizeWindows(windows, model)
  return { shown: ordered.slice(0, WINDOW_PREVIEW_LIMIT), hidden: ordered.slice(WINDOW_PREVIEW_LIMIT) }
}

/**
 * Order the pill's percentages by how soon they bind: the rolling session
 * window first, then the weekly window, then anything else. Catalog order holds
 * within a rank.
 */
function compactWindows(windows: readonly UsageWindow[]): UsageWindow[] {
  const rank = (w: UsageWindow): number => w.kind === 'session' ? 0 : w.kind === 'weekly' ? 1 : 2
  return [...windows].sort((a, b) => rank(a) - rank(b))
}

/** At most two percentages, session window first; the rest of the readout lives in the dialog. */
function compactPercentages(windows: readonly UsageWindow[], t: Translate, mode: QuotaDisplayMode): string {
  return compactWindows(windows).slice(0, 2).map(w => quotaText(w.usedPercent, mode, t, w.kind)).join(' / ')
}

/**
 * The composer stats row is narrow, so the pill carries only the
 * provider name and at most two percentages ("Gemini · 13% used / 15% used"):
 * the default/listed source, the window labels, the freshness note and the
 * remaining windows are all one click away in the dialog.
 */
export function compactSegment(d: ProviderUsageDisplay, t: Translate = fallbackTranslate, mode: QuotaDisplayMode = 'used'): string {
  if (d.accounts.length > 1) return `${d.name} · ${t('quotaSignedIn', { count: d.accounts.length })}`
  const account = pillAccountOf(d)
  if (!account) return `${d.name} · ${t('quotaUnknown')}`
  const windows = account.windows
  if (windows.length === 0) return `${d.name} · ${quotaUnavailableText(account.usage, account.loadFailed === true, t, d.provider) ?? t('usageNoWindows')}`
  return `${d.name} · ${compactPercentages(windows, t, mode)}`
}

const compactDuration = { session: WINDOW_LENGTH_MS.fiveHour, weekly: WINDOW_LENGTH_MS.weekly }

/** Pass the presentation clock only when budget markers are enabled. */
export function compactQuotaRows(display: ProviderUsageDisplay, now?: number): Array<{
  kind: 'session' | 'weekly'
  shortLabel: '5h' | '7d'
  usedPercent: number
  remainingPercent: number
  resetsAt?: number
  durationMs?: number
  target?: number
}> {
  const account = display.accounts.find(a => a.isDefault)
  if (!account) return []
  // Keep the last known fill, but do not compare old usage with a moving target.
  const showTarget = now !== undefined && !account.loadFailed
    && account.usage !== undefined && !quotaIsStale(account.usage, now)
  const windows = account.windows.filter(w =>
    (w.kind === 'session' || w.kind === 'weekly')
    && (w.durationMs === undefined || matchesWindow(w.durationMs, compactDuration[w.kind]))
    && (w.scope === undefined || w.scope === '')
    && Number.isFinite(w.usedPercent))
  return (['session', 'weekly'] as const).flatMap(kind => {
    const window = windows.find(w => w.kind === kind)
    if (!window) return []
    const usedPercent = Math.max(0, Math.min(100, window.usedPercent))
    const target = showTarget ? budgetTargetRemaining({ ...window, kind }, now) : undefined
    return [{
      ...(target === undefined ? {} : { target }),
      kind,
      shortLabel: (kind === 'session' ? '5h' : '7d') as '5h' | '7d',
      usedPercent,
      remainingPercent: 100 - usedPercent,
      ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
      ...(window.durationMs === undefined ? {} : { durationMs: window.durationMs }),
    }]
  })
}

/** Approximate a linear spending target from reset time and window duration. */
export function budgetTargetRemaining(
  row: { kind: 'session' | 'weekly'; resetsAt?: number; durationMs?: number },
  now: number,
): number | undefined {
  if (row.resetsAt === undefined || !Number.isFinite(row.resetsAt)
    || !Number.isFinite(now)) return undefined
  const duration = row.durationMs ?? compactDuration[row.kind]
  if (!Number.isFinite(duration) || duration <= 0) return undefined
  const remainingMs = row.resetsAt - now
  if (remainingMs < 0 || remainingMs > duration) return undefined
  return Math.max(0, Math.min(100, 100 * remainingMs / duration))
}

/** Marker tone: red once over budget; orange when within 10 pp of the target. */
export function budgetTargetTone(remainingPercent: number, targetPercent: number): 'over' | 'near' | 'safe' {
  if (remainingPercent < targetPercent) return 'over'
  if (remainingPercent - targetPercent <= 10) return 'near'
  return 'safe'
}

/** Neutral healthy fill; vivid warm tones indicate reduced remaining quota. */
export function compactQuotaColor(remaining: number): string {
  if (remaining >= 60) return '#cbd5e1'
  if (remaining >= 40) return '#ffda24'
  if (remaining >= 20) return '#ffaa00'
  return '#ff244c'
}

/**
 * Remember the most recent subscription in this view, including its model
 * scope, and drop it as soon as the session settles on a provider that is not
 * a subscription: a pill naming a provider the session stopped using is noise,
 * not history. An unknown current model (the shell may not report one yet)
 * keeps the last known selection so the pill does not flicker between polls.
 */
export function retainSubscriptionSelection(
  previous: ModelSelection | undefined,
  current: ModelSelection | undefined,
): ModelSelection | undefined {
  if (current === undefined) return previous
  return Object.hasOwn(PROVIDER_NAMES, current.provider) ? current : undefined
}

/** At most one provider; no known selection or no usage means no badge. */
export function collapsedDisplays(
  displays: readonly ProviderUsageDisplay[],
  current: string | undefined,
): readonly ProviderUsageDisplay[] {
  const match = displays.find(d => d.provider === current)
  return match === undefined ? [] : [match]
}

/** Order for the expanded dialog: the current provider first, the rest in poll order. */
export function expandedDisplays(
  displays: readonly ProviderUsageDisplay[],
  current: string | undefined,
): readonly ProviderUsageDisplay[] {
  const match = displays.find(d => d.provider === current)
  return match === undefined ? displays : [match, ...displays.filter(d => d !== match)]
}

/**
 * A provider's logged-in accounts, configured default first. Do not invent a
 * default flag when the server does not report one.
 */
function accountsOf(status: ProviderStatus | undefined): AccountStatus[] {
  if (status === undefined || status.accounts.length === 0) return []
  return [...status.accounts]
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
}

/** English-dictionary fallback for a missing inject `t` (standalone renders). */
function fallbackTranslate(key: SubscriptionsKey, params?: Record<string, unknown>): string {
  return en[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}

type Translate = (key: SubscriptionsKey, params?: Record<string, unknown>) => string

type BadgeRpc = ConnectionHandle['rpc']
type StatusPayload = { providers: Record<SubscriptionProvider, ProviderStatus> }
type BadgeRosterEntry = { provider: SubscriptionProvider; account: AccountStatus }
type BadgeRoundOutcome =
  | {
    kind: 'completed'
    status: StatusPayload
    roster: readonly BadgeRosterEntry[]
    results: readonly PromiseSettledResult<{ usage: ProviderUsage }>[]
  }
  | {
    kind: 'status-error'
    error: unknown
  }

// Connection-local refresh coordinator: sibling badges and remounts on one RPC
// share the 60 s forced-refresh floor and join in-flight rounds without
// retaining unmounted component closures.
const sharedBadgeRefreshes = new WeakMap<BadgeRpc, SharedUsageRefresh<BadgeRoundOutcome>>()

function sharedBadgeRefresh(rpc: BadgeRpc): SharedUsageRefresh<BadgeRoundOutcome> {
  let shared = sharedBadgeRefreshes.get(rpc)
  if (shared === undefined) {
    shared = new SharedUsageRefresh<BadgeRoundOutcome>(async (force) => {
      try {
        const status = await callSubscriptionsAuth<StatusPayload>(rpc, 'status', {})
        const roster = enabledBadgeRoster(status.providers)
        const results = await Promise.allSettled(
          roster.map(async ({ provider, account }) => ({
            usage: await callSubscriptionsAuth<ProviderUsage>(rpc, 'usage', {
              // Quota-only refresh: preserve inference health; Settings keeps its retry-now action.
              provider, account: account.key, ...force ? { force: true, resetPoolHealth: false } : {},
            }),
          })),
        )
        return { kind: 'completed', status, roster, results }
      } catch (error) {
        return { kind: 'status-error', error }
      }
    })
    sharedBadgeRefreshes.set(rpc, shared)
  }
  return shared
}

/**
 * The composer subscription-usage badge: a pill reading e.g. `Codex · 13% used / 25% used`
 * for the current model's provider, opening a dialog with every provider's
 * accounts and their windows, including unavailable telemetry.
 */
export function SubscriptionUsageBadge({
  rpc, currentModel, selectedModel, t, headerPlacement = false,
}: BadgeProps) {
  const translate: Translate = t ?? fallbackTranslate
  const [displays, setDisplays] = useState<ProviderUsageDisplay[]>([])
  const [polledModel, setPolledModel] = useState<ModelSelection | undefined>(undefined)
  const pollModel = currentModel !== undefined
  const selection = pollModel ? polledModel : selectedModel
  const [lastSubscription, setLastSubscription] = useState<ModelSelection | undefined>(undefined)
  const displayMode = useUsageBadgeMode()
  const styleMode = useUsageBadgeStyle()
  const budgetTargetEnabled = useBudgetTargetLine()
  const quotaMode = useQuotaDisplayMode()
  const now = useQuotaClock()
  const current = selection?.provider
  const badgeSelection = headerPlacement ? selection : retainSubscriptionSelection(lastSubscription, selection)
  const [open, setOpen] = useState(false)
  const [hover, setHover] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  // Active failure from the last failed round, reconciled on cache-only updates.
  const [refreshFailure, setRefreshFailure] = useState<UsageAccountFailure | undefined>(undefined)
  const errorStateRef = useRef<UsageRefreshErrorState>(emptyUsageRefreshErrors())
  const cacheSyncRequested = useRef(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  // Always-rendered, invisible marker in the dock: locates the composer bar
  // (and the host stats row inside it) even while the pill itself is portaled.
  const seatRef = useRef<HTMLSpanElement | null>(null)
  // The inject face may be re-evaluated (new callback identities) on
  // re-render; the model poll mounts once and reads through this ref.
  const currentRef = useRef(currentModel)
  currentRef.current = currentModel
  // Last-known usage and freshness per account (keyed `provider:accountKey`), kept
  // across a failed poll (e.g. a 429 during the server's own negative-cache
  // cooldown) so a row doesn't flicker away — it only disappears once the
  // account logs out. A successful unsupported response replaces old windows.
  const lastKnownRef = useRef(new Map<string, ProviderUsage>())
  const failedAccountsRef = useRef(new Set<string>())
  const namesRevision = useRef(0)
  const roundStartRevisionRef = useRef(0)
  const statusRevisionRef = useRef(0)
  const recentNames = useRef(new Map<SubscriptionProvider, { revision: number; name: string }>())

  const statusRef = useRef<StatusPayload | undefined>(undefined)

  // A new connection may use the same account keys for a different user.
  // Don't carry the previous connection's snapshots across a failed first poll.
  useEffect(() => {
    statusRef.current = undefined
    lastKnownRef.current.clear()
    failedAccountsRef.current.clear()
    recentNames.current.clear()
    cacheSyncRequested.current = false
    errorStateRef.current = emptyUsageRefreshErrors()
    setRefreshFailure(undefined)
    setDisplays([])
    setOpen(false)
  }, [rpc])

  const buildDisplays = useCallback((
    statusResp: StatusPayload,
    roster: readonly BadgeRosterEntry[],
    revision: number,
  ): ProviderUsageDisplay[] => {
    const lastKnown = lastKnownRef.current
    const failedAccounts = failedAccountsRef.current
    const byProvider = new Map<SubscriptionProvider, ProviderUsageDisplay>()
    for (const { provider, account } of roster) {
      const key = `${provider}:${account.key}`
      const usage = lastKnown.get(key)
      const windows = usage?.windows ?? []
      const plan = usage?.plan ?? account.plan
      const row: AccountUsageDisplay = {
        key: account.key,
        loadFailed: failedAccounts.has(key),
        ...usage === undefined ? {} : { usage },
        isDefault: account.isDefault,
        ...account.account === undefined ? {} : { account: account.account },
        ...plan === undefined ? {} : { plan },
        // Filter only the display row, not lastKnown: restoring visibility
        // must also work when the next usage request fails and uses the cache.
        windows,
      }
      const display = byProvider.get(provider)
      if (display === undefined) byProvider.set(provider, { provider, name: statusResp.providers[provider]?.displayName || PROVIDER_NAMES[provider], accounts: [row] })
      else display.accounts.push(row)
    }
    // A save during a slow quota poll wins over that poll's old status snapshot.
    return [...byProvider.values()].map(row => {
      const saved = recentNames.current.get(row.provider)
      return saved && saved.revision > revision ? { ...row, name: saved.name } : row
    })
  }, [])

  // Re-render from the client usage cache (no RPC) and reconcile per-account
  // errors when another view (e.g. Settings) publishes recovered usage.
  const syncFromCache = useCallback((): void => {
    if (rpc === undefined) return
    if (sharedBadgeRefresh(rpc).isBusy()) {
      cacheSyncRequested.current = true
      return
    }
    const statusResp = statusRef.current
    if (!statusResp) return
    const roster = enabledBadgeRoster(statusResp.providers)
    const lastKnown = lastKnownRef.current
    const failedAccounts = failedAccountsRef.current
    const live = new Set(roster.map(({ provider, account }) => `${provider}:${account.key}`))
    // Only a successful status round changes the roster and prunes accounts.
    for (const { provider, account } of roster) {
      const key = `${provider}:${account.key}`
      const cached = readUsageCache(rpc, key)
      if (cached === undefined) continue
      lastKnown.set(key, cached)
      if (cached.refreshFailed !== true) failedAccounts.delete(key)
    }
    errorStateRef.current = reconcileUsageRefreshErrors(
      errorStateRef.current,
      live,
      key => readUsageCache(rpc, key),
    )
    setRefreshFailure(resolveUsageRefreshFailure(errorStateRef.current))
    setDisplays(buildDisplays(statusResp, roster, statusRevisionRef.current))
  }, [rpc, buildDisplays])

  const applyRoundOutcome = useCallback((outcome: BadgeRoundOutcome): void => {
    if (rpc === undefined) return
    if (outcome.kind === 'status-error') {
      for (const [key, previous] of lastKnownRef.current) {
        failUsage(rpc, key)
        lastKnownRef.current.set(key, markUsageRefreshFailed(previous))
      }
      errorStateRef.current = recordStatusRefreshError(outcome.error)
      setRefreshFailure(resolveUsageRefreshFailure(errorStateRef.current))
      // A failed status read retains values but must not present them as fresh.
      setDisplays(previous => previous.map(display => ({ ...display,
        accounts: display.accounts.map(account => ({ ...account,
          ...(account.usage ? { usage: markUsageRefreshFailed(account.usage) } : {}),
        })),
      })))
      return
    }

    const { status: statusResp, roster, results } = outcome
    statusRef.current = statusResp
    statusRevisionRef.current = roundStartRevisionRef.current

    const lastKnown = lastKnownRef.current
    const failedAccounts = failedAccountsRef.current
    const keys = roster.map(({ provider, account }) => `${provider}:${account.key}`)
    // Drop last-known state for anything no longer logged in — that is a
    // real signal, unlike a fetch failure.
    const live = new Set(keys)
    for (const key of failedAccounts) if (!live.has(key)) failedAccounts.delete(key)
    for (const key of lastKnown.keys()) {
      if (!live.has(key)) lastKnown.delete(key)
    }

    for (const [index, result] of results.entries()) {
      const key = keys[index]!
      if (result.status === 'fulfilled') {
        lastKnown.set(key, result.value.usage)
        failedAccounts.delete(key)
      } else {
        failedAccounts.add(key)
        const previous = lastKnown.get(key)
        if (previous) lastKnown.set(key, markUsageRefreshFailed(previous))
      }
    }

    errorStateRef.current = recordAccountRefreshResults(keys, results)
    setRefreshFailure(resolveUsageRefreshFailure(errorStateRef.current))
    setDisplays(buildDisplays(statusResp, roster, statusRevisionRef.current))
  }, [rpc, buildDisplays])

  useEffect(() => {
    if (!rpc || displayMode === 'hidden') return
    const sync = () => { syncFromCache() }
    const unsubscribe = subscribeUsage(rpc, sync)
    window.addEventListener('focus', sync)
    return () => { unsubscribe(); window.removeEventListener('focus', sync) }
  }, [rpc, displayMode, syncFromCache])

  useEffect(() => {
    const update = (event: Event) => {
      const { provider, displayName } = (event as CustomEvent<DisplayNameChange>).detail
      recentNames.current.set(provider, { revision: ++namesRevision.current, name: displayName || PROVIDER_NAMES[provider] })
      setDisplays(current => current.map(row => row.provider === provider
        ? { ...row, name: displayName || PROVIDER_NAMES[provider] } : row))
    }
    window.addEventListener(DISPLAY_NAME_CHANGED, update)
    return () => { window.removeEventListener(DISPLAY_NAME_CHANGED, update) }
  }, [])

  // Hidden renders nothing, so it polls nothing; showing it again refreshes at once.
  // Subscribing before requesting guarantees sibling mounts join one round and
  // receive its outcome without retaining unmounted component closures.
  useEffect(() => {
    if (!rpc || displayMode === 'hidden') return
    let active = true
    const shared = sharedBadgeRefresh(rpc)
    const unsubscribe = shared.subscribe({
      onStart: () => {
        if (!active) return
        roundStartRevisionRef.current = namesRevision.current
        setRefreshing(true)
      },
      onOutcome: (outcome) => {
        if (!active) return
        applyRoundOutcome(outcome)
      },
      onSettled: () => {
        if (!active) return
        setRefreshing(false)
        if (cacheSyncRequested.current) {
          cacheSyncRequested.current = false
          syncFromCache()
        }
      },
    })
    if (shared.isBusy()) {
      roundStartRevisionRef.current = namesRevision.current
      setRefreshing(true)
    }
    void shared.request(false)
    const timer = setInterval(() => { void shared.request(false) }, USAGE_POLL_INTERVAL_MS)
    return () => {
      active = false
      clearInterval(timer)
      unsubscribe()
      setRefreshing(false)
    }
  }, [rpc, displayMode, applyRoundOutcome, syncFromCache])

  useEffect(() => {
    if (!pollModel) return
    let cancelled = false
    let inflight = false
    const reload = (): void => {
      const read = currentRef.current
      if (read === undefined || inflight) return
      inflight = true
      void read().then(
        (model) => {
          if (cancelled) return
          setLastSubscription(previous => retainSubscriptionSelection(previous, model))
          setPolledModel(model)
        },
        () => { /* keep the last known provider; the next tick retries */ },
      ).finally(() => { inflight = false })
    }
    reload()
    const timer = setInterval(reload, MODEL_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [pollModel])

  const pos = useBadgePosition(open, rootRef, panelRef, PANEL_GAP, PANEL_MARGIN)
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [open])

  // Sit on the host's stats row when there is one. Every dock entry is its
  // own row in the composer bar, so a badge rendered in place lands under the
  // shipped time/token pills; the host marks its pill row with
  // `data-composer-stats`, and rendering into it makes the badge a third pill
  // on that line. The marker is watched (the row mounts only once the session
  // has steps or tokens, and unmounts with them) and older hosts without it
  // keep the in-place row.
  const [statsRow, setStatsRow] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const seat = seatRef.current
    if (seat === null || headerPlacement) return
    const scope = statsScopeOf(seat)
    if (scope === null) return
    const find = (): HTMLElement | null => scope.querySelector<HTMLElement>('[data-composer-stats]')
    setStatsRow(find())
    const observer = new MutationObserver(() => { setStatsRow(find()) })
    observer.observe(scope, { childList: true, subtree: true })
    return () => { observer.disconnect() }
  }, [headerPlacement])

  const seat = headerPlacement ? null : <span ref={seatRef} style={styles.seat} aria-hidden />
  const collapsed = collapsedDisplays(displays, badgeSelection?.provider)
  const visible = displayMode !== 'hidden' && collapsed.length > 0

  useEffect(() => {
    if (!visible) setOpen(false)
  }, [visible])

  if (!visible) return seat

  const label = compactSegment(collapsed[0]!, translate, quotaMode)
  const compactRows = styleMode === 'compact'
    ? compactQuotaRows(collapsed[0]!, budgetTargetEnabled ? now : undefined) : []
  const compact = compactRows.length > 0
  // Both presentations use the same quota preference; budget risk is always
  // evaluated in remaining-quota coordinates.
  const compactSummary = compactRows.map(row => {
    const { target } = row
    return `${row.shortLabel}: ${quotaText(row.usedPercent, quotaMode, translate)}${target === undefined ? '' : `, ${translate('budgetTargetValue', { percent: Math.round(quotaMode === 'used' ? 100 - target : target) })}`}`
  }).join(' · ')

  // The dialog opens from the badge, so it follows the provider and model the
  // badge shows (the subscription this view retained while the shell reports no
  // current model at all).
  const expanded = expandedDisplays(displays, badgeSelection?.provider)
  const title = translate('usageBadgeTitle')
  const compactTitle = compact ? `${title}: ${collapsed[0]!.name} · ${translate('quotaDefaultAccount')} · ${compactSummary}` : undefined
  const refreshState: UsageRefreshState = refreshing ? 'refreshing' : refreshFailure === undefined ? 'idle' : 'error'
  const refreshErrorText = refreshFailure === undefined ? undefined
    : refreshFailure.kind === 'message' ? refreshFailure.message : translate('usageBadgeLatestQuotaUnavailable')
  const refreshNote = refreshState === 'refreshing'
    ? translate('usageBadgeRefreshing')
    : refreshState === 'error' ? translate('usageBadgeRefreshFailed', { message: refreshErrorText }) : undefined
  const PillIcon = refreshState === 'refreshing' ? RefreshingIcon : refreshState === 'error' ? RefreshFailedIcon : UsageBadgeIcon

  // Every click (opening or closing) asks for fresh quota; the shared RPC gate
  // joins a round in flight and limits how often clicks bypass the server cache.
  const toggle = (): void => {
    setOpen(!open)
    if (rpc !== undefined) void sharedBadgeRefresh(rpc).request(true)
  }

  const pill = (
    <span ref={rootRef} style={styles.anchor}>
      <style>{subscriptionChromeCss}</style>
      <button
        type="button"
        className="dsh-subscription-usage-pill"
        data-subscription-quota-style={compact ? 'compact' : 'text'}
        style={{ ...styles.pill, ...(compact ? styles.compactPill : {}), ...(hover || open ? styles.pillActive : {}) }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={refreshing || undefined}
        aria-label={[compactTitle ?? `${title} · ${label}`, refreshNote].filter(Boolean).join(' · ')}
        title={[compactTitle ?? title, refreshNote].filter(Boolean).join(' · ')}
        data-refresh-state={refreshState}
        onMouseEnter={() => { setHover(true) }}
        onMouseLeave={() => { setHover(false) }}
        onClick={toggle}
      >
        {(!compact || refreshState !== 'idle') && (
          <span className="dsh-subscription-usage-pill-icon" style={refreshState === 'error' ? styles.iconError : styles.icon}><PillIcon /></span>
        )}
        {compact
          ? <>
            <span style={styles.label} aria-hidden="true">{collapsed[0]!.name}</span>
            <span style={styles.compactStack} aria-hidden="true">
              {compactRows.map(row => (
                <span key={row.kind} style={styles.compactLine} data-subscription-quota-row={row.kind}>
                  <span style={styles.compactShortLabel}>{row.shortLabel}</span>
                  <span style={styles.compactTrack} data-subscription-quota-track={row.kind}>
                    <span
                      data-subscription-quota-fill={row.kind}
                      data-subscription-quota-remaining={Math.round(row.remainingPercent)}
                      data-subscription-quota-displayed={Math.round(quotaMode === 'used' ? row.usedPercent : row.remainingPercent)}
                      style={{
                        ...styles.compactFill,
                        width: `${quotaMode === 'used' ? row.usedPercent : row.remainingPercent}%`,
                        backgroundColor: compactQuotaColor(row.remainingPercent),
                      }}
                    />
                    {row.target !== undefined && (() => {
                      const target = row.target
                      const tone = budgetTargetTone(row.remainingPercent, target)
                      return (
                        <span
                          data-subscription-budget-target={row.kind}
                          data-subscription-budget-percent={Math.round(target)}
                          data-subscription-budget-displayed={Math.round(quotaMode === 'used' ? 100 - target : target)}
                          data-subscription-budget-over={tone === 'over' ? 'true' : 'false'}
                          data-subscription-budget-tone={tone}
                          style={{
                            ...styles.budgetTargetMarker,
                            left: `clamp(1.5px, ${quotaMode === 'used' ? 100 - target : target}%, calc(100% - 1.5px))`,
                            ...(tone === 'over' ? styles.budgetTargetOver : tone === 'near' ? styles.budgetTargetNear : {}),
                          }}
                        />
                      )
                    })()}
                  </span>
                </span>
              ))}
            </span>
            </>
          : <span style={styles.label}>{label}</span>}
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label={title}
          className="dsh-subscription-usage-panel"
          style={{ ...styles.panel, ...(pos ?? MEASURE_STYLE) }}
        >
          <div style={styles.title}>
            <span style={styles.titleLabel}>
              <UsageBadgeIcon />
              {title}
            </span>
            {refreshState === 'refreshing' && <span style={styles.titleStatus}>{refreshNote}</span>}
          </div>
          <div style={styles.titleRule} aria-hidden />
          {refreshState === 'error' && <div role="status" style={styles.refreshError}>{refreshNote}</div>}
          {expanded.map((d, index) => (
            <section key={d.provider} style={index === 0 ? undefined : styles.section}>
              <div style={styles.providerRow}>
                <span style={styles.providerName}>
                  {d.name}
                  {d.provider === current && <span style={styles.currentTag}>{translate('usageBadgeCurrent')}</span>}
                </span>
                {d.accounts.length === 1 && <AccountMeta account={d.accounts[0]!} translate={translate} />}
              </div>
              <p style={{ ...styles.providerMeta, whiteSpace: 'normal', overflow: 'visible' }}>{translate('quotaAccountsHint')}</p>
              <CodexExhaustionNotice display={d} translate={translate} />
              {d.accounts.map((account, accountIndex) => (
                <div key={account.key} style={accountIndex === 0 ? undefined : styles.accountBlock}>
                  {d.accounts.length > 1 && (
                    <div style={styles.accountRow}>
                      <AccountMeta account={account} translate={translate} />
                    </div>
                  )}
                  <AccountUsageDetails provider={d.provider} usage={account.usage} failed={account.loadFailed === true} translate={translate} />
                  {!!account.usage?.windows?.length && <AccountWindows
                    key={`${d.provider}:${badgeSelection?.model ?? ''}`}
                    windows={account.windows}
                    model={d.provider === badgeSelection?.provider ? badgeSelection.model : undefined}
                    translate={translate}
                    mode={quotaMode}
                  />}
                  {d.provider === 'google-ai-ultra' && account.usage && !account.loadFailed
                    && !quotaIsStale(account.usage)
                    && <GoogleModelUsage models={account.usage.googleModelUsages} t={translate} />}
                </div>
              ))}
            </section>
          ))}
        </div>,
        document.body,
      )}
    </span>
  )

  if (headerPlacement) return pill
  return (
    <>
      {seat}
      {statsRow !== null && statsRow.isConnected ? createPortal(pill, statsRow) : pill}
    </>
  )
}

/**
 * Nearest ancestor of the dock seat that can contain the host's stats row:
 * the composer bar. Bounded so a badge in an unfamiliar layout never adopts
 * some other composer's pills.
 */
function statsScopeOf(seat: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = seat.parentElement
  for (let depth = 0; node !== null && depth < 4; depth++) {
    if (node.querySelector('[data-composer-stats]') !== null) return node
    node = node.parentElement
  }
  return seat.parentElement
}

/**
 * One account's handle and plan: `★ ys@example.com · 计划：pro`. The star
 * marks the configured default, not the serving account. Settings uses the
 * same glyph.
 */
function AccountMeta({ account, translate }: { account: AccountUsageDisplay; translate: Translate }) {
  const parts = [account.account ?? account.key, account.plan === undefined ? undefined : translate('usagePlan', { plan: account.plan })]
    .filter((part): part is string => part !== undefined && part !== '')
  return (
    <span style={styles.providerMeta} title={account.account}>
      {account.isDefault && <span style={styles.defaultStar} aria-label={translate('quotaDefaultAccount')} title={translate('quotaDefaultAccount')}>★ </span>}
      {parts.join(' · ')}
    </span>
  )
}

/** Details shown for each account in the expanded badge. */
export function AccountUsageDetails({ provider, usage, failed, translate }: {
  provider: SubscriptionProvider; usage: ProviderUsage | undefined; failed: boolean; translate: Translate
}) {
  const balance = creditBalanceText(usage?.credits, translate)
  return <>
    <UsageFreshness usage={usage} failed={failed} provider={provider} t={translate} />
    {balance !== undefined && <p style={styles.providerMeta}>{balance}</p>}
  </>
}

/** Preview each account independently; remaining visible quotas stay accessible. */
export function AccountWindows({ windows, model, translate, mode }: {
  windows: readonly UsageWindow[]; model: string | undefined; translate: Translate; mode?: QuotaDisplayMode | undefined
}) {
  if (windows.length === 0) return <p style={styles.providerMeta}>{translate('usageNoWindows')}</p>
  const { shown, hidden } = previewWindows(windows, model)
  const rows = (items: readonly UsageWindow[]) => (
    <dl style={styles.details}>
      {items.map((w, i) => (
        <WindowRow key={i} label={`${usageWindowLabel(translate, w)}${model !== undefined && w.scope === model ? ` · ${translate('usageBadgeCurrent')}` : ''}`} window={w} translate={translate} mode={mode} />
      ))}
    </dl>
  )
  return <>
    {rows(shown)}
    {hidden.length > 0 && <details style={styles.moreWindows}>
      <summary style={styles.moreSummary}>{translate('usageBadgeMoreWindows', { count: hidden.length })}</summary>
      {rows(hidden)}
    </details>}
  </>
}

/** One `dt`/`dd` pair: window name → `25% · 6d 1h`, with the bar underneath. */
function WindowRow({ label, window: w, translate, mode }: { label: string; window: UsageWindow; translate: Translate; mode?: QuotaDisplayMode | undefined }) {
  const selectedMode = useQuotaDisplayMode()
  const quotaMode = mode ?? selectedMode
  const percent = quotaPercent(w.usedPercent, quotaMode, w.kind)
  return (
    <>
      <dt style={styles.dt}>{label}</dt>
      <dd style={{ ...styles.dd, color: usageBarColor(w.usedPercent) }}>
        {quotaText(w.usedPercent, quotaMode, translate, w.kind)}
        {w.resetsAt !== undefined && <span style={styles.reset}> · {w.resetsAt <= Date.now() ? translate('quotaExpiredWindow') : windowLabel(w)}</span>}
      </dd>
      <div style={styles.bar} aria-hidden>
        <div style={{ ...styles.barFill, width: `${percent ?? 0}%`, background: usageBarColor(w.usedPercent) }} />
      </div>
    </>
  )
}

/**
 * Unplaced portal panel: hidden but laid out so the clamp measures real
 * dimensions before placement.
 */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

const styles: Record<string, CSSProperties> = {
  seat: { display: 'none' },
  anchor: { minWidth: 0, maxWidth: '100%', display: 'inline-flex' },
  // Mirrors the host StatsPills pill so the badge reads as a sibling of the
  // shipped time/token pills.
  pill: {
    boxSizing: 'border-box', maxWidth: '100%',
    color: 'var(--dsw-alias-label-tertiary)',
    font: 'inherit', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
    fontVariantNumeric: 'tabular-nums', lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))', whiteSpace: 'nowrap',
    background: 'transparent', border: 'none', borderRadius: 999,
    alignItems: 'center', gap: 6, padding: '1px 8px', display: 'inline-flex', cursor: 'pointer',
  },
  compactPill: {
    minHeight: 28, padding: '2px 4px', gap: 5,
    justifyContent: 'center',
  },
  compactStack: {
    display: 'inline-flex', flexShrink: 0, flexDirection: 'column', justifyContent: 'center', gap: 3,
  },
  compactLine: {
    display: 'inline-flex', alignItems: 'center', gap: 4, height: 9,
  },
  compactShortLabel: {
    width: 18, minWidth: 18, textAlign: 'right',
    color: 'var(--dsw-alias-label-tertiary)', fontSize: 9, lineHeight: '10px',
  },
  compactTrack: {
    width: 48, height: 6, display: 'block', position: 'relative', borderRadius: 999,
    overflow: 'visible', backgroundColor: 'var(--dsw-alias-border-l2)',
  },
  budgetTargetMarker: {
    position: 'absolute', top: -1, height: 8, width: 1.5, borderRadius: 999,
    transform: 'translateX(-50%)', backgroundColor: '#fff',
    boxShadow: '0 0 3px 1px rgba(0,0,0,.85), 0 0 6px 2px rgba(0,0,0,.45)',
    pointerEvents: 'none',
  },
  budgetTargetNear: {
    backgroundColor: '#ffba08',
  },
  budgetTargetOver: {
    backgroundColor: '#ff244c',
    boxShadow: '0 0 3px 1px rgba(0,0,0,.85), 0 0 6px 2px rgba(0,0,0,.45)',
  },
  compactFill: {
    display: 'block', height: '100%', borderRadius: 'inherit',
  },
  pillActive: {
    background: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-secondary)',
  },
  label: { textOverflow: 'ellipsis', minWidth: 0, overflow: 'hidden' },
  icon: { display: 'inline-flex', flexShrink: 0 },
  iconError: { display: 'inline-flex', flexShrink: 0, color: 'var(--dsw-alias-state-error-primary)' },
  // Mirrors the host stat-dialog panel.
  panel: {
    position: 'fixed', zIndex: 1100, boxSizing: 'border-box',
    background: 'var(--dsw-specific-menu)',
    width: 'max-content', minWidth: 'min(300px, 100vw - 24px)', maxWidth: 'min(440px, 100vw - 24px)',
    maxHeight: 'min(560px, 100dvh - 24px)', overflowY: 'auto', overscrollBehavior: 'contain',
    boxShadow: 'var(--dsw-elevation-prominent)',
    color: 'var(--dsw-alias-label-secondary)', cursor: 'default',
    border: 0, borderRadius: 'var(--dsw-radius-lg, 16px)', padding: 16, fontSize: 12, lineHeight: '18px',
  },
  title: {
    color: 'var(--dsw-alias-label-primary)', display: 'flex',
    justifyContent: 'space-between', gap: 16, marginBottom: 8, fontWeight: 500,
  },
  titleLabel: { alignItems: 'center', gap: 6, minWidth: 0, display: 'inline-flex' },
  titleRule: { borderTop: '0.5px solid var(--dsw-alias-border-l2)', marginBottom: 10 },
  titleStatus: { color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400, whiteSpace: 'nowrap' },
  refreshError: { color: 'var(--dsw-alias-state-error-primary)', marginBottom: 10, overflowWrap: 'anywhere' },
  section: { marginTop: 12, paddingTop: 10, borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
  providerRow: {
    display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16, marginBottom: 6,
  },
  providerName: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 6 },
  currentTag: {
    fontSize: 10, lineHeight: '14px', fontWeight: 400, padding: '0 5px', borderRadius: 7,
    color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-interactive-bg-hover)',
  },
  providerMeta: {
    color: 'var(--dsw-alias-label-tertiary)', minWidth: 0, overflow: 'hidden',
    textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  // Same star and color as the default-account marker in Settings → 订阅.
  defaultStar: { color: 'var(--dsw-alias-state-warn-label)' },
  accountBlock: { marginTop: 8 },
  accountRow: { display: 'flex', marginBottom: 4 },
  details: {
    color: 'var(--dsw-alias-label-tertiary)', display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '4px 16px', margin: 0,
  },
  moreWindows: { marginTop: 8 },
  moreSummary: { cursor: 'pointer', color: 'var(--dsw-alias-label-secondary)', marginBottom: 8 },
  dt: { minWidth: 0, margin: 0, overflowWrap: 'anywhere' },
  dd: {
    minWidth: 0, margin: 0, color: 'var(--dsw-alias-label-secondary)',
    fontVariantNumeric: 'tabular-nums', textAlign: 'right', overflowWrap: 'anywhere',
  },
  reset: { color: 'var(--dsw-alias-label-tertiary)' },
  bar: {
    gridColumn: '1 / -1', height: 4, borderRadius: 2, overflow: 'hidden',
    background: 'var(--dsw-alias-border-l2)', marginBottom: 2,
  },
  barFill: { height: '100%', borderRadius: 2 },
}
