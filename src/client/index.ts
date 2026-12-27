/**
 * Subscription OAuth login page, browser half. Registers the Subscriptions
 * settings section; every login state fact arrives through the node half's
 * `/subscriptions-auth` RPC channel — this plugin holds no credential state of its
 * own. Section copy rides the client locale service: one 'settings.subscriptions'
 * namespace with zh/en dictionaries, rebound per read so the nav label and
 * page text follow the active locale.
 */
// Type-only: pulls the `ctx.slots` Context merge (dsh-client-runtime owned it
// on rc.2; ui-renderer's augmentation carries it on the 0.1.2-alpha line).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls ui-conversation's SlotMap merge (the 'conversation.input.right' entry).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the slash-command registry contract (the /fast contribution).
// DSH 0.4 moved CommandUiContract to dsh-client-commands; ui-commands re-exports it.
import type { CommandUiContract } from '@deepseek-ai/dsh-client-commands/client'
// `.js` extension: this package's tsconfig lacks the reference repo's
// allowImportingTsExtensions/rewriteRelativeImportExtensions pair; under
// nodenext the .js specifier resolves to the .tsx source (see README note).
import { SubscriptionsSection } from './SubscriptionsSection.js'
import type { SubscriptionsSectionInjected } from './SubscriptionsSection.js'
import { ImageGenerateToolview, createImageLoader } from './ImageGenerateToolview.js'
import type { ImageGenerateToolviewInjected } from './ImageGenerateToolview.js'
import { VideoGenerateToolview, createVideoLoader } from './VideoGenerateToolview.js'
import type { VideoGenerateToolviewInjected } from './VideoGenerateToolview.js'
import { SpeedSelect, createSpeedLoader, createSpeedSetter, fastDescriptionKey } from './SpeedSelect.js'
import type { ModelDirectoriesLike, SpeedSelectInjected } from './SpeedSelect.js'
import { SubscriptionUsageBadge, createCurrentModelReader } from './SubscriptionUsageBadge.js'
import { SubagentSubscriptionUsageBadge } from './SubagentSubscriptionUsageBadge.js'
import type { SubscriptionUsageBadgeInjected } from './SubscriptionUsageBadge.js'
import { en, zh } from './locales.js'
import type { SubscriptionsKey } from './locales.js'
import { fastCommandDescription } from './fast-command.js'
import { readSidebarEntry, subscribeSidebarEntry } from './usage-badge-preferences.js'
import { SubscriptionNavIcon } from './SubscriptionNavIcon.js'
import { SubscriptionsPage } from './SubscriptionsPage.js'
import type { SubscriptionsPageInjected } from './SubscriptionsPage.js'

export type { SubscriptionsSectionInjected, SubscriptionsSectionProps } from './SubscriptionsSection.js'
export type { SubscriptionsPageInjected, SubscriptionsPageProps, SubscriptionsPageTab } from './SubscriptionsPage.js'
export { SubscriptionsPage } from './SubscriptionsPage.js'
export type { UsageDashboardInjected, UsageDashboardProps } from './UsageDashboard.js'
export { UsageDashboard, UsageDashboardView } from './UsageDashboard.js'
export type { ImageGenerateToolviewInjected, ImageGenerateToolviewProps } from './ImageGenerateToolview.js'
export type { VideoGenerateToolviewInjected, VideoGenerateToolviewProps } from './VideoGenerateToolview.js'
export type { SpeedSelectInjected, SpeedSelectProps, SpeedState, SpeedTier } from './SpeedSelect.js'
export type { SubscriptionUsageBadgeInjected, SubscriptionUsageBadgeProps } from './SubscriptionUsageBadge.js'
export type { SubscriptionsKey } from './locales.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  // DSH 0.2.2 exposes these optional sidebar/icon slots; older hosts simply never declare them.
  interface SlotMap {
    'settings.section.icon': { kind: 'list'; scope: 'root'; inline: true; owner: { size: number; active: boolean } }
    'sidebar.panellist': { kind: 'list'; scope: 'root'; owner: { size: number; active: boolean } }
    'main': { kind: 'keyed'; scope: 'root' }
  }
  interface LocaleNamespaceMap {
    /** The Subscriptions settings page and Usage Dashboard copy. */
    'settings.subscriptions': SubscriptionsKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'settings.subscriptions'

/** Sidebar panel id shared between `sidebar.panellist` and `main` slots. */
const SUBSCRIPTIONS_PANEL_ID = 'subscriptions'

/**
 * Structural slice of the shell's optional `layout` service. Older hosts (and
 * shells without a panel frame) may not provide it, so it stays a lazy
 * optional read: a required `layout` inject would fail the whole client
 * plugin on those hosts.
 */
interface PanelNavigation {
  readonly panelInfo: { getSnapshot(): { readonly activePanelId: string | null } }
  selectPanel(panelId: string | null): void
}

/** Resolve the optional panel navigation service at call time. */
function panelNavigation(ctx: ClientContext): PanelNavigation | undefined {
  return ctx.get('layout') as PanelNavigation | undefined
}

/**
 * Required services (cordis fiber inject): `slots` carries the registration
 * seat, `connection` the `/subscriptions-auth` RPC caller, and `locale` the copy
 * dictionaries.
 */
export const inject = ['slots', 'connection', 'locale']

/**
 * Register the Subscriptions section once the `settings.section` declaration
 * is on the ledger (the shell's apply order relative to this one is NOT
 * constrained; registration depends on the slot through `slots.inject()`).
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-plugin-subscriptions: copy dictionaries')
  // Settings-shell nudge: the panel (nav title + header row + section body)
  // sits flush against the panel's top edge; push it down a little to leave
  // breathing room. Scoped by the settings panel's own dialog role + nav child
  // so other aria-modal dialogs (e.g. the attachment lightbox) are untouched.
  ctx.effect(() => {
    const style = document.createElement('style')
    style.setAttribute('data-plugin', 'dsh-plugin-subscriptions')
    style.textContent = 'div[role="dialog"][aria-modal="true"]:has(> nav) { padding-top: 14px; }'
    document.head.appendChild(style)
    return () => style.remove()
  }, 'dsh-plugin-subscriptions: settings panel breathing room')
  // The shell's Context merge types `connection` as the host handle; in the
  // browser shell the same key holds the full client ConnectionHandle.
  const connection = ctx.get('connection') as unknown as ConnectionHandle
  const t = ctx.locale.bind(NS) as SubscriptionsSectionInjected['t']
  // The dashboard button is offered only where the optional navigation exists;
  // elsewhere the page has no route to open, so the section omits the button.
  const injected = (): SubscriptionsSectionInjected => ({
    rpc: connection.rpc,
    t,
    openUsageDashboard: panelNavigation(ctx) === undefined
      ? undefined
      : () => { panelNavigation(ctx)?.selectPanel(SUBSCRIPTIONS_PANEL_ID) },
  })
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'subscriptions',
    order: 90,
    // A thunk re-evaluated per read, so the nav label follows the active locale.
    label: () => t('nav'),
    inject: injected,
  }, SubscriptionsSection))
  // Wait for the optional host slot; older hosts keep their default icon.
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id: 'subscriptions',
  }, SubscriptionNavIcon))

  // The unified Subscriptions page (Top Tabs: Usage & Settings) keeps its
  // `main` registration unconditional so Settings → Subscriptions can open it
  // even while the sidebar launcher is hidden. The page stays dormant on
  // older hosts that do not declare the slot.
  const pageInjected = (): SubscriptionsPageInjected => ({ rpc: connection.rpc, t })
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: SUBSCRIPTIONS_PANEL_ID,
    inject: pageInjected,
  }, SubscriptionsPage))

  // The launcher row follows a browser-local display preference: registering
  // and unregistering through the returned disposer keeps the slot ledger in
  // sync, including writes that arrive through another tab's storage event.
  // Hiding while the page is open returns to the conversation instead of
  // leaving the user on a panel with no launcher row to leave it.
  ctx.effect(() => {
    let disposeLauncher: (() => void) | undefined
    const sync = (): void => {
      const shown = readSidebarEntry() === 'shown'
      if (shown === (disposeLauncher !== undefined)) return
      if (shown) {
        disposeLauncher = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: SUBSCRIPTIONS_PANEL_ID,
          order: 20,
          label: () => t('nav'),
        }, SubscriptionNavIcon))
        return
      }
      disposeLauncher?.()
      disposeLauncher = undefined
      const navigation = panelNavigation(ctx)
      if (navigation?.panelInfo.getSnapshot().activePanelId === SUBSCRIPTIONS_PANEL_ID) {
        navigation.selectPanel(null)
      }
    }
    const unsubscribe = subscribeSidebarEntry(sync)
    sync()
    return () => {
      unsubscribe()
      disposeLauncher?.()
    }
  }, 'dsh-plugin-subscriptions: sidebar launcher preference')

  // The image_generate keyed toolview owns how image calls render inline; its
  // gallery bytes ride the same channel through the injected loader. The
  // framework synthesizes the toolview's own `t` seat from `locale: NS`.
  const toolviewInjected = (): ImageGenerateToolviewInjected => ({ load: createImageLoader(connection.rpc) })
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: 'image_generate',
    locale: NS,
    inject: toolviewInjected,
  }, ImageGenerateToolview))

  // The video_generate keyed toolview plays the saved MP4 inline; its bytes
  // ride the same channel's `video` endpoint through the injected loader.
  const videoToolviewInjected = (): VideoGenerateToolviewInjected => ({ loadVideo: createVideoLoader(connection.rpc) })
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: 'video_generate',
    locale: NS,
    inject: videoToolviewInjected,
  }, VideoGenerateToolview))

  // The composer Speed toggle (Codex fast tier, Claude fast mode) sits in the right tool row,
  // just left of the model selector; the framework synthesizes its `t` seat
  // from `locale: NS`, and the inject face binds each session's RPC calls.
  // The current-model read rides ui-model-selection's `modelDirectories`
  // service, resolved lazily so registration order never matters.
  const models = (): ModelDirectoriesLike | undefined =>
    ctx.get('modelDirectories') as ModelDirectoriesLike | undefined
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: 'codex-speed',
    order: 0,
    locale: NS,
    inject: (sessionId: string): SpeedSelectInjected => ({
      loadSpeed: createSpeedLoader(connection, models, sessionId),
      setSpeed: createSpeedSetter(connection, sessionId, models),
    }),
  }, SpeedSelect))

  // The subscription usage badge renders a stats pill in the composer's dock
  // (conversation.composer.dock) — collapsed, the current model's provider
  // (e.g. "Codex 6d1h 25%"); clicking opens every provider's windows. A fresh
  // id means it appears beside the shipped StatsPills, never replacing them;
  // the current-model read shares the Speed toggle's `modelDirectories` path.
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'subscription-usage',
    order: 10,
    locale: NS,
    inject: (sessionId: string): SubscriptionUsageBadgeInjected => ({
      rpc: connection.rpc,
      currentModel: createCurrentModelReader(models, sessionId),
    }),
  }, SubscriptionUsageBadge))

  // modelDirectories rejects addressed subagents, even continuable ones.
  // Use the header for one-shot and continuable sessions identified by the
  // session snapshot or session list. Root sessions keep the composer badge.
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'subagent-subscription-usage',
    order: 40,
    locale: NS,
    inject: () => ({ rpc: connection.rpc }),
  }, SubagentSubscriptionUsageBadge))

  // The /fast slash command offers the same Standard/Fast choice as a popup.
  // `available` is synchronous and sees only the session id, so the command
  // stays listed everywhere; `options` throws the friendly gate when the
  // session's current model is not a fast-capable codex or claude model (the same
  // in-popup error posture the /model contribution uses for its guards).
  ctx.inject(['commandUi'], (scope: ClientContext) => {
    const command = scope.get('commandUi') as CommandUiContract
    scope.effect(() => command.register({
      name: 'fast',
      // dsh 0.1.5-alpha made `description` a locale resolver evaluated per
      // candidate pass (commit 5d9603b76, "feat(web): localize slash command
      // descriptions"); earlier lines read the value as a plain string. The
      // bare string threw `contribution.description is not a function` inside
      // the registry's candidate pass on 0.1.5, aborting the whole `/` source
      // and hiding every host command — /plan, /model, /goal, ... — not just
      // /fast. Older lines render a function child as empty copy, no crash.
      description: fastCommandDescription(() => t('commandFast')),
      available: () => true,
      ui: {
        kind: 'popupSelect',
        options: async (session) => {
          const state = await createSpeedLoader(connection, models, session.sessionId)()
          if (!state.visible) throw new Error(t('commandFastUnavailable'))
          return ([
            { id: 'standard', label: t('speedStandard'), detail: t('speedStandardDescription') },
            { id: 'fast', label: t('speedFast'), detail: t(fastDescriptionKey('fast', state.provider)) },
          ] as const).map(option => ({ ...option, active: option.id === state.tier }))
        },
        onSelect: async (option, session) => {
          await createSpeedSetter(connection, session.sessionId, models)(option.id as 'standard' | 'fast')
        },
      },
    }), 'dsh-plugin-subscriptions: /fast contribution')
  })
}
