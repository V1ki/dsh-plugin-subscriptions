/**
 * The pool adapter: same-subscription account routing, plus optional
 * configured tier extras. The picker is the union of every account's
 * catalog. A model listed by several accounts failovers; a model listed by
 * one account is pinned to it. Tiers are extra picker rows. Member
 * selection is sticky per session (so prompt caches survive) and optionally
 * quota-aware; failures fail over to the next member as long as no stream
 * content chunk has been emitted (leading usage remains buffered).
 */

import {
  EMPTY_RESPONSE_CODE,
  LlmAdapter,
  LlmError,
  QUOTA_EXCEEDED_CODE,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ProviderId } from '../auth/store.js'
import type { AccountAwareAdapter } from './accounts.js'
import type { ConcretePoolMember, PoolDefinition, PoolMemberRef } from './pool-family.js'
import { poolKey } from './pool-family.js'
import {
  accountKey,
  classifyPoolFailure,
  isModelScopedQuotaProvider,
  isQuotaCooldownReason,
  isUnusableMemberCode,
  memberKey,
  PoolHealthRegistry,
  recoveryHintUntil,
  TRANSIENT_COOLDOWN_MS,
  type CoolingRecord,
} from './pool-health.js'
import { RECHECK_SPACING_MS } from './pool-usage.js'
import type { MemberQuota, PoolUsageTracker } from './pool-usage.js'
import { CatalogRefusedError, decisiveFailure, DISCOVERY_TTL_MS, isPassingFailure, isRefreshFailure, llmErrorFromFailure, LoginRefusedError, TokenRefreshError, withAbortSignal } from './common.js'
import { allowanceDecision, GOOGLE_ALLOWANCE_LIMIT_CODE } from './google-ai-ultra-errors.js'
import { DEFAULT_RATE_LIMIT_MAX_WAIT_MS, earliestReset, waitFromReset } from './rate-limit.js'
import { streamAccountWithReplay, type RequestEndObserver } from './replay.js'

/** Member-selection strategy: plain priority failover or quota-aware scheduling. */
export type PoolStrategy = 'priority' | 'quota_aware' | 'quota_normalized'

export interface PoolAdapterOptions {
  /** The live subscription adapters, by provider route. */
  adapters: Partial<Record<ProviderId, AccountAwareAdapter>>
  health: PoolHealthRegistry
  usage: PoolUsageTracker
  strategy: PoolStrategy
  /** A challenger must out-urgency the sticky member by this factor to take over. */
  switchMargin: number
  /** The default account of one provider (for config members omitting `account`). */
  defaultAccount: (provider: ProviderId) => Promise<string | undefined>
  /** The account as Settings shows it, for messages; its key when unknown. */
  accountLabel?: (provider: ProviderId, account: string) => string | undefined
  /** Resolve legacy account aliases before pool deduplication and cache identity. */
  resolveAccount?: (provider: ProviderId, account: string) => Promise<string>
  /** Account pools (auto-aggregated plus config overrides), resolved lazily. */
  families: () => Promise<Map<string, PoolDefinition>>
  /** User-configured extra picker entries (heterogeneous fallbacks), by pool id. */
  tiers: Record<string, PoolMemberRef[]>
  onWarn: (message: string) => void
  /** Usage tracking: told about every member attempt that reported usage, failed ones included. */
  onRequestEnd?: RequestEndObserver
}

/** Bound on sticky-session memory; oldest entries evict past it. */
const STICKY_SESSION_LIMIT = 1000

/** Sessions stopped by the same limit retry spread over this long after its end, not all at once. */
const RESET_SPREAD_MS = 10_000
/** For a short wait, the spread is this share of it instead. */
const RESET_SPREAD_RATIO = 0.1

/**
 * Within how many retries a request that waits for a known recovery gets there
 * while it also looks for an account that failed for now, after a first retry as
 * soon as that account may be tried. This leaves some of the ten retries that
 * the host makes (`DEFAULT_RETRY`) for a reset that shows up late.
 */
const PACED_RETRIES = 7
/**
 * The same while the only other account is one whose model list was refused.
 * That seldom changes soon, so most retries are kept for a late reset.
 */
const REFUSED_RETRIES = 3
/** Bound on the requests remembered for that; oldest entries evict past it. */
const PACED_REQUEST_LIMIT = 1000

/** Head start of the first session that retries an account after a shared usage check. */
const RETRY_LEAD_MS = 3_000

/** How long a pools snapshot is trusted (auth changes invalidate immediately). */
const POOLS_CACHE_TTL_MS = 5_000

export class PoolAdapter extends LlmAdapter {
  /** sessionId|poolId → member key of the last member that served a chunk. */
  private readonly sticky = new Map<string, string>()
  /** Per member key, when a session last began to retry it after a usage check (see {@link letOneRetry}). */
  private readonly retriedAt = new Map<string, number>()
  /** When a request first found every account failing, one of them only for now (see {@link pacedAt}). */
  private readonly failingSince = new Map<string, number>()
  /** Messages already warned about — configuration diagnostics repeat every request otherwise. */
  private readonly warned = new Set<string>()
  /**
   * Short-lived pools snapshot. `owns()` runs on every resolveModel — the
   * model picker issues one per entry — and pool assembly touches every
   * provider's catalog and account store, so recompute at most this often.
   * Auth changes bump {@link generation} so a stale snapshot cannot land.
   */
  private poolsCache: { at: number; pools: Map<string, PoolDefinition> } | undefined
  private poolsInflight: Promise<Map<string, PoolDefinition>> | undefined
  private generation = 0

  constructor(private readonly options: PoolAdapterOptions) {
    super()
  }

  /** Drop the pools snapshot so the next read reflects the current accounts. */
  invalidate(): void {
    this.generation += 1
    this.poolsCache = undefined
    this.poolsInflight = undefined
  }

  private accountLabel(provider: ProviderId, account: string): string {
    return this.options.accountLabel?.(provider, account) ?? account
  }

  /** Display form of one member (account shown when pinned). */
  private memberLabel({ provider, account, model }: PoolMemberRef): string {
    return account === undefined ? `${provider}/${model}` : memberKey(provider, this.accountLabel(provider, account), model)
  }

  /** Display form of what blocks one of the members, or its whole account. */
  private recordLabel({ key, reason }: CoolingRecord, members: readonly ConcretePoolMember[]): string {
    const member = members.find(({ provider, account, model }) => key === memberKey(provider, account, model))
    const owner = members.find(({ provider, account }) => key === accountKey(provider, account))
    const name = member !== undefined ? this.memberLabel(member)
      : owner !== undefined ? accountKey(owner.provider, this.accountLabel(owner.provider, owner.account)) : key
    return `${name} (${reason})`
  }

  /** Warn once per distinct message (pools() runs on every request). */
  private warnOnce(message: string): void {
    if (this.warned.has(message)) return
    this.warned.add(message)
    this.options.onWarn(message)
  }

  /** Drop members whose adapter is not registered (copy — caller state is shared). */
  private usable(pools: Map<string, PoolDefinition>): Map<string, PoolDefinition> {
    const result = new Map<string, PoolDefinition>(pools)
    for (const [id, definition] of [...result]) {
      const kept = definition.members.filter(member => this.options.adapters[member.provider] !== undefined)
      if (kept.length === 0) result.delete(id)
      else if (kept.length < definition.members.length) result.set(id, { ...definition, members: kept })
    }
    return result
  }

  /** Account pools (auto-aggregated plus config overrides) with usable members. */
  private async familyPools(): Promise<Map<string, PoolDefinition>> {
    return this.usable(new Map<string, PoolDefinition>(await this.options.families()))
  }

  /** All pools (account pools merged with extra tiers) with usable members. */
  private async pools(): Promise<Map<string, PoolDefinition>> {
    const cached = this.poolsCache
    if (cached !== undefined && Date.now() - cached.at < POOLS_CACHE_TTL_MS) return cached.pools
    const gen = this.generation
    this.poolsInflight ??= this.assemblePools()
      .then((pools) => {
        if (this.generation === gen) this.poolsCache = { at: Date.now(), pools }
        return pools
      })
      .finally(() => {
        this.poolsInflight = undefined
      })
    return this.poolsInflight
  }

  /** Recompute the pools snapshot (account pools merged with extra tiers). */
  private async assemblePools(): Promise<Map<string, PoolDefinition>> {
    const pools = await this.familyPools()
    for (const [id, members] of Object.entries(this.options.tiers)) {
      if (members.length === 0) continue
      const owner = members[0].provider
      const key = poolKey(owner, id)
      if (pools.has(key)) this.warnOnce(`tier pool "${id}" overrides the account pool of the same id under ${owner}`)
      pools.set(key, { members, extra: true })
    }
    return this.usable(pools)
  }

  /**
   * Extra picker rows one provider lists (configured tiers). Account pools
   * reuse the catalog entry of the same wire id, so they are not listed
   * again — the picker stays one row per model in ChatGPT / Claude / ….
   */
  async modelsForProvider(provider: ProviderId): Promise<LlmModelInfo[]> {
    const pools = await this.pools()
    const models: LlmModelInfo[] = []
    for (const [key, definition] of pools) {
      if (definition.extra !== true) continue
      if (!key.startsWith(`${provider}/`)) continue
      const id = key.slice(provider.length + 1)
      models.push({
        provider,
        id,
        name: definition.name ?? id,
        ...definition.description === undefined ? {} : { description: definition.description },
      })
    }
    return models
  }

  /**
   * Whether `model` on `provider`'s route is served here (several accounts
   * fail over, one account is pinned, or a configured tier).
   */
  async owns(provider: ProviderId, model: string): Promise<boolean> {
    return (await this.pools()).has(poolKey(provider, model))
  }

  /**
   * Resolve every member's account (config members may omit it to mean "the
   * default account") and drop members with no resolvable login. Duplicates
   * collapse — an explicitly pinned account and the default may coincide.
   */
  private async concrete(members: readonly PoolMemberRef[]): Promise<ConcretePoolMember[]> {
    const seen = new Set<string>()
    const resolved: ConcretePoolMember[] = []
    for (const member of members) {
      const requested = member.account ?? await this.options.defaultAccount(member.provider)
      if (requested === undefined) continue
      const account = await (this.options.resolveAccount?.(member.provider, requested) ?? Promise.resolve(requested))
      const key = memberKey(member.provider, account, member.model)
      if (seen.has(key)) continue
      seen.add(key)
      resolved.push({ provider: member.provider, account, model: member.model })
    }
    return resolved
  }

  /**
   * Resolve a pool model to the conservative INTERSECTION of its members'
   * capabilities: the smallest context window and output cap, the reasoning
   * efforts every member supports, and the modalities all of them accept —
   * so a request valid for the pool stays valid after a failover. Capability
   * metadata is account-specific, so every distinct member is resolved.
   */
  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return (await this.prepareCall(provider, model, signal)).model
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const definition = (await withAbortSignal(() => this.pools(), signal)).get(poolKey(provider, model))
    if (definition === undefined) throw new LlmError(`unknown pool model "${model}"`, 'NO_ADAPTER')
    const resolved: LlmResolvedModelInfo[] = []
    const failures: unknown[] = []
    const members = await withAbortSignal(() => this.concrete(definition.members), signal)
    const eligible: ConcretePoolMember[] = []
    for (const member of members) {
      const adapter = this.options.adapters[member.provider]
      if (adapter === undefined) continue
      // Tolerate per-member failures (a misconfigured tier member, a
      // logged-out provider throwing AUTH): the pool serves as long as ONE
      // member resolves, mirroring stream()'s failover semantics.
      try {
        resolved.push(await withAbortSignal(() => adapter.resolveOwnModel(member.provider, member.model, member.account), signal))
        eligible.push(member)
      } catch (error: unknown) {
        signal?.throwIfAborted()
        failures.push(error)
        this.warnOnce(
          `pool "${model}": member ${this.memberLabel(member)} failed to resolve`
          + ` (${error instanceof Error ? error.message : String(error)}); excluding it`,
        )
      }
    }
    if (resolved.length === 0) {
      throw decisiveFailure([definition.unlisted, ...failures]) ?? new LlmError(`pool "${model}" has no usable member`, 'NO_ADAPTER', {
        ...failures.length === 0 ? {} : { cause: failures.at(-1) },
      })
    }
    // A logged-out member is not worth another try.
    const unlisted = decisiveFailure([definition.unlisted, ...failures.filter(error => !(error instanceof LlmError && error.code === 'MISSING_CREDENTIAL'))])
    const contextWindows = resolved.map(info => info.context?.contextWindow).filter(isNumber)
    const maxTokens = resolved.map(info => info.defaultMaxTokens).filter(isNumber)
    const reasoning = intersectReasoning(resolved)
    const modalities = intersectModalities(resolved)
    const info: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: definition.name ?? model,
      ...definition.description === undefined ? {} : { description: definition.description },
      ...contextWindows.length > 0 ? { context: { contextWindow: Math.min(...contextWindows) } } : {},
      ...maxTokens.length > 0 ? { defaultMaxTokens: Math.min(...maxTokens) } : {},
      ...reasoning === undefined ? {} : { reasoning },
      ...modalities === undefined ? {} : { inputModalities: modalities },
    }
    return { model: info, stream: options => this.streamMembers(options, eligible, unlisted) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const definition = (await withAbortSignal(() => this.pools(), options.signal)).get(poolKey(options.provider, options.model))
    if (definition === undefined) throw new LlmError(`unknown pool model "${options.model}"`, 'NO_ADAPTER')
    const members = await withAbortSignal(() => this.concrete(definition.members), options.signal)
    yield* this.streamMembers(options, members, definition.unlisted)
  }

  /** @param unlisted - why an account that may serve the model is not among `members`. */
  private async *streamMembers(options: GenerateOptions, members: ConcretePoolMember[], unlisted?: LlmError): AsyncIterable<StreamChunk> {
    const state: RequestState = { options, quotas: new Map(), rejected: new Map(), ...unlisted === undefined ? {} : { unlisted } }
    const candidates = await withAbortSignal(() => this.select(members, state), options.signal)
      .catch((error: unknown) => { options.signal?.throwIfAborted(); throw this.withUnlisted(error, state) })
    if (candidates.length === 0) throw this.withUnlisted(this.exhausted(members, state), state)
    let lastFailure: MemberFailure | undefined
    const tried = new Set<ConcretePoolMember>()
    // Account-wide failures also rule out sibling models for this request,
    // even when the shared registry does not keep records between requests.
    const rejectedAccounts = new Set<string>()
    for await (const member of this.attempts(options, candidates, members, state.quotas)) {
      options.signal?.throwIfAborted()
      const adapter = this.options.adapters[member.provider]
      const account = accountKey(member.provider, member.account)
      if (!adapter || rejectedAccounts.has(account)
        || !this.options.health.isMemberAvailable(member.provider, member.account, member.model)) continue
      tried.add(member)
      const iterator = streamAccountWithReplay(
        adapter, { ...options, provider: member.provider }, member.account, member.model, this.options.onRequestEnd,
      )[Symbol.asyncIterator]()
      let first: IteratorResult<StreamChunk>
      const leadingUsage: StreamChunk[] = []
      try {
        first = await iterator.next()
        // Usage is metadata, not delivered model content. Empty completions
        // commonly send usage before their terminal failure.
        while (!first.done && first.value.type === 'usage') {
          leadingUsage.push(first.value)
          first = await iterator.next()
        }
        if (first.done === true) {
          throw new LlmError(`${this.memberLabel(member)} returned an empty stream`, EMPTY_RESPONSE_CODE)
        }
        if (first.value.type === 'finish' && first.value.reason.kind === 'error') {
          const failure = first.value.reason.failure
          throw llmErrorFromFailure(failure)
        }
      } catch (error: unknown) {
        try { await iterator.return?.() } catch { /* preserve the attempt failure */ }
        options.signal?.throwIfAborted()
        const classification = classifyPoolFailure(error, member.provider)
        if (classification.action === 'throw') throw error
        if (isPassingFailure(error)) state.unlisted = decisiveFailure([state.unlisted, error])
        const failedAt = Date.now()
        const reason = error instanceof LlmError ? error.code : 'TRANSPORT'
        const providerRetryAfterMs = error instanceof LlmError ? error.failure.providerRetryAfterMs : undefined
        const scope = 'scope' in classification ? classification.scope : reason === GOOGLE_ALLOWANCE_LIMIT_CODE ? 'account' : 'member'
        if (scope === 'account') rejectedAccounts.add(account)
        const rejected = scope === 'account' ? account : memberKey(member.provider, member.account, member.model)
        // How long a refresh token is left alone says when to try again, not when it will work.
        const assumed = providerRetryAfterMs === undefined || error instanceof TokenRefreshError
        if ('cooldownMs' in classification) {
          this.options.health.markUnavailable(
            rejected,
            classification.cooldownMs,
            classification.reason,
            failedAt,
            {
              ...classification.retryAfterMs === undefined ? {} : { retryAfterMs: classification.retryAfterMs },
              assumed,
              refresh: isRefreshFailure(error),
              ...error instanceof LoginRefusedError ? { advice: error.message } : {},
            },
          )
          // Re-poll after quota failure, preserving known exhaustion on other
          // model lanes if that lookup fails. Usage-endpoint cooldowns remain.
          // Transient/auth failures say nothing about quota — keep the cache.
          if (classification.reason === QUOTA_EXCEEDED_CODE || classification.reason === 'RATE_LIMIT') {
            this.options.usage.expire(member.provider, member.account, rejected)
          }
        }
        // What the registry does not keep still holds for this request: a wait
        // the provider named, or a failure that the next attempt would repeat.
        const named = providerRetryAfterMs !== undefined && Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0
        if (this.options.health.isAvailable(rejected, failedAt) && (named || isFinalCode(reason))) {
          state.rejected.set(rejected, {
            key: rejected, reason, unavailableUntil: named ? failedAt + providerRetryAfterMs : Infinity, ...assumed ? { assumed } : {},
          })
        }
        if (tried.size < candidates.length) {
          this.options.onWarn(
            `pool "${options.model}": ${this.memberLabel(member)} failed before any output`
            + ` (${describeFailure(error)}); trying the next member`,
          )
        }
        lastFailure = { member, error }
        continue
      }
      this.failingSince.delete(requestKey(options))
      this.remember(options.model, options.sessionId, member)
      // Past the first content chunk there is no clean attempt boundary: whatever
      // the member does next (including failing) reaches the caller as-is.
      // The finally closes the member stream when the CALLER walks away
      // early (break / .return()) — manual iteration does not propagate
      // closure the way `yield*` would, and a half-consumed member stream
      // must not linger holding its connection.
      try {
        yield* leadingUsage
        yield first.value
        for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
          yield next.value
        }
      } finally {
        try {
          await iterator.return?.()
        } catch {
          // Closing a half-consumed member stream must not mask the outcome.
        }
      }
      return
    }
    throw this.withUnlisted(this.exhausted(members, state, lastFailure, tried.size), state)
  }

  /**
   * The candidates, then every other member that can serve once they failed,
   * such as one that a check in the background freed. When none can, usage is
   * asked about the cooldowns this request left behind, as {@link select} does
   * for older ones, and a member it frees is tried once more. That is only for
   * model-scoped lanes, whose second release right after a rejection is barred,
   * so that wrong usage numbers cost one more request and not a loop.
   */
  private async *attempts(
    { model, sessionId, signal }: GenerateOptions,
    candidates: ConcretePoolMember[],
    members: ConcretePoolMember[],
    quotas: MemberQuotas,
  ): AsyncIterable<ConcretePoolMember> {
    const awaitsUsage = ({ provider, account, model }: ConcretePoolMember): boolean => isModelScopedQuotaProvider(provider)
      && this.options.health.reconcilableQuotaRecord(provider, account, model) !== undefined
    const routable = this.routable(members)
    const retryable = new Set<ConcretePoolMember>()
    const spent = new Set<ConcretePoolMember>()
    for (let next = candidates; next.length > 0;) {
      for (const member of next) {
        if (retryable.has(member)) await withAbortSignal(() => this.letOneRetry(member), signal)
        yield member
        // It failed, or this would not go on.
        if (retryable.has(member) || !awaitsUsage(member)) spent.add(member)
        else retryable.add(member)
      }
      const open = routable.filter(member => !spent.has(member))
      if (!this.anyCanServe(open, quotas) && (this.anyCanServe(routable, quotas) || !open.some(awaitsUsage))) return
      const usable = await withAbortSignal(() => this.checkMembers(open, quotas), signal)
      next = this.rank(model, usable.filter(member => !quotas.get(member)?.exhausted), sessionId, quotas)
    }
  }

  /**
   * One check can free an account for many sessions that it just rejected. Let
   * the first find out whether the provider agrees; the others hold back for as
   * long as a rejection usually takes, and skip the account if it is parked again.
   */
  private async letOneRetry({ provider, account, model }: ConcretePoolMember): Promise<void> {
    if (!this.options.health.isMemberAvailable(provider, account, model)) return
    const key = memberKey(provider, account, model)
    const sinceMs = Date.now() - (this.retriedAt.get(key) ?? Number.NEGATIVE_INFINITY)
    if (sinceMs >= 0 && sinceMs < RETRY_LEAD_MS) await new Promise(resolve => setTimeout(resolve, RETRY_LEAD_MS - sinceMs))
    else this.retriedAt.set(key, Date.now())
  }

  /** The members whose adapter is registered. */
  private routable(members: readonly ConcretePoolMember[]): ConcretePoolMember[] {
    return members.filter(member => this.options.adapters[member.provider] !== undefined)
  }

  /** Whether a member is neither cooling down nor known to be out of quota. One that was not checked counts. */
  private anyCanServe(members: readonly ConcretePoolMember[], quotas: MemberQuotas): boolean {
    return members.some(member => !quotas.get(member)?.exhausted
      && this.options.health.isMemberAvailable(member.provider, member.account, member.model))
  }

  /**
   * Look up the quota of the members that can serve or whose cooldown usage may
   * overrule, and end the cooldowns it disproves.
   * @param quotas - filled with the quota view of every member that was checked.
   * @returns the checked members that are not cooling down, previously healthy ones first.
   */
  private async checkMembers(routable: ConcretePoolMember[], quotas: MemberQuotas): Promise<ConcretePoolMember[]> {
    const now = Date.now()
    const normalized = this.options.strategy === 'quota_normalized'
    const { health, usage } = this.options
    const healthy: ConcretePoolMember[] = []
    const parked: ConcretePoolMember[] = []
    for (const member of routable) {
      const blockers = health.blockingRecords(member.provider, member.account, member.model, now)
      if (blockers.length === 0) healthy.push(member)
      else if (blockers.every(record => isQuotaCooldownReason(record.reason))) parked.push(member)
    }

    // Check mandatory backoffs only for an all-quota diagnosis. Only a longer
    // quota park can be released before its internal expiry.
    const allParked = parked.length === routable.length
    const checkable = parked.filter(({ provider, account, model }) =>
      allParked || health.reconcilableQuotaRecord(provider, account, model, now) !== undefined)
    const check = async (member: ConcretePoolMember): Promise<void> => {
      const { provider, account, model } = member
      const target = health.reconcilableQuotaRecord(provider, account, model)
      const recordedAt = health.latestBlockingRecordedAt(provider, account, model)
      const quota = await usage.quotaFor(member, normalized, {
        fresh: true,
        ...recordedAt === undefined ? {} : { minFetchedAt: recordedAt },
      })
      quotas.set(member, quota)
      if (target && quota.quotaConfirmed && health.releaseQuotaRecord(target.key, target.id)) {
        this.options.onWarn(`pool: released ${this.memberLabel(member)} from a quota cooldown — the usage snapshot still reports available quota`)
      }
    }
    await Promise.all([
      ...healthy.map(async member => { quotas.set(member, await usage.quotaFor(member, normalized)) }),
      ...checkable.filter(member => !isModelScopedQuotaProvider(member.provider)).map(check),
    ])
    // Every model of such an account has its own cooldown to check, so the
    // lookups are spaced out. Only a request that no account can serve waits
    // for its turn; reporting exhaustion needs the answer.
    const wait = !this.anyCanServe(routable, quotas)
    await this.untilServable(routable, quotas, checkable
      .filter(member => isModelScopedQuotaProvider(member.provider))
      .map(async member => {
        const recordedAt = health.latestBlockingRecordedAt(member.provider, member.account, member.model)
        if (await usage.recheckTurn(member, recordedAt ?? now, wait)) await check(member)
      }))

    // Another request may have released a shared record or installed a new
    // blocker while a slower account was being checked. Decide after all reads.
    const checkedAt = Date.now()
    const usable = [...healthy, ...parked].filter(member => quotas.has(member)
      && health.isMemberAvailable(member.provider, member.account, member.model, checkedAt))
    // So may an account that was left out have become available. It is healthy
    // in the next round, which either finds quota there or rules it out.
    return usable.every(member => quotas.get(member)?.exhausted) && this.anyCanServe(routable, quotas)
      ? this.checkMembers(routable, quotas) : usable
  }

  /** Wait for spaced-out checks, but only until a member can serve: one is released, or its cooldown runs out. */
  private async untilServable(routable: ConcretePoolMember[], quotas: MemberQuotas, checks: Promise<void>[]): Promise<void> {
    if (checks.length === 0 || this.anyCanServe(routable, quotas)) return
    const freeInMs = Math.min(...routable.filter(member => !quotas.get(member)?.exhausted).map(({ provider, account, model }) =>
      Math.max(...this.options.health.blockingRecords(provider, account, model).map(record => record.unavailableUntil)))) - Date.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    const freed = freeInMs > RECHECK_SPACING_MS ? []
      : [new Promise<void>(resolve => { timer = setTimeout(resolve, freeInMs) })]
    const servable = [...checks, ...freed].map(async step => {
      await step
      if (!this.anyCanServe(routable, quotas)) throw new Error('no member can serve yet')
    })
    try {
      await Promise.any([Promise.all(checks), ...servable])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Health and known quota exhaustion filter BOTH strategies. An applicable
   * window at >=100% is skipped unless Codex reports remaining credits; those
   * accounts stay eligible but rank after every account that still has
   * included quota. `quota_aware` ranks healthy members by urgency, then
   * tries near-full (95–<100%) members by urgency too. Members without
   * telemetry score zero. Stickiness cannot retain an exhausted member, or
   * a credit-funded member while included quota remains; within the preferred
   * class it uses `switchMargin`.
   * @param state - its quotas are filled with the view of every member that was checked.
   */
  private async select(members: ConcretePoolMember[], state: RequestState): Promise<ConcretePoolMember[]> {
    const { options: { model, sessionId }, quotas } = state
    const { health } = this.options
    const routable = this.routable(members)
    const usable = await this.checkMembers(routable, quotas)
    if (usable.length === 0) {
      const checkedAt = Date.now()
      if (routable.length > 0 && routable.every(member => {
        const quota = quotas.get(member)
        return quota?.freshEvidence && quota.exhausted
          && health.blockingRecords(member.provider, member.account, member.model, checkedAt)
            .every(record => isQuotaCooldownReason(record.reason))
      })) throw this.quotaExhaustedError(routable, state)
      return []
    }
    const eligible = usable.filter(member => !quotas.get(member)?.exhausted)
    if (eligible.length === 0) {
      throw this.quotaExhaustedError(routable, state)
    }
    return this.rank(model, eligible, sessionId, quotas)
  }

  /** The order in which to try members that have quota left. */
  private rank(
    poolId: string,
    eligible: ConcretePoolMember[],
    sessionId: GenerateOptions['sessionId'],
    quotas: MemberQuotas,
  ): ConcretePoolMember[] {
    const included = eligible.filter(member => quotas.get(member)?.creditFunded !== true)
    const creditFunded = eligible.filter(member => quotas.get(member)?.creditFunded === true)
    const stickyMember = sessionId === undefined
      ? undefined
      : eligible.find(member =>
        memberKey(member.provider, member.account, member.model) === this.sticky.get(stickyKey(poolId, sessionId)))
    const stickySpendsCredits = stickyMember !== undefined && quotas.get(stickyMember)?.creditFunded === true && included.length > 0
    if (this.options.strategy === 'priority') {
      const ordered = [...included, ...creditFunded]
      return stickyMember === undefined || stickySpendsCredits
        ? ordered
        : [stickyMember, ...ordered.filter(member => member !== stickyMember)]
    }
    const scored = included.filter(member => quotas.get(member)?.available === true)
    const nearFull = included.filter(member => quotas.get(member)?.available === false)
    const byUrgency = (a: ConcretePoolMember, b: ConcretePoolMember): number =>
      (quotas.get(b)?.urgency ?? 0) - (quotas.get(a)?.urgency ?? 0)
    scored.sort(byUrgency)
    nearFull.sort(byUrgency)
    const quotaFull = [...nearFull, ...creditFunded]
    if (stickyMember !== undefined && scored.includes(stickyMember)) {
      const best = scored[0]
      const stickyUrgency = quotas.get(stickyMember)?.urgency ?? 0
      const bestUrgency = quotas.get(best)?.urgency ?? 0
      if (best === stickyMember || bestUrgency <= stickyUrgency * this.options.switchMargin) {
        // Sticky holds (no challenger beats it by the margin): lead with it.
        scored.splice(scored.indexOf(stickyMember), 1)
        scored.unshift(stickyMember)
      }
    } else if (scored.length === 0 && stickyMember !== undefined && !stickySpendsCredits && quotaFull.includes(stickyMember)) {
      // Sticky holds when it stays on included quota, or when all included quota is gone.
      quotaFull.splice(quotaFull.indexOf(stickyMember), 1)
      quotaFull.unshift(stickyMember)
    }
    return [...scored, ...quotaFull]
  }

  /**
   * The accounts that could be tried cannot serve, but one more might: its
   * model list is not known, or its token could not be refreshed for now. A
   * passing reason makes the outcome temporary, whatever stopped the others; a
   * refusal is only named. The retry must assemble the pools anew to look it up
   * again. {@link poolRecovery} has included it in the wait.
   */
  private withUnlisted(error: unknown, { unlisted }: RequestState): unknown {
    if (unlisted === undefined) return error
    this.invalidate()
    // An error caused by it reports it already.
    if (error === unlisted || !(error instanceof LlmError) || error.cause === unlisted) return error
    const { providerRetryAfterMs: _own, ...failure } = (isPassingFailure(unlisted) ? unlisted : error).failure
    const waitMs = error.failure.providerRetryAfterMs
    return llmErrorFromFailure({
      ...failure,
      ...waitMs === undefined ? {} : { providerRetryAfterMs: waitMs },
      message: `${error.message} Another account could not be tried. ${unlisted.message}`,
    }, { cause: unlisted })
  }

  /**
   * When to look again for an account that failed for now or whose list was
   * refused, while every other one waits for a known recovery. The host gives up
   * after a number of retries, so trying every minute would end the turn long
   * before that recovery. The gaps therefore grow with the time that the request
   * has been failing, at the rate that reaches the recovery after `retries`: an
   * outage of any length is noticed after a delay in proportion to it.
   * @param soonAt - when the account may be tried again.
   * @returns undefined when the recovery came too late for the host to wait for it when the request began to fail.
   */
  private pacedAt(options: GenerateOptions, soonAt: number, recoversAt: number, now: number, retries: number): number | undefined {
    const key = requestKey(options)
    const known = this.failingSince.get(key)
    const since = known ?? now
    setBounded(this.failingSince, key, since, PACED_REQUEST_LIMIT)
    if (recoversAt - since > this.longestWaitMs(options)) return undefined
    if (known === undefined) return Math.min(recoversAt, soonAt)
    const growth = ((recoversAt - since) / TRANSIENT_COOLDOWN_MS) ** (1 / (retries - 1))
    return Math.min(recoversAt, Math.max(soonAt, since + Math.max(TRANSIENT_COOLDOWN_MS, (now - since) * growth)))
  }

  /** The longest wait the host accepts for this route. */
  private longestWaitMs({ provider }: GenerateOptions): number {
    return this.options.adapters[provider as ProviderId]?.providerRetryPolicy(provider)?.maxDelayMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_MS
  }

  /** What keeps a member from serving, and when that ends. Undefined when it can serve now. */
  private recoveryOf(member: ConcretePoolMember, { quotas, rejected }: RequestState, now: number): Recovery | undefined {
    const { provider, account, model } = member
    const { health } = this.options
    const quota = quotas.get(member)
    const blockers = [
      ...health.blockingRecords(provider, account, model, now),
      ...[accountKey(provider, account), memberKey(provider, account, model)]
        .flatMap(key => rejected.get(key) ?? []).filter(record => record.unavailableUntil > now),
    ]
    if (blockers.length === 0 && !quota?.exhausted) return undefined
    // It cannot serve until every record blocking it is over.
    const blocker = blockers.length === 0 ? undefined
      : blockers.reduce((left, right) => recoveryHintUntil(right) > recoveryHintUntil(left) ? right : left)
    const cooledAt = blocker && recoveryHintUntil(blocker)
    const unknown: Recovery = { blockers, ...blocker === undefined ? {} : { blocker } }
    if (cooledAt === Infinity || blockers.some(({ reason }) => isUnusableMemberCode(reason))) return unknown
    const cooled: Recovery = cooledAt === undefined ? unknown : { ...unknown, at: cooledAt, basis: blocker?.assumed ? 'backoff' : 'cooldown' }
    if (!quota?.exhausted) {
      // Out of quota without a wait from the provider: the cooldown's end is only a guess.
      return blockers.some(({ reason, assumed }) => assumed && reason === QUOTA_EXCEEDED_CODE) ? unknown : cooled
    }
    // Such a cooldown names a window's reset itself, and ends as soon as usage shows quota.
    const endsWithQuota = health.reconcilableQuotaRecord(provider, account, model, now) !== undefined
    const reopensAt = quota.recheckAt ?? quota.recoversAt
    if (reopensAt === undefined) return endsWithQuota ? cooled : unknown
    return cooledAt === undefined || endsWithQuota || reopensAt >= cooledAt
      ? { ...unknown, at: reopensAt, basis: quota.recheckAt === undefined ? 'reset' : 'recheck' } : cooled
  }

  /**
   * When the pool can serve again. This alone decides the wait and whether the
   * host may retry; the callers only word it.
   */
  private poolRecovery(members: readonly ConcretePoolMember[], state: RequestState, now: number): PoolRecovery {
    const all = members.map(member => this.recoveryOf(member, state, now))
    const blocked = all.filter(recovery => recovery !== undefined)
    // Whatever failed, the next attempt has an account to go to.
    if (blocked.length < all.length) return { blocked, retryable: true }
    const earliest = (timeOf: (recovery: Recovery) => number | undefined): Recovery | undefined => {
      const at = earliestReset(...blocked.map(timeOf))
      return at === undefined ? undefined : blocked.find(recovery => timeOf(recovery) === at)
    }
    const { options, unlisted } = state
    // Members that failed for now may serve at any time; the others not before a known recovery.
    const soon = earliest(({ at, basis }) => basis === 'backoff' ? at : undefined)
    const known = earliest(({ at, basis }) => basis === 'backoff' ? undefined : at)
    const unlistedMs = unlisted?.failure.providerRetryAfterMs
    const soonAt = earliestReset(soon?.at, unlistedMs === undefined ? undefined : now + unlistedMs)
    if (known?.at !== undefined) {
      const waitMs = waitFor(known, known.at, now)
      const recovery = { blocked, retryable: true, first: known, waitMs }
      if (soon === undefined && unlisted === undefined) return recovery
      const passing = soon !== undefined || isPassingFailure(unlisted)
      // Until then a refused list is not asked for again.
      const pauseMs = unlisted instanceof CatalogRefusedError ? DISCOVERY_TTL_MS : TRANSIENT_COOLDOWN_MS
      const at = this.pacedAt(options, soonAt ?? now + pauseMs, now + waitMs, now, passing ? PACED_RETRIES : REFUSED_RETRIES)
      if (at !== undefined) {
        return at >= now + waitMs ? recovery
          : { blocked, retryable: true, first: { blockers: [], ...soon, at, basis: 'backoff' }, waitMs: at - now, known }
      }
      if (!passing) return recovery
    }
    if (soonAt !== undefined) {
      return { blocked, retryable: true, first: { blockers: [], ...soon, at: soonAt, basis: 'backoff' }, waitMs: Math.max(soonAt - now, 1) }
    }
    // A refusal alone is no reason to try again.
    if (isPassingFailure(unlisted)) return { blocked, retryable: true }
    // No recovery is known. The end of a cooldown is still worth reporting, but not worth waiting for.
    const cooling = earliest(({ blocker }) => blocker && recoveryHintUntil(blocker))
    const cooledAt = cooling?.blocker ? recoveryHintUntil(cooling.blocker) : Infinity
    return { blocked, retryable: false,
      ...cooling === undefined ? {} : { first: cooling },
      ...cooledAt === Infinity ? {} : { waitMs: Math.max(cooledAt - now, 1) },
    }
  }

  /**
   * Actionable error when all usable accounts are exhausted without credits.
   * With a known recovery time it is a `RATE_LIMIT` carrying the wait, which
   * the route's retry policy waits out up to `rateLimit.maxWaitMs`; without
   * one it is a final `QUOTA`.
   */
  private quotaExhaustedError(members: ConcretePoolMember[], state: RequestState): LlmError {
    const now = Date.now()
    const { retryable, first, waitMs, known } = this.poolRecovery(members, state, now)
    const [outcome, outcomeZh] = !retryable ? ['Request stopped', '已停止请求']
      : first === undefined && state.unlisted !== undefined ? ['Another account will be tried again', '将重新尝试其他账号']
      : describeRecovery(first, now, known)
    const message = `pool "${state.options.model}": all currently usable accounts have exhausted subscription quota (>=100% in an applicable window) and have no remaining Codex credits.`
      + ` ${outcome}. Wait for a quota reset, add credits, or refresh this account’s usage in Settings > Subscriptions after using a reset card.`
      + ` 订阅额度已耗尽且没有剩余 Codex credits，${outcomeZh}。`
      + '补充 credits 或使用重置卡后，请在设置 → 订阅中刷新对应账号的用量。'
    this.options.onWarn(message)
    return retryable ? new LlmError(message, 'RATE_LIMIT', waitMs === undefined ? {} : { providerRetryAfterMs: waitMs })
      : new LlmError(message, QUOTA_EXCEEDED_CODE)
  }

  /** Pin the serving member to the session (with bounded memory). */
  private remember(poolId: string, sessionId: GenerateOptions['sessionId'], member: ConcretePoolMember): void {
    if (sessionId === undefined) return
    setBounded(this.sticky, stickyKey(poolId, sessionId), memberKey(member.provider, member.account, member.model), STICKY_SESSION_LIMIT)
  }

  /**
   * Report the last failure, or the blocker when no candidate could run (#139),
   * with the wait until the pool's recovery. No wait is given while an account
   * can serve. Codes the host gives up on become `RATE_LIMIT` when it should
   * try again. Single-member errors keep their original message and identity
   * unless the code or the wait has to change.
   */
  private exhausted(pool: ConcretePoolMember[], state: RequestState, last?: MemberFailure, tried = 0): LlmError {
    const { model } = state.options
    const now = Date.now()
    const { blocked, retryable, first, waitMs, known } = this.poolRecovery(this.routable(pool), state, now)
    const atAllowanceLimit = first !== undefined
      && blocked.every(({ blockers }) => blockers.some(({ reason }) => reason === GOOGLE_ALLOWANCE_LIMIT_CODE))
    // Its code tells the user what to do, unless waiting is enough.
    const keepsCode = atAllowanceLimit && (waitMs ?? Infinity) > DEFAULT_RATE_LIMIT_MAX_WAIT_MS
    const codeFor = (code: string): string => retryable && !keepsCode && isFinalCode(code) ? 'RATE_LIMIT' : code
    const cooling = first?.blocker
    if (pool.length === 1 && last !== undefined && last.error instanceof LlmError) {
      this.options.onWarn(`pool "${model}": ${this.memberLabel(last.member)} failed (${describeFailure(last.error)})`)
      const { failure } = last.error
      const code = codeFor(failure.code)
      // The provider's own wait stands, unless usage knows better or it needs the spread.
      const keepsWait = waitMs === undefined || last.error === state.unlisted || failure.providerRetryAfterMs !== undefined
        && first?.basis === 'cooldown' && !isQuotaCooldownReason(failure.code)
      return code === failure.code && keepsWait ? last.error : llmErrorFromFailure(
        { ...failure, code, ...waitMs === undefined ? {} : { providerRetryAfterMs: waitMs } },
        { cause: last.error },
      )
    }
    const inTime = first?.at === undefined ? waitMs : first.at - now
    const recovers = inTime === undefined ? ''
      : ` ${first?.basis === 'backoff' ? 'may be tried again' : 'recovers'} in ${formatDuration(inTime)}`
    let message: string
    let code: string
    const allowance = atAllowanceLimit ? allowanceDecision(inTime === undefined ? undefined : inTime / 1000) : undefined
    if (allowance !== undefined) {
      code = codeFor(allowance.code)
      message = `pool "${model}" exhausted. ${allowance.message}`
    } else if (last !== undefined) {
      const { member, error } = last
      code = codeFor(error instanceof LlmError ? error.code : 'TRANSPORT')
      message = `pool "${model}" exhausted: ${tried} of ${pool.length} member(s) failed;`
        + ` last ${this.memberLabel(member)} (${describeFailure(error)})`
        + (inTime === undefined ? '' : `; earliest member${recovers}`)
    } else if (cooling !== undefined) {
      code = codeFor(cooling.reason)
      // Its cooldown ends first, but the wait does not depend on it: its owner has to act.
      const unusable = first?.at === undefined ? undefined
        : blocked.flatMap(({ blockers }) => blockers)
          .find(record => isUnusableMemberCode(record.reason) && recoveryHintUntil(record) < first.at!)
      message = `pool "${model}" exhausted: every member is cooling down;`
        + ` ${this.recordLabel(cooling, pool)}${recovers}`
        + (unusable === undefined ? '' : `; ${this.recordLabel(unusable, pool)} cannot serve`)
        + (cooling.advice === undefined ? '' : `. ${cooling.advice}`)
    } else if (retryable && pool.length > 0) {
      // A cooldown ran out after the selection had ended.
      code = 'RATE_LIMIT'
      message = `pool "${model}" exhausted: `
        + (inTime === undefined ? 'no member could be selected, but one can serve now'
          : `every member is out of quota; ${known === undefined ? `earliest member${recovers}` : `next attempt in ${formatDuration(inTime)}`}`)
    } else {
      code = 'NO_ADAPTER'
      message = `pool "${model}" exhausted: no usable member`
    }
    if (known !== undefined) message += `. ${describeRecovery(known, now)[0]}`
    const failure = last?.error instanceof LlmError ? last.error.failure : undefined
    const status = failure?.status ?? allowance?.status
    this.options.onWarn(message)
    return llmErrorFromFailure({ message, code,
      ...waitMs === undefined ? {} : { providerRetryAfterMs: waitMs },
      ...status === undefined ? {} : { status },
      ...failure?.requestId === undefined ? {} : { requestId: failure.requestId },
    }, last === undefined ? undefined : { cause: last.error })
  }
}

/** What one request learned about the quota of the members it checked. */
type MemberQuotas = Map<ConcretePoolMember, MemberQuota>

/** One request, and what it learned about the pool's members. */
interface RequestState {
  options: GenerateOptions
  /** Why another account could not be tried: its model list or its token. */
  unlisted?: LlmError | undefined
  quotas: MemberQuotas
  /** Failures of this request that the health registry does not keep, by its key; without an end when none is known. */
  rejected: Map<string, CoolingRecord>
}

/** Why a member cannot serve, and when it could again. */
interface Recovery {
  /** Every cooldown in its way; none when only usage says that it is out of quota. */
  blockers: CoolingRecord[]
  /** The one that ends last. */
  blocker?: CoolingRecord
  /** Absent when nothing says when. */
  at?: number
  /**
   * What `at` stands for: a window's reset, the next usage lookup after a reset
   * that usage does not show, the end of a cooldown, or that of a default backoff.
   */
  basis?: 'reset' | 'recheck' | 'cooldown' | 'backoff'
}

interface PoolRecovery {
  /** The members that cannot serve now. */
  blocked: Recovery[]
  /** Whether the host should try again, after `waitMs` or at once. */
  retryable: boolean
  /** The member that recovers first, when none can serve now. */
  first?: Recovery
  waitMs?: number
  /** The known recovery, when the wait ends earlier to look for another account. */
  known?: Recovery
}

/**
 * The wait for one recovery. Waits that many sessions share, for a window or a
 * limit the provider named, spread so that they do not all return at once. Only
 * a reset known from usage needs the grace; a named wait includes it.
 */
function waitFor({ basis, blocker }: Recovery, at: number, now: number): number {
  const fromUsage = basis === 'reset' || basis === 'recheck'
  const waitMs = fromUsage ? waitFromReset(at, now) : Math.max(at - now, 1)
  const shared = fromUsage || basis === 'cooldown' && blocker !== undefined
    && (isQuotaCooldownReason(blocker.reason) || blocker.reason === GOOGLE_ALLOWANCE_LIMIT_CODE)
  return shared ? waitMs + Math.random() * Math.min(RESET_SPREAD_MS, waitMs * RESET_SPREAD_RATIO) : waitMs
}

/** Whether the host ends the session on this code instead of retrying. */
function isFinalCode(code: string): boolean {
  return code === QUOTA_EXCEEDED_CODE || code === GOOGLE_ALLOWANCE_LIMIT_CODE || isUnusableMemberCode(code)
}

/**
 * What a session does next, in English and Chinese.
 * @param known - the later recovery that is waited for in the end.
 */
function describeRecovery(first: Partial<Recovery> = {}, now: number, known?: Recovery): [string, string] {
  const { at, basis } = first
  if (known !== undefined) {
    const [[next, nextZh], [later, laterZh]] = [describeRecovery(first, now), describeRecovery(known, now)]
    return [`${next}. ${later}`, `${nextZh}；${laterZh}`]
  }
  if (at === undefined) return ['Another account can serve the next attempt', '下次尝试可使用其他账号']
  const [inTime, instant] = [formatDuration(at - now), formatInstant(at)]
  switch (basis) {
    case 'recheck':
      return [`The expected reset has passed but usage does not show it yet, so it is checked again in ${inTime}`, `已过预计重置时间，但用量尚未更新，将在 ${inTime} 后再次查询`]
    case 'backoff':
      return [`Next attempt in ${inTime} (${instant})`, `下次尝试在 ${inTime} 后（${instant}）`]
    default:
      return [`Expected recovery in ${inTime} (${instant})`, `预计 ${inTime} 后恢复（${instant}）`]
  }
}

/** The member that failed last in one request, with its failure. */
interface MemberFailure {
  member: ConcretePoolMember
  error: unknown
}

/** `CODE: message` for an LlmError, the message alone otherwise. */
function describeFailure(error: unknown): string {
  if (error instanceof LlmError) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** A point in time for a message that may be read much later. */
function formatInstant(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/** Compact human duration (`42s`, `4m12s`, `35h00m`). */
function formatDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

/**
 * Tells one step of a conversation, with the retries the host counts for it,
 * from the next. Between those retries the host may add messages of its own,
 * such as a changed runtime context or tool list, which begin no new step.
 */
function requestKey({ sessionId, provider, model, purpose, messages }: GenerateOptions): string {
  const last = messages.findLast(({ role, source }) => (role === 'user' || role === 'assistant' || String(role) === 'tool')
    && String(source?.kind) !== 'runtime-context')
  return JSON.stringify([sessionId, provider, model, purpose, last?.id])
}

/** Set as the newest entry, evicting the oldest one at the limit. */
function setBounded<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key)
  const oldest = map.size >= limit ? map.keys().next() : undefined
  if (oldest !== undefined && oldest.done !== true) map.delete(oldest.value)
  map.set(key, value)
}

function stickyKey(poolId: string, sessionId: NonNullable<GenerateOptions['sessionId']>): string {
  return `${String(sessionId)}|${poolId}`
}

function isNumber(value: number | undefined): value is number {
  return value !== undefined
}

/** Reasoning efforts every member supports (id intersection, first member's order). */
function intersectReasoning(
  resolved: readonly LlmResolvedModelInfo[],
): LlmResolvedModelInfo['reasoning'] | undefined {
  const [first, ...rest] = resolved
  if (first?.reasoning === undefined) return undefined
  const efforts = first.reasoning.efforts.filter(effort =>
    rest.every(info => info.reasoning?.efforts.some(other => other.id === effort.id) === true))
  if (efforts.length === 0) return undefined
  const defaultEffort = first.reasoning.defaultEffort !== undefined
    && efforts.some(effort => effort.id === first.reasoning?.defaultEffort)
    ? first.reasoning.defaultEffort
    : undefined
  return { efforts, ...defaultEffort === undefined ? {} : { defaultEffort } }
}

/** Modalities all members accept; undefined when any member leaves it unknown. */
function intersectModalities(
  resolved: readonly LlmResolvedModelInfo[],
): LlmResolvedModelInfo['inputModalities'] | undefined {
  const [first, ...rest] = resolved
  if (first?.inputModalities === undefined) return undefined
  const modalities = first.inputModalities.filter(modality =>
    rest.every(info => info.inputModalities?.includes(modality) === true))
  // An empty intersection would declare negative capability ("accepts
  // nothing"); report unknown instead — the serving member enforces its own
  // limits at request time.
  return modalities.length === 0 ? undefined : modalities
}
