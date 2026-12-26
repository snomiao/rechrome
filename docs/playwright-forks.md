# Playwright forks and bridge diagnostics

rechrome drives Chrome through two vendored forks rather than unpatched upstream Playwright:

- **`lib/playwright`** ([`snomiao/playwright`](https://github.com/snomiao/playwright), forked from [`microsoft/playwright`](https://github.com/microsoft/playwright)) — provides the patched `playwright-core` bundles and the Chrome extension (`packages/extension`).
- **`lib/playwright-cli`** ([`snomiao/playwright-cli`](https://github.com/snomiao/playwright-cli), forked from [`microsoft/playwright-cli`](https://github.com/microsoft/playwright-cli)) — thin CLI entrypoint over `playwright-core`.

Prebuilt artifacts from those pinned commits live in `vendor-src/` (`playwright-core.tgz`, `playwright-cli.js`, `SOURCE`) and unpack into `vendor/` during `bun install` (`scripts/vendor-cli.sh`), so installs work without checking out submodules or downloading browsers. (`lib/playwright-multi-tab` is legacy and excluded from current extension and CLI resolution.)

## Patches carried in the forks

| Feature | What the fork adds | Status |
|---|---|---|
| Multi-tab & persistent sessions | `tab-new`, `tab-list`, `tab-select`, `tab-close`, and the per-session CLI daemon | Fork patch |
| `PLAYWRIGHT_MCP_EXTENSION_ID` | Select a custom Chrome extension ID instead of the hardcoded default | Fork patch |
| `PLAYWRIGHT_MCP_PROFILE_DIRECTORY` | Target an existing Chrome `--profile-directory` and auto-detect Chrome's user data dir by OS | Fork patch |
| `PLAYWRIGHT_MCP_LOAD_EXTENSION` | Re-adds `--load-extension` and forces Chromium when running `rech provision-profile --experimental` | Fork patch |

See [Upstream sync workflow](upstream-sync.md) for how upstream Microsoft commits are merged weekly, and [Extension licensing and release](extension-release.md) for extension build and notice requirements.

## Bridge connection diagnostics and recovery

Each extension-bridge connection attempt records fixed phase names (`launch`, `retry`, WebSocket accepted, initialized, timeout/close) in its own private `.bridge.jsonl` file under `~/.cache/ms-playwright/bridge` (or `PLAYWRIGHT_MCP_BRIDGE_LOG_DIR` when set for the Playwright process).

- Records contain an attempt ID, PID, and timing only — no URLs, tokens, page text, or raw error messages.
- CLI startup `stderr` is saved separately in a unique `.err` file per launch and is not part of the sanitized `.bridge.jsonl` log.
- A failed automated connection page retires itself at its deadline only if it is still on the original connection URL. The profile's worker can remove older connection pages for the same attempt and relay while preserving other attempts, attached tabs, and tabs that navigated away.
- Automatic recovery does not reload the extension. Only for a newer version does the daemon have it reload itself, once no open session in the profile would lose anything (see [Updates](../README.md#updates)). If the extension worker itself stops responding, reload it explicitly in Chrome (`chrome://extensions`). With extension 0.2.6 or later, open sessions go on after that.

Source changes to the fork require rebuilding the Playwright bundles (`bun run build-playwright`) and, for extension edits, a new version in its `manifest.json` and a resync of `extension/`. The daemon of an installed rechrome brings that version to Chrome by itself. From a checkout, copy it to `~/.rechrome/extension` and reload the unpacked extension in Chrome.
