# Providers

[中文](./providers.zh.md) · [Documentation](./README.md)

Per-provider authentication, upstream endpoints, wire quirks, and advanced options for `dsh-plugin-subscriptions`. For YAML config keys and local storage paths, see [Configuration and storage](./configuration-and-storage.md); for multi-account failover and cooldowns, see [Pool and rate limits](./pool-and-rate-limits.md).

## Model lists and failed lookups

Routing only sends a model to an account whose own model list includes it. Every provider except Google AI Ultra, whose list is fixed, looks the list up per account and saves it in `models.json`. One account's list is never used for another.

- **The last good list stays in use until a new one has loaded.** This includes a manual refresh and a token refresh that fails because of a network or server error. If the lookup fails, sessions keep running on the saved list. After a manual refresh, the model list editor names each account whose lookup failed, with the reason.
- **Login changes clear the list of that account.** So does a login that the models endpoint refuses with HTTP `401` again after a token refresh. Such a refresh that did not help is not repeated for five minutes, but the next request asks for the list again. No other answer, such as a `403`, renews the token or clears a list. Other accounts keep theirs, and switching the default account clears nothing.
- **A definite answer is final for that account.** After an empty list, `403`, `404` or a rejected Qwen console login, the list is not asked for again for five minutes unless you press **Refresh**. With no saved list, only the built-in models are available on that account, and a request for another model ends with the provider's answer. A `403` with `Retry-After` is a rate limit and counts as temporary.
- **With no saved list, any other failed lookup is a temporary error**, also one without an answer within ten seconds. The model picker shows the built-in models meanwhile, and requests for them still work. A request for any other model, or with a reasoning effort that cannot be checked, fails with `TRANSPORT` and a message that names the account and the cause. DSH's retry policy applies, and each retry looks the list up again.
- **In a pool, accounts that list the model are tried first.** If none of them can serve it and another account's list failed to load, the request ends with the same temporary error instead of reporting that all accounts are exhausted.

---

## ChatGPT (Codex)

### Auth and account identity

- **OAuth flow**: Authorization Code + PKCE against `https://auth.openai.com/oauth/authorize` and `https://auth.openai.com/oauth/token` using the official Codex CLI client ID (`app_EMoamEEZ73f0CkXaXp7hrann`), listening on `localhost` ports `1455` or `1457` (`/auth/callback`).
- **Token refresh**: Code exchange is `application/x-www-form-urlencoded`; refresh is JSON (`grant_type: "refresh_token"`), preempting 5 minutes before expiry. Permanent refresh codes (`refresh_token_expired`, `refresh_token_reused`, `refresh_token_invalidated`, `invalid_grant`) remove the stored session and require re-login.
- **Workspace + user account keys**: Stored sessions key on a JSON tuple `[chatgpt_account_id, "user", chatgpt_user_id]` (falling back to `[chatgpt_account_id, "email", email]` or bare `accountId` for legacy unidentified sessions) so multiple users inside the same ChatGPT Team/Enterprise workspace stay distinct. Legacy workspace-only keys migrate in place and keep recorded aliases (`src/auth/store.ts`).

### Endpoints and catalog version lookup

- **Responses stream**: `https://chatgpt.com/backend-api/codex/responses` (stream-only, `store: false`, `include: ["reasoning.encrypted_content"]`, `prompt_cache_key: sessionId`, deterministic `session-id` header).
- **Model catalog**: `https://chatgpt.com/backend-api/codex/models?client_version=<version>`. Hidden entries (`visibility` of `hide` or `none`) are dropped and results are sorted by `priority`.
- **Automatic `client_version` lookup**: Because the backend gates visible models on `client_version`, `CodexClientVersionCache` lazily queries `https://registry.npmjs.org/@openai%2fcodex/latest` (unauthenticated, 5s timeout, 6h success TTL / 5m failure TTL, floored at bundled `0.153.4`, never downgrading). Setting `codexClientVersion` in plugin config overrides the lookup.
- **Happy Eyeballs connect timeout floor**: On startup, `src/http.ts` raises Node's `net.autoSelectFamilyAttemptTimeout` to at least `1500` ms (`MIN_CONNECT_ATTEMPT_TIMEOUT_MS`, restored on plugin dispose) so dual-stack TCP handshakes to Cloudflare-fronted hosts (`registry.npmjs.org`, `chatgpt.com`) do not fail at Node's 250 ms default on higher-latency links.

### Context capping, effort, speed, and wire repair

- **Context window capping**: Built-in fallbacks are `400,000` tokens (`CODEX_CONTEXT_WINDOW`) and `8,192` local output reserve (`CODEX_DEFAULT_MAX_TOKENS`, a DSH local budgeting reservation, not an API response cap). Per-model (`contextWindows`) and Codex-wide (`contextWindow`, `defaultMaxTokens`) Settings overrides are always capped at the serving account's reported `max_context_window` (or discovered `context_window` when no separate maximum is advertised).
- **Fast mode and subagent default speed**: Models advertising `service_tiers` ID `"priority"` (or legacy `additional_speed_tiers` `"fast"`) enable the composer Speed toggle, sending `service_tier: "priority"` when `fast` is active and omitting `service_tier` for `standard`. Main-session per-model choices persist in `model-speeds.json`. Subagent sessions (`origin === "subagent"`) follow per-model `subagentSpeeds` in `provider-settings.json` (default `standard`), independent of the main session's Speed toggle.
- **`ultra` → `max` effort lowering**: Codex's `ultra` is a client-only mode rejected with HTTP 400 by the Responses API. Catalog discovery filters `ultra` out, and `codexWireEffort` lowers any previously saved `ultra` value to `max` at the wire boundary.
- **Tool-call ID normalization and pairing**: `normalizeCodexCallIds` leaves IDs ≤ 64 characters verbatim and deterministically hashes longer IDs to `call_<sha256>` (reserving all existing short IDs first). `reconcileResponsesToolCalls` injects a synthetic unknown-outcome `function_call_output` for unmatched calls and drops orphan outputs at request time without mutating durable history.

### Usage, purchased credits, reset cards, and tools

- **Usage (`wham/usage`)**: `https://chatgpt.com/backend-api/wham/usage` returns rate-limit windows and credit info without consuming quota. Windows are classified by `limit_window_seconds` (±5% around 5h session / 7d weekly, falling back to slot order only when duration is absent) because the backend sometimes reports the weekly lane in `primary_window`.
- **Purchased credits**: `wham/usage` `credits` (`balance`, `unlimited`, `has_credits`, `overage_limit_reached`) are surfaced in Settings and the status badge. Non-positive numeric balances (`<= 0`) are hidden in the UI; positive balances enable last-resort credit-funded pool routing (see [Pool and rate limits](pool-and-rate-limits.md)).
- **Manual reset cards** require explicit confirmation before the plugin calls `/consume`. The plugin requires 80% monthly usage on Go or 80% weekly usage on Pro, Plus and Business Standard. Plus and Business Standard also qualify if the 5-hour allowance is exhausted and the selected credit expires within 3 days. See [reset-card guardrails](./pool-and-rate-limits.md#codex-reset-card-redemption-guardrails).
- **`web_search` and `image_generate` tools**:
  - Registers `CodexWebSearchProvider` behind DSH's native `web_search` capability (`ctx.web`) using `https://chatgpt.com/backend-api/codex/alpha/search` (`gpt-5.6-terra`, up to 5 transport/5xx attempts, 2 MiB response limit). Disabling Codex `web_search` in Settings flips `available()` to `false`, releasing the seam to another registered search provider instead of denying the host's tool.
  - Backs `image_generate` (`gpt-image-2` via `/backend-api/codex/images/{generations,edits}`, preferred default over Grok) using [Image account scheduling](image-account-pool.md).

---

## Claude (Anthropic)

### Auth: Keychain sync vs standalone OAuth

- **Claude Code credential sync**: Clicking Log in first checks Claude Code's native credential store — macOS Keychain item `Claude Code-credentials`, falling back to `${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json`. Imported accounts are marked `keychainBound: true`.
  - A background timer runs every 5 minutes for bound accounts, and refreshes go through `refreshClaudeSynced`: it reads Claude Code's store first to pick up tokens rotated externally by the `claude` CLI, and writes its own rotated tokens back to the store (`writeBackClaudeCodeCredentials`) so both tools stay in sync.
- **Standalone browser OAuth**: Choosing the browser flow (or logging in when no Claude Code credentials exist) runs PKCE OAuth against `https://claude.ai/oauth/authorize` and `https://claude.ai/v1/oauth/token` on an ephemeral `localhost` port (`/callback`). Standalone accounts leave `keychainBound` unset and refresh independently (5-minute preempt) so multiple Claude accounts never contend over a single Keychain entry.

### Endpoints and CLI identity

- **Messages API**: `https://api.anthropic.com/v1/messages?beta=true` (`anthropic-version: 2023-06-01`, `x-app: cli`, `anthropic-dangerous-direct-browser-access: true`). Every request prepends the required Claude Code identity block as the first `system` entry.
- **Models and usage**: `https://api.anthropic.com/v1/models?beta=true` (reads `max_input_tokens`, `max_tokens`, thinking types `enabled`/`adaptive`, and advertised effort levels) and `https://api.anthropic.com/api/oauth/usage` (reads both the modern `limits` array and legacy `five_hour`/`seven_day*` buckets).
- **CLI version presentation**: Sends `User-Agent: claude-cli/<version> (external, cli)` resolved by `ClaudeCliVersionCache` from `https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest`, floored at the newer of local `claude --version` and bundled `2.1.283`.

### Prompt caching (`claudePromptCacheTtl`)

- **TTL modes**: `'5m'` (default — sends `{ type: "ephemeral" }` without `ttl`; writes cost 1.25× base input) or `'1h'` (sends `{ type: "ephemeral", ttl: "1h" }`; writes cost 2× base input). Cache reads cost the same under both TTLs.
- **Precedence & UI override**: Configured in YAML via `claudePromptCacheTtl`, and overridable live without restart in **Settings → Subscriptions → Claude → Manage → Prompt cache lifetime** (`provider-settings.json` `promptCacheTtl`). Auxiliary requests carrying a `purpose` (compaction, session titles) always use `5m`.
- **Breakpoint placement**: Anthropic allows at most 4 cache breakpoints per request and rejects a `1h` mark after a `5m` mark, so all marks in a request share one TTL:
  1. One mark on the last `system` block (covering name-sorted `tools` + `system`).
  2. Up to 3 marks across the flattened message content blocks (`MESSAGE_CACHE_BREAKPOINTS = 3`), placed at the last eligible block and every `CACHE_BLOCK_STRIDE = 15` blocks backwards.
  3. Marks never land on `thinking` or `redacted_thinking` blocks (which Anthropic rejects with HTTP 400); they step back to the nearest eligible block.
  4. Mid-conversation `system` messages stay in place wrapped as `<system-reminder>…</system-reminder>` user text blocks rather than being hoisted into `system`, preserving the cached prefix.

### Fast mode (`speed: "fast"`)

- **Models**: Claude Opus 5.5, Fable 5.2, Mythos 5.2 and Opus 5 (`CLAUDE_FAST_MODELS`, matching bare aliases and `-YYYYMMDD` snapshots, from the [fast mode docs](https://platform.claude.com/docs/en/build-with-claude/fast-mode#feature-availability); `/v1/models` does not advertise the capability). These models get the same composer **Speed** toggle and `/fast` command as Codex.
- **Wire**: a fast request adds `speed: "fast"` to the body and `fast-mode-2026-02-01` to `anthropic-beta`. Standard requests are unchanged. Auxiliary requests that carry a `purpose` (compaction, session titles) always run at standard speed.
- **Billing**: on Pro, Max and Ultra plans, fast mode is paid from usage credits only, even with plan usage left. Turning it on mid-conversation bills the whole context once more at the uncached fast price.
- **Fallback**: when the API refuses a fast request (HTTP 429 or 529, or a 400/402/403 that names fast mode, speed, usage credits or extra usage), the plugin warns, sends the turn once more at standard speed, and briefly cools down fast mode for that account and model so subsequent turns avoid repeated doomed fast attempts (cleared on auth change or explicitly selecting Fast again).
- **Persistence**: choices share `model-speeds.json` with Codex, keyed by the underlying model id. Subagent default speeds remain Codex-only (Claude subagents stay at standard speed unless overridden in that child session).

### Deferred tools (`claudeDeferTools`)

- **Configuration**: `claudeDeferTools` accepts an array of non-empty strings without surrounding whitespace — each a literal tool name or a literal prefix ending in `*` (e.g. `mcp__*`; bare `*` matches all tools; regular expressions are not interpreted).
- **API rules satisfied**:
  - Tools matching `claudeDeferTools` (or marked `deferLoading: true` by DSH) are emitted with `defer_loading: true`.
  - When at least one tool is deferred, the adapter prepends Anthropic's server-side regex tool search tool (`type: "tool_search_tool_regex_20251119"`, `name: "tool_search_tool_regex"`). Because the search tool itself is a loaded tool, deferring every other tool satisfies Anthropic's requirement that not all tools be deferred.
  - When no tool is deferred, the `tools` array is unchanged and no search tool is added.
  - `cache_control` is never attached to deferred tools (the cache mark stays on `system`), and tool definitions remain sorted by name for stable cache prefixes.

### Preserved extended thinking and `block_binding`

- Both `adaptive` and `enabled` thinking modes explicitly set `display: "summarized"` so reasoning text is returned for the UI Think panel (adaptive models otherwise default to `omitted`).
- **Prefix-bound replay**: `assembleAnthropicMessages` records SHA-256 digests of the request base (`system` + order-independent `tools`), prior non-thinking message blocks, response content, and predecessor thinking signature/payload. On subsequent turns, signed `thinking` and `redacted_thinking` blocks replay only to the same concrete provider, account, and model when an unbroken valid chain matches.
- **Refusal fallback & `block_binding` beta**:
  - If Anthropic still rejects a replayed thinking block with HTTP 400 (`Invalid signature/data in [redacted_]thinking block`), `ClaudeAdapter` retries once without replayed thinking and records a `reset: true` barrier so earlier thinking is not resent.
  - For Claude 5.1+ models using adaptive thinking (`checksThinkingPrefix`), the adapter adds `block_binding: { prefix_mismatch_behavior: "drop_block" }` alongside the `thinking-binding-controls-2026-08-01` beta header so unseen prefix mismatches drop the stale block instead of failing with HTTP 400.

### Tool-call ID normalization and screenshot image budget

- **Tool-call ID normalization**: The Messages API requires `tool_use.id` and `tool_result.tool_use_id` to match `^[a-zA-Z0-9_-]+$`. Compliant IDs pass verbatim; non-compliant IDs from cross-provider sessions (such as Codex's `call_…|fc_…`) are deterministically rewritten per request to `<sanitized_stem>_<16-char base64url sha256>` (≤ 64 chars, collision-free) without modifying stored history. Leading `tool_result` blocks in merged user messages are grouped ahead of other content blocks.
- **Failed tool results**: The Messages API accepts only non-empty text in a `tool_result` with `is_error: true`. The text blocks of a failed result are sent as one string, joined by line breaks. Its images are sent in the same user message after all `tool_result` blocks, under a label naming the call, while the reference line `resolveImages` adds to each image stays in the result as text. A failed result whose text is still empty or only whitespace after that, such as one with empty content, gets a fixed placeholder. Successful results keep their images inside. Stored history is not modified.
- **Image limits & offload budget**:
  - Per-image cap (`CLAUDE_IMAGE_LIMIT`): `maxEdge: 2000` px, `maxBytes: 3,750,000` bytes (under Anthropic's 5 MB base64 per-image ceiling), with `softBytes: 1,000,000` bytes triggering re-encoding so lossless screenshots do not quickly exhaust the request budget.
  - Per-request inline image budget (`CLAUDE_REQUEST_IMAGE_BUDGET`): `20 MiB` of base64 image data (leaving ~12 MiB under Anthropic's 32 MB body limit for prompts, tools, and text). On DSH 0.2+ hosts supporting image offload, exceeding this budget throws `IMAGE_OFFLOAD_REQUIRED` with `offloadImages` so the host offloads the oldest images to text/file paths and retries.

---

## Grok (X Premium / xAI)

### Auth and OIDC domain pinning

- **OIDC discovery**: Resolves authorization and token endpoints from `https://auth.x.ai/.well-known/openid-configuration` (cached in memory). `assertXaiEndpoint` pins both discovered URLs to `https:` on `x.ai` or `*.x.ai`, rejecting any other host.
- **OAuth flow**: PKCE on `127.0.0.1:56121/callback` using client ID `b1a00492-073a-47ea-816f-4c329264a828`. The authorization-code exchange echoes both `code_verifier` and `code_challenge` (`S256`); an HTTP 403 indicates the X plan lacks API OAuth entitlement. Token refresh is form-encoded and preempts 2 minutes before expiry.

### Endpoints, CLI proxy catalog, and billing

- **Responses stream**: `https://api.x.ai/v1/responses` (`store: false`, `stream: true`, `prompt_cache_key: sessionId`). Tool fields (`tools`, `tool_choice`, `parallel_tool_calls`) are omitted when no tools are provided to avoid xAI HTTP 400 errors on tool-less requests.
- **Dual-source model discovery**:
  - `https://api.x.ai/v1/models` is authoritative for available model IDs (non-chat `imagine`/`image-`/`video`/`embed` IDs are filtered out).
  - `https://cli-chat-proxy.grok.com/v1/models` (with header `x-xai-token-auth: xai-grok-cli`) enriches models with display names, descriptions, `reasoning_efforts` (sorted weakest-to-strongest, with top-level `reasoning_effort` as default), and selectable `context_windows` tiers. If the CLI proxy is unreachable, discovery degrades gracefully and preserves last-known metadata.
- **Billing / usage**: `https://cli-chat-proxy.grok.com/v1/billing?format=credits` (with `x-xai-token-auth: xai-grok-cli`). Reads the modern `creditUsagePercent` + `currentPeriod` shape or the legacy cent-denominated `monthlyLimit`/`used` shape. When `subscriptionTier` is omitted, the plan label falls back to the access token's numeric `tier` JWT claim (`Free`, `SuperGrok`, `X Basic`, `X Premium`, `X Premium+`, `SuperGrok Heavy`, `SuperGrok Lite`, `SuperGrok Plus`).
- **`context_windows` tiers**: When the CLI catalog exposes multiple `context_windows` tiers for a model, Settings offers a per-model context-window picker (intersecting options across logged-in accounts when pooled), and `GrokAdapter` bounds `contextWindow` accordingly (default fallback: `256,000`).

### Media and search tools

- **`x_search`**: Non-streaming `https://api.x.ai/v1/responses` call on `grok-4` with the built-in `x_search` tool; supports up to 10 `allowed_x_handles` or `excluded_x_handles` (mutually exclusive), date ranges, and image/video understanding flags.
- **`video_generate`**: Submits `grok-imagine-video-1.5` jobs to `https://api.x.ai/v1/videos/generations` (1–15 s duration, optional aspect ratio / resolution / image URL), polls `GET /v1/videos/{request_id}` every 3 seconds (up to 10 minutes), and downloads the resulting MP4 into `~/.dsh/plugins/subscriptions/videos/`.
- **`image_generate`**: Calls `grok-imagine-image-2.0` via `https://api.x.ai/v1/images/{generations,edits}` (`response_format: "b64_json"`) as `provider: "grok"` or fallback when Codex is logged out, scheduled through [Image account scheduling](image-account-pool.md).
- Each tool can be toggled on/off in Settings → Subscriptions → Grok → Manage (changes apply to newly created sessions).

---

## GitHub Copilot

### Auth: two-generation tokens and live `Editor-Version`

- **Device flow + token exchange**: Uses GitHub's OAuth device flow (`https://github.com/login/device/code` and `/login/oauth/access_token`, VS Code Copilot Chat client ID `Iv1.b507a08c87ecfe98`, scope `read:user`) to obtain a long-lived GitHub OAuth token stored in `refreshToken`.
- **Short-lived Copilot API token**: Before requests (5-minute preempt) or on HTTP 401, the adapter exchanges the GitHub token at `https://api.github.com/copilot_internal/v2/token` for a ~30-minute Copilot API token stored in `accessToken` (25-minute conservative fallback if `expires_at` is omitted). The login is removed only when the exchange answers HTTP `401` with GitHub's message `Bad credentials`. Any other `401` keeps the login and asks you to log in again, and a `403` counts as temporary; see [When a token refresh fails](./pool-and-rate-limits.md#when-a-token-refresh-fails).
- **Live VS Code `Editor-Version`**: Copilot rejects outdated `Editor-Version` headers with `401 IDE token expired`. `latestVsCodeVersion` fetches `https://update.code.visualstudio.com/api/releases/stable` (24-hour cache, pinned fallback `1.107.0`) and force-refreshes it on any 401 retry before re-exchanging the token. Vision requests include `copilot-vision-request: true`.

### Dual-wire protocol, auto-reroute, and manual `wire` pin

- **Catalog-driven wire selection**: Discovery (`https://api.githubcopilot.com/models`) keeps entries where `model_picker_enabled === true` and `policy.state !== "disabled"`, recording `supported_endpoints`:
  - Models listing `/chat/completions` default to `https://api.githubcopilot.com/chat/completions` (`max_completion_tokens`, `stream_options: { include_usage: true }`).
  - Models listing only `/responses` (such as newer GPT-5.5/5.6 families) use `https://api.githubcopilot.com/responses` (`max_output_tokens`, `include: ["reasoning.encrypted_content"]`).
- **Tools + effort auto-reroute**: Dual-protocol models that default to `/chat/completions` automatically reroute a single request to `/responses` when the request combines function tools with any `reasoningEffort` other than `'none'` (`copilotRequestWire`), avoiding Copilot's HTTP 400 `invalid_request_body` on `/chat/completions`.
- **Responses item normalization and reasoning replay**: Because Copilot's Responses gateway mints a fresh opaque `item.id` on every SSE event, `CopilotResponsesItemNormalizer` stabilizes item identity via `output_index` (preserving interleaved parallel tool calls) and captures completed encrypted reasoning items in adapter memory (scoped per `account × conversation × model`, 30-minute idle TTL, 64 calls / 32 scopes caps, cleared on any Copilot auth change) so tool-call chains replay their reasoning.
- **Manual `wire` pin**: Setting `wire: "chat-completions"` or `wire: "responses"` on an entry in `models.copilot` overrides catalog inference (useful when static `models.copilot` config disables live discovery).
- **No usage endpoint**: GitHub Copilot does not expose a subscription quota endpoint (`usage()` returns `{ supported: false }`). It is excluded from the Usage Dashboard (see [Usage tracking](usage-tracking.md)) and scores zero urgency in multi-provider pools (see [Pool and rate limits](pool-and-rate-limits.md)).

---

## Google AI Ultra

Sign in with an eligible plan under **Settings → Subscriptions → Google AI Ultra**. The built-in Desktop OAuth client works without configuration. Requests are subject to the Gemini API Unpaid Services Terms, which require API users to be at least 18. [Google AI Ultra plans](https://ai.dev/ultra) · [Gemini API Unpaid Services Terms](https://ai.google.dev/gemini-api/terms#unpaid-services)

To use a custom client, supply the ID and secret in the same layer. The plugin checks the Settings override first, then plugin config (`config.googleAiUltra`), then `GOOGLE_AI_ULTRA_CLIENT_ID` and `GOOGLE_AI_ULTRA_CLIENT_SECRET`, and finally the built-in client. Clearing the Settings override restores this fallback. [Configuration and storage](./configuration-and-storage.md#googleaiultra-options)

- **Sign-in and refresh** use PKCE, an OIDC nonce, and a per-account ES256 DPoP key. The callback listens on an ephemeral `127.0.0.1` port at `/oauth2callback` for up to ten minutes. Paste the full callback URL if completing sign-in manually. Access tokens refresh five minutes early. The Google grant defaults to a seven-day sign-in window.
- **Inference** uses `POST /v1beta/interactions:createPerUserQuota`. Each request sends typed conversation steps with `store: false`. User and tool-result images, function tools, and thought signatures from the same account and model are supported. Output is capped at 65,536 tokens per request.
- **Allowance** is shared across all models on one account. The plugin cannot poll that allowance. A reset delay of five minutes or more pauses requests for the account across all models. A pool can switch to another account.

| Model | Reasoning levels | Default |
| --- | --- | --- |
| Gemini 4 Hydrogen | low, medium, high, xhigh | high |
| Gemini 4 Neon | low, medium, high, xhigh | high |
| Gemini 4 Carbon | low, medium, high | medium |
| Gemini 3.5 Flash-Lite | minimal, low, medium, high | low |
| Gemini Flash-Lite (Latest) | minimal, low, medium, high | low |

The built-in catalog is fixed. Override it with `models.google-ai-ultra`.

---

## Kimi Code

- **Connect**: In **Settings → Subscriptions → Kimi Code**, confirm the device code in the browser. The plugin uses the Kimi Code CLI's OAuth device flow on `auth.kimi.com` and persists each rotated refresh token.
- **Inference and catalog**: Requests use `https://api.kimi.com/coding/v1/chat/completions`. The account's catalog comes from `GET /coding/v1/models` on the same host, with a built-in fallback. The adapter replays `reasoning_content` on tool-call turns and exposes the model's supported effort levels, such as `low`, `high`, and `max`.
- **Usage**: The same OAuth token reads `GET /coding/v1/usages`. See [live quota sources](./usage-tracking.md#live-quota-for-kimi-glm-and-qwen).

## GLM Coding Plan

- **Connect**: ZCode browser authorization obtains or reuses the account's `zcode-api-key`. Set [`glm.station`](./configuration-and-storage.md#top-level-options) to `bigmodel` (China, default) or `zai` (international) before signing in. Each saved account keeps its own station for inference, discovery, and quota.
- **Inference and catalog**: Chat Completions uses `https://open.bigmodel.cn/api/coding/paas/v4` or `https://api.z.ai/api/coding/paas/v4` as its base URL. The plugin reads the account's GLM-5 catalog from the corresponding station root's `/api/paas/v4/models` endpoint and falls back to built-in entries when discovery fails. Compatible models send `thinking: { type: "enabled" }` with `low`, `high`, or `max` effort.
- **Usage**: Settings shows quota windows and available reset cards when reported by the station. See [live quota sources](./usage-tracking.md#live-quota-for-kimi-glm-and-qwen).

Kimi and GLM depend on their CLIs' authorization flows. Provider changes may affect sign-in. For GLM, verify on the account's billing page that the generated key uses the intended Coding Plan entitlement.

## Qwen 千问AI平台

- **Connect**: Save a [千问AI平台 API key](https://platform.qianwenai.com/home/api-keys) in the Qwen card. Each key has its own account entry. The prefix selects the inference base URL. `sk-sp-` uses the [Token Plan endpoint](https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1), and `sk-ws-` or `sk-` uses the [pay-as-you-go endpoint](https://maas.qianwenaiapi.com/compatible-mode/v1). Use a key issued by 千问AI平台 for this route.
- **Catalog and quota**: The route starts with the built-in catalog. Select **Log in for quota** on the account's row to link its console session by device code. A valid console session enables account catalog discovery and [quota or balance reads](./usage-tracking.md#live-quota-for-kimi-glm-and-qwen). If authorization expires, sign in again from the same row. The inference key continues to serve model requests.
- **Models**: Set `models.qwen` to override discovery. Models that advertise effort levels, such as Qwen3.8, expose the supported levels in the picker (for example `low`, `medium`, and `xhigh`).
