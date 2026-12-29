import { useEffect, useId, useState } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { ProviderUsage } from '../providers/common.js'
import { reachedUsageLimits, usageLimitKind, usageLimitsResetAt, USAGE_LIMIT_KINDS, type UsageLimits } from '../usage-limits.js'
import type { SubscriptionProvider } from './SubscriptionsSection.js'
import type { SubscriptionsKey } from './locales.js'
import { callSubscriptionsAuth } from './subscriptions-rpc.js'
import { dialogLayout } from './provider-settings-styles.js'

interface Props {
  provider: SubscriptionProvider
  account: string
  /** Only the visible account reads its usage. */
  active: boolean
  /** The draft being edited. */
  limits: UsageLimits | undefined
  /** What routing currently applies; the status line must not follow unsaved edits. */
  savedLimits: UsageLimits | undefined
  onChange: (limits: UsageLimits | undefined) => void
  rpc: ConnectionHandle['rpc']
  t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string
}
const { stack, actions } = dialogLayout
const LABELS = { session: 'usageLimitSession', weekly: 'usageLimitWeekly', monthly: 'usageLimitMonthly' } as const

/** How much of each quota window the pool may use on one account, and whether a limit is holding it back now. */
export function AccountUsageLimits({ provider, account, active, limits, savedLimits, onChange, rpc, t }: Props) {
  const [usage, setUsage] = useState<ProviderUsage>()
  const labelId = useId()
  const hintId = useId()
  const wanted = active && savedLimits !== undefined
  useEffect(() => {
    if (!wanted) return
    let current = true
    // The status line is advisory: a failed lookup just leaves it out.
    void callSubscriptionsAuth<ProviderUsage>(rpc, 'usage', { provider, account })
      .then(data => { if (current) setUsage(data) }, () => undefined)
    return () => { current = false }
  }, [wanted, provider, account, rpc])
  const reached = savedLimits === undefined ? [] : reachedUsageLimits(usage?.windows ?? [], savedLimits, Date.now())
  // A model-scoped window only pauses the account for the models it names.
  const groups = [
    { message: 'usageLimitsReached', windows: reached.filter(window => !window.scope) },
    { message: 'usageLimitsReachedScoped', windows: reached.filter(window => window.scope) },
  ] as const
  return <div role="group" aria-labelledby={labelId} aria-describedby={hintId}
    style={{ ...stack, gap: 6, paddingInlineStart: 22 }}>
    <span id={labelId} className="dsh-subscription-label">{t('usageLimits')}</span>
    <div style={{ ...actions, gap: 12 }}>
      {USAGE_LIMIT_KINDS.map(kind => <label key={kind} style={{ ...actions, gap: 6 }}>
        {t(LABELS[kind])}
        <input type="text" inputMode="numeric" maxLength={3} value={limits?.[kind] ?? ''} placeholder="—"
          style={{ width: 64 }} onChange={event => {
            const text = event.target.value
            const next = { ...limits }
            if (text === '') delete next[kind]
            else if (/^[1-9][0-9]*$/.test(text) && Number(text) <= 100) next[kind] = Number(text)
            else return
            onChange(Object.keys(next).length ? next : undefined)
          }} />
        <span aria-hidden="true">%</span>
      </label>)}
    </div>
    {groups.map(({ message, windows }) => {
      if (windows.length === 0) return null
      const until = usageLimitsResetAt(windows)
      return <p key={message} role="status" style={{ margin: 0, color: 'var(--dsw-alias-state-warn-label, #b45309)', fontWeight: 500 }}>
        {t(message, { windows: windows.map(window => t('usageLimitsWindow', {
          window: t(LABELS[usageLimitKind(window)!]) + (window.scope ? ` (${window.scope})` : ''),
          percent: Math.floor(window.usedPercent),
        })).join(', ') })}
        {until !== undefined && ' ' + t('usageLimitsUntil', { time: new Date(until).toLocaleString() })}
      </p>
    })}
    <p id={hintId} className="dsh-subscription-hint">{t('usageLimitsHint')}</p>
  </div>
}
