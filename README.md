# dsh-plugin-bisect (v0.5.2-2)

> **Opt-in crash protection in DSH's bottom-left sidebar: after you explicitly enable it, the Guard replaces the native error dialog on crash, locates broken plugins automatically in isolation, keeps the recovery window open until DSH is healthy, and applies changes and restarts DSH with 1 click.**

`dsh-plugin-bisect` adds a **Guard** switch (`Guard: Off / On` or `守护: 关 / 开`, with automatic `Auto / 中文 / English` detection and a setup switcher) in DSH's bottom-left footer (`sidebar.footer.action`) backed by a detached plain-Node parallel watchdog (`--watch` and OS-login `--watch-daemon`). A **gear settings button** next to the guard switch opens the setup window for Guard, OS login auto-start, and language. **First run does not enable anything silently**: a one-time consent dialog asks you to opt in, with Crash Guard preselected and OS login auto-start unchecked. Declining is remembered and not asked again for this consent version. Legacy v0.4.8 silent auto-start entries are removed during migration and consent is requested again.

[简体中文说明](./README.zh-CN.md) · [Upstream PR Proposal](./docs/UPSTREAM_PR_PROPOSAL.md)

## Deployment Options

### Scheme A (Recommended · Native Plugin)

1. **Install as a DSH plugin (`dsh-plugin-bisect`)**:
   - **No npm package is published yet** (the npm name returns 404). Install from the GitHub Release zip: download `dsh-plugin-bisect-v0.5.2-2.zip`, extract it, and place the extracted `dsh-plugin-bisect` folder under your active DSH profile's `node_modules/dsh-plugin-bisect` (or install it as a local plugin through DSH's plugin manager). Restart DSH and confirm `dsh-plugin-bisect` is enabled in the plugin manager.
   - Requires Node.js >= 18 and a recent DSH release whose Cordis server contract includes `inject = ['connection']` (the plugin was built and tested against DSH 0.2.x; other versions are untested).
   - On first run, shows an explicit consent dialog: **Enable Crash Guard** (preselected) and **Start with system login** (unchecked, depends on Guard). Clicking **Not now** stores a persisted refusal and keeps everything off. The footer switch can reopen the consent dialog while it is still pending.
   - Declares Cordis 4 server contract `inject = ['connection']`, serving `/api/dsh-bisect.status`, `/api/dsh-bisect.toggle`, `/api/dsh-bisect.consent`, `/api/dsh-bisect.ack-notice`, and `/api/dsh-bisect.open-setup`.
2. **Persistent Watchdog, Host Heartbeat & Native Dialog Replacement**:
   - Once opted in, immediately spawns both a persistent session watchdog (`--watch`) and a resident background daemon (`--watch-daemon`) with `ELECTRON_RUN_AS_NODE: '1'` and a multi-resolution high-DPI icon (`16/24/32/48/64/128/256`). The resident daemon keeps running after DSH exits (survives DSH restarts) and is stopped only when Guard is turned off or cleanup runs. OS login auto-start only controls whether the daemon is launched at login; it does not gate the current-session daemon.
   - When the DSH host PID exits, the session watchdog keeps observing crash logs for a 10s window before classifying the exit as a clean exit, so Electron crash logs written a few seconds after exit are still caught.
   - The plugin writes a per-profile host heartbeat to `bisect-host-<profile>.json` (about every 1.2s; stale after 6s; marked exited on clean shutdown). Legacy `bisect-host.json` is still read as a fallback. The recovery window auto-closes only after the same profile has been continuously healthy for about 4s (or Guard is disabled).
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
- Windows: double-click `DSH Guard Setup.cmd` (or run `node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --setup`)
- macOS: double-click `DSH Guard Setup.command`
- Linux: run `node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --setup` (or `--launcher-ui`)

Opens the local setup wizard where you can toggle Guard protection, toggle OS login auto-start (`--watch-daemon`), switch UI language (`Auto / 中文 / English`), or create a standalone desktop "DSH Guard" shortcut (the first-run consent itself is answered in the main window dialog).

## One-Click Cleanup & Uninstall

No separate uninstaller binary is required. Run the CLI from the extracted plugin folder (or from a git checkout):

```bash
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --cleanup
# alias
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --uninstall
```

Cleanup stops only verified own watchdogs (own command line + matching process start time; skipped if identity cannot be verified or termination fails), closes own recovery windows (by unique `dsh-bisect-ui-window` marker, also checking the stop result), removes marked OS auto-start entries and own desktop launchers, and deletes `bisect-guard.json`, `bisect-host-<profile>.json`, legacy `bisect-host.json`, `bisect-watchdog.log` and `dsh-bisect-*` temp directories. **It never deletes your files, DSH profiles, or DSH data.**

To fully remove the plugin, remove it from DSH's plugin manager (which also stops injecting client UI), then run cleanup to remove watchers and OS auto-start. If installed from a release zip, delete the extracted/unzipped plugin folder afterward.

## CLI & Headless Tools (Zero Dependencies · Node.js >= 18)

The npm package is **not published yet** (npm returns 404), so `npx dsh-plugin-bisect` does not work today. Use the release zip/git checkout and run:

```bash
# Enable / disable the Guard watchdog preference from CLI (accepts consent on enable)
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --enable-guard
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --disable-guard

# Run session watchdog or OS-login startup daemon
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --watch --pid <dshPid> [--pid-started-at <ms>] [--launch-cmd "<dsh-launch-command>"]
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --watch-daemon

# Open standalone setup (Guard settings, auto-start, language, cleanup; first-run consent is answered in the main window dialog)
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --setup

# Stop watchdogs, close recovery windows, remove auto-start/launchers/state/temp dirs
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --cleanup
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --uninstall

# Wrap a DSH command directly in autonomous guard mode
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --guard --ui --health-url "http://127.0.0.1:3000/" --timeout-ms 15000 -- <your-dsh-launch-command>

# Preview the local recovery popup UI (including post-locate checkbox list, safe mock data)
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --preview-ui

# Read-only health check on profile, backups & recent crash logs
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --doctor

# Restore the latest timestamped backup
node "<extracted-dir>/bin/dsh-plugin-bisect.mjs" --restore
```

## Cross-Platform Notes

- **Windows**: fully implemented and manually exercised on v0.5.0 (`.cmd` auto-start, Startup folder, PowerShell process start-time/command-line checks, high-DPI app window); v0.5.1+ changes are covered by the unit test suite and Windows CI, not by a fresh manual desktop run. `.cmd` shortcuts must use an absolute Node path.
- **macOS**: LaunchAgent `.plist`, `.command` launcher, and POSIX `ps` identity checks are implemented; recovery prefers an installed Chromium-based browser `--app` window and falls back to the default browser. Code paths are unit-tested with platform overrides but not yet verified on a real macOS machine.
- **Linux**: `.desktop` auto-start, `ps` / `/proc` identity checks, and the same Chromium `--app` / fallback browser logic are implemented; unit tests and CI run on Ubuntu, but not yet verified on a real Linux desktop.
- CI runs the unit tests on Ubuntu (Node 18/20/22) and Windows (Node 22).
- The `bisect-guard.json` settings file is shared per `DSH_HOME` (cross-process lock + atomic replace prevent lost updates), while host heartbeats are isolated per profile (`bisect-host-<profile>.json`).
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
- **Isolated probing & lossless YAML**: Binary search runs inside `os.tmpdir()` copies, writes `cordis.patch.yml.bak-<timestamp>` before applying edits, validates the resulting YAML by re-parsing it, atomically replaces the file via temp file + fsync + retrying rename (never deletes the old file first), preserves comments/CRLF, and redacts home paths & API keys.
- **Crash-safe state & HTTP boundary**: Guard config writes use a cross-process lock and atomic replace; host heartbeats are per-profile; heartbeat/config writes are atomic with retry. Local HTTP servers reject non-loopback Host headers and oversized or malformed JSON bodies (413/400), and authenticated action routes require the random per-launch token.
- **No over-claiming**: only Windows has had a real desktop walkthrough; macOS/Linux remain untested on real machines.
- **Status semantics**: when bisect exhausts candidates without a consistent single culprit, the result is marked `inconclusive` (`no_consistent_single_culprit`), not "no culprit".

## Development

```bash
npm test
```

## License

MIT
