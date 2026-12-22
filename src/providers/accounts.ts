/**
 * Multi-account token plumbing: one {@link AccountTokenManager} per provider
 * owns a lazily-built {@link TokenManager} per account, so refresh coalescing
 * (`inflight`) and permanent-failure removal stay scoped to ONE account —
 * a revoked account deletes itself without touching its siblings.
 *
 * {@link AccountAwareAdapter} is the internal interface the pool uses to
 * stream through a specific account. A catalog model listed by several
 * accounts failovers; one listed by a single account is pinned to it.
 */

import { errorChain, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { catalogError, CatalogUnavailableError, isUnauthorized, LoginRefusedError, TokenManager, withTimeout } from './common.js'
import type { AccountCatalogs } from './account-catalogs.js'
import type { TokenManagerOptions } from './common.js'
import {
  deleteAccountSession,
  getAccountSession,
  listAccounts,
  saveAccountSession,
  resolveAccountKey,
} from '../auth/store.js'
import type { AccountEntry, ProviderId } from '../auth/store.js'

export { DISCOVERY_TIMEOUT_MS } from './common.js'

/** Minimal session shape the token managers need (mirrors common.ts). */
interface TimedSession {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

/** An adapter that can stream through a named account (the pool's seam). */
export interface AccountAwareAdapter extends LlmAdapter {
  /** Stream using the given account's credentials instead of the default. */
  streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk>
  /**
   * The provider's own catalog: one account when `account` is set, otherwise
   * the union of every logged-in account (default first; later duplicates
   * dropped). The picker uses the union; pool assembly lists each account.
   * `preferCached` serves saved metadata without starting an interactive refresh.
   */
  listOwnModels(provider: string, account?: string, signal?: AbortSignal, preferCached?: boolean): Promise<readonly LlmModelInfo[]>
  /**
   * The last catalog one account successfully listed, with no network.
   * Routing falls back to it when a live `listOwnModels` times out.
   */
  lastKnownOwnModels?(provider: string, account: string): Promise<readonly LlmModelInfo[] | undefined>
  /** The built-in or configured list, for accounts whose own one is not known. */
  staticModels?(provider: string): readonly LlmModelInfo[]
  /**
   * Capability resolution of the provider's OWN models, bypassing the pool
   * delegation. The pool resolves its members through this — an account pool
   * reuses the catalog wire id (e.g. `gpt-5.4`), so resolveModel would
   * otherwise bounce straight back into the pool forever. The optional account
   * lets adapters with account-specific limits resolve that member conservatively.
   */
  resolveOwnModel(provider: string, model: string, account?: string): Promise<LlmResolvedModelInfo>
  /** Drop one account's cached catalog (login/logout). */
  clearAccountCatalog(account: string): void
  /**
   * Set by an adapter whose route the host does not retry: runs a request of the
   * route, and once more if a login could not be renewed before any output.
   */
  outlastRefreshFailure?(run: () => AsyncIterable<StreamChunk>, signal?: AbortSignal): AsyncIterable<StreamChunk>
  /** The accounts' catalog caches; absent when the provider's catalog is fixed. */
  readonly catalogs?: AccountCatalogs
}

/** The models one account can be routed to, and what keeps the list from being complete. */
export interface RoutableModels {
  models: readonly LlmModelInfo[]
  /**
   * What a request for a model that is not in `models` reports: a
   * {@link CatalogUnavailableError} while the list is unknown and the model
   * merely unverified, or what makes it unavailable, such as a refused login.
   * Absent when the list is complete.
   */
  failure?: LlmError
}

/** Why an account's model list is not known, or why its login serves no model at all. */
export async function catalogFailure(
  adapter: AccountAwareAdapter,
  provider: ProviderId,
  account: string,
  label = account,
): Promise<LlmError | undefined> {
  const catalog = await adapter.catalogs?.for(account)
  const latest = catalog?.latestFailure()
  const cause = latest instanceof LoginRefusedError ? latest : catalog?.failure()
  return cause === undefined ? undefined : catalogError(provider, label, cause)
}

/**
 * List one account's models for routing, preferring the saved list over a lookup.
 * @param label - the account as Settings shows it, for error messages.
 */
export async function routableModels(
  adapter: AccountAwareAdapter,
  provider: ProviderId,
  account: string,
  timeoutMs: number,
  label = account,
): Promise<RoutableModels> {
  let cause: unknown
  try {
    const models = await withTimeout(signal => adapter.listOwnModels(provider, account, signal, true), timeoutMs)
    if (models !== undefined) {
      const failure = await catalogFailure(adapter, provider, account, label)
      return { models, ...failure === undefined ? {} : { failure } }
    }
    cause = new Error(`no answer within ${timeoutMs / 1000}s`)
  } catch (error: unknown) {
    cause = error
  }
  // The catalog this account listed last time beats "no models", which would fail the turn.
  const known = await adapter.lastKnownOwnModels?.(provider, account)
  if (known !== undefined) return { models: known }
  const failure = catalogError(provider, label, cause)
  if (!(failure instanceof CatalogUnavailableError)) return { models: [], ...failure === undefined ? {} : { failure } }
  return { models: adapter.staticModels?.(provider) ?? [], failure }
}

/** Why a manual refresh did not get an account's list. */
export interface CatalogRefreshFailure {
  refreshError: string
  /** The provider refused the login, which also cleared the list known so far. */
  listCleared?: true
}

/**
 * A manual refresh: ask for every account's list again, keeping each saved one until its replacement has loaded.
 * @returns why a list could not be refreshed, by account, and whether that cleared the saved one.
 */
export async function refreshAccountCatalogs(
  adapter: AccountAwareAdapter,
  provider: ProviderId,
  accounts: readonly string[],
): Promise<Map<string, CatalogRefreshFailure>> {
  for (const account of accounts) (await adapter.catalogs?.for(account))?.expire()
  await adapter.listOwnModels(provider)
  const failures = new Map<string, CatalogRefreshFailure>()
  for (const account of accounts) {
    const failure = (await adapter.catalogs?.for(account))?.latestFailure()
    if (failure !== undefined) failures.set(account, { refreshError: errorChain(failure), ...isUnauthorized(failure) ? { listCleared: true } : {} })
  }
  return failures
}

/** Options for {@link unionAccountCatalogs}. */
export interface UnionAccountCatalogsOptions {
  /** Per-account bound, so that a hang does not block the picker. */
  timeoutMs?: number
  /** What to list for an account that gave no answer; nothing when omitted. */
  fallback?: readonly LlmModelInfo[]
  /** Caller cancellation; aborting drops the whole union. */
  signal?: AbortSignal
}

/** Catalog sort hint when the provider advertised one (Codex `priority`). */
function catalogPriority(model: LlmModelInfo): number {
  const ranked = model as LlmModelInfo & { priority?: number }
  return typeof ranked.priority === 'number' ? ranked.priority : Number.MAX_SAFE_INTEGER
}

/**
 * Merge per-account catalogs, keeping the first occurrence of each model id.
 * Rows that carry a numeric `priority` (Codex discovery) are then ordered by
 * it so a model only the second account lists — e.g. `gpt-5.6-sol` — still
 * sits with its generation instead of being appended after the default
 * account's older ids.
 */
export async function unionAccountCatalogs(
  accounts: readonly string[],
  listOne: (account: string, signal?: AbortSignal) => Promise<readonly LlmModelInfo[]>,
  options?: UnionAccountCatalogsOptions,
): Promise<LlmModelInfo[]> {
  const timeoutMs = options?.timeoutMs
  const caller = options?.signal
  const catalogs = await Promise.all(accounts.map(async account => {
    try {
      if (timeoutMs === undefined) return await listOne(account, caller)
      const models = await withTimeout(
        timeoutSignal => listOne(
          account,
          caller === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, caller]),
        ),
        timeoutMs,
      )
      return models ?? options?.fallback ?? []
    } catch (error: unknown) {
      // One expired or failing account must not hide models the others list.
      if (caller?.aborted === true) throw error
      return options?.fallback ?? []
    }
  }))
  const seen = new Set<string>()
  const models: LlmModelInfo[] = []
  for (const catalog of catalogs) {
    for (const model of catalog) {
      if (seen.has(model.id)) continue
      seen.add(model.id)
      models.push(model)
    }
  }
  models.sort((left, right) => catalogPriority(left) - catalogPriority(right))
  return models
}

/** Store I/O behind {@link AccountTokenManager} (injectable for tests). */
export interface AccountStoreIo<S> {
  list(): Promise<AccountEntry<S>[]>
  get(account?: string): Promise<S | undefined>
  save(account: string, session: S, attempted?: S, mayRestore?: () => boolean): Promise<void>
  remove(account: string, attempted?: S): Promise<void>
  /** Resolve a legacy alias to the canonical account key. */
  resolve?(account: string): Promise<string>
}

export interface AccountTokenManagerOptions<S extends TimedSession> {
  provider: ProviderId
  /** Human-readable provider name for error messages. */
  displayName: string
  /** Provider hooks shared by every account (load/save/remove are bound per account). */
  makeOptions: (account: string) => Omit<TokenManagerOptions<S>, 'load' | 'save' | 'remove' | 'onRemoved' | 'onRenewed' | 'displayName'>
  /** Called after a permanent refresh failure deleted one account's session. */
  onAccountRemoved?: (account: string) => void
  /** Called when one account's login was renewed. */
  onAccountRenewed?: (account: string) => void
  /** Store backend; defaults to the durable auth store. */
  io?: AccountStoreIo<S>
}

export class AccountTokenManager<S extends TimedSession> {
  private readonly managers = new Map<string, TokenManager<S>>()
  private readonly io: AccountStoreIo<S>

  constructor(private readonly options: AccountTokenManagerOptions<S>) {
    const provider = options.provider
    this.io = options.io ?? {
      list: () => listAccounts(provider) as Promise<AccountEntry<S>[]>,
      get: account => getAccountSession(provider, account) as Promise<S | undefined>,
      // A login or logout during the refresh wins over what came of it.
      // Google's refresh tokens are not single-use, so a login missing there was logged out.
      save: (account, session, attempted, mayRestore) => saveAccountSession(
        provider, account, session as never, undefined, attempted, provider === 'google-ai-ultra' ? undefined : mayRestore,
      ),
      remove: (account, attempted) => deleteAccountSession(provider, account, undefined,
        attempted
          ? current => current.accessToken === attempted.accessToken && current.refreshToken === attempted.refreshToken
          : undefined),
      resolve: account => resolveAccountKey(provider, account),
    }
  }

  /** The provider's accounts, default first (straight from the store). */
  list(): Promise<AccountEntry<S>[]> {
    return this.io.list()
  }

  /** The default account's key, or undefined when logged out. */
  async defaultAccount(): Promise<string | undefined> {
    return (await this.list())[0]?.key
  }

  /**
   * Resolve a usable session for one account (default when omitted),
   * refreshing proactively or on demand.
   * @param account - the account key; the default account when undefined.
   * @param forceRefresh - refresh regardless of expiry (used after a 401).
   * @returns the persisted session to send.
   * @throws LlmError MISSING_CREDENTIAL when the account is not logged in.
   */
  async session(account?: string, forceRefresh = false): Promise<S> {
    const requested = account ?? await this.defaultAccount()
    if (requested === undefined) throw this.missingCredential()
    const key = await this.resolveAccount(requested)
    return this.tokensFor(key).session(forceRefresh)
  }

  /** The account logged in or out: drop what an earlier refresh left in memory, such as a session that could not be saved. */
  forget(account: string): void {
    this.managers.get(account)?.forget()
  }

  /** Resolve a legacy alias before it reaches any per-account manager or cache. */
  resolveAccount(account: string): Promise<string> {
    return this.io.resolve?.(account) ?? Promise.resolve(account)
  }

  /** Read an account's stored session without any refresh side effect. */
  async peek(account?: string): Promise<S | undefined> {
    return this.io.get(account === undefined ? undefined : await this.resolveAccount(account))
  }

  /** Whether a session is stored for the account (cheap; never refreshes). */
  async hasSession(account?: string): Promise<boolean> {
    return (await this.peek(account)) !== undefined
  }

  /** The TokenManager bound to one account (created lazily, then cached). */
  tokensFor(account: string): TokenManager<S> {
    let manager = this.managers.get(account)
    if (manager === undefined) {
      const io = this.io
      let boundAccount = account
      manager = new TokenManager<S>({
        displayName: this.options.displayName,
        ...this.options.makeOptions(account),
        load: () => io.get(boundAccount),
        save: async (session, attempted, mayRestore) => {
          await io.save(boundAccount, session, attempted, mayRestore)
          const canonical = await this.resolveAccount(boundAccount)
          if (canonical !== boundAccount) {
            // Move the binding as well as the cache entry: logout can delete
            // aliases, so callbacks must not keep relying on the old key.
            // Retain the manager itself to preserve its in-flight refresh.
            this.managers.set(canonical, manager!)
            if (this.managers.get(boundAccount) === manager) this.managers.delete(boundAccount)
            boundAccount = canonical
          }
        },
        remove: attempted => io.remove(boundAccount, attempted),
        onRemoved: () => { this.options.onAccountRemoved?.(boundAccount) },
        onRenewed: () => { this.options.onAccountRenewed?.(boundAccount) },
      })
      this.managers.set(account, manager)
    }
    return manager
  }

  /** The logged-out error, mirroring TokenManager's own message. */
  private missingCredential(): LlmError {
    return new LlmError(
      `dsh-plugin-subscriptions: not logged in to ${this.options.displayName}; `
      + 'log in via Settings → Subscriptions in the dsh web app',
      'MISSING_CREDENTIAL',
    )
  }
}
