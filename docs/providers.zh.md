# 服务商参考

[English](./providers.md) · [文档目录](./README.zh.md)

本文档汇总 `dsh-plugin-subscriptions` 各订阅服务商的认证流程、上游端点、协议细节与高级选项。YAML 配置项与本地存储路径请见[配置与本地存储](./configuration-and-storage.zh.md)；多账号故障切换与冷却策略请见[账号池与限流机制](./pool-and-rate-limits.zh.md)。

## 模型列表与查询失败

只有账号自己的模型列表包含某个模型时，请求才会发往该账号。除列表固定的 Google AI Ultra 外，各服务商都会按账号查询列表，并保存到 `models.json`。一个账号的列表不会用于其他账号。

- **新列表加载成功前，继续使用上一次成功的列表。** 手动刷新，或令牌刷新因网络、服务端错误而失败时也是如此。查询失败时，会话继续使用已保存的列表。手动刷新后，模型列表编辑器会列出查询失败的账号及原因。
- **登录状态变化会清除该账号的列表。** 令牌刷新后，模型端点仍以 HTTP `401` 拒绝该登录时也会清除。这种没有效果的刷新在五分钟内不会重复，但下一次请求会再次查询列表。`403` 等其他响应不会触发令牌刷新，也不会清除列表。其他账号的列表会保留，切换默认账号不会清除任何列表。
- **明确的答复对该账号即为最终结果。** 返回空列表、`403`、`404`，或 Qwen 控制台登录被拒绝后，五分钟内不会再次查询列表，除非点击**刷新**。没有已保存的列表时，该账号只能使用内置模型，请求其他模型会直接返回服务商的答复。带有 `Retry-After` 的 `403` 是限流，属于临时错误。
- **没有已保存的列表时，其他查询失败属于临时错误**，十秒内没有响应也算失败。此时模型选择器显示内置模型，对这些模型的请求仍可正常发送。请求其他模型，或使用无法核实的推理强度时，会返回 `TRANSPORT` 错误，并说明账号和原因。DSH 会按重试策略处理，每次重试都会重新查询列表。
- **在账号池中，优先尝试列表包含该模型的账号。** 如果这些账号都无法处理请求，而另一个账号的列表加载失败，请求会返回同样的临时错误，不会报告所有账号都已耗尽额度。

---

## ChatGPT (Codex)

### 认证与账号标识

- **OAuth 流程**：基于授权码 + PKCE 对接 `https://auth.openai.com/oauth/authorize` 与 `https://auth.openai.com/oauth/token`，使用官方 Codex CLI 客户端 ID（`app_EMoamEEZ73f0CkXaXp7hrann`），本地回调监听 `localhost` 端口 `1455` 或 `1457`（`/auth/callback`）。
- **令牌刷新**：授权码换取令牌采用 `application/x-www-form-urlencoded`，刷新令牌采用 JSON（`grant_type: "refresh_token"`），并在到期前 5 分钟提前刷新。遇到永久性刷新错误码（`refresh_token_expired`、`refresh_token_reused`、`refresh_token_invalidated`、`invalid_grant`）时会移除已存会话并提示重新登录。
- **工作区 + 用户复合账号 Key**：会话按 JSON 元组 `[chatgpt_account_id, "user", chatgpt_user_id]` 建键（依次回退到 `[chatgpt_account_id, "email", email]`，以及旧版无身份信息会话的纯 `accountId`），确保同一 ChatGPT Team/Enterprise 工作区下的多个用户互不覆盖。旧版仅按工作区建键的记录会自动原地迁移并保留别名映射（`src/auth/store.ts`）。

### 端点与目录版本自动探测

- **Responses 流式接口**：`https://chatgpt.com/backend-api/codex/responses`（仅流式，`store: false`，`include: ["reasoning.encrypted_content"]`，`prompt_cache_key: sessionId`，并携带确定性 `session-id` 请求头）。
- **模型目录**：`https://chatgpt.com/backend-api/codex/models?client_version=<version>`。会过滤掉 `visibility` 为 `hide` 或 `none` 的条目，并按 `priority` 排序。
- **npm `@openai/codex` `client_version` 自动查询**：由于后端会根据 `client_version` 过滤可见模型，`CodexClientVersionCache` 会惰性查询 `https://registry.npmjs.org/@openai%2fcodex/latest`（无凭据、5 秒超时、成功缓存 6 小时 / 失败缓存 5 分钟、下限为内置 `0.153.4` 且永不降级）。在插件配置中显式设置 `codexClientVersion` 可覆盖该自动查询。
- **Happy Eyeballs 建连超时下限**：插件启动时，`src/http.ts` 会将 Node 的 `net.autoSelectFamilyAttemptTimeout` 提升至至少 `1500` ms（`MIN_CONNECT_ATTEMPT_TIMEOUT_MS`，插件卸载时恢复原值），避免在高延迟链路上访问 Cloudflare 代理域名（如 `registry.npmjs.org`、`chatgpt.com`）时因 Node 默认 250 ms 超时导致双栈建连全部失败。

### 上下文上限、推理档位、极速模式与协议修复

- **上下文窗口封顶**：内置回退值为 `400,000` token（`CODEX_CONTEXT_WINDOW`）与 `8,192` 本地输出预留（`CODEX_DEFAULT_MAX_TOKENS`，仅用于 DSH 本地上下文预算，并非 API 生成上限）。设置页中的单模型（`contextWindows`）或 Codex 全局（`contextWindow`、`defaultMaxTokens`）覆盖值始终受当前服务账号上报的 `max_context_window`（若缺失则为目录默认 `context_window`）封顶。
- **极速模式与子代理默认速度**：目录中声明了 `service_tiers` ID `"priority"`（或旧版 `additional_speed_tiers` `"fast"`）的模型会在输入框显示速度开关，启用 `fast` 时在请求体中发送 `service_tier: "priority"`，`standard` 时省略该字段。主会话的按模型选择持久化于 `model-speeds.json`。子代理会话（`origin === "subagent"`）读取 `provider-settings.json` 中的 `subagentSpeeds`（默认 `standard`），独立于主会话速度设置。
- **`ultra` → `max` 档位降级**：Codex 的 `ultra` 属于客户端专属模式，Responses API 直接收到会返回 HTTP 400。目录发现会过滤掉 `ultra`，`codexWireEffort` 也会在协议边界将历史遗留的 `ultra` 降级为 `max`。
- **工具调用 ID 归一化与配对修复**：`normalizeCodexCallIds` 保持长度 ≤ 64 字符的 ID 原样不变，将超长 ID 确定性哈希为 `call_<sha256>`（先保留请求中所有合法短 ID 避免碰撞）。`reconcileResponsesToolCalls` 在请求侧为缺失结果的调用补齐“结果未知”占位输出并剔除孤立输出，不修改持久化对话历史。

### 用量、购买额度、重置卡与工具

- **用量查询（`wham/usage`）**：`https://chatgpt.com/backend-api/wham/usage` 读取限流窗口与额度信息且不消耗配额。由于后端有时会把周窗口放在 `primary_window` 中，窗口类型按 `limit_window_seconds` 分类（5 小时会话 / 7 天周窗口允许 ±5% 容差，仅在缺少时长字段时回退到槽位顺序）。
- **购买额度（Credits）**：从 `wham/usage` 解析 `credits`（`balance`、`unlimited`、`has_credits`、`overage_limit_reached`）并在设置页与状态栏展示。界面会隐藏非正数值余额（`<= 0`）；正余额账号在订阅窗口耗尽后可作为账号池兜底候选（详见[账号池与限流机制](./pool-and-rate-limits.zh.md)）。
- **手动重置卡**仅在用户确认后通过 `/consume` 兑换。Go 要求月用量达到 80%，Pro 要求周用量达到 80%。Plus 和 Business Standard 除了周用量达到 80% 外，还可以在 5 小时额度用完、且所选卡将在 3 天内到期时兑换。详见[重置卡兑换规则](./pool-and-rate-limits.zh.md#codex-重置卡手动兑换护栏)。
- **`web_search` 与 `image_generate` 工具**：
  - 将 `CodexWebSearchProvider` 注册到 DSH 原生 `web_search` 能力插槽（`ctx.web`），调用 `https://chatgpt.com/backend-api/codex/alpha/search`（模型 `gpt-5.6-terra`，传输/5xx 最多尝试 5 次，响应上限 2 MiB）。在设置中关闭 Codex 的 `web_search` 开关只会令其 `available()` 返回 `false`，将能力让渡给其他已注册搜索服务商，而不会禁用宿主工具。
  - 作为 `image_generate` 的默认首选服务商（`gpt-image-2`，经 `/backend-api/codex/images/{generations,edits}`），通过[图片账号调度](./image-account-pool.zh.md)管理多账号。

---

## Claude (Anthropic)

### 认证：Keychain 同步与独立 OAuth

- **Claude Code 凭据同步**：点击登录时优先读取 Claude Code 原生凭据存储——macOS 钥匙串条目 `Claude Code-credentials`，失败或非 macOS 时回退到 `${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json`。导入的账号会标记为 `keychainBound: true`。
  - 插件每 5 分钟对绑定账号执行一次后台同步；刷新时走 `refreshClaudeSynced`：先检查外部（如 `claude` CLI）是否已轮换出更新的令牌，若由本插件执行刷新则会回写至 Claude Code 凭据存储（`writeBackClaudeCodeCredentials`），保持双方同步。
- **独立浏览器 OAuth**：显式选择浏览器登录（或本地无 Claude Code 凭据）时，通过 `https://claude.ai/oauth/authorize` 与 `https://claude.ai/v1/oauth/token` 运行 PKCE 流程（随机空闲 `localhost` 端口 `/callback`）。独立账号不设置 `keychainBound`，到期前 5 分钟独立刷新，避免多个 Claude 账号争抢同一份钥匙串条目。

### 端点与 CLI 身份伪装

- **Messages API**：`https://api.anthropic.com/v1/messages?beta=true`（`anthropic-version: 2023-06-01`、`x-app: cli`、`anthropic-dangerous-direct-browser-access: true`）。每次请求都会将必需的 Claude Code 身份声明作为首个 `system` 块。
- **模型目录与用量**：`https://api.anthropic.com/v1/models?beta=true`（读取 `max_input_tokens`、`max_tokens`、`enabled`/`adaptive` 思考类型及支持的推理档位）与 `https://api.anthropic.com/api/oauth/usage`（同时兼容新版 `limits` 数组与旧版 `five_hour`/`seven_day*` 字段）。
- **CLI 版本声明**：发送 `User-Agent: claude-cli/<version> (external, cli)`，版本号由 `ClaudeCliVersionCache` 从 `https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest` 解析，下限取本机 `claude --version` 与内置 `2.1.283` 中较新者。

### 提示缓存（`claudePromptCacheTtl`）

- **TTL 模式**：`'5m'`（默认——仅发送 `{ type: "ephemeral" }` 省略 `ttl`，写入按基础输入价 1.25× 计费）或 `'1h'`（发送 `{ type: "ephemeral", ttl: "1h" }`，写入按基础输入价 2× 计费）。两种时长下的缓存读取价格一致。
- **优先级与设置页实时覆盖**：可在 YAML 中配置 `claudePromptCacheTtl`，也可在 **设置 → 订阅 → Claude → 管理 → 提示缓存有效期**（写入 `provider-settings.json` 的 `promptCacheTtl`）无需重启实时覆盖。携带 `purpose` 的辅助请求（如上下文压缩、会话标题生成）始终保持 `5m`。
- **缓存断点规则**：Anthropic 单次请求最多允许 4 个断点，且禁止在 `5m` 标记之后出现 `1h` 标记，因此同一请求所有断点共用同一 TTL：
  1. 最后一个 `system` 块放 1 个断点（覆盖按名称排序的 `tools` + `system`）。
  2. 在扁平化后的消息内容块中最多放 3 个断点（`MESSAGE_CACHE_BREAKPOINTS = 3`），从最后一个可用块起每隔 `CACHE_BLOCK_STRIDE = 15` 个块向前标记。
  3. 断点绝不落在 `thinking` 或 `redacted_thinking` 块上（Anthropic 会以 HTTP 400 拒绝），遇到时自动回退到最近的可标记块。
  4. 对话中途插入的 `system` 消息原地转为 `<system-reminder>…</system-reminder>` 用户文本块，不提前提升至顶层 `system`，避免破坏已缓存前缀。

### 快速模式（`speed: "fast"`）

- **模型**：Claude Opus 5.5、Fable 5.2、Mythos 5.2 与 Opus 5（`CLAUDE_FAST_MODELS`，同时兼容 `-YYYYMMDD` 日期快照后缀，依据 [fast mode 文档](https://platform.claude.com/docs/en/build-with-claude/fast-mode#feature-availability)；`/v1/models` 不声明该能力）。这些模型与 Codex 一样提供输入框**速度**开关和 `/fast` 命令。
- **协议**：快速请求在请求体中加入 `speed: "fast"`，并在 `anthropic-beta` 中加入 `fast-mode-2026-02-01`。标准请求不变。带 `purpose` 的辅助请求（压缩、会话标题）始终使用标准速度。
- **计费**：Pro、Max、Ultra 套餐下，快速模式只从 usage credits 扣费，即使套餐额度仍有剩余。对话中途开启时，整段上下文会按未缓存的快速价格再计费一次。
- **回退**：API 拒绝快速请求时（HTTP 429 或 529，或提到 fast mode、speed、usage credits、extra usage 的 400/402/403），插件发出警告，以标准速度重发该轮一次，并对该账号+模型的快速模式施加短时冷却，避免后续轮次反复发起必然失败的快速请求（重新登录或手动重新开启快速模式会立即清除冷却）。
- **持久化**：选择与 Codex 共用 `model-speeds.json`，按底层模型 ID 记录。子代理默认速度仍仅适用于 Codex（Claude 子代理默认保持标准速度，除非在该子会话内显式覆盖）。

### 延迟加载工具（`claudeDeferTools`）

- **配置方式**：`claudeDeferTools` 接收非空且无首尾空白的字符串数组——每项为精确工具名或以 `*` 结尾的前缀模式（如 `mcp__*`，单个 `*` 匹配全部工具；不支持正则）。
- **满足的 Anthropic API 约束**：
  - 匹配 `claudeDeferTools`（或由 DSH 标记 `deferLoading: true`）的工具会附带 `defer_loading: true`。
  - 仅当至少有一个工具被延迟加载时，才在 `tools` 首位注入 Anthropic 服务端正则工具搜索工具（`type: "tool_search_tool_regex_20251119"`，`name: "tool_search_tool_regex"`）。由于搜索工具本身处于已加载状态，即使延迟所有其他工具也满足“不能全部工具都延迟”的 API 限制。
  - 若无工具匹配延迟规则，则保持 `tools` 数组原样且不注入搜索工具。
  - 绝不对延迟工具附加 `cache_control`（缓存标记留在 `system` 上），且工具列表始终按名称排序以稳定缓存前缀。

### 保留思考块与 `block_binding` Beta

- `adaptive` 与 `enabled` 两种思考模式均显式设置 `display: "summarized"`，确保思考摘要正常显示在界面“思考”面板中（`adaptive` 默认 `omitted`）。
- **前缀绑定回放**：`assembleAnthropicMessages` 为请求基准（`system` + 与顺序无关的 `tools`）、前置非思考消息块、响应正文以及前驱思考块签名/载荷计算 SHA-256 摘要。后续轮次仅在目标具体服务商、账号与模型完全一致且链条未断裂时回放带签名的 `thinking` 与 `redacted_thinking` 块。
- **拒绝回退与 `block_binding` Beta**：
  - 若 Anthropic 仍以 HTTP 400 拒绝回放的思考块（`Invalid signature/data in [redacted_]thinking block`），`ClaudeAdapter` 会自动去掉回放思考块重试一次，并记录 `reset: true` 屏障，后续不再重发该点之前的思考块。
  - 对使用自适应思考的 Claude 5.1+ 模型（`checksThinkingPrefix`），适配器会附加 `block_binding: { prefix_mismatch_behavior: "drop_block" }` 以及 `thinking-binding-controls-2026-08-01` Beta 请求头，在出现不可见前缀偏差时丢弃旧块而非直接 400 报错。

### 工具调用 ID 归一化与截图体积预算

- **工具调用 ID 归一化**：Messages API 要求 `tool_use.id` 与 `tool_result.tool_use_id` 符合 `^[a-zA-Z0-9_-]+$`。合规 ID 原样透传；跨服务商会话中的不合规 ID（例如 Codex 产生的 `call_…|fc_…`）会在请求侧确定性映射为 `<清洗前缀>_<16 字符 base64url sha256>`（≤ 64 字符且无碰撞），不改写持久化历史。合并后的用户消息中，所有 `tool_result` 块会自动归并到最前面。
- **失败的工具结果**：Messages API 只接受 `is_error: true` 的 `tool_result` 携带非空文本。失败结果的各文本块以换行符连接，作为一个字符串发送；其中的图片会放在同一条用户消息的所有 `tool_result` 块之后，并以标签注明所属调用；`resolveImages` 为每张图片添加的引用说明则作为文本留在结果内。经过这一步后文本仍为空或仅含空白字符的失败结果（例如内容为空）会填入固定占位文本。成功结果的图片仍保留在结果内。不改写持久化历史。
- **图片尺寸限制与卸载预算**：
  - 单图限制（`CLAUDE_IMAGE_LIMIT`）：最长边 `2000` px、上限 `3,750,000` 字节（低于 Anthropic 5 MB base64 单图上限），超过 `softBytes: 1,000,000` 字节即触发重编码，避免大体积无损截图快速耗尽请求预算。
  - 单次请求内联图片总预算（`CLAUDE_REQUEST_IMAGE_BUDGET`）：`20 MiB` base64 数据（在 Anthropic 32 MB 请求体上限下留出约 12 MiB 给提示词、工具和文本）。在支持图片卸载的 DSH 0.2+ 宿主上，超出预算会抛出携带 `offloadImages` 的 `IMAGE_OFFLOAD_REQUIRED`，由宿主将最早的图片卸载为文本/路径引用后重试。

---

## Grok (X Premium / xAI)

### 认证与 OIDC 域名锁定

- **OIDC 发现**：从 `https://auth.x.ai/.well-known/openid-configuration` 获取授权与令牌端点（内存缓存）。`assertXaiEndpoint` 强制校验两个端点均为 `https:` 且主机名为 `x.ai` 或 `*.x.ai`，拒绝任何其他域名。
- **OAuth 流程**：使用客户端 ID `b1a00492-073a-47ea-816f-4c329264a828` 在 `127.0.0.1:56121/callback` 运行 PKCE 流程。换取令牌时同时回传 `code_verifier` 与 `code_challenge`（`S256`）；返回 HTTP 403 表示当前 X 套餐不含 API OAuth 权限。刷新令牌为表单提交，在过期前 2 分钟提前刷新。

### 端点、CLI 代理目录与计费查询

- **Responses 流式接口**：`https://api.x.ai/v1/responses`（`store: false`、`stream: true`、`prompt_cache_key: sessionId`）。无工具请求会省略 `tools`、`tool_choice`、`parallel_tool_calls`，规避 xAI 对无工具调用的 HTTP 400 校验错误。
- **双源模型目录**：
  - `https://api.x.ai/v1/models` 决定可用模型权威列表（自动过滤 `imagine`/`image-`/`video`/`embed` 等非对话模型）。
  - `https://cli-chat-proxy.grok.com/v1/models`（携带 `x-xai-token-auth: xai-grok-cli`）补充显示名、描述、按由弱到强排序的 `reasoning_efforts` + 默认 `reasoning_effort`，以及可选 `context_windows` 档位。若 CLI 代理不可达，会优雅降级并保留上次已知的元数据。
- **计费与用量**：`https://cli-chat-proxy.grok.com/v1/billing?format=credits`（携带 `x-xai-token-auth: xai-grok-cli`），同时兼容新版 `creditUsagePercent` + `currentPeriod` 与旧版以美分计价的 `monthlyLimit`/`used`。当响应未含 `subscriptionTier` 时，回退读取访问令牌 JWT 中的数字 `tier` 声明（`Free`、`SuperGrok`、`X Basic`、`X Premium`、`X Premium+`、`SuperGrok Heavy`、`SuperGrok Lite`、`SuperGrok Plus`）。
- **`context_windows` 档位**：当 CLI 目录为某模型广告了多个可选 `context_windows` 档位时，设置页提供按模型上下文窗口选择器（多账号池场景取交集），`GrokAdapter` 按所选值设置 `contextWindow`（默认回退 `256,000`）。

### 媒体与搜索工具

- **`x_search`**：以非流式方式调用 `https://api.x.ai/v1/responses`（`grok-4` + 内置 `x_search` 工具），支持最多 10 个 `allowed_x_handles` 或 `excluded_x_handles`（互斥）、日期范围及图片/视频理解开关。
- **`video_generate`**：向 `https://api.x.ai/v1/videos/generations` 提交 `grok-imagine-video-1.5` 任务（1–15 秒，支持画幅、分辨率与参考图 URL），每 3 秒轮询 `GET /v1/videos/{request_id}`（最长 10 分钟），完成后下载 MP4 至 `~/.dsh/plugins/subscriptions/videos/`。
- **`image_generate`**：通过 `https://api.x.ai/v1/images/{generations,edits}` 调用 `grok-imagine-image-2.0`（`response_format: "b64_json"`），在指定 `provider: "grok"` 或 Codex 未登录时生效，走[图片账号调度](./image-account-pool.zh.md)。
- 上述工具均可在 **设置 → 订阅 → Grok → 管理** 中按需开关（对新建会话生效）。

---

## GitHub Copilot

### 认证：两代令牌与实时 `Editor-Version`

- **设备流 + 令牌交换**：通过 GitHub OAuth 设备流（`https://github.com/login/device/code` 与 `/login/oauth/access_token`，VS Code Copilot Chat 客户端 ID `Iv1.b507a08c87ecfe98`，scope `read:user`）获取长期有效的 GitHub OAuth 令牌并存于 `refreshToken`。
- **短期 Copilot API 令牌**：每次刷新（过期前 5 分钟提前刷新或 401 重试）都会用 GitHub 令牌向 `https://api.github.com/copilot_internal/v2/token` 换取约 30 分钟有效的 Copilot API 令牌存入 `accessToken`（缺失 `expires_at` 时保守回退为 25 分钟）。只有换取接口返回 HTTP `401` 且 GitHub 的消息为 `Bad credentials` 时，才会移除登录信息。其他 `401` 会保留登录信息并提示重新登录，`403` 按暂时故障处理，详见[令牌刷新失败](./pool-and-rate-limits.zh.md#令牌刷新失败时)。
- **实时 VS Code `Editor-Version`**：Copilot 会对过旧的 `Editor-Version` 返回 `401 IDE token expired`。`latestVsCodeVersion` 会从 `https://update.code.visualstudio.com/api/releases/stable` 拉取最新稳定版本号（缓存 24 小时，离线回退 `1.107.0`），并在 401 重试时强制刷新后再重新换取令牌。含图片输入时附加 `copilot-vision-request: true`。

### 双协议路由、自动改道与手动 `wire` 锁定

- **按目录自动选路**：模型发现（`https://api.githubcopilot.com/models`）保留 `model_picker_enabled === true` 且 `policy.state !== "disabled"` 的模型，并记录 `supported_endpoints`：
  - 支持 `/chat/completions` 的模型默认走 `https://api.githubcopilot.com/chat/completions`（使用 `max_completion_tokens` 与 `stream_options: { include_usage: true }`）。
  - 仅列出 `/responses` 的模型（如较新的 GPT-5.5/5.6 系列）走 `https://api.githubcopilot.com/responses`（使用 `max_output_tokens` 与 `include: ["reasoning.encrypted_content"]`）。
- **工具 + 推理档位自动改道**：同时支持双协议、默认走 `/chat/completions` 的模型，当单次请求同时携带函数工具与非 `'none'` 的 `reasoningEffort` 时，`copilotRequestWire` 会自动改道至 `/responses`，避免 Copilot 在 `/chat/completions` 上返回 HTTP 400 `invalid_request_body`。
- **Responses 条目归一化与推理回放**：由于 Copilot 的 Responses 网关在每个 SSE 事件上都会生成新的不透明 `item.id`，`CopilotResponsesItemNormalizer` 基于 `output_index` 稳定条目标识（支持并行工具调用交错输出），并在适配器内存中按 `账号 × 会话 × 模型` 缓存已完成的加密推理条目（30 分钟空闲 TTL、单作用域上限 64 条、最多 32 个作用域，任意 Copilot 认证变更时清空），保证多轮工具链能回放推理上下文。
- **手动 `wire` 锁定**：在插件配置 `models.copilot` 条目中设置 `wire: "chat-completions"` 或 `wire: "responses"` 可覆盖目录推断（在使用静态 `models.copilot` 禁用在线发现时尤为关键）。
- **无用量端点**：GitHub Copilot 不提供订阅配额查询接口（`usage()` 返回 `{ supported: false }`），因此不进入用量看板（参见[用量追踪](./usage-tracking.zh.md)），在跨服务商账号池中紧迫度评分为 0（参见[账号池与限流机制](./pool-and-rate-limits.zh.md)）。

---

## Google AI Ultra

在 **设置 → 订阅 → Google AI Ultra** 登录拥有符合条件套餐的账号。内置桌面应用 OAuth 客户端无需配置。请求适用 Gemini API 免费服务条款，Google 要求 API 使用者年满 18 岁。[套餐](https://ai.dev/ultra) · [Gemini API 免费服务条款](https://ai.google.dev/gemini-api/terms#unpaid-services)

如需使用自定义客户端，请在同一层同时提供 ID 和密钥。插件依次检查界面设置、插件配置（`config.googleAiUltra`）、环境变量 `GOOGLE_AI_ULTRA_CLIENT_ID` 和 `GOOGLE_AI_ULTRA_CLIENT_SECRET`，最后使用内置客户端。清除界面中的覆盖设置后，按此顺序使用下一层已配置的凭据或内置客户端。详见[配置与存储](./configuration-and-storage.zh.md#googleaiultra-配置项)。

- **登录与刷新**使用 PKCE、OIDC nonce 和每账号独立的 ES256 DPoP 密钥。回调侦听 `127.0.0.1` 的随机端口，路径为 `/oauth2callback`，最多等待 10 分钟。手动完成时粘贴完整回调 URL。访问令牌会提前 5 分钟刷新。Google 授权的默认有效期为 7 天，过期后需重新登录。
- **推理**使用 `POST /v1beta/interactions:createPerUserQuota`。每次请求发送完整的类型化对话步骤，始终设置 `store: false`。支持用户和工具结果中的图片、函数工具，以及同账号同模型的思考签名回放。请求最多生成 65,536 个输出 token。
- **额度**由同一账号的全部模型共享。插件没有额度查询入口。服务端返回至少 5 分钟的重置等待时间时，插件在该账号下的所有模型上执行冷却。账号池可切换至其他账号。

| 模型 | 推理等级 | 默认 |
| --- | --- | --- |
| Gemini 4 Hydrogen | low、medium、high、xhigh | high |
| Gemini 4 Neon | low、medium、high、xhigh | high |
| Gemini 4 Carbon | low、medium、high | medium |
| Gemini 3.5 Flash-Lite | minimal、low、medium、high | low |
| Gemini Flash-Lite (Latest) | minimal、low、medium、high | low |

内置目录固定，可通过 `models.google-ai-ultra` 覆盖。

---

## Kimi Code

- **登录**：进入 **设置 → 订阅 → Kimi Code**，在浏览器中确认设备码。插件通过 Kimi Code CLI 在 `auth.kimi.com` 上的 OAuth 设备码流程授权，并在 refresh token 轮换时保存新凭据。
- **推理与模型目录**：推理使用 `https://api.kimi.com/coding/v1/chat/completions`。模型目录从同一域名的 `GET /coding/v1/models` 读取，失败时回退到内置清单。工具回合会回传 `reasoning_content`，可选推理档取决于模型声明，例如 `low`、`high`、`max`。
- **用量**：使用同一 OAuth token 请求 `GET /coding/v1/usages`。详见 [Kimi、GLM 与 Qwen 的实时额度](./usage-tracking.zh.md#kimiglm-与-qwen-的实时额度)。

## GLM Coding Plan

- **登录**：ZCode 浏览器授权会为账号获取或复用 `zcode-api-key`。登录前通过 [`glm.station`](./configuration-and-storage.zh.md#顶层配置项) 选择 `bigmodel`（国内，默认）或 `zai`（国际）。推理、目录和额度读取都使用已保存账号自己的站点。
- **推理与模型目录**：Chat Completions 的基础地址为 `https://open.bigmodel.cn/api/coding/paas/v4` 或 `https://api.z.ai/api/coding/paas/v4`。插件从对应站点根地址的 `/api/paas/v4/models` 读取账号的 GLM-5 目录，失败时用内置清单兜底。支持的模型会发送 `thinking: { type: "enabled" }` 和 `low`、`high` 或 `max` 推理档。
- **用量**：设置页展示站点返回的额度窗口和可用重置卡。详见 [Kimi、GLM 与 Qwen 的实时额度](./usage-tracking.zh.md#kimiglm-与-qwen-的实时额度)。

Kimi 和 GLM 依赖各自 CLI 的授权流程，上游调整可能影响登录。GLM 签发的 Key 是否按预期扣减 Coding Plan 额度，需要用真实账号在账单中确认。

## Qwen 千问AI平台

- **接入**：在 Qwen 卡片中保存 [千问AI平台 API Key](https://platform.qianwenai.com/home/api-keys)。每把 Key 对应独立账号。前缀决定推理基础地址，`sk-sp-` 走 [Token Plan 端点](https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1)，`sk-ws-` 或 `sk-` 走[按量计费端点](https://maas.qianwenaiapi.com/compatible-mode/v1)。请使用千问AI平台签发的 Key。
- **目录与额度**：保存 Key 后先用内置模型清单。在对应账号行点击**登录查询额度**，通过设备码关联控制台会话。会话有效时可发现该账号的模型列表，并[读取额度或余额](./usage-tracking.zh.md#kimiglm-与-qwen-的实时额度)。过期后在同一账号行重新授权即可，推理继续使用 API Key。
- **模型选项**：可用 `models.qwen` 手工覆盖目录。Qwen3.8 等声明推理档的模型会在选择器中显示可选等级，例如 `low`、`medium`、`xhigh`。
