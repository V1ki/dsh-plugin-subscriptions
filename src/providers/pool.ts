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
import { accountKey, classifyPoolFailure, isQuotaCooldownReason, memberKey, PoolHealthRegistry } from './pool-health.js'
import type { MemberQuota, PoolUsageTracker } from './pool-usage.js'
import { llmErrorFromFailure, withAbortSignal } from './common.js'
import { allowanceDecision, GOOGLE_ALLOWANCE_LIMIT_CODE } from './google-ai-ultra-errors.js'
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
    const definition = (await withAbortSignal(() => this.pools(), options.signal)).get(poolKey(options.provider, options.model))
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
    for (const member of candidates) {
      options.signal?.throwIfAborted()
      const adapter = this.options.adapters[member.provider]
      if (adapter === undefined) continue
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
        if ('cooldownMs' in classification) {
          this.options.health.markUnavailable(
            classification.scope === 'account'
              ? accountKey(member.provider, member.account)
              : memberKey(member.provider, member.account, member.model),
            classification.cooldownMs,
            classification.reason,
          )
          // Re-poll after quota failure, preserving known exhaustion on other
          // model lanes if that lookup fails. Usage-endpoint cooldowns remain.
          // Transient/auth failures say nothing about quota — keep the cache.
          if (classification.reason === QUOTA_EXCEEDED_CODE || classification.reason === 'RATE_LIMIT') {
            this.options.usage.expire(member.provider, member.account)
          }
        }
        this.options.onWarn(
          `pool "${options.model}": ${memberLabel(member)} failed before any output`
          + ` (${describeFailure(error)}); trying the next member`,
        )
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
    throw this.exhausted(options.model, members, lastFailure, tried, retryNow)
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
   */
  private async select(
    poolId: string,
    members: ConcretePoolMember[],
    sessionId: GenerateOptions['sessionId'],
  ): Promise<ConcretePoolMember[]> {
    const routable = members.filter(member => this.options.adapters[member.provider] !== undefined)
    const healthy = routable.filter(member =>
      this.options.health.isMemberAvailable(member.provider, member.account, member.model))
    // A quota park is one request's reading of a window, not a verdict on the
    // account: the provider may have reopened the window since, or the 429 may
    // have been a burst that the usage snapshot never corroborated. So a member
    // parked ONLY by quota-derived records is re-checked against the
    // authoritative snapshot, and released when that snapshot still shows
    // quota. Auth, suspension and plan-availability parks are NOT re-checked —
    // no usage lookup can contradict them.
    const quarantined = routable.filter(member => !healthy.includes(member)
      && this.options.health.blockingRecords(member.provider, member.account, member.model)
        .every(record => isQuotaCooldownReason(record.reason)))
    const usable = [...healthy, ...await this.releaseContradictedParks(quarantined)]
    if (usable.length === 0) return []
    const quotas = new Map<ConcretePoolMember, MemberQuota>(
      await Promise.all(usable.map(async member => [member, await this.options.usage.quotaFor(member, this.options.strategy === 'quota_normalized')] as const)),
    )
    const eligible = usable.filter(member => !quotas.get(member)?.exhausted)
    if (eligible.length === 0) {
      const message = `pool "${poolId}": all currently usable accounts have exhausted subscription quota (>=100% in an applicable window) and have no remaining Codex credits.`
        + ' Request stopped. Wait for a quota reset, add credits, or refresh this account’s usage in Settings > Subscriptions after using a reset card.'
        + ' 订阅额度已耗尽且没有剩余 Codex credits，已停止请求。补充 credits 或使用重置卡后，请在设置 → 订阅中刷新对应账号的用量。'
      this.options.onWarn(message)
      throw new LlmError(message, QUOTA_EXCEEDED_CODE)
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

  /**
   * Release quota-derived parks that the authoritative usage snapshot
   * contradicts, and drop the accounts it does not corroborate.
   *
   * A member here is cooling down only because a request was rejected with a
   * quota/rate-limit status. That one response cannot speak for a subscription
   * window that reopens hours later, and it never arrives again once the pool
   * stops sending requests — so without this reconciliation the park outlives
   * the condition it describes and every model on the account stays unreachable
   * for the whole disclosed window.
   *
   * The snapshot decides. A member still reporting an exhausted applicable
   * window keeps its park (the ordinary exhaustion path then skips it, with a
   * message naming quota rather than a wall-clock wait). A member reporting
   * live quota has already been cleared by
   * {@link PoolHealthRegistry.clearQuotaCooldowns} and joins the candidates;
   * if it is genuinely still rejected the next attempt re-parks it, now with a
   * capped cooldown.
   * @param members - members parked only by quota-derived records.
   * @returns the members the snapshot says may serve now.
   */
  private async releaseContradictedParks(members: ConcretePoolMember[]): Promise<ConcretePoolMember[]> {
    if (members.length === 0) return []
    const normalized = this.options.strategy === 'quota_normalized'
    const released = await Promise.all(members.map(async member => {
      let quota: MemberQuota
      try {
        quota = await this.options.usage.quotaFor(member, normalized)
      } catch {
        // An unreadable snapshot is not evidence the window reopened: keep the
        // park, which expires on its own now that it is capped.
        return undefined
      }
      if (quota.exhausted === true) return undefined
      const freed = this.options.health.clearQuotaCooldowns(member.provider, member.account)
      if (freed === 0) return undefined
      this.options.onWarn(
        `pool: released ${memberLabel(member)} from a quota cooldown — the usage snapshot still reports available quota`,
      )
      return member
    }))
    return released.filter((member): member is ConcretePoolMember => member !== undefined)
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
   * The error for an exhausted pool. It says WHY (issue #139): the last
   * member failure of this request when members were tried, or the cooling
   * record that kept every member out of the candidate set — and its `code`
   * is that failure's own code, never a synthetic `RATE_LIMIT` (a transport
   * blip on a single-member pool used to be reported as a rate limit). The
   * earliest recovery hint is scoped to THIS pool's members (the health
   * registry is shared across pools). `retryNow` drops the hint: a member
   * that returned an empty completion keeps no cooldown and can be retried
   * at once, so another member's cooldown must not set the wait.
   */
  private exhausted(model: string, pool: ConcretePoolMember[], last?: MemberFailure, tried = 0, retryNow = false): LlmError {
    const keys = new Set<string>()
    const accounts = new Set<string>()
    for (const member of pool) {
      const account = accountKey(member.provider, member.account)
      accounts.add(account)
      keys.add(memberKey(member.provider, member.account, member.model))
      keys.add(account)
    }
    const now = Date.now()
    const health = this.options.health
    const allAtAllowanceLimit = !retryNow && accounts.size > 0
      && [...accounts].every(key => health.coolingRecord(key, now)?.reason === GOOGLE_ALLOWANCE_LIMIT_CODE)
    const cooling = retryNow ? undefined : health.earliestRecoveryRecord(allAtAllowanceLimit ? accounts : keys, now)
    const retryAfterMs = cooling === undefined ? undefined : Math.max(cooling.unavailableUntil - now, 1)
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
        + (cooling === undefined ? '' : `; earliest member${recovers}`)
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
