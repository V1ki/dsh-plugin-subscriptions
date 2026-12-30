/**
 * Read-only, secret-free quota snapshots for routing hints.
 *
 * This module only mirrors usage snapshots already observed by the usage
 * fetchers. It performs no I/O, starts no timers and never asks a provider for
 * fresh data. Callers can read a snapshot without reaching into auth state.
 */
import { createHash } from 'node:crypto'
import type { ProviderId } from '../auth/store.js'
import type { ProviderUsage, UsageWindow } from '../providers/common.js'

export const QUOTA_SNAPSHOT_SCHEMA_VERSION = 1 as const
/** Maximum tolerated clock skew between an observation and a reader. */
export const QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS = 60_000
/** Same freshness horizon as the in-process usage cache. */
export const QUOTA_SNAPSHOT_TTL_MS = 5 * 60_000

export type QuotaSnapshotStatus = 'available' | 'unavailable' | 'unknown'

export interface QuotaSnapshotWindow {
  kind: UsageWindow['kind']
  usedPercent: number
  scope?: string
  label?: string
  durationMs?: number
  resetsAt?: number
}

/** One provider account, reduced to non-sensitive, explicitly allowed fields. */
export interface QuotaSnapshotEntry {
  provider: ProviderId
  /** Stable opaque key; the raw account identifier is never exposed. */
  accountKey: string
  status: QuotaSnapshotStatus
  fetchedAt?: number
  staleAt?: number
  validUntil?: number
  stale: boolean
  refreshFailed: boolean
  retryAt?: number
  /**
   * True only when `status` is backed by a fresh, well-formed observation of
   * this account's own usage windows. It is a single-account window summary
   * for routing hints: any window at or above 100% makes the summary
   * `unavailable`, but this is NOT proof that every model reachable through
   * the account is blocked, nor does `available` prove that a particular
   * model route is usable.
   */
  exact: boolean
  windows: QuotaSnapshotWindow[]
}

export interface QuotaSnapshot {
  schemaVersion: typeof QUOTA_SNAPSHOT_SCHEMA_VERSION
  generatedAt: number
  maxFutureSkewMs: number
  entries: QuotaSnapshotEntry[]
}

export interface QuotaSnapshotOptions {
  /** TTL applied to observed snapshots; defaults to {@link QUOTA_SNAPSHOT_TTL_MS}. */
  ttlMs?: number
  /** Default clock used when a reader does not pass `now`. */
  now?: () => number
}

export interface QuotaSnapshotReadOptions {
  now?: number
}

interface EntryRecord {
  provider: ProviderId
  accountKey: string
  windows: QuotaSnapshotWindow[]
  fetchedAt?: number
  staleAt?: number
  validUntil?: number
  refreshFailed: boolean
  retryAt?: number
}

interface GenerationRecord {
  /** Current revocation generation. Globally unique and never reused. */
  generation: number
  /** Outstanding captures per generation; one entry per live ticket. */
  tickets: Map<number, number>
}

const WINDOW_KINDS = new Set<UsageWindow['kind']>(['session', 'weekly', 'monthly', 'other'])

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Bound on sanitized `scope`/`label` text; longer values are dropped. */
const SAFE_TEXT_MAX_LENGTH = 64
/** Whitelist for non-sensitive descriptive text (no controls, `@`, `%`, `?`, `#`, `=`...). */
const SAFE_TEXT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/ -]*$/
const SAFE_TEXT_DENY: readonly RegExp[] = [
  /^sk-/i, // API-key-shaped prefix
  /^(?:bearer|basic)\b/i, // authorization-scheme-shaped text
  /:\/\//, // URL
  /[0-9a-f]{24,}/i, // long hex strings (opaque ids/tokens)
  /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\./, // JWT-shaped text
]

/**
 * Whitelist-sanitize optional descriptive text (`scope`, `label`). Anything
 * that does not look like a short, plain identifier is omitted; the window
 * itself is still kept. Never trims or redacts in place: either the value is
 * plainly safe or it is not exposed at all.
 */
function safeText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.length === 0 || value.length > SAFE_TEXT_MAX_LENGTH) return undefined
  if (value !== value.trim()) return undefined
  if (!SAFE_TEXT_PATTERN.test(value)) return undefined
  if (SAFE_TEXT_DENY.some(pattern => pattern.test(value))) return undefined
  return value
}

/** Opaque, deterministic account key; output never contains the raw account. */
export function quotaAccountKey(provider: ProviderId, account: string): string {
  const material = `${provider}\u0000${typeof account === 'string' ? account : String(account)}`
  return `acct_${createHash('sha256').update(material).digest('hex').slice(0, 24)}`
}

function sanitizeWindows(value: unknown): QuotaSnapshotWindow[] {
  if (typeof value !== 'object' || value === null) return []
  const raw = value as { supported?: unknown; windows?: unknown }
  if (raw.supported !== true || !Array.isArray(raw.windows)) return []
  const windows: QuotaSnapshotWindow[] = []
  for (const item of raw.windows) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    if (typeof row.kind !== 'string' || !WINDOW_KINDS.has(row.kind as UsageWindow['kind'])) continue
    const usedPercent = finiteNumber(row.usedPercent)
    if (usedPercent === undefined || usedPercent < 0) continue
    const window: QuotaSnapshotWindow = { kind: row.kind as UsageWindow['kind'], usedPercent }
    const scope = safeText(row.scope)
    if (scope !== undefined) window.scope = scope
    const label = safeText(row.label)
    if (label !== undefined) window.label = label
    const durationMs = finiteNumber(row.durationMs)
    if (durationMs !== undefined) window.durationMs = durationMs
    const resetsAt = finiteNumber(row.resetsAt)
    if (resetsAt !== undefined) window.resetsAt = resetsAt
    windows.push(window)
  }
  return windows
}

function copyWindow(window: QuotaSnapshotWindow): QuotaSnapshotWindow {
  const copy: QuotaSnapshotWindow = { kind: window.kind, usedPercent: window.usedPercent }
  if (window.scope !== undefined) copy.scope = window.scope
  if (window.label !== undefined) copy.label = window.label
  if (window.durationMs !== undefined) copy.durationMs = window.durationMs
  if (window.resetsAt !== undefined) copy.resetsAt = window.resetsAt
  return copy
}

/**
 * Derive a single-account window summary. `unavailable` means at least one
 * reported window is at >= 100%; it does not identify which models are
 * affected and is not a model-route proof. `available` likewise only means
 * every reported window is below 100%.
 */
function statusOf(windows: QuotaSnapshotWindow[]): QuotaSnapshotStatus {
  if (windows.length === 0) return 'unknown'
  return windows.some(window => window.usedPercent >= 100) ? 'unavailable' : 'available'
}

/**
 * In-memory mirror of completed usage fetches. A failed refresh marks the
 * existing entry `refreshFailed` without moving its `fetchedAt`; it never
 * clears `stale` and never touches the last observed windows.
 */
export class QuotaSnapshotTracker {
  private readonly entries = new Map<string, EntryRecord>()
  /**
   * Outstanding generation captures per account. A record exists only while
   * at least one fetch still holds its captured generation; the last ticket
   * to settle removes it. Memory is therefore bounded by in-flight usage
   * fetches rather than by every account ever removed.
   */
  private readonly generations = new Map<string, GenerationRecord>()
  /** Global generation source; numbers are never reused after compaction. */
  private nextGeneration = 0
  private readonly ttlMs: number
  private readonly defaultNow: () => number

  constructor(options: QuotaSnapshotOptions = {}) {
    const ttlMs = finiteNumber(options.ttlMs)
    this.ttlMs = ttlMs !== undefined && ttlMs > 0 ? ttlMs : QUOTA_SNAPSHOT_TTL_MS
    this.defaultNow = options.now ?? Date.now
  }

  private keyPair(provider: ProviderId, account: string): { key: string; accountKey: string } {
    const accountKey = quotaAccountKey(provider, account)
    return { key: `${provider}\u0000${accountKey}`, accountKey }
  }

  /** Register one generation capture; concurrent captures share the current generation. */
  private captureGeneration(key: string): number {
    let record = this.generations.get(key)
    if (record === undefined) {
      record = { generation: ++this.nextGeneration, tickets: new Map() }
      this.generations.set(key, record)
    }
    const generation = record.generation
    record.tickets.set(generation, (record.tickets.get(generation) ?? 0) + 1)
    return generation
  }

  /** Release one capture and drop the record once no ticket can still settle. */
  private releaseGeneration(key: string, generation: number): void {
    const record = this.generations.get(key)
    if (record === undefined) return
    const count = record.tickets.get(generation)
    if (count === undefined) return
    if (count <= 1) record.tickets.delete(generation)
    else record.tickets.set(generation, count - 1)
    if (record.tickets.size === 0) this.generations.delete(key)
  }

  /**
   * Capture the current revocation generation of one account. Each call
   * registers one outstanding ticket that must be released by `observe`,
   * `recordFailure` or `remove` with the same generation: a settlement from
   * before a `remove` call is then ignored.
   */
  generationOf(provider: ProviderId, account: string): number {
    return this.captureGeneration(this.keyPair(provider, account).key)
  }

  /** @internal Test-only visibility into the bounded generation ticket map. */
  get trackedGenerationCount(): number {
    return this.generations.size
  }

  /**
   * Forget one account (logout, account removal). In-flight usage requests
   * started before this call carry the old generation, so their late success
   * or failure can no longer revive the record. The generation is bumped
   * rather than blacklisting the account: a fetch started after this call
   * captures the new generation and records normally after a fresh login.
   * When `generation` is supplied the removal only happens if that capture is
   * still current; a stale call releases its ticket and leaves the snapshot.
   */
  remove(provider: ProviderId, account: string, generation?: number): void {
    const { key } = this.keyPair(provider, account)
    if (generation !== undefined) {
      const current = this.generations.get(key)?.generation
      this.releaseGeneration(key, generation)
      if (current === undefined || current !== generation) return
    }
    this.entries.delete(key)
    const remaining = this.generations.get(key)
    if (remaining !== undefined) remaining.generation = ++this.nextGeneration
  }

  /** Record one successful usage fetch. `completedAt` is the observation time. */
  observe(provider: ProviderId, account: string, snapshot: ProviderUsage, completedAt: number, generation?: number): void {
    const { key, accountKey } = this.keyPair(provider, account)
    if (generation !== undefined) {
      const record = this.generations.get(key)
      const accepted = record !== undefined && record.generation === generation
      this.releaseGeneration(key, generation)
      if (!accepted) return
    }
    const raw = (typeof snapshot === 'object' && snapshot !== null ? snapshot : {}) as ProviderUsage & Record<string, unknown>
    const supplied = raw.fetchedAt !== undefined ? finiteNumber(raw.fetchedAt) : undefined
    const fetchedAt = raw.fetchedAt !== undefined ? supplied : finiteNumber(completedAt)
    const record: EntryRecord = {
      provider,
      accountKey,
      windows: sanitizeWindows(snapshot),
      refreshFailed: false,
    }
    if (fetchedAt !== undefined) {
      record.fetchedAt = fetchedAt
      record.staleAt = fetchedAt + this.ttlMs
      record.validUntil = fetchedAt + this.ttlMs
    }
    this.entries.set(key, record)
  }

  /** Record one failed refresh without disturbing the last successful snapshot. */
  recordFailure(provider: ProviderId, account: string, failedAt: number, retryAt?: number, generation?: number): void {
    const { key, accountKey } = this.keyPair(provider, account)
    if (generation !== undefined) {
      const record = this.generations.get(key)
      const accepted = record !== undefined && record.generation === generation
      this.releaseGeneration(key, generation)
      if (!accepted) return
    }
    let record = this.entries.get(key)
    if (record === undefined) {
      record = { provider, accountKey, windows: [], refreshFailed: false }
      this.entries.set(key, record)
    }
    record.refreshFailed = true
    const failed = finiteNumber(failedAt)
    const retry = finiteNumber(retryAt)
    if (retry !== undefined) record.retryAt = retry
    else if (failed !== undefined) record.retryAt = failed + this.ttlMs
  }

  /** Return a detached snapshot of every known provider account. */
  getSnapshot(options: QuotaSnapshotReadOptions = {}): QuotaSnapshot {
    return this.buildSnapshot(undefined, options)
  }

  /** Return a detached snapshot restricted to one provider. */
  getProviderSnapshot(provider: ProviderId, options: QuotaSnapshotReadOptions = {}): QuotaSnapshot {
    return this.buildSnapshot(provider, options)
  }

  private buildSnapshot(provider: ProviderId | undefined, options: QuotaSnapshotReadOptions): QuotaSnapshot {
    const requested = finiteNumber(options.now)
    const rawNow = requested ?? this.defaultNow()
    const now = finiteNumber(rawNow) ?? Date.now()
    const entries: QuotaSnapshotEntry[] = []
    for (const record of this.entries.values()) {
      if (provider !== undefined && record.provider !== provider) continue
      entries.push(this.view(record, now))
    }
    entries.sort((left, right) => left.provider.localeCompare(right.provider) || left.accountKey.localeCompare(right.accountKey))
    return {
      schemaVersion: QUOTA_SNAPSHOT_SCHEMA_VERSION,
      generatedAt: now,
      maxFutureSkewMs: QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS,
      entries,
    }
  }

  private view(record: EntryRecord, now: number): QuotaSnapshotEntry {
    const future = record.fetchedAt !== undefined && record.fetchedAt > now + QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS
    const expired = record.validUntil !== undefined && record.validUntil <= now
    const stale = record.fetchedAt === undefined || future || expired || record.refreshFailed
    const status = stale ? 'unknown' : statusOf(record.windows)
    const entry: QuotaSnapshotEntry = {
      provider: record.provider,
      accountKey: record.accountKey,
      status,
      stale,
      refreshFailed: record.refreshFailed,
      exact: status !== 'unknown',
      windows: record.windows.map(copyWindow),
    }
    if (record.fetchedAt !== undefined) entry.fetchedAt = record.fetchedAt
    if (record.staleAt !== undefined) entry.staleAt = record.staleAt
    if (record.validUntil !== undefined) entry.validUntil = record.validUntil
    if (record.retryAt !== undefined) entry.retryAt = record.retryAt
    return entry
  }
}
