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
  isQuotaCooldownReason,
  memberKey,
  PoolHealthRegistry,
  recoveryHintUntil,
  type CoolingRecord,
} from './pool-health.js'
import type { MemberQuota, PoolUsageTracker } from './pool-usage.js'
import { llmErrorFromFailure, withAbortSignal } from './common.js'
import { allowanceDecision, GOOGLE_ALLOWANCE_LIMIT_CODE } from './google-ai-ultra-errors.js'
import { streamAccountWithReplay, type RequestEndObserver } from './replay.js'
import type { UsageLimits } from '../usage-limits.js'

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
  /** Resolve legacy account aliases before pool deduplication and cache identity. */
  resolveAccount?: (provider: ProviderId, account: string) => Promise<string>
  /**
   * Account pools (auto-aggregated plus config overrides), resolved lazily.
   * When `provider` is set, only that provider's catalogs are discovered so a
   * slow/failing sibling cannot block `owns` / `prepareCall` / `stream`.
   */
  families: (provider?: ProviderId) => Promise<Map<string, PoolDefinition>>
  /** User-configured extra picker entries (heterogeneous fallbacks), by pool id. */
  tiers: Record<string, PoolMemberRef[]>
  /** One account's configured usage limits, read on every selection. */
  usageLimits?: (provider: ProviderId, account: string) => UsageLimits | undefined
  onWarn: (message: string) => void
  /** Usage tracking: told about every member attempt that reported usage, failed ones included. */
  onRequestEnd?: RequestEndObserver
}

/** Bound on sticky-session memory; oldest entries evict past it. */
const STICKY_SESSION_LIMIT = 1000

/** Display form of one member (account shown when pinned). */
function memberLabel(member: PoolMemberRef): string {
  return member.account === undefined
    ? `${member.provider}/${member.model}`
    : `${member.provider}/${member.account}/${member.model}`
}

/** How long a pools snapshot is trusted (auth changes invalidate immediately). */
const POOLS_CACHE_TTL_MS = 5_000

export class PoolAdapter extends LlmAdapter {
  /** sessionId|poolId → member key of the last member that served a chunk. */
  private readonly sticky = new Map<string, string>()
  /** Messages already warned about — configuration diagnostics repeat every request otherwise. */
  private readonly warned = new Set<string>()
  /**
   * Short-lived per-provider pools snapshots. `owns()` runs on every
   * resolveModel — the model picker issues one per entry — and assembly used
   * to touch every provider's catalog, so a slow sibling delayed unrelated
   * routes. Snapshots are now scoped by provider and recomputed at most this
   * often. Auth changes bump {@link generation} so a stale snapshot cannot land.
   */
  private readonly poolsCache = new Map<ProviderId, { at: number; pools: Map<string, PoolDefinition> }>()
  private readonly poolsInflight = new Map<ProviderId, Promise<Map<string, PoolDefinition>>>()
  private generation = 0

  constructor(private readonly options: PoolAdapterOptions) {
    super()
  }

  /** Drop the pools snapshot so the next read reflects the current accounts. */
  invalidate(): void {
    this.generation += 1
    this.poolsCache.clear()
    this.poolsInflight.clear()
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
  private async familyPools(provider: ProviderId): Promise<Map<string, PoolDefinition>> {
    return this.usable(new Map<string, PoolDefinition>(await this.options.families(provider)))
  }

  /** One provider's pools (account pools merged with its extra tiers). */
  private async pools(provider: ProviderId): Promise<Map<string, PoolDefinition>> {
    const cached = this.poolsCache.get(provider)
    if (cached !== undefined && Date.now() - cached.at < POOLS_CACHE_TTL_MS) return cached.pools
    const existing = this.poolsInflight.get(provider)
    if (existing !== undefined) return existing
    const gen = this.generation
    const pending = this.assemblePools(provider)
      .then((pools) => {
        if (this.generation === gen) this.poolsCache.set(provider, { at: Date.now(), pools })
        return pools
      })
      .finally(() => {
        if (this.poolsInflight.get(provider) === pending) this.poolsInflight.delete(provider)
      })
    this.poolsInflight.set(provider, pending)
    return pending
  }

  /** Recompute one provider's pools snapshot (account pools merged with its tiers). */
  private async assemblePools(provider: ProviderId): Promise<Map<string, PoolDefinition>> {
    const pools = await this.familyPools(provider)
    for (const [id, members] of Object.entries(this.options.tiers)) {
      if (members.length === 0) continue
      const owner = members[0].provider
      if (owner !== provider) continue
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
    const pools = await this.pools(provider)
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
    return (await this.pools(provider)).has(poolKey(provider, model))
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
    const definition = (await withAbortSignal(() => this.pools(provider as ProviderId), signal)).get(poolKey(provider, model))
    if (definition === undefined) throw new LlmError(`unknown pool model "${model}"`, 'NO_ADAPTER')
    const resolved: LlmResolvedModelInfo[] = []
    let lastFailure: unknown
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
        lastFailure = error
        this.warnOnce(
          `pool "${model}": member ${memberLabel(member)} failed to resolve`
          + ` (${error instanceof Error ? error.message : String(error)}); excluding it`,
        )
      }
    }
    if (resolved.length === 0) {
      throw new LlmError(`pool "${model}" has no usable member`, 'NO_ADAPTER', {
        ...lastFailure === undefined ? {} : { cause: lastFailure },
      })
    }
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
    return { model: info, stream: options => this.streamMembers(options, eligible) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const definition = (await withAbortSignal(
      () => this.pools(options.provider as ProviderId),
      options.signal,
    )).get(poolKey(options.provider, options.model))
    if (definition === undefined) throw new LlmError(`unknown pool model "${options.model}"`, 'NO_ADAPTER')
    const members = await withAbortSignal(() => this.concrete(definition.members), options.signal)
    yield* this.streamMembers(options, members)
  }

  private async *streamMembers(options: GenerateOptions, members: ConcretePoolMember[]): AsyncIterable<StreamChunk> {
    const candidates = await withAbortSignal(() => this.select(options.model, members, options.sessionId), options.signal)
    if (candidates.length === 0) throw this.exhausted(options.model, members)
    let lastFailure: MemberFailure | undefined
    let tried = 0
    const emptied: ConcretePoolMember[] = []
    // Account-wide failures also rule out sibling models for this request,
    // even when the shared registry does not keep records between requests.
    const rejectedAccounts = new Set<string>()
    let earliestRetryUntil: number | undefined
    for (const member of candidates) {
      options.signal?.throwIfAborted()
      const adapter = this.options.adapters[member.provider]
      const account = accountKey(member.provider, member.account)
      if (!adapter || rejectedAccounts.has(account)
        || !this.options.health.isMemberAvailable(member.provider, member.account, member.model)) continue
      tried += 1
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
          throw new LlmError(`${memberLabel(member)} returned an empty stream`, EMPTY_RESPONSE_CODE)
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
        const failedAt = Date.now()
        if ('cooldownMs' in classification) {
          if (classification.scope === 'account') rejectedAccounts.add(account)
          this.options.health.markUnavailable(
            classification.scope === 'account' ? account : memberKey(member.provider, member.account, member.model),
            classification.cooldownMs,
            classification.reason,
            failedAt,
            classification.retryAfterMs === undefined ? undefined : { retryAfterMs: classification.retryAfterMs },
          )
          // Re-poll after quota failure, preserving known exhaustion on other
          // model lanes if that lookup fails. Usage-endpoint cooldowns remain.
          // Transient/auth failures say nothing about quota — keep the cache.
          if (classification.reason === QUOTA_EXCEEDED_CODE || classification.reason === 'RATE_LIMIT') {
            this.options.usage.expire(member.provider, member.account)
          }
        }
        const providerRetryAfterMs = error instanceof LlmError ? error.failure.providerRetryAfterMs : undefined
        if (providerRetryAfterMs !== undefined && Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0) {
          const retryUntil = failedAt + providerRetryAfterMs
          if (earliestRetryUntil === undefined || retryUntil < earliestRetryUntil) {
            earliestRetryUntil = retryUntil
          }
        }
        if (tried < candidates.length) {
          this.options.onWarn(
            `pool "${options.model}": ${memberLabel(member)} failed before any output`
            + ` (${describeFailure(error)}); trying the next member`,
          )
        }
        lastFailure = { member, error }
        if (error instanceof LlmError && error.code === EMPTY_RESPONSE_CODE) emptied.push(member)
        continue
      }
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
    const retryNow = emptied.some(member =>
      this.options.health.isMemberAvailable(member.provider, member.account, member.model))
    throw this.exhausted(options.model, members, lastFailure, tried, retryNow, earliestRetryUntil)
  }

  /**
   * Health and known quota exhaustion filter BOTH strategies. An applicable
   * window at >=100% is skipped unless Codex reports remaining credits; those
   * accounts stay eligible but rank after every account that still has
   * included quota. `quota_aware` ranks healthy members by urgency, then
   * tries near-full (95–<100%) members by urgency too. Members without
   * telemetry score zero. Stickiness cannot retain an exhausted member, or
   * a credit-funded member while included quota remains; within the preferred
   * class it uses `switchMargin`. A member at one of its configured usage
   * limits is skipped like an exhausted one, credits notwithstanding.
   */
  private async select(
    poolId: string,
    members: ConcretePoolMember[],
    sessionId: GenerateOptions['sessionId'],
  ): Promise<ConcretePoolMember[]> {
    const routable = members.filter(member => this.options.adapters[member.provider] !== undefined)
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

    // Check short or model-specific limits only for an all-quota diagnosis.
    // Only a long account-wide hint can be released before its internal expiry.
    const allParked = parked.length > 0 && parked.length === routable.length
    const quotas = new Map<ConcretePoolMember, MemberQuota>()
    // Limited accounts wait for an expired snapshot to refresh, so a reserve is
    // not overrun on an old reading and a reset takes effect on this call.
    const limited = (member: ConcretePoolMember) => {
      const limits = this.options.usageLimits?.(member.provider, member.account)
      return limits === undefined ? undefined : { fresh: true, limits }
    }
    const scoreHealthy = healthy.map(async member => {
      quotas.set(member, await usage.quotaFor(member, normalized, limited(member)))
    })
    const checkParked = parked.map(async member => {
      const { provider, account, model } = member
      const target = health.reconcilableQuotaRecord(provider, account, model, now)
      if (!target && !allParked) return
      const recordedAt = target?.recordedAt ?? health.latestBlockingRecordedAt(provider, account, model, now)
      const quota = await usage.quotaFor(member, normalized, {
        ...limited(member),
        fresh: true,
        ...recordedAt === undefined ? {} : { minFetchedAt: recordedAt },
      })
      quotas.set(member, quota)
      if (target && quota.freshEvidence && !quota.exhausted && health.releaseQuotaRecord(target.key, target.id)) {
        this.options.onWarn(`pool: released ${memberLabel(member)} from a quota cooldown — the usage snapshot still reports available quota`)
      }
    })
    await Promise.all([...scoreHealthy, ...checkParked])

    // Another request may have released a shared record or installed a new
    // blocker while a slower account was being checked. Decide after all reads.
    const checkedAt = Date.now()
    const usable = [...healthy, ...parked].filter(member => quotas.has(member)
      && health.isMemberAvailable(member.provider, member.account, member.model, checkedAt))
    if (usable.length === 0) {
      if (allParked && parked.every(member => {
        const quota = quotas.get(member)
        return quota?.freshEvidence && quota.exhausted
          && health.blockingRecords(member.provider, member.account, member.model, checkedAt)
            .every(record => isQuotaCooldownReason(record.reason))
      })) throw this.quotaExhaustedError(poolId)
      return []
    }
    const eligible = usable.filter(member => !quotas.get(member)?.exhausted && !quotas.get(member)?.reserved)
    if (eligible.length === 0) {
      const reserved = usable.flatMap(member => quotas.get(member)?.reserved ?? [])
      if (reserved.length > 0) {
        // A member still cooling down may serve soon: report that wait instead.
        if (usable.length < routable.length) return []
        throw this.usageLimitError(poolId, reserved)
      }
      throw this.quotaExhaustedError(poolId)
    }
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

  /** Actionable QUOTA error when all usable accounts are exhausted without credits. */
  private quotaExhaustedError(poolId: string): LlmError {
    const message = `pool "${poolId}": all currently usable accounts have exhausted subscription quota (>=100% in an applicable window) and have no remaining Codex credits.`
      + ' Request stopped. Wait for a quota reset, add credits, or refresh this account’s usage in Settings > Subscriptions after using a reset card.'
      + ' 订阅额度已耗尽且没有剩余 Codex credits，已停止请求。补充 credits 或使用重置卡后，请在设置 → 订阅中刷新对应账号的用量。'
    this.options.onWarn(message)
    return new LlmError(message, QUOTA_EXCEEDED_CODE)
  }

  /** Every usable account is at a configured limit (or out of quota): stop, never dip into a reserve. */
  private usageLimitError(poolId: string, reserved: { until?: number }[]): LlmError {
    const resets = reserved.flatMap(entry => entry.until ?? [])
    const wait = resets.length === 0 ? '' : ` The first one returns in ${formatDuration(Math.max(0, Math.min(...resets) - Date.now()))}.`
    const message = `pool "${poolId}": no account is available below its configured usage limit. Request stopped.${wait}`
      + ' Wait for the window to reset, or raise the limit in Settings > Subscriptions > Manage.'
      + ' 没有账号低于已设置的用量上限，已停止请求。请等待额度窗口重置，或在设置 → 订阅 → 管理中调高上限。'
    this.options.onWarn(message)
    return new LlmError(message, QUOTA_EXCEEDED_CODE)
  }

  /** Pin the serving member to the session (with bounded memory). */

  private remember(poolId: string, sessionId: GenerateOptions['sessionId'], member: ConcretePoolMember): void {
    if (sessionId === undefined) return
    const key = stickyKey(poolId, sessionId)
    this.sticky.delete(key)
    if (this.sticky.size >= STICKY_SESSION_LIMIT) {
      const oldest = this.sticky.keys().next()
      if (oldest.done !== true) this.sticky.delete(oldest.value)
    }
    this.sticky.set(key, memberKey(member.provider, member.account, member.model))
  }

  /**
   * Report the last failure, or the blocker when no candidate could run (#139).
   * Prefer the pool's actual recovery time, falling back to upstream deadlines
   * from this request when cooldowns are off. An immediately retryable empty
   * response suppresses both hints. Single-member errors keep their original
   * message and identity unless a missing recovery delay needs to be added.
   */
  private exhausted(
    model: string,
    pool: ConcretePoolMember[],
    last?: MemberFailure,
    tried = 0,
    retryNow = false,
    localRetryUntil?: number,
  ): LlmError {
    const routable = pool.filter(member => this.options.adapters[member.provider] !== undefined)
    const accounts = new Set<string>()
    for (const member of routable) accounts.add(accountKey(member.provider, member.account))
    const now = Date.now()
    const health = this.options.health
    const allAtAllowanceLimit = !retryNow && accounts.size > 0
      && [...accounts].every(key => health.coolingRecord(key, now)?.reason === GOOGLE_ALLOWANCE_LIMIT_CODE)
    let cooling: CoolingRecord | undefined
    if (!retryNow) {
      if (allAtAllowanceLimit) {
        cooling = health.earliestRecoveryRecord(accounts, now)
      } else {
        // A member cannot serve until every record blocking it recovers, so
        // its recovery is the latest of its account/member blockers; the pool's
        // recovery is then the earliest across its cooling members.
        for (const member of routable) {
          const blockers = health.blockingRecords(member.provider, member.account, member.model, now)
          if (blockers.length === 0) continue
          const memberBlocker = blockers.reduce((latest, record) =>
            recoveryHintUntil(record) > recoveryHintUntil(latest) ? record : latest)
          if (cooling === undefined || recoveryHintUntil(memberBlocker) < recoveryHintUntil(cooling)) {
            cooling = memberBlocker
          }
        }
      }
    }
    const retryAfterMs = cooling !== undefined
      ? Math.max(recoveryHintUntil(cooling) - now, 1)
      : !retryNow && localRetryUntil !== undefined && localRetryUntil > now
        ? localRetryUntil - now
        : undefined
    if (pool.length === 1 && last !== undefined && last.error instanceof LlmError) {
      this.options.onWarn(`pool "${model}": ${memberLabel(last.member)} failed (${describeFailure(last.error)})`)
      if (last.error.failure.providerRetryAfterMs === undefined && cooling !== undefined && retryAfterMs !== undefined) {
        return llmErrorFromFailure(
          { ...last.error.failure, providerRetryAfterMs: retryAfterMs },
          { cause: last.error },
        )
      }
      return last.error
    }
    const recovers = retryAfterMs === undefined ? '' : ` recovers in ${formatDuration(retryAfterMs)}`
    const allowance = allAtAllowanceLimit && retryAfterMs !== undefined
      ? allowanceDecision(retryAfterMs / 1000) : undefined
    let message: string
    let code: string
    if (allowance !== undefined) {
      code = allowance.code
      message = `pool "${model}" exhausted. ${allowance.message}`
    } else if (last !== undefined) {
      const { member, error } = last
      code = error instanceof LlmError ? error.code : 'TRANSPORT'
      message = `pool "${model}" exhausted: ${tried} of ${pool.length} member(s) failed;`
        + ` last ${memberLabel(member)} (${describeFailure(error)})`
        + (retryAfterMs === undefined ? '' : `; earliest member${recovers}`)
    } else if (cooling !== undefined) {
      code = cooling.reason
      message = `pool "${model}" exhausted: every member is cooling down;`
        + ` ${cooling.key} (${cooling.reason})${recovers}`
    } else {
      code = 'NO_ADAPTER'
      message = `pool "${model}" exhausted: no usable member`
    }
    const failure = last?.error instanceof LlmError ? last.error.failure : undefined
    const status = failure?.status ?? allowance?.status
    this.options.onWarn(message)
    return llmErrorFromFailure({ message, code,
      ...retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs },
      ...status === undefined ? {} : { status },
      ...failure?.requestId === undefined ? {} : { requestId: failure.requestId },
    }, last === undefined ? undefined : { cause: last.error })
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
