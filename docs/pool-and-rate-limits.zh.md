# 模型池、付费额度兜底与限流处理

[English](./pool-and-rate-limits.md) | 中文 · [文档索引](./README.zh.md) · [README](../README.zh.md)

本文档说明 `PoolAdapter` 的账号调度机制、订阅额度耗尽与 Codex 付费 credits 兜底规则、失败分类与冷却策略、各服务商 429 重置信号解析，以及 Codex 重置卡手动兑换的安全护栏。

图片工具的独立账号调度（与对话模型池分离），请参阅[图片账号调度](./image-account-pool.zh.md)。单账号池白名单与独立账号模型入口，请参阅[账号与模型管理](./account-management.zh.md)。

## 账号池、`families` 与 `tiers`

当同一 provider 登录了两个及以上账号，且 `pool.enabled` 与 `pool.autoAccounts` 均开启时，模型选择器会展示所有符合条件账号的模型目录**并集**（按模型 ID 去重）：

- **共有模型**（≥2 个账号列出）：在对应账号间自动 failover，并保持按会话粘性。
- **单账号模型**（仅 1 个账号列出）：直接路由到该账号；即使该账号不是默认账号，模型仍会出现在选择器中。
- **显式 `pool.families`**：替换指定目录模型的自动成员列表（仅限同一 provider，跨 provider 成员会被忽略）。
- **可选 `pool.tiers`**：在首个成员所属的 provider 分组下新增额外的选择器条目，支持跨模型或跨 provider 的异构回退列表。
- **保守能力交集**：`resolveModel` 对所有成员的 `contextWindow`（取最小值）、`defaultMaxTokens`（取最小值）、`reasoning.efforts`（取交集）与 `inputModalities`（取交集）求交集，确保 failover 后请求依然合法。

### 账号 Key 解析（`pool.families` / `pool.tiers`）

- 省略 `account` 时解析为该 provider 当前的默认账号。
- Claude、Grok、Copilot 与 Google AI Ultra 的 `account` 为稳定账号 key（通常是邮箱或登录名）。
- **Codex** 的规范账号 key 同时包含 workspace 与用户（`["<workspace-id>","user","<user-id>"]`）。在配置中可以填写规范 key、登录邮箱，或裸 workspace ID（仅当该 workspace 下只登录了一个用户时有效）。存在歧义的引用不会解析到任何账号，避免误打到其他账号。

## 调度策略与额度分层

所有策略都会先过滤掉 adapter 不可用、正在 `PoolHealthRegistry` 冷却中，或已**耗尽**（任一适用窗口 `usedPercent >= 100` 且没有可用 Codex 付费 credits）的成员。

当所有当前可用成员均已耗尽且均无可用 credits 时，调度会立即抛出 `QUOTA` 错误并停止请求，避免静默扣费。

### 付费 Credits 兜底层（`creditFunded`）

针对 Codex 账号（`src/providers/pool-usage.ts` 中的 `codexCreditsFunded`）：

- 当适用窗口已达 `>= 100%` 时，仅当 `credits` 表明仍有可消费余额时账号才保持候选资格：`overageLimitReached !== true`，且满足 `unlimited === true`、有限数值 `Number(balance) > 0`，或 `balance === undefined && hasCredits === true`。
- 在**所有**策略下，候选成员都严格分为两个优先级层级：
  1. **订阅包含额度（`included`，`creditFunded !== true`）**：所有仍有订阅包含额度的账号（包括用量在 `95%–99%` 的接近满额账号）。
  2. **付费 Credits 兜底（`creditFunded === true`）**：订阅窗口已达 `>= 100%` 但仍有可用 Codex credits 的账号。此类账号永远排在所有仍有包含额度的账号**之后**。

### 用量上限

账号可以为自己保留一部分额度，不让账号池使用（账号偏好中的 `usageLimits`，在 **管理** 面板中编辑）。`session`（5 小时）、`weekly`、`monthly` 各接受 1 到 100 的整数百分比；未填写表示不设限。以 `other` 上报但时长为一个月的窗口按 `monthly` 处理；其他 `other` 窗口不受限。

- 当适用于成员模型的某个窗口 `usedPercent >= 上限` 且尚未到达 `resetsAt` 时，该成员会被跳过。所有策略均如此，持有付费 credits 的 Codex 账号也不例外。
- 没有可用账号时，请求以 `QUOTA` 错误停止，并在服务商给出重置时间时说明最早恢复时间。若另有账号只是处于冷却中，则改为报告其冷却等待。
- 设限账号在用量快照过期时会等待刷新完成。查询失败时沿用最后一次读数，直到重置时间过去。从未取得读数（首次查询失败，或服务商没有用量接口）时账号保持可用。
- 上限并非精确值：快照缓存 5 分钟，且进行中的请求不会被打断。
- 仅影响账号池的 LLM 路由。独立账号入口、工具、图片生成以及 `pool.enabled: false` 时均不受此限制。

### 策略对比

| 策略 | 排序公式 | 接近满额（`95%–<100%`） | 会话粘性 |
| --- | --- | --- | --- |
| `priority` | 在 `included` 内按配置/默认顺序排列，随后是 `creditFunded`。 | 与其他 `included` 成员同等对待。 | 只要粘性成员未冷却、未耗尽且 `stickySpendsCredits` 为 `false`（即不存在“粘性成员在花 credits 而池中仍有 `included` 成员”的情况），则保持粘性。 |
| `quota_aware`*（默认）* | 必需消耗速率：跨适用窗口取 `max(remaining / timeUntilReset)`（每毫秒需消耗的窗口比例）。缺少 `resetsAt` 时回退到 `5h` / `7d` / `30d` 基准；无用量遥测的 provider（如 Copilot）得分为 `0`。 | 归入 `nearFull` 排在 `< 95%`（`scored`）之后，组内仍按消耗速率排序，并始终排在 `creditFunded` 之前。 | 在 `scored` 内，除非 `bestUrgency > stickyUrgency * switchMargin`（默认 `2`），否则保持粘性。当 `scored` 为空时，仅在 `!stickySpendsCredits` 时才在 `quotaFull`（`[...nearFull, ...creditFunded]`）中保持粘性——因此粘性 `creditFunded` 账号会让位于 `95%–99%` 的包含额度账号，但在所有包含额度都耗尽后仍保持粘性。 |
| `quota_normalized` | 无量纲相对进度评分：`remaining / clamp(timeLeft / durationMs, 0.001, 1)`。缺少 `durationMs` 或 `resetsAt` 时仅按 `remaining` 评分，不猜测窗口总时长。 | 与 `quota_aware` 相同的 `95%` 后备组、`100%` 排除及 `creditFunded` 最后兜底层。 | 与 `quota_aware` 相同的滞后倍率及 `!stickySpendsCredits` 规则。 |

粘性与用量缓存补充说明：

- 粘性按 `sessionId|poolId` 缓存在内存中（LRU 上限 `1000` 条），仅在成员实际输出第一个非 `usage` 内容块后才会更新。
- `PoolUsageTracker` 将用量快照缓存 `5 分钟`（健康成员采用 stale-while-revalidate 后台刷新）。已耗尽与 `creditFunded` 快照在过期后会阻塞等待新一次拉取，以便重置或余额耗尽立即影响当次路由。拉取失败会进入负缓存冷却，并在下次成功刷新前保留先前已知的耗尽或 `creditFunded` 状态。

## 失败分类与冷却策略

Failover 仅发生在输出首个内容块**之前**（前置 `usage` 元数据块会先缓冲）。冷却记录仅存在于内存中（`PoolHealthRegistry`，`src/providers/pool-health.ts`），进程重启或账号登录/退出时自动清空。

| 错误码 | 处理动作 | 冷却时长 | 冷却范围 |
| --- | --- | --- | --- |
| `QUOTA`、`RATE_LIMIT` | 切换成员并使该账号用量缓存过期 | 优先使用服务商披露的 `retry-after` / 重置时间，否则 `5 分钟`（`DEFAULT_QUOTA_COOLDOWN_MS`）。账号池最多跳过整个账号 1 小时。 | `claude` 为**单成员**（按模型限额，不截断）；其他服务商为**整账号**。 |
| `GOOGLE_AI_ULTRA_ALLOWANCE_LIMIT` | 切换成员 | Google 提供重置等待时间时，按该时间冷却 | **整账号**（该账号的所有 Gemini 模型） |
| `ACCOUNT_SUSPENDED` | 切换成员 | `24 小时`（`AUTH_COOLDOWN_MS`） | 整账号 |
| `AUTH`、`INVALID_CREDENTIAL`、`MISSING_CREDENTIAL` | 切换成员 | `24 小时`（`AUTH_COOLDOWN_MS`，重新登录后立即清除） | 整账号 |
| `SERVER` | 切换成员 | `60 秒`（`TRANSIENT_COOLDOWN_MS`）；Codex 在 SSE 过载错误披露 `retry-after` 时优先采用该值 | 单成员 |
| `TIMEOUT`、`HTTP_402`、`HTTP_404` | 切换成员 | `60 秒`（`TRANSIENT_COOLDOWN_MS`） | 单成员 |
| `EMPTY_RESPONSE`、`TRANSPORT` | 切换成员 | **无冷却**（不记录冷却，其他会话仍可立即使用该成员） | — |
| `CONTEXT_WINDOW_EXCEEDED`、`ABORTED`、`HTTP_400`、图片输出错误及其他错误 | 立即抛出 | 无 | — |

### 何时提前解除冷却

如果服务商要求整个账号等待超过 1 小时，账号池最多跳过该账号 1 小时。期间有新请求时，账号池可以重新查询用量。只有查询成功、数据来自限流之后且适用于当前模型，并且仍有订阅额度或可用的 Codex credits，账号池才会提前解除这次冷却。查询失败、缺少适用窗口或只有旧数据时，冷却继续生效。

不超过 1 小时的限流、默认的 5 分钟等待、Claude 单模型冷却和 Google AI Ultra 月度额度冷却都按原定时间执行。用量查询也不会清除认证或服务故障记录。

如果所有成员都因额度或限流而冷却，且最新用量确认每个成员都已耗尽额度、没有可用的 Codex credits，账号池会直接返回 `QUOTA`，不发送推理请求。需要等待重试时，账号池会把最早可恢复成员的实际等待时间传给重试插件。例如，唯一账号收到 41 小时的限流时，插件仍按 41 小时判断是否超过 `rateLimit.maxWaitMs`。

## 各服务商 429 重置信号与等待策略

仅在 HTTP `429` 上解析能够明确指明“是哪个限流窗口拒绝了本次请求”的信号（`src/providers/rate-limit.ts` 与 `src/providers/common.ts`）：

| 服务商 | 采信的 429 重置信号（按优先级） | 刻意忽略的头（仅作诊断日志） |
| --- | --- | --- |
| **Codex** | JSON 响应体字段 `resets_in_seconds`、`reset_after_seconds`、`resets_at`、`reset_at` → 回退 `retry-after` 头 | `x-codex-{primary,secondary}-reset-after-seconds`（每次响应均携带的滚动快照） |
| **Claude** | `anthropic-ratelimit-unified-reset`、`anthropic-ratelimit-unified-fallback-reset` 头 → JSON 响应体 `resets_at`、`resetsAt`、`reset_at`、`retry_after` → 回退 `retry-after` 头 | `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-reset`（各分桶滚动快照） |
| **Grok** | JSON 响应体字段 `retry_after`、`retry_after_seconds`、`resets_at`、`reset_at` → 回退 `retry-after` 头 | `x-ratelimit-reset-*`（各分桶滚动快照） |
| **Google AI Ultra** | Google RPC `RetryInfo`、`Retry-After` | 同一账号共享月度额度，耗尽时可切换账号层成员 |
| **Copilot** | RFC 7231 `retry-after` 头 | 未识别的 GitHub 限流头通过 `onWarn` 输出诊断 |

若 429 未携带任何已识别的重置时刻，会向 `onWarn` 输出一行诊断日志，列出相关限流头与响应体前 200 字符。

### 重试策略与 `rateLimit.maxWaitMs`

- 五条订阅路由向 `@deepseek-ai/dsh-llm-retry` 声明同一套基础重试形状：首次尝试后最多重试 `10` 次，从 `1s` 起指数退避并带 `20%` 抖动，本地退避上限 `60s`（`DEFAULT_RETRY`）。
- 对服务商披露的重置时刻会额外加上 `2s` 时钟偏差余量（`RESET_GRACE_MS`，下限 `1s`），且作为 `providerRetryAfterMs` 上报时**刻意不做截断**。当等待时长超过 `rateLimit.maxWaitMs`（默认 `6 小时`）时，`@deepseek-ai/dsh-llm-retry` 会立即让本轮失败并附带真实重置时刻，而不是把重试预算浪费在尚未重开的窗口上。
- **与账号池的协作**：池中单个账号返回 429 时会冷却并立即 failover 到下一个健康账号，无需等待。只有当池中**所有**成员都在冷却时，才会向上抛出 `RATE_LIMIT` 并携带池中最早的恢复时间。
- **退避上限取舍**：启用 `rateLimit.wait: true` 时，路由的 `maxDelayMs` 会放宽至 `max(60s, rateLimit.maxWaitMs)` 以接受较长的窗口等待。由于该上限同时作用于本地指数退避，未披露重置时间的瞬时错误（`TRANSPORT`、`SERVER`、`TIMEOUT`）在第 10 次重试时单次退避最长可达 `512s`（而非 `60s`）。设置 `rateLimit.wait: false` 可恢复 `60s` 上限（10 次重试总计约 5 分钟）。

## Codex 重置卡手动兑换护栏

[OpenAI 的手动兑换规则](https://help.openai.com/en/articles/20001498-how-resets-work-in-codex)要求至少一项可重置额度的已用比例超过 20%。为减少误操作，插件在「设置」的「订阅」页按套餐采用更高门槛。

| 套餐 | 插件允许兑换的条件 |
| --- | --- |
| Plus、Business Standard | 周用量达到 80%，或 5 小时额度已用完且所选卡将在 72 小时内到期（含第 72 小时） |
| Pro 100、200、500 | 周用量达到 80% |
| Go | 月用量达到 80%。插件将时长为 28 至 31 天的 `other` 窗口识别为月额度 |

插件依据 `usage.plan` 判断套餐。无法识别套餐或刷新失败时，插件会阻止兑换。确认框只显示套餐覆盖、重置时间尚未到达的账号级用量。单个模型的用量不参与判断。

1. 服务端刷新用量和卡片列表，选出有有效 ID、尚未到期且最早到期的卡。到期时间未知的卡排在最后，不能用于 72 小时例外。
2. 用户确认后，服务端在 60 秒内凭一次性票据重新核对账号、用量和同一张卡的到期时间。若该卡不再符合条件，用户需重新确认。
3. 仅当 `/consume` 返回 `reset` 时，插件才切分实际有用量且受覆盖的统计窗口。若返回 `nothing_to_reset`，插件会刷新用量，提示未扣卡，并允许下次兑换。
4. 若请求超时或响应无法识别，当前插件进程会阻止该账号再次兑换。请先在 Codex 核实卡片状态，避免重复扣卡。
