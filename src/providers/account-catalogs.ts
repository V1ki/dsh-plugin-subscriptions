/** The model catalogs of one provider's accounts, one {@link ModelCatalogCache} each. */

import { ModelCatalogCache } from './common.js'
import type { CatalogPersistence, CatalogSnapshot } from './common.js'

/** What an adapter passes on from its own options. */
export interface AccountCatalogsOptions {
  tokens: { defaultAccount(): Promise<string | undefined> }
  /** Durable store of the default account's catalog. */
  catalogStore?: CatalogPersistence
  /** Durable store of one NON-default account's catalog. */
  accountCatalogStore?: (account: string) => CatalogPersistence
  onCatalogChanged?: () => void
}

/**
 * Hands out each account's catalog, which stays that account's whatever the
 * default is. Only the durable half depends on the default: the provider's own
 * store entry holds the default account's catalog, every other one is stored
 * under its key. The provider entry names its account, so it is never taken for
 * a later default's, not even after a restart. It moves to its account's key
 * when the new default first has a catalog to save.
 */
export class AccountCatalogs {
  private readonly catalogs = new Map<string, ModelCatalogCache>()
  /** Accounts cleared before their catalog was in use: what their store may still hold is void. */
  private readonly cleared = new Set<string>()
  /** The default account as of the last {@link for}. */
  private defaultAccount: string | undefined
  /** What the provider entry holds; meaningful once {@link entryKnown}. */
  private entry: CatalogSnapshot | undefined
  private entryKnown = false
  private entryRead: Promise<void> | undefined
  /** Former defaults' catalogs that are being written to their own keys, by account. */
  private readonly moving = new Map<string, CatalogSnapshot>()

  constructor(private readonly options: AccountCatalogsOptions) {}

  /** One account's catalog; the default account's when omitted. */
  async for(account?: string): Promise<ModelCatalogCache> {
    this.defaultAccount = await this.options.tokens.defaultAccount()
    const key = account ?? this.defaultAccount
    // Nobody is logged in: there is no catalog to keep.
    if (key === undefined) return new ModelCatalogCache()
    let catalog = this.catalogs.get(key)
    if (catalog === undefined) {
      catalog = new ModelCatalogCache(this.storeOf(key), undefined, this.options.onCatalogChanged)
      if (this.cleared.delete(key)) catalog.invalidate()
      this.catalogs.set(key, catalog)
    }
    return catalog
  }

  /** Drop one account's catalog, in memory and in the store (login/logout). */
  clear(account: string): void {
    const catalog = this.catalogs.get(account)
    if (catalog !== undefined) return catalog.invalidate()
    this.cleared.add(account)
    void this.storeOf(account).clear().catch(() => undefined)
  }

  /**
   * One account's durable store. Writes are issued synchronously, so the
   * underlying stores, which run them in order, end in the state left here.
   */
  private storeOf(account: string): CatalogPersistence {
    const own = this.options.accountCatalogStore?.(account)
    /** Whether the account's own key may hold a copy that the provider entry replaces. */
    let keptUnderKey = false
    return {
      load: async () => {
        await this.readEntry()
        if (this.entry?.account === account) return this.entry
        const kept = this.moving.get(account) ?? await own?.load()
        keptUnderKey ||= kept !== undefined
        return kept
      },
      save: async snapshot => {
        const held = this.entry
        const writes: (Promise<void> | undefined)[] = []
        if (account === this.defaultAccount) {
          if (held?.account !== undefined && held.account !== account) {
            writes.push(this.move(held.account, held))
          }
          writes.push(this.setEntry({ ...snapshot, account }))
          if (keptUnderKey) writes.push(own?.clear())
          keptUnderKey = false
        } else {
          writes.push(own?.save(snapshot))
          keptUnderKey = true
          if (held?.account === account) writes.push(this.setEntry(undefined))
        }
        await Promise.all(writes)
      },
      clear: async () => {
        const clearedAt = Date.now()
        this.moving.delete(account)
        const cleared = own?.clear()
        if (!this.entryKnown) await this.readEntry()
        // An entry without a name may be this account's, and must not outlive
        // the login; one saved since then belongs to the new login.
        const { entry } = this
        if (entry !== undefined && entry.at <= clearedAt && (entry.account === undefined || entry.account === account)) {
          await this.setEntry(undefined)
        }
        await cleared
      },
    }
  }

  /** Write a catalog to its account's own key. It has left the provider entry already, so it is read from here until then. */
  private async move(account: string, snapshot: CatalogSnapshot): Promise<void> {
    this.moving.set(account, snapshot)
    try {
      await this.options.accountCatalogStore?.(account).save(snapshot)
    } finally {
      if (this.moving.get(account) === snapshot) this.moving.delete(account)
    }
  }

  private async setEntry(snapshot: CatalogSnapshot | undefined): Promise<void> {
    this.entry = snapshot
    this.entryKnown = true
    await (snapshot === undefined ? this.options.catalogStore?.clear() : this.options.catalogStore?.save(snapshot))
  }

  /** Learn once what the provider entry holds, unless a write has settled that already. */
  private readEntry(): Promise<void> {
    // Entries saved before they named their account were the default's.
    const account = this.defaultAccount
    this.entryRead ??= (this.options.catalogStore?.load() ?? Promise.resolve(undefined)).then(entry => {
      if (this.entryKnown) return
      this.entry = entry
      this.entryKnown = true
      if (entry !== undefined && entry.account === undefined && account !== undefined) {
        void this.setEntry({ ...entry, account }).catch(() => undefined)
      }
    }, () => undefined)
    return this.entryRead
  }
}
