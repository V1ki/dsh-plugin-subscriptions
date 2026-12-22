# Model Pools, Credit Fallback, and Rate-Limit Handling

English | [中文](./pool-and-rate-limits.zh.md) · [Docs](./README.md) · [README](../README.md)

This document describes how `PoolAdapter` selects accounts, handles quota exhaustion and Codex purchased credits, classifies failures into cooldowns, parses provider 429 reset signals, and guards manual Codex reset-card redemptions.

For image tool scheduling (which is independent of chat model pools), see [Image account scheduling](./image-account-pool.md). For per-account pool allowlists and independent account model entries, see [Account and model management](./account-management.md).

## Account Pools, Families, and Tiers

When a provider has two or more logged-in accounts and `pool.enabled` + `pool.autoAccounts` are enabled, the model picker presents the **union** of every eligible account's catalog (deduplicated by model ID):

- **Shared models** (listed by ≥2 accounts) fail over across those accounts with per-session stickiness.
- **Account-only models** (listed by 1 account) route directly to that account while still appearing in the picker even if it is not the default account.
- **Explicit `pool.families`** replace the automatic member list for a specific catalog model (same provider only; cross-provider entries are ignored).
- **Optional `pool.tiers`** add extra picker entries with heterogeneous (cross-model or cross-provider) member lists under the first member's provider.
- **Conservative capability intersection**: `resolveModel` intersects members' `contextWindow` (minimum), `defaultMaxTokens` (minimum), `reasoning.efforts` (common subset), and `inputModalities` (common subset) so requests remain valid after failover.

### Account Key Resolution (`pool.families` / `pool.tiers`)

- Omitting `account` resolves to the provider's current default account.
- For Claude, Grok, Copilot, and Google AI Ultra, `account` is the stable account key (typically email or login name).
- For **Codex**, canonical account keys include both workspace and user (`["<workspace-id>","user","<user-id>"]`). In config, you may pin the canonical key, the login email, or a bare workspace ID (when only one user of that workspace is logged in). Ambiguous references resolve to nothing rather than guessing an account.

## Selection Strategies and Quota Tiers

Every strategy first filters out members whose adapter is unavailable, that are cooling down in `PoolHealthRegistry`, or that are **exhausted** (`usedPercent >= 100` on an applicable window with no spendable Codex credits).

When **all** currently usable members are exhausted and none has spendable credits, no request is sent (preventing silent spend), and the session [waits for the next reset](#when-every-account-is-exhausted).

### Credit-Funded Tier (`creditFunded`)

For Codex accounts (`src/providers/pool-usage.ts`, `codexCreditsFunded`):

- An account with an applicable window at `>= 100%` stays eligible **only** when `credits` indicates spendable balance: `overageLimitReached !== true` AND (`unlimited === true`, or finite `Number(balance) > 0`, or `balance === undefined && hasCredits === true`).
- Eligible members are partitioned into two priority tiers across **all** strategies:
  1. **Included quota** (`creditFunded !== true`): every account with remaining included subscription quota (including `95%–99%` near-full accounts).
  2. **Credit-funded fallback** (`creditFunded === true`): accounts at `>= 100%` with spendable Codex credits. These always rank **after** every account that still has included quota.

### Strategy Comparison

| Strategy | Ranking Formula | Near-Full (`95%–<100%`) | Session Stickiness |
| --- | --- | --- | --- |
| `priority` | Configured/default pool order within `included`, then `creditFunded`. | Treated like other `included` members. | Keeps the sticky member unless it is cooling, exhausted, or `stickySpendsCredits` is true (`sticky` is `creditFunded` while any `included` member exists). |
| `quota_aware` *(default)* | Required burn rate: `max(remaining / timeUntilReset)` across applicable windows (fraction per ms). Missing `resetsAt` falls back to `5h` / `7d` / `30d` horizons; unmeasured providers (e.g., Copilot) score `0`. | Deferred into `nearFull` behind `< 95%` (`scored`) members, ranked by urgency, and always ahead of `creditFunded`. | Within `scored`, sticky holds unless `bestUrgency > stickyUrgency * switchMargin` (default `2`). When `scored` is empty, sticky holds inside `quotaFull` (`[...nearFull, ...creditFunded]`) **only** when `!stickySpendsCredits` — so a sticky `creditFunded` account yields to a `95%–99%` included-quota account, while staying sticky once all included quota is exhausted. |
| `quota_normalized` | Dimensionless relative pacing: `remaining / clamp(timeLeft / durationMs, 0.001, 1)`. When `durationMs` or `resetsAt` is absent, falls back to `remaining` alone without guessing a window length. | Same `95%` near-full tier, `100%` exclusion, and `creditFunded` last-resort tier as `quota_aware`. | Same hysteresis and `!stickySpendsCredits` rules as `quota_aware`. |

Notes on stickiness and telemetry:

- Stickiness is tracked in memory per `sessionId|poolId` (LRU-bounded at `1000` entries) and updates only after a member emits its first non-usage content chunk.
- `PoolUsageTracker` caches snapshots for `5 minutes` (stale-while-revalidate for healthy members). Exhausted and `creditFunded` snapshots block on refresh once expired so a reset or depleted balance takes effect on the next call. Fetch failures enter a negative-cache cooldown while preserving prior known exhaustion or `creditFunded` status until a live refresh succeeds.

## Failure Classification and Cooldowns

Failover only occurs **before** the first content chunk is yielded (leading `usage` chunks are buffered). Cooldowns live in memory (`PoolHealthRegistry`, `src/providers/pool-health.ts`) and reset on restart or auth changes (login/logout clears that account's records).

| Failure Code | Action | Cooldown Duration | Scope |
| --- | --- | --- | --- |
| `QUOTA`, `RATE_LIMIT` | Switch & expire usage cache | Provider `retry-after` / reset hint, else `5m` (`DEFAULT_QUOTA_COOLDOWN_MS`). The pool skips an entire account for at most one hour. | **Member** for `claude` (model-scoped quotas, uncapped, [can end early](#when-a-cooldown-can-end-early)); **Account** for other providers. |
| `GOOGLE_AI_ULTRA_ALLOWANCE_LIMIT` | Switch | Google's reported reset delay, when available | **Account** (all Gemini models on that account) |
| `ACCOUNT_SUSPENDED` | Switch | `24h` (`AUTH_COOLDOWN_MS`) | Account |
| `AUTH`, `INVALID_CREDENTIAL`, `MISSING_CREDENTIAL` | Switch | `24h` (`AUTH_COOLDOWN_MS`, cleared immediately on re-login) | Account |
| `SERVER` | Switch | `60s` (`TRANSIENT_COOLDOWN_MS`); Codex honors SSE overload `retry-after` when disclosed | Member |
| `TIMEOUT`, `HTTP_402`, `HTTP_404` | Switch | `60s` (`TRANSIENT_COOLDOWN_MS`) | Member |
| Token refresh failed for now (`TRANSPORT`) | Switch | `60s`, or the token endpoint's `retry-after` up to `5m` ([details](#when-a-token-refresh-fails)) | Member |
| `EMPTY_RESPONSE`, other `TRANSPORT` | Switch | **None** (no cooldown recorded; other sessions can still use the member) | — |
| `CONTEXT_WINDOW_EXCEEDED`, `ABORTED`, `HTTP_400`, image output errors, other errors | Rethrow immediately | None | — |

### When a token refresh fails

A failed refresh does not always mean that the login is bad. `TokenManager` (`src/providers/common.ts`) tells the cases apart for every provider:

| Answer to the refresh | Treated as |
| --- | --- |
| The provider's own code for a rejected or revoked token, or no stored login | Login failure: `INVALID_CREDENTIAL` or `MISSING_CREDENTIAL`, `24h`, log in again. A rejected login is removed. |
| HTTP `401` without such a code | Login failure: `INVALID_CREDENTIAL`, `24h`, log in again. The stored login is kept. DSH would hide the message of `AUTH` behind "API key is invalid". |
| Connection failure, timeout, `403`, `429`, `5xx` | Temporary: `TRANSPORT`, which DSH retries. A `403` is often a firewall page and does not show that the login is bad. |
| Anything else, such as another `4xx` or an unreadable answer | Temporary. A wrong guess costs one refresh request a minute; the opposite guess would cost a working account for a day. |

The code for a rejected token is the OAuth `error`, such as `invalid_grant`, whatever the HTTP status. GLM has its own envelope codes for it (`1000`, `1001`, `401`). GitHub sends no code, so for Copilot it is HTTP `401` with GitHub's message `Bad credentials`.

- After a temporary failure the refresh token is not sent again until the wait is over, whichever session, usage check or model lookup asks, and also with `pool.cooldown: false`. They get the same error at once. An access token that is still valid stays in use.
- Refresh tokens can be single-use, and a dropped connection does not show whether the provider already used this one. The plugin therefore never repeats a refresh within a request. The first request after the wait sends the token once more. If it had been used, the provider rejects it and the login failure above applies.
- DSH does not retry Google AI Ultra requests. If its token cannot be refreshed for now and no other account can serve, the plugin itself waits until the token may be sent again and then makes the request once more. The wait is about a minute, or as long as Google asks for, but at most 5 minutes and 2 seconds. The session shows nothing meanwhile; the DSH log says how long it takes. A response that has begun is never requested again.
- If the provider renewed the login but the result could not be saved, the next request tries to save it at once and does not send the used token. Logging in or out discards that result. A login or logout while a refresh is running wins over it in the same way.
- **Refresh** in Settings (usage or models) ends the wait, and the cooldowns that failed token refreshes caused, for chat and for images. So does any token refresh that succeeds, for its account. Other cooldowns stay.

### When a cooldown can end early

If a provider asks an entire account to wait longer than one hour, the pool skips that account for at most one hour. A new request can trigger a usage check during that time. The pool can lift the cooldown early only if a successful check started after the rejection, covers the requested model, and shows remaining included quota or spendable Codex credits. Missing, stale or failed lookups leave the cooldown in place.

For these providers, usage checks never shorten waits of one hour or less, the default five-minute backoff or Google AI Ultra monthly allowance limits. For every provider they leave authentication, service and timeout failures untouched.

Claude limits quota per model, so its cooldowns cover one model of one account and last as long as Claude asks. The pool can lift one early under stricter rules:

- The check must have started after the rejection, include Claude's account-wide limits, and show quota left in every limit that could apply to the requested model. Quota for one model never releases another. If a limit could not be read, or an exhausted limit does not clearly belong to another Claude model (an unknown one, or one for a single surface), the cooldown stays.
- Waits of five minutes or less are treated as burst limits and served in full.
- If the account is rejected again within five minutes of the release, its cooldown returns and cannot be lifted early for the next five minutes.
- The pool runs this check before it reports that every account is cooling down or exhausted, also when the request itself was just rejected by all of them. An account that turns out to have quota then gets that request once more. If this concerns several sessions, one goes first and the others follow within three seconds, unless the account rejects it again. A request also tries accounts that became free while others were rejecting it. Sessions share one lookup and reuse its result for five minutes. If another rejection calls for a newer lookup, lookups for the same account start at least 15 seconds apart (`RECHECK_SPACING_MS`). A request that no account can serve waits up to 15 seconds for its turn, and continues as soon as one can. The usage endpoint's own retry delay always applies.

### When every account is exhausted

The pool works out when each account could serve the requested model again: after all its exhausted windows have reset and its cooldowns are over. It returns `RATE_LIMIT` with the earliest of these times as the wait, plus the expected recovery in the message, and [`@deepseek-ai/dsh-llm-retry`](https://www.npmjs.com/package/@deepseek-ai/dsh-llm-retry) resumes the session by itself.

- The wait ends 2 to 12 seconds after a reset known from usage, at a random point, so that waiting sessions do not all return at once. A wait named by the provider's 429 is extended by up to 10 seconds for the same reason and never shortened. The random part is at most a tenth of the wait. The retry then selects an account as usual. If quota is still gone, the session waits for the next reset.
- If any account can serve the next request, the error names no wait, whatever failed last, and the session retries after the usual short backoff.
- If an account failed only for now (its token could not be refreshed, its model list did not load, or its service failed), it may recover before another account's known reset. The session then looks for it in growing intervals: first after about a minute, then after a time in proportion to how long the request has been failing, and at the known reset at the latest. This keeps enough retries for the reset itself. The message names both the next attempt and the known reset. An account whose model list is not known because it was [refused](./providers.md#model-lists-and-failed-lookups) is named as well, but looked for only about twice before the reset, first when its list may be asked for again. Most retries are thus left in case quota returns late. On its own, a refusal is no reason to try again.
- If usage does not show the reset yet, the session looks again about a minute after it first notices, and then at growing intervals, or at another account's known reset if that comes first. If the lookup fails after a known reset, the pool tries the account instead of waiting.
- The session stops with the error if the reset is later than `rateLimit.maxWaitMs` (six hours by default), if `rateLimit.wait` is off and the wait exceeds 60 seconds, after 10 retries in one step, or if the retry plugin is not installed.
- Subagents and headless runs wait in the same way. They can be silent for up to six hours without anything being wrong. Lower `rateLimit.maxWaitMs`, or turn `rateLimit.wait` off, if they should fail instead.
- If no account's recovery time is known, the pool returns a final `QUOTA` error. It never guesses a time. When all that is known is the end of the pool's own backoff, the message announces the next attempt, not a recovery.
- Accounts that cannot serve at all, such as one with a rejected login, do not count. A Google monthly allowance limit ends the session only if no other kind of recovery is known and no allowance resets within six hours.
- A waiting session does not wake early if quota returns before the expected time, for example after using a reset card. Cancel it, refresh the account's usage in Settings and send the message again.

For other retryable failures, the pool also reports the earliest actual provider reset across members. For example, a single account with a 41-hour reset still reports 41 hours to the retry plugin for its `rateLimit.maxWaitMs` check.

## Per-Provider 429 Reset Signals and Waiting

Only signals that identify the specific window that rejected a request are parsed on HTTP `429` (`src/providers/rate-limit.ts` and `src/providers/common.ts`):

| Provider | Honored 429 Reset Signals (in priority order) | Deliberately Ignored (Diagnostic Only) |
| --- | --- | --- |
| **Codex** | JSON body fields `resets_in_seconds`, `reset_after_seconds`, `resets_at`, `reset_at` → fallback `retry-after` header | `x-codex-{primary,secondary}-reset-after-seconds` (rollover snapshots sent on every response) |
| **Claude** | `anthropic-ratelimit-unified-reset`, `anthropic-ratelimit-unified-fallback-reset` headers → JSON body `resets_at`, `resetsAt`, `reset_at`, `retry_after` → fallback `retry-after` header | `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-reset` (per-bucket rollover snapshots) |
| **Grok** | JSON body fields `retry_after`, `retry_after_seconds`, `resets_at`, `reset_at` → fallback `retry-after` header | `x-ratelimit-reset-*` (per-bucket rollover snapshots) |
| **Google AI Ultra** | Google RPC `RetryInfo` and `Retry-After` | Shared monthly allowance. Exhaustion allows failover to another account. |
| **Copilot** | RFC 7231 `retry-after` header | Unrecognized GitHub headers are logged via `onWarn` |

When a 429 discloses no recognized reset instant, a single diagnostic line naming rate-limit headers and the first 200 characters of the body is emitted to `onWarn`.

### Retry Policy and `rateLimit.maxWaitMs`

- Every subscription route advertises the same retry policy to `@deepseek-ai/dsh-llm-retry`: `10` retries after the first attempt, exponential backoff starting at `1s` with `20%` jitter, and a `60s` local backoff cap (`DEFAULT_RETRY`).
- Provider-disclosed resets add `2s` clock-skew grace (`RESET_GRACE_MS`, minimum `1s`) and are deliberately **uncapped** when attached as `providerRetryAfterMs`. If the wait exceeds `rateLimit.maxWaitMs` (default `6h`), `@deepseek-ai/dsh-llm-retry` fails the turn immediately with the reset time rather than burning retries against a closed window.
- **Pool interaction**: a 429 on one account cools that member/account and fails over immediately with zero wait. Only when **every** pool member is cooling or exhausted does the pool surface `RATE_LIMIT` with the earliest recovery time across its members.
- **Backoff ceiling trade-off**: when `rateLimit.wait: true`, the route's retry `maxDelayMs` is widened to `max(60s, rateLimit.maxWaitMs)` so long window waits are accepted. Because that ceiling is shared with local exponential backoff, transient failures (`TRANSPORT`, `SERVER`, `TIMEOUT`) without a disclosed reset can back off up to `512s` on the 10th retry instead of capping at `60s`. Setting `rateLimit.wait: false` restores the `60s` ceiling (~5 minutes total across 10 retries).

## Codex Reset-Card Redemption Guardrails

[OpenAI's manual redemption rule](https://help.openai.com/en/articles/20001498-how-resets-work-in-codex) requires more than 20% usage on at least one covered allowance. To reduce accidental spending, the plugin applies stricter limits in **Settings → Subscriptions**.

| Plan | When the plugin allows redemption |
| --- | --- |
| Plus, Business Standard | Weekly usage reaches 80%, or the 5-hour allowance is exhausted and the selected card expires within 72 hours (inclusive) |
| Pro 100, 200, 500 | Weekly usage reaches 80% |
| Go | Monthly usage reaches 80%. The plugin recognizes an `other` window lasting 28 to 31 days as monthly |

The plugin checks `usage.plan` and blocks redemption for unknown plans or failed refreshes. Only current, account-wide allowances covered by the plan count toward eligibility and appear in the confirmation dialog. Model-specific limits do not count.

1. The server refreshes usage and picks the earliest-expiring available card with a valid ID. Cards without an expiry date sort last and cannot qualify for the 72-hour exception.
2. A single-use ticket binds that account and card for 60 seconds. After confirmation the server checks usage and the same card's current expiry again. If the card no longer qualifies, start a new confirmation.
3. Only a confirmed `reset` splits the covered usage windows that showed usage. A `nothing_to_reset` response refreshes the display, reports that no card was spent and allows future attempts.
4. A timeout or unrecognized response blocks further redemptions for that account in the current plugin process. Verify the card status in Codex before retrying.
