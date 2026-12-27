import { useEffect, useState } from 'react'
import type { UsageWindow } from '../providers/common.js'
import type { CreditBalance, ProviderUsage } from './SubscriptionsSection.js'
import type { SubscriptionsKey } from './locales.js'
import type { QuotaDisplayMode } from './usage-badge-preferences.js'

type Translate = (key: SubscriptionsKey, params?: Record<string, unknown>) => string

/** Never coerce null, missing or non-finite telemetry into a full allowance. */
export function quotaPercent(used: unknown, mode: QuotaDisplayMode, kind?: UsageWindow['kind']): number | undefined {
  if (typeof used !== 'number' || !Number.isFinite(used)) return undefined
  const percent = Math.min(100, Math.max(0, used))
  const value = mode === 'remaining' ? 100 - percent : percent
  return kind === 'monthly' ? Number(value.toFixed(2)) : Math.round(value)
}

/** Group a reported credit balance without inventing a currency conversion. */
export function formatCreditBalance(value: string): string {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return value
  const negative = amount < 0
  const [whole, fraction] = Math.abs(amount).toFixed(2).split('.')
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const text = fraction === '00' ? grouped : `${grouped}.${fraction!.replace(/0$/, '')}`
  return negative ? `-${text}` : text
}

/** Display line for a disclosed credit or cash balance. */
export function creditBalanceText(credits: CreditBalance | undefined, t: Translate): string | undefined {
  if (credits === undefined) return undefined
  if (credits.overageLimitReached === true) return t('creditsOverage')
  if (credits.unlimited) return t('creditsUnlimited')
  if (credits.balance !== undefined) {
    const amount = Number(credits.balance)
    if (!Number.isFinite(amount) || amount <= 0) return undefined
    const balance = formatCreditBalance(credits.balance)
    return credits.unit === 'currency'
      ? t('balanceCurrency', { currency: credits.currency ?? '', balance })
      : t('creditsBalance', { balance })
  }
  return credits.hasCredits ? t('creditsAvailableUnknown') : undefined
}

export function quotaText(used: unknown, mode: QuotaDisplayMode, t: Translate, kind?: UsageWindow['kind']): string {
  const percent = quotaPercent(used, mode, kind)
  return percent === undefined ? t('quotaUnknown') : t(mode === 'remaining' ? 'quotaRemainingPercent' : 'quotaUsedPercent', { percent })
}

export function quotaIsStale(usage: ProviderUsage, now = Date.now()): boolean {
  return usage.stale === true || usage.refreshFailed === true
    || (validTimestamp(usage.staleAt) && now >= usage.staleAt)
}

/** Ticks only the local presentation clock; never fetches usage. */
export function useQuotaClock(): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/** Availability is separate from the age of an existing quota snapshot. */
export function quotaUnavailableText(
  usage: ProviderUsage | undefined,
  failed: boolean,
  t: Translate,
  provider?: string,
): string | undefined {
  if (usage?.supported === false) return provider === 'qwen' ? t('qwenQuotaShort') : t('quotaUnsupported')
  if (usage?.windows?.length) return undefined
  if (failed || usage?.refreshFailed) return t('quotaFailedNoData')
  return t('usageEmpty')
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    && !Number.isNaN(new Date(value).getTime())
}

/** Receipt time is diagnostic only: a successful RPC can still return an old cache. */
export function usageFreshnessText(usage: ProviderUsage | undefined, failed: boolean, t: Translate, now = Date.now(), provider?: string): string {
  const unavailable = quotaUnavailableText(usage, failed, t, provider)
  if (unavailable !== undefined) return unavailable
  const snapshot = usage!
  const time = validTimestamp(snapshot.fetchedAt)
    ? t('quotaFetchedAt', { date: new Date(snapshot.fetchedAt).toLocaleString() })
    : validTimestamp(snapshot.receivedAt)
      ? t('quotaReceivedAt', { date: new Date(snapshot.receivedAt).toLocaleString() })
      : t('quotaUpdateTimeMissing')
  return [
    failed || snapshot.refreshFailed ? t('quotaRefreshFailed') : quotaIsStale(snapshot, now) ? t('quotaStale') : undefined,
    time,
    validTimestamp(snapshot.retryAt) ? t('quotaRetryAt', { date: new Date(snapshot.retryAt).toLocaleString() }) : undefined,
  ].filter(Boolean).join(' · ')
}

export function GoogleModelUsage({ models, t }: { models: ProviderUsage['googleModelUsages']; t: Translate }) {
  if (!models?.length) return null
  return (
    <details style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>
      <summary style={{ cursor: 'pointer' }}>{t('usageByModel')}</summary>
      <table style={{ width: '100%', tableLayout: 'fixed', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
        <thead><tr>
          <th scope="col" style={{ textAlign: 'left', width: '40%' }}>{t('googleModel')}</th>
          <th scope="col">{t('googleShareOfUsed')}</th>
          <th scope="col">{t('googlePoolPercent')}</th>
        </tr></thead>
        <tbody>
          {models.map(({ modelId, shareOfUsed, poolPercent }) => (
            <tr key={modelId}>
              <th scope="row" style={{ textAlign: 'left', overflowWrap: 'anywhere', fontWeight: 400 }}>{modelId}</th>
              <td>{Number(shareOfUsed.toFixed(1))}%</td>
              <td>{poolPercent > 0 && poolPercent < 0.01 ? '<0.01' : Number(poolPercent.toFixed(2))}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  )
}

export function UsageFreshness({ usage, failed = false, t, provider }: {
  usage: ProviderUsage | undefined; failed?: boolean; t: Translate; provider?: string
}) {
  const now = useQuotaClock()
  return <p style={{ margin: '4px 0', fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }}>{usageFreshnessText(usage, failed, t, now, provider)}</p>
}
