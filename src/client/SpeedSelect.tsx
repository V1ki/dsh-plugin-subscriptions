/**
 * Speed toggle: one small control in the composer's right tool row
 * (`conversation.input.right`), switching the session between standard routing
 * and fast mode: the Codex fast (priority) service tier, or Claude fast mode
 * (`speed: "fast"`), the same switch as Claude Code's `/fast`.
 * The choice is per session and lives in the node half (in-memory); this
 * component holds only viewing state. The control renders nothing until the
 * first load proves the session's current model is a codex or claude model that
 * supports fast mode.
 *
 * Every color resolves through a `--dsw-alias-*` design token and every
 * user-visible string goes through the locale `t` of the
 * 'settings.subscriptions' namespace, same as the settings section.
 */
import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import { callSubscriptionsAuth } from './SubscriptionsSection.js'
import { subscriptionChromeCss } from './provider-settings-styles.js'
import { en } from './locales.js'
import type { SubscriptionsKey } from './locales.js'

/** One session's speed choice: standard routing or the fast (priority) tier. */
export type SpeedTier = 'standard' | 'fast'

/** `speed` endpoint value, mirrored from the node half. */
export interface SpeedState {
  tier: SpeedTier
  fastModels: string[]
}

/** Providers whose models can run in fast mode. */
export const SPEED_PROVIDERS: readonly string[] = ['codex', 'claude']

/** Whether a provider has a Speed toggle at all. */
function hasSpeed(provider: string | undefined): boolean {
  return provider !== undefined && SPEED_PROVIDERS.includes(provider)
}

/** What {@link SpeedSelect} renders from: visibility plus the current tier. */
export interface SpeedSelectState {
  visible: boolean
  model?: string
  /** Provider of the visible model; picks the fast tier's description. */
  provider?: string
  tier: SpeedTier
}

/**
 * Minimal structural face of ui-model-selection's `ctx.modelDirectories`
 * service (the sanctioned cross-plugin channel: cordis services, not value
 * imports — same mirroring discipline as ToolCallOwnerProps). Both dsh lines
 * ship it with this shape; it replaces rc.2's `connection.api.sessions.models`
 * read, which the 0.1.2-alpha removed along with the whole `.api` face.
 */
export interface ModelDirectoriesLike {
  /** Resolve one session's shared model directory (throws for unknown sessions). */
  directoryFor(sessionId: string): {
    /** Load the directory; `current` is the session's effective model selection. */
    load(): Promise<{ current: { provider: string; model: string } | null }>
  }
}

/** Injected dependencies of {@link SpeedSelect} (slot `inject`, session-bound). */
export interface SpeedSelectInjected {
  /** Load the session's speed state; `visible` false keeps the control hidden. */
  loadSpeed: () => Promise<SpeedSelectState>
  /** Set the session's speed tier; resolves false when the write failed. */
  setSpeed: (tier: SpeedTier, displayedModel?: string) => Promise<boolean>
}

/**
 * Props delivered by the slot outlet: the framework session kit and InputZone
 * owner share (unused — everything arrives session-bound through the inject
 * face), the injected callbacks, and the locale seat.
 */
export type SpeedSelectProps = PropsRuntime<'conversation.input.right'>
  & Partial<SpeedSelectInjected>
  & Partial<PropsLocale<'settings.subscriptions'>>

/**
 * The `loadSpeed` half of the inject face: the plugin's own speed state plus
 * the host's current model selection (the visibility gate). A model-RPC
 * failure throws rather than answering "hidden" — the caller keeps its last
 * known state, so a transient failure never locks the toggle away.
 *
 * `sessionId` is a plain string: slot and command contexts brand it through
 * different dsh-session copies, and only the service boundary needs one.
 *
 * `models` resolves lazily per call: the ui-model-selection service may
 * register after this plugin applies, and a shell without it (no model seat
 * at all) simply keeps the toggle hidden.
 */
export function createSpeedLoader(
  connection: ConnectionHandle,
  models: () => ModelDirectoriesLike | undefined,
  sessionId: string,
): SpeedSelectInjected['loadSpeed'] {
  return async () => {
    const directories = models()
    const directory = directories?.directoryFor(sessionId)
    const current = (await directory?.load())?.current ?? null
    const state = await callSubscriptionsAuth<SpeedState>(connection.rpc, 'speed', {
      sessionId, ...(hasSpeed(current?.provider) ? { model: current!.model } : {}),
    })
    const visible = current !== null && hasSpeed(current.provider)
      && state.fastModels.includes(current.model)
    // Selection may change while the speed RPC is pending.
    const latest = (await directory?.load())?.current ?? null
    if (latest?.provider !== current?.provider || latest?.model !== current?.model) {
      throw new Error('Model changed while loading speed')
    }
    return { visible, tier: state.tier, ...(visible && current ? { model: current.model, provider: current.provider } : {}) }
  }
}

/** The `setSpeed` half of the inject face: boolean outcome for the component's busy state. */
export function createSpeedSetter(
  connection: ConnectionHandle,
  sessionId: string,
  models?: () => ModelDirectoriesLike | undefined,
): SpeedSelectInjected['setSpeed'] {
  return async (tier, displayedModel) => {
    try {
      const directories = models?.()
      const current = directories === undefined ? null : (await directories.directoryFor(sessionId).load()).current
      if (models !== undefined && !hasSpeed(current?.provider)) return false
      if (displayedModel !== undefined && current?.model !== displayedModel) return false
      await callSubscriptionsAuth(connection.rpc, 'setSpeed', {
        sessionId, tier, ...(hasSpeed(current?.provider) ? { model: current!.model } : {}),
      })
      return true
    } catch {
      return false // The control keeps its last confirmed value on load or save failure.
    }
  }
}

/** English-dictionary fallback for a missing inject `t` (standalone renders). */
function fallbackTranslate(key: SubscriptionsKey): string {
  return en[key]
}

const TIERS: readonly SpeedTier[] = ['standard', 'fast']

/** Locale key describing one tier; Claude fast mode bills usage credits, so it says so. */
export function fastDescriptionKey(tier: SpeedTier, provider: string | undefined): SubscriptionsKey {
  if (tier !== 'fast') return 'speedStandardDescription'
  return provider === 'claude' ? 'speedFastDescriptionClaude' : 'speedFastDescription'
}

/**
 * The composer Speed control: a trigger reading `速度 · 快速`/`速度 · 标准`
 * that opens a two-row menu (standard/fast with descriptions, check mark on
 * the current tier). Mount and every open reload the host state so a model
 * switch made since the last open self-corrects.
 */
/** How often the control re-reads the host state (model switches arrive only by asking). */
const POLL_INTERVAL_MS = 3000

/**
 * The composer Speed control: a trigger reading `速度 · 快速`/`速度 · 标准`
 * that opens a two-row menu (standard/fast with descriptions, check mark on
 * the current tier). The host pushes nothing on a model switch, so the
 * control re-reads on a slow poll with a single-flight guard; a failed read
 * keeps the last known state, so a transient RPC failure can never lock the
 * toggle away (the earlier mount-only load had no recovery path).
 */
export function SpeedSelect({ loadSpeed, setSpeed, t }: SpeedSelectProps) {
  const translate = t ?? fallbackTranslate
  const [state, setState] = useState<SpeedSelectState | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  // The inject face may be re-evaluated (new callback identities) on re-render;
  // the poll effect mounts once and reads through this ref, so identity churn
  // neither resets the interval nor multiplies in-flight loads.
  const loadRef = useRef(loadSpeed)
  loadRef.current = loadSpeed

  const generation = useRef(0)
  const mounted = useRef(false)
  const refresh = async (): Promise<void> => {
    if (!mounted.current) return
    const id = ++generation.current
    try {
      const loaded = await loadRef.current?.()
      if (loaded && id === generation.current) setState(loaded)
    } catch { /* preserve the last confirmed state; a later poll can retry */ }
  }
  useEffect(() => {
    if (loadRef.current === undefined) return
    mounted.current = true
    let cancelled = false
    let inflight = false
    const reload = (): void => {
      const load = loadRef.current
      if (load === undefined || inflight || cancelled) return
      inflight = true
      void refresh().finally(() => { inflight = false })
    }
    reload()
    const timer = setInterval(reload, POLL_INTERVAL_MS)
    return () => {
      mounted.current = false
      ++generation.current
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', closeOutside)
    return () => { document.removeEventListener('mousedown', closeOutside) }
  }, [open])

  if (loadSpeed === undefined || setSpeed === undefined || state === null || !state.visible) {
    return null
  }

  const choose = (tier: SpeedTier): void => {
    if (busy) return
    if (tier === state.tier) {
      setOpen(false)
      return
    }
    setBusy(true)
    void setSpeed(tier, state.model).then((ok) => {
      if (!mounted.current) return
      setBusy(false)
      if (ok) setOpen(false)
      void refresh() // Read the currently selected model, even when the save concerned another.
    }, () => { if (mounted.current) { setBusy(false); void refresh() } })
  }

  const show = (): void => {
    setOpen(true)
    void refresh()
  }

  const tierName = (tier: SpeedTier): string =>
    translate(tier === 'fast' ? 'speedFast' : 'speedStandard')
  const tierDescription = (tier: SpeedTier): string =>
    translate(fastDescriptionKey(tier, state.provider))
  const triggerLabel = `${translate('speed')} · ${tierName(state.tier)}`

  return (
    <div
      ref={rootRef}
      className="dsh-subscription-speed"
      style={styles.root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          setOpen(false)
        }
      }}
    >
      <style>{subscriptionChromeCss}</style>
      {open && (
        <div style={styles.menu} role="menu" aria-label={translate('speed')}>
          {TIERS.map(tier => (
            <button
              key={tier}
              type="button"
              role="menuitemradio"
              aria-checked={tier === state.tier}
              style={styles.item}
              disabled={busy}
              onClick={() => { choose(tier) }}
            >
              <span style={styles.itemCheck}>{tier === state.tier ? '✓' : ''}</span>
              <span style={styles.itemText}>
                <span style={styles.itemName}>{tierName(tier)}</span>
                <span style={styles.itemDescription}>{tierDescription(tier)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      <button
        type="button"
        style={styles.trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        title={triggerLabel}
        disabled={busy}
        onClick={() => {
          if (open) setOpen(false)
          else show()
        }}
      >
        {triggerLabel}
      </button>
    </div>
  )
}

const styles: Record<string, CSSProperties> = {
  root: { position: 'relative', display: 'inline-flex' },
  trigger: {
    border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-sm, 8px)',
    background: 'var(--dsh-subscription-speed-hover, transparent)', color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit', fontSize: 12, lineHeight: '18px',
    padding: '2px 8px', cursor: 'pointer', whiteSpace: 'nowrap',
  },
  menu: {
    position: 'absolute', bottom: '100%', right: 0, marginBottom: 4,
    minWidth: 180, padding: 4, zIndex: 20,
    background: 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2))', border: 0,
    boxShadow: 'var(--dsw-elevation-prominent)', borderRadius: 'var(--dsw-radius-lg, 16px)', display: 'flex', flexDirection: 'column', gap: 2,
  },
  item: {
    display: 'flex', alignItems: 'flex-start', gap: 6, width: '100%',
    border: 'none', borderRadius: 'var(--dsw-radius-sm, 8px)', background: 'var(--dsh-subscription-speed-hover, transparent)',
    padding: '6px 8px', cursor: 'pointer', font: 'inherit', textAlign: 'left',
  },
  itemCheck: {
    width: 14, flexShrink: 0, fontSize: 12, lineHeight: '18px',
    color: 'var(--dsw-alias-label-primary)',
  },
  itemText: { display: 'flex', flexDirection: 'column' },
  itemName: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-primary)' },
  itemDescription: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' },
}
