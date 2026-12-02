import { useId } from 'react'
import type { CSSProperties } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import { SettingHelp } from './SettingHelp.js'
import { callSubscriptionsAuth } from './subscriptions-rpc.js'
import type { SubscriptionsKey } from './locales.js'

type Translate = (key: SubscriptionsKey, params?: Record<string, unknown>) => string

/**
 * The pool-cooldown switch. On by default (fail over and skip the account);
 * turning it off leaves retry and backoff entirely to the host retry policy,
 * which is what a single-account setup needs — a parked account would make
 * every retry fail instantly.
 */
export function PoolCooldownSetting({ rpc, t, enabled, busy, failed, onChange }: {
  rpc: ConnectionHandle['rpc']
  t: Translate
  /** The effective value reported by the status endpoint. */
  enabled: boolean
  busy: boolean
  /** A previous save failed; the checkbox still shows the applied value. */
  failed: boolean
  onChange: (enabled: boolean) => void
}) {
  const id = useId()
  return (
    <div className="dsh-subscription-settings-card" style={styles.card}>
      <div style={styles.field}>
        <div style={styles.labelRow}>
          <label htmlFor={id}>{t('poolCooldown')}</label>
          <SettingHelp title={t('poolCooldown')} hint={t('poolCooldownHint')} t={t} />
        </div>
        <label style={styles.switchRow}>
          <input
            id={id}
            type="checkbox"
            checked={enabled}
            disabled={busy || rpc === undefined}
            onChange={event => { onChange(event.currentTarget.checked) }}
          />
          <span style={styles.hint}>{enabled ? t('poolCooldownOn') : t('poolCooldownOff')}</span>
        </label>
        {failed && <p role="alert" style={{ ...styles.hint, color: 'var(--dsw-alias-state-error-primary)' }}>{t('poolCooldownSaveFailed')}</p>}
      </div>
    </div>
  )
}

const styles: Record<string, CSSProperties> = {
  card: {
    border: '0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4))',
    borderRadius: 'var(--dsw-radius-xl, 20px)', background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2))',
    padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 12,
  },
  field: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, fontWeight: 500, lineHeight: '20px' },
  labelRow: { display: 'flex', alignItems: 'center', gap: 4 },
  switchRow: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' },
  hint: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 },
}
