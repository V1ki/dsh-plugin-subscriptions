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
import { ACCOUNT_SUSPENDED_CODE } from '../src/providers/common.js'
import {
  accountKey,
  AUTH_COOLDOWN_MS,
  classifyPoolFailure,
  DEFAULT_QUOTA_COOLDOWN_MS,
  isQuotaCooldownReason,
  MAX_QUOTA_COOLDOWN_MS,
  memberKey,
  PoolHealthRegistry,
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

test('classifyPoolFailure: an Antigravity quota parks only the exhausted model', () => {
  // One model's 35-hour quota reset must not park the account's other models.
  const error = new LlmError('quota', 'RATE_LIMIT', { providerRetryAfterMs: 35 * 3_600_000 })
  assert.deepEqual(classifyPoolFailure(error, 'antigravity'), {
    action: 'switch',
    cooldownMs: 35 * 3_600_000,
    reason: 'RATE_LIMIT',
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

test('classifyPoolFailure: a disclosed window reset is capped instead of parking for days', () => {
  // The reported case: a weekly-window 429 carried a ~41 h reset, which used to
  // park the whole account for that exact span on the strength of ONE response.
  const error = new LlmError('usage limit reached', 'RATE_LIMIT', { providerRetryAfterMs: 41 * 3_600_000 })
  const action = classifyPoolFailure(error, 'codex')
  assert.equal(action.action, 'switch')
  assert.ok('cooldownMs' in action)
  assert.equal(action.cooldownMs, MAX_QUOTA_COOLDOWN_MS)
  assert.ok(MAX_QUOTA_COOLDOWN_MS < 41 * 3_600_000)
  // Under the cap the provider's own shorter hint is still honoured exactly.
  const short = classifyPoolFailure(new LlmError('slow', 'RATE_LIMIT', { providerRetryAfterMs: 90_000 }), 'codex')
  assert.ok('cooldownMs' in short)
  assert.equal(short.cooldownMs, 90_000)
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

test('classifyPoolFailure: a suspended account parks the whole account like an auth failure', () => {
  // A terms-of-service ban is permanent and account-wide: retrying the member can
  // never succeed, so the pool must switch away from every model on it, while the
  // verdict is not a credential fault and keeps its own reason on the record.
  const error = new LlmError('account suspended', ACCOUNT_SUSPENDED_CODE)
  assert.equal(error.code, 'ACCOUNT_SUSPENDED')
  assert.deepEqual(classifyPoolFailure(error, 'antigravity'), {
    action: 'switch',
    cooldownMs: AUTH_COOLDOWN_MS,
    reason: 'ACCOUNT_SUSPENDED',
    scope: 'account',
  })
  // The suspension outranks the model-scoped lane Antigravity uses for quotas.
  assert.deepEqual(classifyPoolFailure(error, 'claude'), {
    action: 'switch',
    cooldownMs: AUTH_COOLDOWN_MS,
    reason: 'ACCOUNT_SUSPENDED',
    scope: 'account',
  })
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

test('PoolHealthRegistry: clearQuotaCooldowns drops quota parks and keeps account verdicts', () => {
  const registry = new PoolHealthRegistry()
  registry.markUnavailable(accountKey('codex', 'a1'), 45 * 3_600_000, 'RATE_LIMIT', 0)
  registry.markUnavailable(memberKey('codex', 'a1', 'm'), 30 * 3_600_000, 'QUOTA', 0)
  registry.markUnavailable(memberKey('codex', 'a1', 'n'), 60_000, 'SERVER', 0)
  registry.markUnavailable(accountKey('codex', 'a2'), 45 * 3_600_000, 'RATE_LIMIT', 0)
  assert.equal(registry.clearQuotaCooldowns('codex', 'a1'), 2, 'both quota records are released')
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'm', 1000), true)
  assert.equal(registry.isMemberAvailable('codex', 'a1', 'n', 1000), false, 'the server park survives')
  assert.equal(registry.isMemberAvailable('codex', 'a2', 'm', 1000), false, 'the other account is untouched')
  assert.equal(registry.clearQuotaCooldowns('codex', 'a1'), 0, 'idempotent once nothing quota-shaped remains')
})
