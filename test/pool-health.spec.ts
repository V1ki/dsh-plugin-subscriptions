/**
 * Pool health bookkeeping: failure classification (which error codes switch
 * members, with what cooldown, and which rethrow) and the cooldown registry
 * (expiry, longest-cooldown-wins, per-provider and per-account clear).
 * Records are account-granular: one account's cooldown never parks another
 * account of the same provider.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { llmErrorFromFailure } from '../src/providers/common.js'
import { GOOGLE_ALLOWANCE_LIMIT_CODE } from '../src/providers/google-ai-ultra-errors.js'
import {
  accountKey,
  AUTH_COOLDOWN_MS,
  classifyPoolFailure,
  DEFAULT_QUOTA_COOLDOWN_MS,
  isQuotaCooldownReason,
  MAX_QUOTA_COOLDOWN_MS,
  memberKey,
  PoolHealthRegistry,
  recoveryHintUntil,
  TRANSIENT_COOLDOWN_MS,
} from '../src/providers/pool-health.js'

test('classifyPoolFailure: quota and rate-limit cool the whole account (account-level quota)', () => {
  assert.deepEqual(classifyPoolFailure(new LlmError('quota', 'QUOTA'), 'codex'), {
    action: 'switch',
    cooldownMs: DEFAULT_QUOTA_COOLDOWN_MS,
    reason: 'QUOTA',
    scope: 'account',
  })
  assert.deepEqual(classifyPoolFailure(new LlmError('limited', 'RATE_LIMIT'), 'grok'), {
    action: 'switch',
    cooldownMs: DEFAULT_QUOTA_COOLDOWN_MS,
    reason: 'RATE_LIMIT',
    scope: 'account',
  })
})

test('classifyPoolFailure: claude quota failures stay member-scoped (per-model lanes)', () => {
  assert.deepEqual(classifyPoolFailure(new LlmError('quota', 'QUOTA'), 'claude'), {
    action: 'switch',
    cooldownMs: DEFAULT_QUOTA_COOLDOWN_MS,
    reason: 'QUOTA',
    scope: 'member',
  })
})

test('classifyPoolFailure: the provider retry-after wins over the default cooldown', () => {
  const error = new LlmError('slow down', 'RATE_LIMIT', { providerRetryAfterMs: 42_000 })
  assert.deepEqual(classifyPoolFailure(error, 'codex'), {
    action: 'switch',
    cooldownMs: 42_000,
    reason: 'RATE_LIMIT',
    scope: 'account',
  })
})

test('classifyPoolFailure: a disclosed window reset caps internal cooldown while preserving genuine retry hint', () => {
  // The reported case: a weekly-window 429 carried a ~41 h reset, which used to
  // park the whole account for that exact span on the strength of ONE response.
  const longResetMs = 41 * 3_600_000
  const error = new LlmError('usage limit reached', 'RATE_LIMIT', { providerRetryAfterMs: longResetMs })
  const action = classifyPoolFailure(error, 'codex')
  assert.deepEqual(action, {
    action: 'switch',
    cooldownMs: MAX_QUOTA_COOLDOWN_MS,
    retryAfterMs: longResetMs,
    reason: 'RATE_LIMIT',
    scope: 'account',
  })
  assert.ok(MAX_QUOTA_COOLDOWN_MS < longResetMs)
  // Model-scoped providers (Claude) honour their disclosed reset uncapped.
  assert.deepEqual(classifyPoolFailure(error, 'claude'), {
    action: 'switch',
    cooldownMs: longResetMs,
    reason: 'RATE_LIMIT',
    scope: 'member',
  })
  // Under the cap the provider's own shorter hint is honoured without an override.
  assert.deepEqual(
    classifyPoolFailure(new LlmError('slow', 'RATE_LIMIT', { providerRetryAfterMs: 90_000 }), 'codex'),
    { action: 'switch', cooldownMs: 90_000, reason: 'RATE_LIMIT', scope: 'account' },
  )
})

test('classifyPoolFailure: Google monthly allowance cools the account only with a reset hint', () => {
  const failure = { message: 'monthly allowance', code: GOOGLE_ALLOWANCE_LIMIT_CODE }
  const error = llmErrorFromFailure({ ...failure, providerRetryAfterMs: 330_000 })
  assert.deepEqual(classifyPoolFailure(error, 'google-ai-ultra'), {
    action: 'switch', cooldownMs: 330_000, reason: GOOGLE_ALLOWANCE_LIMIT_CODE, scope: 'account',
  })
  assert.deepEqual(classifyPoolFailure(llmErrorFromFailure(failure), 'google-ai-ultra'), { action: 'switch' })
  const resetMs = 7 * 86_400_000
  assert.deepEqual(classifyPoolFailure(llmErrorFromFailure({ ...failure, providerRetryAfterMs: resetMs }), 'google-ai-ultra'), {
    action: 'switch', cooldownMs: resetMs, reason: GOOGLE_ALLOWANCE_LIMIT_CODE, scope: 'account',
  })
  assert.equal(isQuotaCooldownReason(GOOGLE_ALLOWANCE_LIMIT_CODE), false)
})

test('classifyPoolFailure: auth failures park the account until re-login', () => {
  for (const code of ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'] as const) {
    assert.deepEqual(classifyPoolFailure(new LlmError('denied', code), 'claude'), {
      action: 'switch',
      cooldownMs: AUTH_COOLDOWN_MS,
      reason: code,
      scope: 'account',
    })
  }
})

test('classifyPoolFailure: transient server failures cool the member briefly', () => {
  for (const code of ['SERVER', 'TIMEOUT'] as const) {
    assert.deepEqual(classifyPoolFailure(new LlmError('oops', code), 'codex'), {
      action: 'switch',
      cooldownMs: TRANSIENT_COOLDOWN_MS,
      reason: code,
      scope: 'member',
    })
  }
})

test('classifyPoolFailure: transport failures switch without a health record', () => {
  assert.deepEqual(classifyPoolFailure(new LlmError('dns', 'TRANSPORT'), 'codex'), { action: 'switch' })
})

test('classifyPoolFailure: an empty completion switches without a health record', () => {
  assert.deepEqual(classifyPoolFailure(new LlmError('empty', 'EMPTY_RESPONSE'), 'codex'), { action: 'switch' })
})

test('classifyPoolFailure: plan/model availability switches the member', () => {
  for (const code of ['HTTP_402', 'HTTP_404'] as const) {
    assert.deepEqual(classifyPoolFailure(new LlmError('unavailable', code), 'codex'), {
      action: 'switch',
      cooldownMs: TRANSIENT_COOLDOWN_MS,
      reason: code,
      scope: 'member',
    })
  }
})

test('classifyPoolFailure: request-fault and unknown failures rethrow', () => {
  for (const code of ['CONTEXT_WINDOW_EXCEEDED', 'ABORTED', 'HTTP_400'] as const) {
    assert.deepEqual(classifyPoolFailure(new LlmError('bad request', code), 'codex'), { action: 'throw' })
  }
  assert.deepEqual(classifyPoolFailure(new Error('plain'), 'codex'), { action: 'throw' })
  assert.deepEqual(classifyPoolFailure('string failure', 'codex'), { action: 'throw' })
})

test('PoolHealthRegistry: members cool down and recover on expiry', () => {
  const registry = new PoolHealthRegistry()
  const key = memberKey('codex', 'a1', 'gpt-5.4')
  assert.equal(registry.isAvailable(key, 1000), true)
  registry.markUnavailable(key, 5000, 'QUOTA', 1000)
  assert.equal(registry.isAvailable(key, 5999), false)
  assert.equal(registry.isAvailable(key, 6000), true)
})

test('PoolHealthRegistry: a longer existing cooldown wins', () => {
  const registry = new PoolHealthRegistry()
  const key = memberKey('claude', 'a1', 'claude-sonnet-5')
  registry.markUnavailable(key, 10_000, 'QUOTA', 0)
  registry.markUnavailable(key, 1000, 'SERVER', 0)
  assert.equal(registry.isAvailable(key, 5000), false)
  assert.equal(registry.isAvailable(key, 10_000), true)
})

test('PoolHealthRegistry: an account-wide record parks every member of the account only', () => {
  const registry = new PoolHealthRegistry()
  registry.markUnavailable(accountKey('codex', 'a1'), 60_000, 'RATE_LIMIT', 0)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'gpt-5.4', 1000), false)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'gpt-5.4-mini', 1000), false)
  // Another account of the same provider and other providers are untouched.
  assert.equal(registry.isMemberAvailable('codex', 'a2', 'gpt-5.4', 1000), true)
  assert.equal(registry.isMemberAvailable('claude', 'a1', 'claude-sonnet-5', 1000), true)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'gpt-5.4', 60_000), true)
})

test('PoolHealthRegistry: earliestRecovery reports the soonest expiry among the given keys', () => {
  const registry = new PoolHealthRegistry()
  const keys = new Set([memberKey('codex', 'a1', 'a'), memberKey('claude', 'a1', 'b')])
  assert.equal(registry.earliestRecovery(keys, 0), undefined)
  registry.markUnavailable(memberKey('codex', 'a1', 'a'), 9000, 'QUOTA', 0)
  registry.markUnavailable(memberKey('claude', 'a1', 'b'), 3000, 'QUOTA', 0)
  assert.equal(registry.earliestRecovery(keys, 0), 3000)
  // Expired records are dropped, not reported.
  assert.equal(registry.earliestRecovery(keys, 5000), 9000)
})

test('PoolHealthRegistry: earliestRecovery ignores records outside the given keys', () => {
  const registry = new PoolHealthRegistry()
  registry.markUnavailable(memberKey('grok', 'a1', 'other-pool-member'), 1000, 'QUOTA', 0)
  registry.markUnavailable(memberKey('codex', 'a1', 'a'), 9000, 'QUOTA', 0)
  const keys = new Set([memberKey('codex', 'a1', 'a'), accountKey('codex', 'a1')])
  // The unrelated pool's sooner recovery must not shape this pool's hint.
  assert.equal(registry.earliestRecovery(keys, 0), 9000)
})

test('PoolHealthRegistry: earliestRecoveryRecord names the key and the reason that parked it', () => {
  const registry = new PoolHealthRegistry()
  const keys = new Set([memberKey('codex', 'a1', 'a'), accountKey('codex', 'a2')])
  assert.equal(registry.earliestRecoveryRecord(keys, 0), undefined)
  registry.markUnavailable(memberKey('codex', 'a1', 'a'), 9000, 'SERVER', 0)
  registry.markUnavailable(accountKey('codex', 'a2'), 3000, 'AUTH', 0)
  assert.deepEqual(registry.earliestRecoveryRecord(keys, 0), {
    key: accountKey('codex', 'a2'), unavailableUntil: 3000, reason: 'AUTH',
  })
  assert.deepEqual(registry.earliestRecoveryRecord(keys, 5000), {
    key: memberKey('codex', 'a1', 'a'), unavailableUntil: 9000, reason: 'SERVER',
  })
})

test('PoolHealthRegistry: clear drops one account, or the whole provider when no account is given', () => {
  const registry = new PoolHealthRegistry()
  registry.markUnavailable(memberKey('codex', 'a1', 'a'), 60_000, 'AUTH', 0)
  registry.markUnavailable(accountKey('codex', 'a1'), 60_000, 'AUTH', 0)
  registry.markUnavailable(memberKey('codex', 'a2', 'a'), 60_000, 'AUTH', 0)
  registry.markUnavailable(memberKey('claude', 'a1', 'c'), 60_000, 'AUTH', 0)
  registry.clear('codex', 'a1')
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'a', 0), true)
  assert.equal(registry.isMemberAvailable('codex', 'a2', 'a', 0), false)
  registry.clear('codex')
  assert.equal(registry.isMemberAvailable('codex', 'a2', 'a', 0), true)
  assert.equal(registry.isMemberAvailable('claude', 'a1', 'c', 0), false)
})

test('isQuotaCooldownReason: only window-shaped failures may be re-checked against usage', () => {
  assert.equal(isQuotaCooldownReason('RATE_LIMIT'), true)
  assert.equal(isQuotaCooldownReason('QUOTA'), true)
  for (const reason of ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'ACCOUNT_SUSPENDED', 'SERVER', 'TIMEOUT']) {
    assert.equal(isQuotaCooldownReason(reason), false, `${reason} is a verdict about the account, not a window`)
  }
})

test('PoolHealthRegistry: blockingRecords reports the live records that hold a member out', () => {
  const registry = new PoolHealthRegistry()
  assert.deepEqual(registry.blockingRecords('codex', 'a1', 'm', 0), [])
  registry.markUnavailable(accountKey('codex', 'a1'), 45 * 3_600_000, 'RATE_LIMIT', 0)
  assert.deepEqual(registry.blockingRecords('codex', 'a1', 'm', 1000), [
    { key: accountKey('codex', 'a1'), unavailableUntil: 45 * 3_600_000, reason: 'RATE_LIMIT' },
  ])
  // An expired record is dropped rather than reported.
  assert.deepEqual(registry.blockingRecords('codex', 'a1', 'm', 45 * 3_600_000), [])
  // Another account's records are never reported for this member.
  registry.markUnavailable(accountKey('codex', 'a2'), 60_000, 'AUTH', 0)
  assert.deepEqual(registry.blockingRecords('codex', 'a1', 'm', 0), [])
})

test('PoolHealthRegistry: clearQuotaCooldowns isolates per-model records and keeps non-quota verdicts', () => {
  const registry = new PoolHealthRegistry()
  registry.markUnavailable(accountKey('codex', 'a1'), 45 * 3_600_000, 'RATE_LIMIT', 0)
  registry.markUnavailable(memberKey('codex', 'a1', 'm'), 30 * 3_600_000, 'QUOTA', 0)
  registry.markUnavailable(memberKey('codex', 'a1', 'n'), 60_000, 'SERVER', 0)
  registry.markUnavailable(accountKey('codex', 'a2'), 45 * 3_600_000, 'RATE_LIMIT', 0)
  // Account-only clear leaves per-model records isolated.
  assert.equal(registry.clearQuotaCooldowns('codex', 'a1'), 1)
  assert.equal(registry.isAvailable(accountKey('codex', 'a1'), 1000), true)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'm', 1000), false, 'per-model record stays isolated without model arg')
  assert.equal(registry.clearQuotaCooldowns('codex', 'a1', 'm'), 1)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'm', 1000), true)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'n', 1000), false, 'the server park survives')
  assert.equal(registry.isMemberAvailable('codex', 'a2', 'm', 1000), false, 'the other account is untouched')
  assert.equal(registry.clearQuotaCooldowns('codex', 'a1', 'm'), 0, 'idempotent once nothing quota-shaped remains')

  // Claude per-model cooldowns stay isolated from sibling models and AUTH blocks.
  registry.markUnavailable(memberKey('claude', 'a1', 'claude-opus-5'), 4 * 3_600_000, 'RATE_LIMIT', 0)
  registry.markUnavailable(memberKey('claude', 'a1', 'claude-sonnet-5'), 2 * 3_600_000, 'RATE_LIMIT', 0)
  registry.markUnavailable(accountKey('claude', 'a1'), AUTH_COOLDOWN_MS, 'AUTH', 0)
  assert.equal(registry.clearQuotaCooldowns('claude', 'a1', 'claude-sonnet-5'), 1)
  assert.equal(registry.isAvailable(memberKey('claude', 'a1', 'claude-sonnet-5'), 1000), true)
  assert.equal(registry.isAvailable(memberKey('claude', 'a1', 'claude-opus-5'), 1000), false, 'sibling model record survives')
  assert.equal(registry.isAvailable(accountKey('claude', 'a1'), 1000), false, 'AUTH record survives')
})

test('PoolHealthRegistry: capped internal cooldown keeps genuine retryUntil for earliestRecovery', () => {
  const registry = new PoolHealthRegistry()
  const a1 = accountKey('codex', 'a1')
  const a2 = accountKey('codex', 'a2')
  registry.markUnavailable(a1, MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', 0, { retryAfterMs: 41 * 3_600_000 })
  registry.markUnavailable(a2, MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', 0, { retryAfterMs: 2 * 3_600_000 })
  const keys = new Set([a1, a2])
  const earliest = registry.earliestRecoveryRecord(keys, 1000)
  assert.deepEqual(earliest, {
    key: a2,
    unavailableUntil: MAX_QUOTA_COOLDOWN_MS,
    retryUntil: 2 * 3_600_000,
    reason: 'RATE_LIMIT',
  })
  assert.equal(recoveryHintUntil(earliest!), 2 * 3_600_000)
  assert.equal(registry.earliestRecovery(keys, 1000), 2 * 3_600_000)
  // Internal cooldown still expires after MAX_QUOTA_COOLDOWN_MS so the pool can re-probe.
  assert.equal(registry.isAvailable(a1, MAX_QUOTA_COOLDOWN_MS - 1), false)
  assert.equal(registry.isAvailable(a1, MAX_QUOTA_COOLDOWN_MS), true)
})

test('PoolHealthRegistry: reconcilableQuotaRecord and releaseQuotaRecord enforce policy and CAS', () => {
  const registry = new PoolHealthRegistry()
  // Short Retry-After and default burst backoff are NOT reconcilable.
  registry.markUnavailable(accountKey('codex', 'short'), 90_000, 'RATE_LIMIT', 1000)
  registry.markUnavailable(accountKey('codex', 'burst'), DEFAULT_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', 1000)
  registry.markUnavailable(accountKey('codex', 'cap'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', 1000)
  assert.equal(registry.reconcilableQuotaRecord('codex', 'short', 'm', 1000), undefined)
  assert.equal(registry.reconcilableQuotaRecord('codex', 'burst', 'm', 1000), undefined)
  assert.equal(registry.reconcilableQuotaRecord('codex', 'cap', 'm', 1000), undefined)

  // A long Claude per-model reset IS reconcilable; non-quota account verdicts are NOT.
  registry.markUnavailable(memberKey('claude', 'c1', 'claude-opus-5'), 4 * 3_600_000, 'RATE_LIMIT', 1000)
  registry.markUnavailable(accountKey('google-ai-ultra', 'g1'), 7 * 86_400_000, GOOGLE_ALLOWANCE_LIMIT_CODE, 1000)
  registry.markUnavailable(accountKey('codex', 'auth'), AUTH_COOLDOWN_MS, 'AUTH', 1000)
  assert.equal(registry.reconcilableQuotaRecord('claude', 'c1', 'claude-opus-5', 1000)?.key, memberKey('claude', 'c1', 'claude-opus-5'))
  assert.equal(registry.reconcilableQuotaRecord('google-ai-ultra', 'g1', 'gemini', 1000), undefined)
  assert.equal(registry.reconcilableQuotaRecord('codex', 'auth', 'm', 1000), undefined)

  // Long account-wide quota park IS reconcilable, unless also blocked by a member record.
  registry.markUnavailable(accountKey('codex', 'long'), MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', 1000, {
    retryAfterMs: 41 * 3_600_000,
  })
  const captured = registry.reconcilableQuotaRecord('codex', 'long', 'm', 1000)
  assert.ok(captured !== undefined)
  assert.equal(captured.key, accountKey('codex', 'long'))
  assert.equal(captured.recordedAt, 1000)

  // A newer block written to the same key invalidates the captured id (CAS protects it).
  registry.markUnavailable(accountKey('codex', 'long'), AUTH_COOLDOWN_MS, 'AUTH', 2000)
  assert.equal(registry.releaseQuotaRecord(captured.key, captured.id), false)
  assert.equal(registry.coolingRecord(captured.key, 2000)?.reason, 'AUTH')
})

test('PoolHealthRegistry: overlapping short and long hints respect the short backoff in either order', () => {
  for (const longFirst of [true, false]) {
    const registry = new PoolHealthRegistry()
    const key = accountKey('codex', 'a1')
    const long = () => registry.markUnavailable(key, MAX_QUOTA_COOLDOWN_MS, 'RATE_LIMIT', 0, { retryAfterMs: 41 * 3_600_000 })
    const short = () => registry.markUnavailable(key, 90_000, 'RATE_LIMIT', 0)
    if (longFirst) {
      long()
      const captured = registry.reconcilableQuotaRecord('codex', 'a1', 'm', 0)
      assert.ok(captured)
      short()
      assert.equal(registry.releaseQuotaRecord(key, captured.id), false)
    } else {
      short()
      long()
    }
    assert.equal(registry.reconcilableQuotaRecord('codex', 'a1', 'm', 89_999), undefined)
    assert.ok(registry.reconcilableQuotaRecord('codex', 'a1', 'm', 90_000))
    assert.equal(registry.earliestRecovery(new Set([key]), 90_000), 41 * 3_600_000)
  }
})

const SECOND = 1_000
const HOUR = 3_600_000
interface Block { key: string; ms: number; reason: string; retryAfterMs?: number }
/** What a failed token refresh leaves behind: one model for a while, or the account until a new login. */
const refreshBlocks = (provider: 'claude' | 'codex'): Block[] => [
  { key: memberKey(provider, 'a1', 'm'), ms: 60 * SECOND, reason: 'TRANSPORT' },
  { key: memberKey(provider, 'a1', 'm'), ms: 300 * SECOND, reason: 'TRANSPORT' },
  { key: accountKey(provider, 'a1'), ms: AUTH_COOLDOWN_MS, reason: 'INVALID_CREDENTIAL' },
]
/** Blocks with another cause. Claude meters each model, the others the account; a wait of up to five minutes is always served. */
const OTHER_BLOCKS: { provider: 'claude' | 'codex'; block: Block }[] = [
  ...[30 * SECOND, 90 * SECOND, 4 * HOUR].map(ms => ({ provider: 'claude' as const, block: { key: memberKey('claude', 'a1', 'm'), ms, reason: 'RATE_LIMIT' } })),
  { provider: 'codex', block: { key: accountKey('codex', 'a1'), ms: 90 * SECOND, reason: 'RATE_LIMIT' } },
  { provider: 'codex', block: { key: accountKey('codex', 'a1'), ms: MAX_QUOTA_COOLDOWN_MS, reason: 'QUOTA', retryAfterMs: 41 * HOUR } },
  { provider: 'codex', block: { key: accountKey('codex', 'a1'), ms: AUTH_COOLDOWN_MS, reason: 'AUTH' } },
  { provider: 'codex', block: { key: memberKey('codex', 'a1', 'm'), ms: TRANSIENT_COOLDOWN_MS, reason: 'SERVER' } },
  { provider: 'codex', block: { key: memberKey('codex', 'a1', 'm'), ms: TRANSIENT_COOLDOWN_MS, reason: 'TIMEOUT' } },
]
/** The second block is recorded this long after the first. */
const GAP_MS = 10 * SECOND
/** Before and after the end of every block above, whether it was recorded first or second. */
const INSTANTS = [0, 30, 60, 90, 300, 3_600, 4 * 3_600, 24 * 3_600].flatMap(end => [end * SECOND + GAP_MS / 2, end * SECOND + GAP_MS]).slice(1)

/** Everything a pool reads about account a1, over time. */
const observe = (registry: PoolHealthRegistry, provider: 'claude' | 'codex') => INSTANTS.map(now => ({ now, ...Object.fromEntries(['m', 'n'].map(model => [model, {
  blocks: registry.blockingRecords(provider, 'a1', model, now), mayAskUsage: registry.reconcilableQuotaRecord(provider, 'a1', model, now) !== undefined,
}])) }))

for (const { provider, block } of OTHER_BLOCKS) {
  test(`PoolHealthRegistry: a renewed login leaves ${provider}'s ${block.reason} of ${block.ms / SECOND} s as if no refresh had failed`, () => {
    for (const refresh of refreshBlocks(provider)) for (const refreshFirst of [true, false]) {
      const context = `${refresh.reason} of ${refresh.ms / SECOND} s, recorded ${refreshFirst ? 'before' : 'after'} it`
      /** A registry with the given blocks, each recorded at its own time. */
      const recorded = (blocks: Block[]) => {
        const registry = new PoolHealthRegistry()
        for (const [index, item] of (refreshFirst ? [refresh, block] : [block, refresh]).entries()) {
          if (!blocks.includes(item)) continue
          registry.markUnavailable(item.key, item.ms, item.reason, index * GAP_MS, {
            ...item === refresh ? { refresh: true } : {}, ...item.retryAfterMs === undefined ? {} : { retryAfterMs: item.retryAfterMs },
          })
        }
        return registry
      }
      const blocked = (registry: PoolHealthRegistry) => INSTANTS.filter(now => !registry.isMemberAvailable(provider, 'a1', 'm', now))
      const [both, ...alone] = [[block, refresh], [block], [refresh]].map(blocks => blocked(recorded(blocks)))
      assert.deepEqual(both, INSTANTS.filter(now => alone.some(instants => instants.includes(now))), `both blocks hold: ${context}`)
      const registry = recorded([block, refresh])
      registry.clearRefreshBlocks(provider, 'a1')
      assert.deepEqual(observe(registry, provider), observe(recorded([block]), provider), context)
    }
  })
}

test('PoolHealthRegistry: a renewed login lifts the refresh blocks of its account in every model, and of no other account', () => {
  const registry = new PoolHealthRegistry()
  const others = [['claude', 'a2'], ['claude', 'a10'], ['codex', 'a1']] as const
  for (const [provider, account] of [['claude', 'a1'], ...others] as const) {
    for (const model of ['m', 'n']) registry.markUnavailable(memberKey(provider, account, model), 60_000, 'TRANSPORT', 0, { refresh: true })
  }
  registry.markUnavailable(accountKey('claude', 'a1'), AUTH_COOLDOWN_MS, 'INVALID_CREDENTIAL', 0, { refresh: true })
  for (let renewal = 0; renewal < 2; renewal++) registry.clearRefreshBlocks('claude', 'a1')
  for (const model of ['m', 'n']) {
    assert.equal(registry.isMemberAvailable('claude', 'a1', model, 0), true)
    for (const [provider, account] of others) assert.equal(registry.isMemberAvailable(provider, account, model, 0), false, `${provider}/${account}`)
  }
})

test('PoolHealthRegistry: a login change and the Settings switch drop refresh blocks together with the rest', () => {
  for (const drop of [
    (registry: PoolHealthRegistry) => { registry.clear('claude', 'a1') },
    (registry: PoolHealthRegistry) => { for (const enabled of [false, true]) registry.setEnabled(enabled) },
  ]) {
    const registry = new PoolHealthRegistry()
    const key = memberKey('claude', 'a1', 'm')
    registry.markUnavailable(key, 4 * HOUR, 'RATE_LIMIT', 0)
    registry.markUnavailable(key, 60_000, 'TRANSPORT', 0, { refresh: true })
    drop(registry)
    assert.deepEqual(registry.blockingRecords('claude', 'a1', 'm', 0), [])
    registry.clearRefreshBlocks('claude', 'a1')
    assert.deepEqual(registry.blockingRecords('claude', 'a1', 'm', 0), [], 'nothing comes back')
  }
})

test('PoolHealthRegistry: a disabled registry parks nothing, member- or account-wide', () => {
  const registry = new PoolHealthRegistry({ enabled: false })
  registry.markUnavailable(memberKey('codex', 'a1', 'm'), TRANSIENT_COOLDOWN_MS, 'SERVER', 0)
  registry.markUnavailable(accountKey('codex', 'a2'), AUTH_COOLDOWN_MS, 'AUTH', 0)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'm', 0), true, 'a transient failure parks nothing')
  assert.equal(registry.isMemberAvailable('codex', 'a2', 'm', 0), true, 'an account-wide failure parks nothing')
  assert.equal(
    registry.earliestRecoveryRecord(new Set([memberKey('codex', 'a1', 'm'), accountKey('codex', 'a2')]), 0),
    undefined,
    'no recovery hint exists when nothing was recorded',
  )
})

test('PoolHealthRegistry: the Settings switch clears existing cooldowns and records no more', () => {
  const registry = new PoolHealthRegistry()
  registry.markUnavailable(memberKey('codex', 'a1', 'm'), TRANSIENT_COOLDOWN_MS, 'SERVER', 0)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'm', 0), false)
  registry.setEnabled(false)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'm', 0), true, 'disabling releases what was already parked')
  registry.markUnavailable(memberKey('codex', 'a1', 'm'), TRANSIENT_COOLDOWN_MS, 'SERVER', 0)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'm', 0), true, 'and records nothing afterwards')
  registry.setEnabled(true)
  registry.markUnavailable(memberKey('codex', 'a1', 'm'), TRANSIENT_COOLDOWN_MS, 'SERVER', 0)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'm', 0), false, 're-enabling restores isolation')
})
