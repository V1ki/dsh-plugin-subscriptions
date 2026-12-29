import { useEffect, useState } from 'react'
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
  limits: UsageLimits | undefined
  onChange: (limits: UsageLimits | undefined) => void
  rpc: ConnectionHandle['rpc']
  t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string
}
const { stack, actions } = dialogLayout
const LABELS = { session: 'usageLimitSession', weekly: 'usageLimitWeekly', monthly: 'usageLimitMonthly' } as const

/** How much of each quota window the pool may use on one account, and whether a limit is holding it back now. */
export function AccountUsageLimits({ provider, account, active, limits, onChange, rpc, t }: Props) {
  const [usage, setUsage] = useState<ProviderUsage>()
  const wanted = active && limits !== undefined
  useEffect(() => {
    if (!wanted) return
    let current = true
    // The status line is advisory: a failed lookup just leaves it out.
    void callSubscriptionsAuth<ProviderUsage>(rpc, 'usage', { provider, account })
      .then(data => { if (current) setUsage(data) }, () => undefined)
    return () => { current = false }
  }, [wanted, provider, account, rpc])
  const reached = limits === undefined ? [] : reachedUsageLimits(usage?.windows ?? [], limits, Date.now())
  const until = usageLimitsResetAt(reached)
  return <div style={{ ...stack, gap: 6 }}>
    <span className="dsh-subscription-label">{t('usageLimits')}</span>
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
    <p className="dsh-subscription-hint">{t('usageLimitsHint')}</p>
    {reached.length > 0 && <p role="status">
      {t('usageLimitsReached', { windows: reached.map(window =>
        `${t(LABELS[usageLimitKind(window)!])}${window.scope ? ` (${window.scope})` : ''}: ${Math.floor(window.usedPercent)}%`).join(', ') })}
      {until !== undefined && ' ' + t('usageLimitsUntil', { time: new Date(until).toLocaleString() })}
    </p>}
  </div>
}
