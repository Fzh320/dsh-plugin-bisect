# dsh-plugin-bisect (v0.5.0)

> **Opt-in crash protection in DSH's bottom-left sidebar: after you explicitly enable it, the Guard replaces the native error dialog on crash, locates broken plugins automatically in isolation, keeps the recovery window open until DSH is healthy, and applies changes and restarts DSH with 1 click.**

`dsh-plugin-bisect` adds a **Guard** switch (`Guard: Off / On` or `守护: 关 / 开`, with automatic `Auto / 中文 / English` detection and a setup switcher) in DSH's bottom-left footer (`sidebar.footer.action`) backed by a detached plain-Node parallel watchdog (`--watch` and OS-login `--watch-daemon`). A **gear settings button** next to the guard switch opens the setup window for Guard, OS login auto-start, and language. **First run does not enable anything silently**: a one-time consent dialog asks you to opt in, with Crash Guard preselected and OS login auto-start unchecked. Declining is remembered and not asked again for this consent version. Legacy v0.4.8 silent auto-start entries are removed during migration and consent is requested again.

[简体中文说明](./README.zh-CN.md) · [Upstream PR Proposal](./docs/UPSTREAM_PR_PROPOSAL.md)

## Deployment Options

### Scheme A (Recommended · Native Plugin)

1. **Install as a DSH plugin (`dsh-plugin-bisect`)**:
   - On first run, shows an explicit consent dialog: **Enable Crash Guard** (preselected) and **Start with system login** (unchecked, depends on Guard). Clicking **Not now** stores a persisted refusal and keeps everything off. The footer switch can reopen the consent dialog while it is still pending.
   - Declares Cordis 4 server contract `inject = ['connection']`, serving `/api/dsh-bisect.status`, `/api/dsh-bisect.toggle`, `/api/dsh-bisect.consent`, `/api/dsh-bisect.ack-notice`, and `/api/dsh-bisect.open-setup`.
2. **Persistent Watchdog, Host Heartbeat & Native Dialog Replacement**:
   - Once opted in, spawns a persistent session watchdog (`--watch`) and optional OS-login daemon (`--watch-daemon`) with `ELECTRON_RUN_AS_NODE: '1'` and a multi-resolution high-DPI icon (`16/24/32/48/64/128/256`).
   - The plugin writes a per-profile host heartbeat to `bisect-host.json` (about every 1.2s; stale after 6s; marked exited on clean shutdown). The recovery window auto-closes only after the same profile has been continuously healthy for about 4s (or Guard is disabled).
   - On crash with a valid relaunch path, closes DSH's redundant native error popup, opens a centered `600×500` card dialog, wakes it if closed while still crashing, and auto-closes once DSH recovers.
3. **Recovery Window Lifecycle & Safe Cleanup**:
   - On Windows, when the Electron runtime bundled with DSH is available, the recovery window is a frameless Electron window with a page-owned title bar (minimize/close); otherwise it falls back to an Edge/Chrome `--app` window.
   - Each recovery window uses a unique `--user-data-dir` under `os.tmpdir()` and is tracked by PID + process start time. Closing first waits for the page's `/api/heartbeat` handshake to receive `autoClosed` and close itself; only after a timeout does it terminate a verified own window child. It never kills `chrome.exe` by name.
   - If the fallback default browser is used, no child process is tracked and only the page closes itself.
4. **3-Layer Extreme-Case Protection, Roles & Multi-Culprit Isolation**:
   - **Layer 1 (Direct crash-log suspects / pre-load fallback)**: Tests single or multiple plugins named in crash logs first and prunes false positives. Pre-load crashes are caught automatically when login auto-start (`--watch-daemon`) or Scheme B is active.
   - **Layer 2 (Multi-culprit iterative bisect)**: When 2+ plugins fail simultaneously, verifies disabling culprit #1 and continues monotone prefix binary search in `os.tmpdir()` (up to `maxCulprits=8`), then prunes redundant disables for conflict pairs.
   - **Layer 3 (Non-plugin crashes / manual fallback / write errors)**: Detects `baseline_failed` without disabling healthy plugins; shows clear badges for `⚠ Faulty`, `🔒 Core Protected`, `Built-in`, and `Pre-disabled` entries; surfaces permission errors cleanly.
   - Live YAML diff updates immediately as you toggle checkboxes. A timestamped backup is written when you click **Apply selection**, followed by 1-click **Apply & Restart**.

### Scheme B (Alternative · Standalone Desktop Launcher)

If you prefer a standalone launcher without DSH sidebar UI, or want to configure Guard / OS login auto-start / language:
- Windows: double-click `DSH Guard Setup.cmd` (or run `npx dsh-plugin-bisect --setup`)
- macOS: double-click `DSH Guard Setup.command`
- Linux: run `npx dsh-plugin-bisect --setup` (or `--launcher-ui`)

Opens the local setup wizard where you can toggle Guard protection, toggle OS login auto-start (`--watch-daemon`), switch UI language (`Auto / 中文 / English`), or create a standalone desktop "DSH Guard" shortcut (the first-run consent itself is answered in the main window dialog).

## One-Click Cleanup & Uninstall

No separate uninstaller binary is required. Run:

```bash
npx dsh-plugin-bisect --cleanup
# alias
npx dsh-plugin-bisect --uninstall
```

Cleanup stops only verified own watchdogs (command line + start time), closes own recovery windows (by unique `dsh-bisect-ui-window` marker), removes marked OS auto-start entries and own desktop launchers, and deletes `bisect-guard.json`, `bisect-host.json`, `bisect-watchdog.log` and `dsh-bisect-*` temp directories. **It never deletes your files, DSH profiles, or DSH data.**

To fully remove the plugin, remove it from DSH's plugin manager (which also stops injecting client UI), then run cleanup to remove watchers and OS auto-start. If installed from a release zip, delete the extracted/unzipped plugin folder afterward.

## CLI & Headless Tools (Zero Dependencies · Node.js >= 18)

```bash
# Enable / disable the Guard watchdog preference from CLI (accepts consent on enable)
npx dsh-plugin-bisect --enable-guard
npx dsh-plugin-bisect --disable-guard

# Run session watchdog or OS-login startup daemon
npx dsh-plugin-bisect --watch --pid <dshPid> [--pid-started-at <ms>] [--launch-cmd "<dsh-launch-command>"]
npx dsh-plugin-bisect --watch-daemon

# Open standalone setup (Guard settings, auto-start, language, cleanup; first-run consent is answered in the main window dialog)
npx dsh-plugin-bisect --setup

# Stop watchdogs, close recovery windows, remove auto-start/launchers/state/temp dirs
npx dsh-plugin-bisect --cleanup
npx dsh-plugin-bisect --uninstall

# Wrap a DSH command directly in autonomous guard mode
npx dsh-plugin-bisect --guard --ui --health-url "http://127.0.0.1:3000/" --timeout-ms 15000 -- <your-dsh-launch-command>

# Preview the local recovery popup UI (including post-locate checkbox list, safe mock data)
npx dsh-plugin-bisect --preview-ui

# Read-only health check on profile, backups & recent crash logs
npx dsh-plugin-bisect --doctor

# Restore the latest timestamped backup
npx dsh-plugin-bisect --restore
```

## Cross-Platform Notes

- **Windows**: fully implemented and manually exercised (`.cmd` auto-start, Startup folder, PowerShell process start-time/command-line checks, high-DPI app window). `.cmd` shortcuts must use an absolute Node path.
- **macOS**: LaunchAgent `.plist`, `.command` launcher, and POSIX `ps` identity checks are implemented; recovery prefers an installed Chromium-based browser `--app` window and falls back to the default browser. Code paths are unit-tested with platform overrides but not yet verified on a real macOS machine.
- **Linux**: `.desktop` auto-start, `ps` / `/proc` identity checks, and the same Chromium `--app` / fallback browser logic are implemented; not yet verified on a real Linux desktop.
- No compiled binaries or third-party runtime dependencies; requires Node.js >= 18 and a path to the DSH launch command.

## Manual Test Plan (not executed automatically)

1. Open `bisect-test` profile with DSH; confirm first-run consent appears, **Enable Crash Guard** is checked, **Start with system login** is unchecked, and no auto-start file/guard process exists yet.
2. Click **Not now**; restart DSH and confirm the dialog does not reappear and Guard stays off.
3. In Setup, enable Guard without auto-start; confirm the footer turns on and no Startup entry exists. Then enable auto-start and confirm the marked entry appears.
4. Trigger the demo crash plugin; confirm the native error popup is replaced, the recovery dialog opens with a unique `dsh-bisect-ui-window-*` temp profile, and it stays open while DSH is unhealthy.
5. Disable the faulty plugin / let DSH start healthily; confirm the dialog closes only after about 4s of repeated healthy heartbeats.
6. Run `--cleanup`; confirm watchdogs and recovery windows stop, auto-start entries disappear, `bisect-guard.json`/`bisect-host.json`/`bisect-watchdog.log` and `dsh-bisect-*` temp dirs are removed, and user files/DSH profiles remain untouched.
7. Simulate a legacy v0.4.8 config with auto-start; confirm migration removes the old auto-start and asks consent again.

## Environment Variables

- `DSH_PROFILE_DIR`: Top priority; points directly to the active profile directory.
- `DSH_PROFILE`: Target profile name (e.g. `desktop`, `clean`, `web`).
- `DSH_LAUNCH_CMD`: Executable command used to relaunch DSH or run probe tests.
- `DSH_HOME`: Root DSH directory (defaults to `~/.dsh`).

## Safety Guarantees

- **Explicit opt-in**: First run does not enable Guard or OS auto-start; only an explicit consent enables them. Declining is persisted.
- **User owns the final disable decision**: Locating a broken plugin marks `Faulty`, `Built-in`, and `Pre-disabled` entries clearly while locking `Core Protected` plugins (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, etc.).
- **Identity-checked process control**: Watchdog and recovery-window termination verifies command line/marker and PID start time before acting, and never kills arbitrary browser processes.
- **Isolated probing & lossless YAML**: Binary search runs inside `os.tmpdir()` copies, writes `cordis.patch.yml.bak-<timestamp>` before applying edits, preserves comments/CRLF, and redacts home paths & API keys.

## Development

```bash
npm test
```

## License

MIT
