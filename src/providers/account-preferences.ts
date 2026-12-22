import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ProviderId } from '../auth/store.js'
import type { ProviderSettingsStore, AccountPreferences } from '../provider-settings.js'
import { catalogFailure, routableModels, type AccountAwareAdapter, type RoutableModels } from './accounts.js'
import { AccountError, CatalogUnavailableError, decisiveFailure, DISCOVERY_TIMEOUT_MS, effortDisplayName, LoginRefusedError, withAbortSignal, withoutAccountNames } from './common.js'
import type { PoolAdapter } from './pool.js'
import { streamAccountWithReplay, type RequestEndObserver } from './replay.js'

/** Reserved namespace, recognized even when malformed or no longer enabled. */
export const ACCOUNT_MODEL_PREFIX = '~account:'
export function accountModelId(account: string, model: string): string {
  return `${ACCOUNT_MODEL_PREFIX}${encodeURIComponent(account)}:${encodeURIComponent(model)}`
}
export function parseAccountModelId(id: string): { account: string; model: string } | undefined {
  if (!id.startsWith(ACCOUNT_MODEL_PREFIX)) return undefined
  const parts = id.slice(ACCOUNT_MODEL_PREFIX.length).split(':')
  try {
    if (parts.length !== 2) throw new Error()
    const account = decodeURIComponent(parts[0])
    const model = decodeURIComponent(parts[1])
    if (!account || !model || accountModelId(account, model) !== id) throw new Error()
    return { account, model }
  } catch { throw new LlmError('Invalid independent account model id', 'NO_ADAPTER') }
}
export function accountAllowsPool(preferences: AccountPreferences | undefined, model: string): boolean {
  return preferences?.poolEnabled !== false && (preferences?.poolModels?.includes(model) ?? true)
}
/** The stream of a call that can only report why it cannot be made. */
async function* failedStream(error: LlmError): AsyncIterable<StreamChunk> { throw error }

/**
 * Efforts let through while no model list is known. DSH checks the session's
 * effort before it starts the stream, and would otherwise end the turn with
 * "unsupported effort" in place of the failed lookup.
 */
const UNVERIFIED_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  .map(effort => ({ id: ReasoningEffortId(effort), name: effortDisplayName(effort) }))

interface Options {
  provider: ProviderId
  adapter: AccountAwareAdapter
  settings: ProviderSettingsStore
  accounts: () => Promise<readonly { key: string; label: string }[]>
  pool: () => PoolAdapter | undefined
  /** Per-account discovery bound (defaults to {@link DISCOVERY_TIMEOUT_MS}; tests shorten it). */
  discoveryTimeoutMs?: number
  /** Usage tracking: told about every request this route serves on one account (pool requests report through the pool). */
  onRequestEnd?: RequestEndObserver
}

/** Keeps the registered route separate from raw adapters and pool member seams. */
export class AccountPreferencesAdapter extends LlmAdapter {
  constructor(private readonly options: Options) { super() }
  override providerInfo(provider: string): LlmProviderInfo {
    const info = this.options.adapter.providerInfo(provider)
    // Native model groups read provider metadata, separately from model names.
    return { ...info, name: this.options.settings.get(this.options.provider).displayName ?? info.name }
  }
  override providerRetryPolicy(provider: string) { return this.options.adapter.providerRetryPolicy(provider) }
  private preference(account: string): AccountPreferences | undefined {
    const accounts = this.options.settings.get(this.options.provider).accounts
    return accounts && Object.hasOwn(accounts, account) ? accounts[account] : undefined
  }
  private models(account: string, label: string, signal?: AbortSignal): Promise<RoutableModels> {
    return withAbortSignal(() => routableModels(
      this.options.adapter, this.options.provider, account, this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS, label,
    ), signal)
  }
  private async requireAccount(account: string, model: string, independent: boolean, signal?: AbortSignal): Promise<void> {
    const entry = (await withAbortSignal(this.options.accounts, signal)).find(({ key }) => key === account)
    const preferences = this.preference(account)
    const unavailable = (): AccountError => new AccountError(
      name => `Account route unavailable: ${model} on ${name}`, this.options.provider, entry?.label ?? account, 'NO_ADAPTER',
    )
    if (entry === undefined
      || (independent ? preferences?.independentEntry !== true
        : !accountAllowsPool(preferences, model))) throw unavailable()
    const { models, failure } = await this.models(account, entry.label, signal)
    const listed = models.some(({ id }) => id === model)
    if (!listed && failure !== undefined) throw failure
    if (!listed
      || (independent ? this.preference(account)?.independentEntry !== true : !accountAllowsPool(this.preference(account), model))) throw unavailable()
  }
  private async fallback(model: string, signal?: AbortSignal): Promise<string> {
    const failures: unknown[] = []
    for (const { key } of await withAbortSignal(this.options.accounts, signal)) {
      try { await this.requireAccount(key, model, false, signal); return key } catch (error) {
        signal?.throwIfAborted()
        failures.push(error)
      }
    }
    throw decisiveFailure(failures) ?? new LlmError(`No eligible account for ${this.options.provider}/${model}`, 'NO_ADAPTER')
  }
  /** Pool-only facade: explicit families/tiers must obey the same policy as auto pools. */
  poolMember(): AccountAwareAdapter {
    const raw = this.options.adapter
    const keyFor = async (account: string | undefined, model: string, signal?: AbortSignal): Promise<string> => {
      if (model.startsWith(ACCOUNT_MODEL_PREFIX)) throw new LlmError('Independent entries cannot be pool members', 'NO_ADAPTER')
      const key = account ?? (await withAbortSignal(this.options.accounts, signal))[0]?.key
      if (!key) throw new LlmError('No account available', 'NO_ADAPTER')
      await this.requireAccount(key, model, false, signal)
      return key
    }
    return new Proxy(raw, { get: (target, property) => {
      if (property === 'streamAccount') return async function* (options: GenerateOptions, account: string) {
        let key: string
        try { key = await keyFor(account, options.model, options.signal) } catch (cause) {
          options.signal?.throwIfAborted()
          if (cause instanceof CatalogUnavailableError || cause instanceof LoginRefusedError) throw cause
          // Skip policy-excluded members without poisoning account health. The
          // pool treats TRANSPORT as switch-without-cooldown; raw is never called.
          throw new LlmError('Pool member unavailable under account preferences', 'TRANSPORT', { cause })
        }
        yield* raw.streamAccount(options, key)
      }
      if (property === 'resolveOwnModel') return async (provider: string, model: string, account?: string) =>
        raw.resolveOwnModel(provider, model, await keyFor(account, model))
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  }
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const result = new Map<string, LlmModelInfo>()
    const catalogs = await Promise.all((await this.options.accounts()).map(async account => ({ ...account, models: await this.models(account.key, account.label).then(({ models }) => models, () => []) })))
    for (const { key, label, models } of catalogs) {
      const preferences = this.preference(key)
      for (const model of models) {
        if (model.id.startsWith(ACCOUNT_MODEL_PREFIX)) continue
        if (accountAllowsPool(preferences, model.id) && this.options.settings.visible(this.options.provider, model.id) && !result.has(model.id)) result.set(model.id, model)
        if (preferences?.independentEntry === true && this.options.settings.visible(this.options.provider, model.id)) {
          const id = accountModelId(key, model.id)
          result.set(id, { ...model, id, name: `${preferences.alias || label} · ${this.options.settings.modelName(this.options.provider, model.id, model.name)}` })
        }
      }
    }
    for (const model of await this.options.pool()?.modelsForProvider(this.options.provider) ?? []) {
      if (model.id.startsWith(ACCOUNT_MODEL_PREFIX) || !this.options.settings.visible(this.options.provider, model.id)) continue
      try { await this.options.pool()!.resolveModel(provider, model.id); result.set(model.id, model) } catch { /* excluded tier */ }
    }
    const priority = (model: LlmModelInfo): number => (model as LlmModelInfo & { priority?: number }).priority ?? Number.MAX_SAFE_INTEGER
    return [...result.values()].map(model => ({ ...model,
      name: this.options.settings.modelName(this.options.provider, model.id, model.name),
    })).sort((left, right) => priority(left) - priority(right))
  }
  override async resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    try {
      return (await this.prepare(provider, id, signal)).model
    } catch (error) { throw withoutAccountNames(error) }
  }
  override async prepareCall(provider: string, id: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    // DSH ends the turn on an error thrown here, whatever its code. Only one
    // raised by a prepared call's stream reaches the route's retry policy, and
    // each retry prepares the call, and so looks the list up, again.
    try {
      const call = await this.prepare(provider, id, signal)
      const prepared: PreparedAdapterCall = { ...call, stream: options => this.outlastRefreshFailure(() => call.stream(options), options.signal) }
      const failure = await withAbortSignal(() => this.unknownCapabilities(id), signal)
      if (failure === undefined) return prepared
      // Efforts come from the model lists, so without one an effort the built-in metadata lacks is unverified.
      const { reasoning } = prepared.model
      const verified = reasoning?.efforts ?? []
      const isVerified = (effort: ReasoningEffortId): boolean => verified.some(entry => entry.id === effort)
      return {
        ...prepared,
        model: {
          ...prepared.model,
          reasoning: { ...reasoning, efforts: [...verified, ...UNVERIFIED_EFFORTS.filter(({ id }) => !isVerified(id))] },
        },
        stream: options => options.reasoningEffort === undefined || isVerified(options.reasoningEffort)
          ? prepared.stream(options) : failedStream(failure),
      }
    } catch (error) {
      if (!(error instanceof CatalogUnavailableError)) throw error
      return { model: { provider, id, name: id, reasoning: { efforts: UNVERIFIED_EFFORTS } }, stream: () => failedStream(error) }
    }
  }
  /** The failed lookup that leaves a model's capabilities unknown: no account that may serve it has a list with it. */
  private async unknownCapabilities(id: string): Promise<LlmError | undefined> {
    const { adapter, provider } = this.options
    const independent = parseAccountModelId(id)
    const model = independent?.model ?? id
    const failures: unknown[] = []
    for (const { key, label } of await this.options.accounts()) {
      if (independent ? key !== independent.account : !accountAllowsPool(this.preference(key), model)) continue
      if ((await adapter.catalogs?.for(key))?.lastKnown()?.some(entry => entry.id === model)) return undefined
      failures.push(await catalogFailure(adapter, provider, key, label))
    }
    return decisiveFailure(failures)
  }
  private async prepare(provider: string, id: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    signal?.throwIfAborted()
    const independent = parseAccountModelId(id)
    const pool = this.options.pool()
    if (!independent && pool && await withAbortSignal(() => pool.owns(this.options.provider, id), signal)) {
      const prepared = await pool.prepareCall(provider, id, signal)
      return { ...prepared, model: this.present(id, prepared.model) }
    }
    const account = independent?.account ?? await this.fallback(id, signal)
    const model = independent?.model ?? id
    if (independent) await this.requireAccount(account, model, true, signal)
    const info = await withAbortSignal(() => this.options.adapter.resolveOwnModel(provider, model, account), signal)
    const label = independent ? (await withAbortSignal(this.options.accounts, signal)).find(entry => entry.key === account)?.label ?? account : undefined
    const owner = this
    const named = this.present(model, info)
    return {
      model: independent ? { ...named, id, name: `${this.preference(account)?.alias || label} · ${named.name}` } : named,
      async *stream(options) {
        // Keep the capability-bearing account; revoked permission must fail instead of rerouting.
        await owner.requireAccount(account, model, independent !== undefined, options.signal)
        options.signal?.throwIfAborted()
        yield* streamAccountWithReplay(owner.options.adapter, options, account, model, owner.options.onRequestEnd)
      },
    }
  }
  /** Presentation only: routing still uses the original model id. */
  private present(id: string, info: LlmResolvedModelInfo): LlmResolvedModelInfo {
    return { ...info, name: this.options.settings.modelName(this.options.provider, id, info.name) }
  }
  private outlastRefreshFailure(run: () => AsyncIterable<StreamChunk>, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    return this.options.adapter.outlastRefreshFailure?.(run, signal) ?? run()
  }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.outlastRefreshFailure(() => this.streamRoute(options), options.signal)
  }
  private async *streamRoute(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const independent = parseAccountModelId(options.model)
    if (independent) {
      await this.requireAccount(independent.account, independent.model, true, options.signal)
      options.signal?.throwIfAborted()
      yield* streamAccountWithReplay(this.options.adapter, options, independent.account, independent.model, this.options.onRequestEnd)
      return
    }
    const pool = this.options.pool()
    if (pool && await withAbortSignal(() => pool.owns(this.options.provider, options.model), options.signal)) {
      yield* pool.stream(options)
      return
    }
    const account = await this.fallback(options.model, options.signal)
    options.signal?.throwIfAborted()
    yield* streamAccountWithReplay(this.options.adapter, options, account, options.model, this.options.onRequestEnd)
  }
}
