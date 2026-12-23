import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SubscriptionsSection } from '../src/client/SubscriptionsSection.js'
import { en, zh } from '../src/client/locales.js'

// Synthetic RPC only: hold the first status so tests can choose a tab before it arrives.
const state = window as any
const account = (provider: string) => ({ key: provider, account: `${provider}@example.test`, isDefault: true })

state.providers = {
  codex: { busy: false, accounts: [account('codex')], displayName: 'Zulu' },
  claude: { busy: false, accounts: [account('claude')], displayName: 'Alpha' },
  grok: { busy: false, accounts: [] },
  copilot: { busy: false, accounts: [] },
  'google-ai-ultra': { busy: false, accounts: [], oauthConfigured: true, oauthSource: 'default', oauthClientSecretSet: false },
  kimi: { busy: false, accounts: [] },
  glm: { busy: false, accounts: [] },
  qwen: { busy: false, accounts: [] },
}
let releaseStatus!: () => void
const firstStatus = new Promise<void>(resolve => { releaseStatus = resolve })
state.releaseStatus = releaseStatus
let statusCalls = 0
state.usageCalls = 0
state.poolCooldown = true
const rpc = { call: async (_channel: string, method: string, payload: any) => {
  const endpoint = method.split('.').at(-1)
  if (endpoint === 'status') {
    if (state.statusPending) await state.statusPending
    if (state.rejectStatus) throw new Error('Status unavailable')
    if (++statusCalls === 1) await firstStatus
    const value = { providers: structuredClone(state.providers), poolCooldown: state.poolCooldown }
    if (state.delayStatus) await new Promise<void>(resolve => { state.resumeStatus = resolve })
    return { ok: true, value }
  }
  if (endpoint === 'setPoolCooldown') {
    if (state.failSave) return { ok: false, error: { message: 'disk full' } }
    state.poolCooldown = payload.enabled
    return { ok: true, value: { ok: true, cooldown: state.poolCooldown } }
  }
  if (endpoint === 'setGoogleOAuth') {
    const provider = state.providers['google-ai-ultra']
    state.oauthWrite = { clientId: payload.clientId, secretSupplied: Boolean(payload.clientSecret), clear: payload.clear }
    if (payload.clear || (!payload.clientId.trim() && !payload.clientSecret)) {
      delete provider.oauthClientId
      provider.oauthClientSecretSet = false
      provider.oauthSource = 'default'
    } else {
      provider.oauthClientId = payload.clientId
      provider.oauthClientSecretSet = true
      provider.oauthConfigured = true
      provider.oauthSource = 'settings'
    }
    return { ok: true, value: {} }
  }
  if (endpoint === 'login') {
    state.providers[payload.provider].accounts = [account(payload.provider)]
    return { ok: true, value: { authorizeUrl: '' } }
  }
  if (endpoint === 'logout') {
    state.logoutPayload = payload
    state.providers[payload.provider].accounts = []
    return { ok: true, value: {} }
  }
  if (endpoint === 'proxyGet') {
    if (state.proxyPending) await state.proxyPending
    if (state.rejectProxy) throw new Error('Proxy unavailable')
    return { ok: true, value: { enabled: false, url: '', bypass: [], passwordSet: false } }
  }
  if (endpoint === 'prepareReset') {
    state.preparedReset = payload
    return { ok: true, value: { ticket: 'test-ticket', expiresAt: Date.now() + 60_000,
      creditExpiresAt: state.resetExpiry, planGroup: 'plusBusiness', basis: 'weekly', weeklyUsedPercent: 90 } }
  }
  if (endpoint === 'consumeReset') {
    state.consumedReset = payload
    return { ok: true, value: { ok: true, outcome: state.resetOutcome ?? 'reset' } }
  }
  if (endpoint === 'usage') {
    state.usageCalls += 1
    if (payload.provider === 'google-ai-ultra') return { ok: true, value: {
      supported: true, windows: [{ kind: 'monthly', usedPercent: 25 }],
      googleModelUsages: [{ modelId: 'gemini-4-neon', shareOfUsed: 100, poolPercent: 25 }],
    } }
    if (payload.provider === 'codex') {
      const now = Date.now()
      state.resetExpiry = now + 86_400_000
      return { ok: true, value: {
        supported: true, plan: 'plus', credits: { hasCredits: true, unlimited: false, balance: '12.5' },
        windows: [{ kind: 'weekly', usedPercent: payload.force ? 90 : 47, resetsAt: now + 86_400_000 }],
        resetCredits: [3, 1, 2].map(days => ({ id: String(days), expiresAt: now + days * 86_400_000 })),
      } }
    }
    if (payload.force) state.forcedRefresh = payload
    return { ok: true, value: { supported: true, windows: [] } }
  }
  return { ok: true, value: {} }
} } as any
const dictionary = document.documentElement.lang === 'zh' ? zh : en
const t = (key: keyof typeof en, params?: Record<string, unknown>) => dictionary[key]
  .replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))

function SettingsFixture() {
  const [open, setOpen] = useState(true)
  const [connection, setConnection] = useState(rpc)
  const [dashboardOpen, setDashboardOpen] = useState(false)
  return <>
    <button onClick={() => setConnection({ ...rpc })}>Switch connection</button>
    <button onClick={() => setOpen(!open)}>Toggle settings</button>
    {open && <SubscriptionsSection rpc={connection} t={t}
      openUsageDashboard={() => setDashboardOpen(true)} close={() => setOpen(false)} />}
    {dashboardOpen && <h1>Usage dashboard</h1>}
  </>
}
createRoot(document.getElementById('root')!).render(<SettingsFixture />)
