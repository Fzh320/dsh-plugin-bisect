# dsh-plugin-bisect (v0.4.7)

> **When a DSH update breaks a plugin and crashes startup, toggle Guard in the bottom-left sidebar, auto-bisect in isolation, and restart DSH with 1 click.**

`dsh-plugin-bisect` adds an opt-in **Guard** switch (`Guard: Off / On` or `守护: 关 / 开`, with automatic `Auto / 中文 / English` detection and setup switcher) in DSH's bottom-left footer (`sidebar.footer.action`) backed by a detached plain-Node parallel watchdog (`--watch`). When a plugin crashes DSH or triggers a host reset, it checks in `os.tmpdir()` isolation, lets you confirm which plugins to keep enabled (preserving any already-disabled plugins), auto-closes when finished, and restarts DSH cleanly.

[简体中文说明](./README.zh-CN.md) · [Upstream PR Proposal](./docs/UPSTREAM_PR_PROPOSAL.md)

## Deployment Options

### Scheme A (Recommended · Native Plugin Zero-Friction)

1. **Install as a DSH plugin (`dsh-plugin-bisect`)**:
   - Registers a **Guard (`守护: 关 / 开 / 异常`)** button in DSH's bottom-left sidebar list slot (`sidebar.footer.action`) with `options.id` compliance. Turns amber if enabled while the watchdog is not running; clicking attempts to restart it.
   - Declares Cordis 4 server contract `inject = ['connection']`, serving `/api/dsh-bisect.status` & `/api/dsh-bisect.toggle`.
2. **Parallel Watchdog**:
   - When enabled, spawns a plain-Node session watchdog (`node bin/dsh-plugin-bisect.mjs --watch --pid <dshPid>`) with `ELECTRON_RUN_AS_NODE: '1'`.
   - Cleans up old zombie watchers automatically when a new host session starts, and strips `ELECTRON_RUN_AS_NODE` whenever probing or relaunching the desktop app.
3. **3-Layer Extreme-Case Protection & Multi-Culprit Isolation**:
   - **Layer 1 (Direct crash-log suspects / pre-load fallback)**: Tests single or multiple plugins named in crash logs first and prunes false positives. For pre-load crashes while Guard was off, use Scheme B (`--setup` / `--guard`).
   - **Layer 2 (Multi-culprit iterative bisect)**: When 2+ plugins fail simultaneously, verifies disabling culprit #1 and continues monotone prefix binary search in `os.tmpdir()` (up to `maxCulprits=8`), then prunes redundant disables for conflict pairs.
   - **Layer 3 (Non-plugin crashes / manual fallback / write errors)**: Detects `baseline_failed` (still crashes with all third-party plugins disabled) without disabling healthy plugins; shows full manual checkboxes when no probe or direct suspect exists; surfaces permission/write errors cleanly.
   - Live YAML diff updates immediately as you toggle checkboxes (`Running` / crimson `Disabled` / `Protected`). A timestamped backup is written when you click **Apply selection**, followed by 1-click **Restart DSH**.

### Scheme B (Alternative · Standalone Desktop Launcher)

If you prefer not to inject a footer button into DSH, or need pre-load crash protection while Guard was off:
- Windows: double-click `DSH Guard Setup.cmd` (or run `npx dsh-plugin-bisect --setup`)
- macOS: double-click `DSH Guard Setup.command`
- Linux: run `npx dsh-plugin-bisect --setup` (or `--launcher-ui`)

Creates a standalone desktop "DSH Guard" shortcut that wraps your existing DSH launcher without altering original app files.

## CLI & Headless Tools (Zero Dependencies · Node.js >= 18)

```bash
# Enable / disable the bottom-left Guard watchdog preference from CLI
npx dsh-plugin-bisect --enable-guard
npx dsh-plugin-bisect --disable-guard

# Run session watchdog (pass --launch-cmd to enable 1-click Restart DSH and probe runner)
npx dsh-plugin-bisect --watch --pid <dshPid> [--launch-cmd "<dsh-launch-command>"]

# Open standalone launcher setup wizard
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

- **Opt-in only**: Guard stays OFF until you click the bottom-left button or run `--enable-guard`.
- **User owns the final disable decision**: Locating a broken plugin shows checkboxes with adjacent **Running / Disabled** states so you can review or override before writing `cordis.patch.yml`.
- **Isolated probing & core protection**: Binary search runs inside temporary `os.tmpdir()` copies, creates `cordis.patch.yml.bak-<timestamp>` before writing, and locks core entries (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, etc.).
- **Lossless YAML & redacted reports**: Preserves comments, CRLF/LF endings, overrides, and masks local paths and API tokens.

## Development

```bash
npm test
```

## License

MIT

