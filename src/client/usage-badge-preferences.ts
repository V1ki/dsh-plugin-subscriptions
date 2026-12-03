import { useSyncExternalStore } from 'react'

/** Display-only preference: no credentials or account history are stored. */
export type UsageBadgeMode = 'recent' | 'hidden'
const MODE_KEY = 'dsh.subscriptions.usageBadgeMode'
const MODE_EVENT = 'dsh:subscriptions:usage-badge-mode'

/** Read the browser preference; blocked storage retains the default display. */
export function readUsageBadgeMode(): UsageBadgeMode {
  if (typeof window === 'undefined') return 'recent'
  try {
    return window.localStorage.getItem(MODE_KEY) === 'hidden' ? 'hidden' : 'recent'
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'SecurityError') throw error
    return 'recent'
  }
}

/** Save first, then notify; the settings control reports a rejected write. */
export function setUsageBadgeMode(mode: UsageBadgeMode): void {
  if (mode !== 'recent' && mode !== 'hidden') throw new TypeError('Invalid subscription usage display mode')
  window.localStorage.setItem(MODE_KEY, mode)
  window.dispatchEvent(new Event(MODE_EVENT))
}

/** Same-tab writes need a custom event; other tabs use the storage event. */
export function subscribeUsageBadgeMode(notify: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === MODE_KEY || event.key === null) notify()
  }
  window.addEventListener(MODE_EVENT, notify)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(MODE_EVENT, notify)
    window.removeEventListener('storage', onStorage)
  }
}

/** Shared React snapshot used by the settings control and every mounted badge. */
export function useUsageBadgeMode(): UsageBadgeMode {
  return useSyncExternalStore(subscribeUsageBadgeMode, readUsageBadgeMode, () => 'recent')
}

/** Independent of badge visibility; defaults preserve existing used semantics. */
export type QuotaDisplayMode = 'used' | 'remaining'
const QUOTA_KEY = 'dsh.subscriptions.quotaDisplayMode'
const QUOTA_EVENT = 'dsh:subscriptions:quota-display-mode'

/** Read the browser preference; blocked storage retains the default display. */
export function readQuotaDisplayMode(): QuotaDisplayMode {
  if (typeof window === 'undefined') return 'used'
  try {
    return window.localStorage.getItem(QUOTA_KEY) === 'remaining' ? 'remaining' : 'used'
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'SecurityError') throw error
    return 'used'
  }
}

/** Save first, then notify; the settings control reports a rejected write. */
export function setQuotaDisplayMode(mode: QuotaDisplayMode): void {
  if (mode !== 'used' && mode !== 'remaining') throw new TypeError('Invalid subscription usage display mode')
  window.localStorage.setItem(QUOTA_KEY, mode)
  window.dispatchEvent(new Event(QUOTA_EVENT))
}

/** Same-tab writes need a custom event; other tabs use the storage event. */
export function subscribeQuotaDisplayMode(notify: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === QUOTA_KEY || event.key === null) notify()
  }
  window.addEventListener(QUOTA_EVENT, notify)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(QUOTA_EVENT, notify)
    window.removeEventListener('storage', onStorage)
  }
}

/** Shared React snapshot used by the settings control and every mounted badge. */
export function useQuotaDisplayMode(): QuotaDisplayMode {
  return useSyncExternalStore(subscribeQuotaDisplayMode, readQuotaDisplayMode, () => 'used')
}

/**
 * Sidebar launcher visibility. Hiding removes only the sidebar row: the page
 * stays registered and Settings → Subscriptions can still open it.
 */
export type SidebarEntryMode = 'shown' | 'hidden'
const SIDEBAR_KEY = 'dsh.subscriptions.sidebarEntry'
const SIDEBAR_EVENT = 'dsh:subscriptions:sidebar-entry'

/** Read the browser preference; blocked storage keeps the default launcher. */
export function readSidebarEntry(): SidebarEntryMode {
  if (typeof window === 'undefined') return 'shown'
  try {
    return window.localStorage.getItem(SIDEBAR_KEY) === 'hidden' ? 'hidden' : 'shown'
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'SecurityError') throw error
    return 'shown'
  }
}

/** Save first, then notify; the settings control reports a rejected write. */
export function setSidebarEntry(mode: SidebarEntryMode): void {
  if (mode !== 'shown' && mode !== 'hidden') throw new TypeError('Invalid subscription sidebar entry mode')
  window.localStorage.setItem(SIDEBAR_KEY, mode)
  window.dispatchEvent(new Event(SIDEBAR_EVENT))
}

/** Same-tab writes need a custom event; other tabs use the storage event. */
export function subscribeSidebarEntry(notify: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === SIDEBAR_KEY || event.key === null) notify()
  }
  window.addEventListener(SIDEBAR_EVENT, notify)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(SIDEBAR_EVENT, notify)
    window.removeEventListener('storage', onStorage)
  }
}

/** Shared React snapshot used by the settings control. */
export function useSidebarEntry(): SidebarEntryMode {
  return useSyncExternalStore(subscribeSidebarEntry, readSidebarEntry, () => 'shown')
}
