# dsh-plugin-bisect (v0.4.8)

> **Default-on crash protection in DSH's bottom-left sidebar: closes the native error dialog on crash, locates broken plugins automatically in isolation, keeps running until fixed, and restarts DSH with 1 click.**

`dsh-plugin-bisect` adds a **Guard** switch (`Guard: Off / On` or `守护: 关 / 开`, with automatic `Auto / 中文 / English` detection and setup switcher) in DSH's bottom-left footer (`sidebar.footer.action`) backed by a detached plain-Node parallel watchdog (`--watch` and OS-login `--watch-daemon`). On first launch, Guard and OS login auto-start are enabled by default with a dismissible notice pointing to Setup (`去设置 / Settings`). When a plugin crashes DSH, the watchdog terminates the hung native crash dialog once recovery opens, wakes the recovery dialog if accidentally closed while unresolved, auto-closes when fixed or healthy, and lets you confirm plugin roles (`Core Protected`, `Built-in`, `Faulty`, `Pre-disabled`) before relaunching cleanly.

[简体中文说明](./README.zh-CN.md) · [Upstream PR Proposal](./docs/UPSTREAM_PR_PROPOSAL.md)

## Deployment Options

### Scheme A (Recommended · Native Plugin Zero-Friction)

1. **Install as a DSH plugin (`dsh-plugin-bisect`)**:
   - Enables **Guard (`守护: 开 / 关`)** and OS login auto-start by default on first run, showing a one-time reminder above the bottom-left footer slot (`sidebar.footer.action`) with `Settings` / `Got it`. Turns amber if enabled while the watchdog is offline; clicking restarts it.
   - Declares Cordis 4 server contract `inject = ['connection']`, serving `/api/dsh-bisect.status`, `/api/dsh-bisect.toggle`, `/api/dsh-bisect.ack-notice`, and `/api/dsh-bisect.open-setup`.
2. **Persistent Watchdog & Native Dialog Replacement**:
   - Spawns a persistent session watchdog (`--watch`) plus optional OS-login daemon (`--watch-daemon`) with `ELECTRON_RUN_AS_NODE: '1'` and a multi-resolution high-DPI icon (`32/64/128`).
   - When a crash occurs and a valid relaunch path exists, closes DSH's redundant native error popup cleanly, opens a centered `600×500` card dialog, wakes it if closed while still crashing, and auto-closes once DSH recovers.
3. **3-Layer Extreme-Case Protection, Roles & Multi-Culprit Isolation**:
   - **Layer 1 (Direct crash-log suspects / pre-load fallback)**: Tests single or multiple plugins named in crash logs first and prunes false positives. Pre-load crashes are caught automatically when login auto-start (`--watch-daemon`) or Scheme B is active.
   - **Layer 2 (Multi-culprit iterative bisect)**: When 2+ plugins fail simultaneously, verifies disabling culprit #1 and continues monotone prefix binary search in `os.tmpdir()` (up to `maxCulprits=8`), then prunes redundant disables for conflict pairs.
   - **Layer 3 (Non-plugin crashes / manual fallback / write errors)**: Detects `baseline_failed` without disabling healthy plugins; shows clear badges for `⚠ Faulty`, `🔒 Core Protected`, `Built-in`, and `Pre-disabled` entries; surfaces permission errors cleanly.
   - Live YAML diff updates immediately as you toggle checkboxes. A timestamped backup is written when you click **Apply selection**, followed by 1-click **Restart DSH**.

### Scheme B (Alternative · Standalone Desktop Launcher)

If you prefer a standalone launcher without DSH sidebar UI, or want to configure Guard / OS login auto-start / language:
- Windows: double-click `DSH Guard Setup.cmd` (or run `npx dsh-plugin-bisect --setup`)
- macOS: double-click `DSH Guard Setup.command`
- Linux: run `npx dsh-plugin-bisect --setup` (or `--launcher-ui`)

Opens the local setup wizard where you can toggle Guard protection, toggle OS login auto-start (`--watch-daemon`), switch UI language (`Auto / 中文 / English`), or create a standalone desktop "DSH Guard" shortcut.

## CLI & Headless Tools (Zero Dependencies · Node.js >= 18)

```bash
# Enable / disable the bottom-left Guard watchdog preference from CLI
npx dsh-plugin-bisect --enable-guard
npx dsh-plugin-bisect --disable-guard

# Run session watchdog or OS-login startup daemon
npx dsh-plugin-bisect --watch --pid <dshPid> [--launch-cmd "<dsh-launch-command>"]
npx dsh-plugin-bisect --watch-daemon

# Open standalone setup & Guard preferences wizard
npx dsh-plugin-bisect --setup

# Wrap a DSH command directly in autonomous guard mode
npx dsh-plugin-bisect --guard --ui --health-url "http://127.0.0.1:3000/" --timeout-ms 15000 -- <your-dsh-launch-command>

# Preview the local recovery popup UI (including post-locate checkbox list, safe mock data)
npx dsh-plugin-bisect --preview-ui

# Read-only health check on profile, backups & recent crash logs
npx dsh-plugin-bisect --doctor

# Restore the latest timestamped backup
npx dsh-plugin-bisect --restore
```

## Environment Variables

- `DSH_PROFILE_DIR`: Top priority; points directly to the active profile directory.
- `DSH_PROFILE`: Target profile name (e.g. `desktop`, `clean`, `web`).
- `DSH_LAUNCH_CMD`: Executable command used to relaunch DSH or run probe tests.
- `DSH_HOME`: Root DSH directory (defaults to `~/.dsh`).

## Safety Guarantees

- **Transparent default-on with 1-click disable**: First run turns Guard & login auto-start on with an explicit bottom-left notice so you can turn either off anytime in Setup (`--setup`).
- **User owns the final disable decision**: Locating a broken plugin marks `Faulty`, `Built-in`, and `Pre-disabled` entries clearly while locking `Core Protected` plugins (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, etc.).
- **Isolated probing & lossless YAML**: Binary search runs inside `os.tmpdir()` copies, writes `cordis.patch.yml.bak-<timestamp>` before applying edits, preserves comments/CRLF, and redacts home paths & API keys.

## Development

```bash
npm test
```

## License

MIT

