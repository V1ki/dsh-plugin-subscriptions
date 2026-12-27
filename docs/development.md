# Development

[中文](./development.zh.md) · [Documentation](./README.md)

Build, test, compatibility policy, UI regression verification, release automation, and repository layout for `dsh-plugin-subscriptions`.

## DSH host compatibility and peer-range policy

- Development and tests use DSH `0.4.0-rc.1`, Cordis `4.3.0`, Schemastery `3.21.0`, and React `19.3.1`. Use Node 24.22.3 or later in the 24.x line and `pnpm@10.26.2`.
- The minimum DSH version remains `0.2.0-rc.2`. All five DSH peers share this range.
  ```
  >=0.2.0-rc.2 || >=0.2.1-0 || >=0.2.2-0 || >=0.2.3-0 || >=0.3.0-0 || >=0.4.0-0
  ```
  DSH app-boot uses `includePrerelease: true`. npm excludes prerelease lines by default unless the range explicitly includes them. Add the corresponding `-0` comparator to each DSH peer when supporting a new prerelease line and update `test/dsh-compatibility.spec.ts`, which exercises both modes. The plugin omits `engines.dsh` so the host checks the peer ranges.
- **Host bundle metadata**: `package.json` declares `dsh.bundle.patch` pointing to `cordis.patch.yml` (Node half self-activation) and `dsh.client` (`platform: "web"`, injecting `@deepseek-ai/dsh-client-ui-renderer`, `@deepseek-ai/dsh-client-ui-settings`, and `@deepseek-ai/dsh-client-locale`).

## Build and unit tests

```sh
pnpm install        # install dependencies (CI uses: pnpm install --frozen-lockfile)
pnpm build          # In-place tsc && tsdown rebuild of lib/ (preserves dsh-hmr watches)
pnpm build:clean    # Remove lib/ and run a clean rebuild (use after deleting/renaming src files)
pnpm test           # Rebuild lib-test/ and run the compiled specs
```

Additional lifecycle scripts in `package.json`:

- `pnpm clean`: removes `lib/`
- `pnpm prepare`: runs `tsdown -c tsdown.prepare.config.ts`
- `pnpm prepublishOnly`: runs `pnpm build:clean && pnpm test`

Type checking runs inside both `pnpm build` (`tsc`) and `pnpm test` (`tsc -p tsconfig.test.json`); there is no separate `typecheck` script.

## Hot reload (`dsh-hmr`)

When developing against a linked local checkout in `dsh web`, both frontend and backend changes can reload without restarting `dsh web`:

- **Frontend UI (`lib/client.js`)**: `@deepseek-ai/dsh-client-hmr` is enabled by default in `dsh web` with zero extra configuration. It stat-polls `lib/client.js` (every 500 ms) and swaps rebuilt browser bundles into open tabs without a full page refresh.
- **Backend plugin (`lib/`)**: `dsh-base` mounts `@deepseek-ai/dsh-hmr` with `root: []` (profile configuration reload only). To opt into backend plugin hot reload, add an `hmr` entry to `~/.dsh/profiles/web/cordis.patch.yml`:

  ```yaml
  - id: hmr
    disabled: false
    config:
      base: /absolute/path/to/dsh-plugin-subscriptions
      root:
        - lib
  ```

  Because `cordis.patch.yml` replaces the `hmr` row's entire `config` object, if you already have an `hmr` entry watching other linked plugins (for example with a shared `base` directory), append this plugin's `lib` path to the existing `config.root` list instead of adding a second `- id: hmr` block.

- **Workflow & lifecycle notes**:
  1. Restart `dsh web` once after adding or updating the `hmr` patch so Chokidar attaches its watches.
  2. Afterwards, run `pnpm build` (in-place `tsc && tsdown`) to overwrite files in `lib/` and trigger hot reload automatically.
  3. Because `dsh-hmr` listens for Chokidar `'change'` events on existing watched files, deleting `lib/` drops its watch. If you delete or rename source files and run `pnpm build:clean` (or `pnpm clean`), restart `dsh web` once afterward so Chokidar re-attaches its watch on `lib/`.

## Offline Playwright UI regression checks

Nine standalone browser scripts under `test/*-browser.mjs` bundle React fixtures via the installed `rolldown` package and drive headless Chromium completely offline (no live DSH server, no real accounts or credentials).

DSH 0.4 provides UI components through its browser entry. Unit and browser tests use `test/host-primitives.cjs` to load the published client factories. The installed plugin uses the host module loader.

Point `PLAYWRIGHT_PATH` to a local Playwright package directory (optionally set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to use a custom Chromium binary):

```sh
# 1. Manage dialog (account defaults, pool allowlist, subagent speed, bilingual & narrow layout)
PLAYWRIGHT_PATH=/path/to/playwright node test/account-manager-browser.mjs

# 2. Real SubscriptionsAuthController + PoolUsageTracker + RPC routes (requires compiled tests)
pnpm exec tsc -p tsconfig.test.json
PLAYWRIGHT_PATH=/path/to/playwright node test/freshness-browser.mjs

# 3. Provider model editor (visibility, context windows, tools, subagent speed, display names, efforts)
PLAYWRIGHT_PATH=/path/to/playwright node test/model-editor-browser.mjs

# 4. Provider tab bar, narrow viewport scrolling, login transitions, and Codex credit balance display and Google AI Ultra OAuth controls
PLAYWRIGHT_PATH=/path/to/playwright node test/provider-tabs-browser.mjs

# 5. Quota display modes (used/remaining), stale/failure recovery, cross-tab sync, Chinese & narrow layout
PLAYWRIGHT_PATH=/path/to/playwright node test/quota-display-browser.mjs

# 6. Settings help tooltips across hover, keyboard focus/Escape, click-outside, and touch
PLAYWRIGHT_PATH=/path/to/playwright node test/settings-help-browser.mjs

# 7. Status-bar usage badge visibility modes, storage error resilience, bilingual setting & narrow layout
PLAYWRIGHT_PATH=/path/to/playwright node test/subscription-usage-browser.mjs

# 8. Compact quota bars and budget targets
PLAYWRIGHT_PATH=/path/to/playwright node test/compact-quota-browser.mjs

# 9. Quota refresh, shared requests and failure recovery
PLAYWRIGHT_PATH=/path/to/playwright node test/subscription-usage-refresh-browser.mjs

```

## Isolated host compatibility checks and manual probes

- **Copilot replay probe (`scripts/manual/real-copilot-replay-probe.mjs`)**: Manual diagnostic script for verifying Copilot Responses encrypted reasoning replay against live endpoints.

## Release workflow

Automated publishing lives in `.github/workflows/release.yml` and triggers on pushing a `v*` git tag:

1. Bump `"version"` in `package.json`, commit on `main`, and push a matching tag `vX.Y.Z`:
   ```sh
   git tag vX.Y.Z
   git push origin main vX.Y.Z
   ```
2. The `Release` workflow runs on `ubuntu-latest` (Node 24, `pnpm` from `packageManager`, latest `npm` ≥ 11.5.1):
   - Verifies the tag matches `v${package.json.version}` and is not already published on npm.
   - Assigns dist-tag `next` (and `--prerelease` on GitHub) when the version contains `-`, otherwise `latest`.
   - Runs `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm test`, and `npm pack --dry-run`.
   - Publishes via **npm Trusted Publishing (OIDC)** with provenance (`npm publish --registry=https://registry.npmjs.org --provenance --access public --tag "$DIST_TAG"`, no long-lived npm token).
   - Creates the GitHub Release via `gh release create "$TAG" --verify-tag --generate-notes`.

## Repository layout

```text
.
├── cordis.patch.yml                 # DSH bundle self-activation patch
├── package.json                     # Package metadata, peer ranges, build/test scripts
├── screenshots.json                 # Manifest of README screenshots in docs/images/
├── .github/workflows/release.yml    # Tagged OIDC npm publish & GitHub release workflow
├── docs/                            # Documentation index, technical references, and screenshots
├── scripts/
│   └── manual/real-copilot-replay-probe.mjs # Manual Copilot Responses replay probe
├── src/
│   ├── index.ts                     # Cordis plugin entry, Config schema, RPC & tool wiring
│   ├── http.ts                      # Outbound proxy routing (proxy.json) & Happy Eyeballs timeout floor
│   ├── provider-settings.ts         # Persistent per-provider UI preferences (provider-settings.json)
│   ├── model-defaults.ts            # Per-model default reasoning efforts (model-defaults.json)
│   ├── model-speeds.ts              # Codex and Claude composer speed persistence (model-speeds.json)
│   ├── codex-budget-defaults.ts     # Codex fallback context window & local output reserve constants
│   ├── compat.ts / json-text.ts     # Cross-host type/BOM helpers
│   ├── auth/                        # auth.json store, OAuth PKCE & device flows, Claude Keychain sync, RPC
│   ├── providers/                   # Per-provider adapters, token managers, model pools, health, usage, reset cards
│   ├── translate/                   # Anthropic, Responses, Chat Completions, Google Interactions & image translators
│   ├── tools/                       # image_generate, video_generate, x_search, and alias registration
│   ├── usage/                       # Local usage window tracking, pre-tracking fold, dashboard aggregation & RPC
│   └── client/                      # Web Settings UI, quota badge, model/account editors, Usage Dashboard
│                                    # (UsageDashboard.tsx, UsageCharts.tsx, UsageHeatmap.tsx,
│                                    #  ActiveWindowsPanel.tsx, usage-dashboard-state.ts, usage-dashboard-styles.ts)
└── test/                            # Node unit tests (*.spec.ts) & offline Playwright browser regressions (*-browser.mjs)
```
