# 开发指南

[English](./development.md) · [文档目录](./README.zh.md)

本文档介绍 `dsh-plugin-subscriptions` 的宿主兼容性策略、构建与单元测试命令、离线 Playwright UI 回归脚本、自动发布流程与仓库结构。

## DSH 宿主兼容性与 Peer 依赖范围策略

- 开发与测试使用 DSH `0.4.0-rc.1`、Cordis `4.3.0`、Schemastery `3.21.0` 和 React `19.3.1`。使用 Node `24.22.3` 或更高的 24.x 版本和 `pnpm@10.26.2`。
- 插件保留 DSH `0.2.0-rc.2` 的最低版本要求。五个 DSH 包共用以下 peer 依赖范围。
  ```
  >=0.2.0-rc.2 || >=0.2.1-0 || >=0.2.2-0 || >=0.2.3-0 || >=0.3.0-0 || >=0.4.0-0
  ```
  DSH 启动时使用 `includePrerelease: true`，而 npm 默认排除未明确列出的预发布版本。每次支持新的预发布系列时，在所有 DSH peer 依赖中加入对应的 `-0` 范围，并更新 `test/dsh-compatibility.spec.ts`。该测试同时验证两种匹配方式。插件未设置会覆盖 peer 检查的 `engines.dsh`。
- **宿主挂载元数据**：`package.json` 通过 `dsh.bundle.patch` 指向 `cordis.patch.yml`（实现 Node 端自激活），并通过 `dsh.client`（`platform: "web"`）声明注入 `@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-ui-settings` 与 `@deepseek-ai/dsh-client-locale`。

## 构建与单元测试

```sh
pnpm install        # 安装依赖（CI 中使用：pnpm install --frozen-lockfile）
pnpm build          # 原地执行 tsc && tsdown 更新 lib/（保留 dsh-hmr 文件监听）
pnpm build:clean    # 清空 lib/ 后全量重建（删除或重命名源码文件后使用）
pnpm test           # 重新生成 lib-test/ 并运行测试
```

`package.json` 中的其他生命周期脚本：

- `pnpm clean`：清空 `lib/` 目录
- `pnpm prepare`：运行 `tsdown -c tsdown.prepare.config.ts`
- `pnpm prepublishOnly`：运行 `pnpm build:clean && pnpm test`

类型检查已包含在 `pnpm build`（`tsc`）和 `pnpm test`（`tsc -p tsconfig.test.json`）中，无需单独执行 `typecheck` 脚本。

## 热加载（`dsh-hmr`）

在 `dsh web` 中以本地 `link:` 方式开发时，前端与后端改动均可免重启热加载：

- **前端 UI（`lib/client.js`）**：`dsh web` 默认已启用 `@deepseek-ai/dsh-client-hmr`，无需额外配置。宿主会每 500 ms 轮询 `lib/client.js` 元数据，重新构建后自动替换已打开标签页中的浏览器 bundle，无需刷新页面。
- **后端插件（`lib/`）**：`dsh-base` 默认以 `root: []` 挂载 `@deepseek-ai/dsh-hmr`（仅监听 profile 配置变更）。如需启用后端插件热加载，请在 `~/.dsh/profiles/web/cordis.patch.yml` 中添加 `hmr` 配置：

  ```yaml
  - id: hmr
    disabled: false
    config:
      base: /absolute/path/to/dsh-plugin-subscriptions
      root:
        - lib
  ```

  注意：`cordis.patch.yml` 会整块替换 `hmr` 行的 `config` 对象。如果你已经配置了 `hmr` 监听其他本地插件（例如共用一个 `base` 目录），请将本插件的 `lib` 路径追加到现有的 `config.root` 列表中，不要重复添加 `- id: hmr`。

- **使用与生命周期说明**：
  1. 首次添加或修改 `hmr` patch 后，需重启一次 `dsh web` 使 Chokidar 挂上目录监听。
  2. 此后直接运行 `pnpm build`（原地执行 `tsc && tsdown`）覆盖 `lib/` 中的文件即可自动触发热加载。
  3. 由于 `dsh-hmr` 仅监听已有文件的 Chokidar `'change'` 事件，删除 `lib/` 目录会导致监听句柄失效。若删除或重命名源码文件后执行了 `pnpm build:clean`（或 `pnpm clean`），之后需重启一次 `dsh web` 让 Chokidar 重新挂上 `lib/` 监听。

## 离线 Playwright UI 回归脚本

`test/*-browser.mjs` 下包含 9 个独立的浏览器回归脚本，直接通过已安装的 `rolldown` 实时打包 React 测试夹具并驱动无头 Chromium，全程离线运行（无需运行中的 DSH 服务，也不依赖真实账号或凭据）。

DSH 0.4 将界面组件放在浏览器入口中。单元测试与浏览器测试通过 `test/host-primitives.cjs` 加载 DSH 发布的组件，插件运行时由宿主提供这些组件。

通过 `PLAYWRIGHT_PATH` 指向本地 Playwright 包目录（可选设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定自定义 Chromium 可执行文件）：

```sh
# 1. 账号管理弹窗（默认状态、严格模型白名单、保存失败重试、子代理速度、中英双语与窄屏适配）
PLAYWRIGHT_PATH=/path/to/playwright node test/account-manager-browser.mjs

# 2. 真实 SubscriptionsAuthController + PoolUsageTracker + RPC 路由（需先编译测试文件）
pnpm exec tsc -p tsconfig.test.json
PLAYWRIGHT_PATH=/path/to/playwright node test/freshness-browser.mjs

# 3. 服务商模型编辑器（显示顺序、上下文窗口、工具开关、子代理速度、自定义显示名与默认推理档）
PLAYWRIGHT_PATH=/path/to/playwright node test/model-editor-browser.mjs

# 4. 服务商标签栏、窄屏滚动可见性、登录状态流转与 Codex Credits 展示
PLAYWRIGHT_PATH=/path/to/playwright node test/provider-tabs-browser.mjs

# 5. 额度展示模式（已用/剩余）、过期与失败恢复、跨标签同步、中文与窄屏布局
PLAYWRIGHT_PATH=/path/to/playwright node test/quota-display-browser.mjs

# 6. 设置页帮助提示（悬停、键盘聚焦/Escape、点击外部与触屏交互）
PLAYWRIGHT_PATH=/path/to/playwright node test/settings-help-browser.mjs

# 7. 状态栏用量徽章显示模式、本地存储异常容错、中英双语设置与窄屏布局
PLAYWRIGHT_PATH=/path/to/playwright node test/subscription-usage-browser.mjs

# 8. 紧凑额度条与预算目标
PLAYWRIGHT_PATH=/path/to/playwright node test/compact-quota-browser.mjs

# 9. 点击刷新额度、请求合并与失败恢复
PLAYWRIGHT_PATH=/path/to/playwright node test/subscription-usage-refresh-browser.mjs

```

## 隔离宿主兼容性检查与手动探针

- **Copilot 回放探针（`scripts/manual/real-copilot-replay-probe.mjs`）**：用于针对真实端点手动验证 Copilot Responses 加密推理回放行为的诊断脚本。

## 发布流程

自动发布工作流位于 `.github/workflows/release.yml`，推送 `v*` Git 标签时触发：

1. 在 `package.json` 中更新 `"version"`，提交到 `main` 后推送匹配的 `vX.Y.Z` 标签：
   ```sh
   git tag vX.Y.Z
   git push origin main vX.Y.Z
   ```
2. `Release` 工作流在 `ubuntu-latest` 上运行（Node 24、`packageManager` 指定的 `pnpm`、最新版 `npm` ≥ 11.5.1）：
   - 校验标签名与 `v${package.json.version}` 一致，且该版本尚未发布至 npm。
   - 若版本号包含 `-`，自动选择 `next` dist-tag 并标记 GitHub Release 为 `--prerelease`，否则使用 `latest`。
   - 依次执行 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm test` 与 `npm pack --dry-run`。
   - 通过 **npm Trusted Publishing（OIDC）** 附带构建溯源（provenance）发布（`npm publish --registry=https://registry.npmjs.org --provenance --access public --tag "$DIST_TAG"`，无需长期 npm Token）。
   - 执行 `gh release create "$TAG" --verify-tag --generate-notes` 创建对应的 GitHub Release。

## 仓库目录结构

```text
.
├── cordis.patch.yml                 # DSH 插件包自激活补丁
├── package.json                     # 包元数据、peer 版本范围与构建/测试脚本
├── screenshots.json                 # docs/images/ 下 README 截图清单
├── .github/workflows/release.yml    # 基于标签与 OIDC 的 npm / GitHub 自动发布工作流
├── docs/                            # 中英双语文档目录、技术参考与界面截图
├── scripts/
│   └── manual/real-copilot-replay-probe.mjs # 手动 Copilot Responses 推理回放探针
├── src/
│   ├── index.ts                     # Cordis 插件入口、Config Schema、RPC 与工具注册
│   ├── http.ts                      # 出站代理路由（proxy.json）与 Happy Eyeballs 超时下限
│   ├── provider-settings.ts         # 持久化服务商 UI 偏好（provider-settings.json）
│   ├── model-defaults.ts            # 按模型默认推理档位（model-defaults.json）
│   ├── model-speeds.ts              # Codex 输入框速度偏好持久化（model-speeds.json）
│   ├── codex-budget-defaults.ts     # Codex 默认上下文窗口与本地输出预留常量
│   ├── compat.ts / json-text.ts     # 跨宿主类型与 BOM 兼容辅助
│   ├── auth/                        # auth.json 存储、OAuth PKCE / 设备流、Claude 钥匙串同步与 RPC
│   ├── providers/                   # 各服务商适配器、令牌管理、账号池、健康度、用量与重置卡
│   ├── translate/                   # Anthropic、Responses、Chat Completions、Google Interactions 与图片转换器
│   ├── tools/                       # image_generate、video_generate、x_search 与别名注册
│   ├── usage/                       # 本地用量窗口追踪、历史预折叠、看板聚合与 RPC
│   └── client/                      # Web 设置界面、额度徽章、模型/账号编辑器与用量看板
│                                    # （UsageDashboard.tsx、UsageCharts.tsx、UsageHeatmap.tsx、
│                                    #  ActiveWindowsPanel.tsx、usage-dashboard-state.ts、usage-dashboard-styles.ts）
└── test/                            # Node 单元测试（*.spec.ts）与离线 Playwright UI 回归（*-browser.mjs）
```
