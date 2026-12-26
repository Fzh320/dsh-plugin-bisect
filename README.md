# dsh-plugin-bisect

> **Disable only the broken plugin when a DSH update crashes startup — keep your config and healthy plugins intact.**

When a DSH update breaks a plugin and startup crashes, `dsh-plugin-bisect` automatically binary-searches and disables **only that 1 faulty plugin**, preserving the rest of your plugins and `cordis.patch.yml` settings. It also rescues profiles from DSH's `.bak-*` backups and supports one-command restore.

[简体中文说明](./README.zh-CN.md) · [Upstream PR Proposal](./docs/UPSTREAM_PR_PROPOSAL.md)

## Two Ways to Use It

1. **Install as a normal DSH plugin (`dsh-plugin-bisect`)**:
   - Ships with `cordis.patch.yml` and `./plugin` (`apply(ctx, config)`).
   - Never modifies DSH binaries or overwrites your original shortcut on load.
   - Provides opt-in actions (`installLauncher`, `removeLauncher`, `createBackup`, `restoreBackup`, `getStatus`) so users can explicitly create a separate **DSH Guard** shortcut (`DSH Guard.cmd` / `DSH Guard.command` / `dsh-guard.desktop`).
2. **Use directly from the command line (Node.js >= 18, zero runtime dependencies)**:

```bash
# 1. Create a separate opt-in guard shortcut on your Desktop (recommended)
npx dsh-plugin-bisect --install-launcher --launch-cmd "dsh web"

# 2. Safely remove only the guard shortcut created by this tool
npx dsh-plugin-bisect --remove-launcher

# 3. Wrap DSH directly (autonomous detection: exit code, timeout, fatal logs, optional HTTP health probe)
npx dsh-plugin-bisect --guard --ui --health-url "http://127.0.0.1:3000/" --timeout-ms 15000 -- <your-dsh-launch-command>

# 3b. Preview the local crash-recovery popup dialog directly (safe mock data, no files touched)
npx dsh-plugin-bisect --preview-ui

# 3c. Run a read-only diagnostic check on profile, backups & recent crash logs
npx dsh-plugin-bisect --doctor

# 4. Rescue from DSH's sanitized cordis.patch.yml.bak-* backup
npx dsh-plugin-bisect --check "<probe-command>" --from-bak

# 5. Restore the latest timestamped backup
npx dsh-plugin-bisect --restore
```

## Autonomous Detection Signals (Default)

No manual visual inspection is required for normal crash/boot/render failures:
- **Process crash / non-zero exit code** or terminating crash signal.
- **Startup hang / timeout** (`--timeout-ms`, default `15000`).
- **Fatal log signatures even on exit code `0`** (`dsh desktop host exited with 1: ...`, `ERR_MODULE_NOT_FOUND`, `TypeError:`, `SyntaxError:`, `ReferenceError:`, `UnhandledPromiseRejection`, `Failed to load plugin`, `ChunkLoadError`, `Hydration failed`, `ErrorBoundary`), including live `electron-userdata/logs/crash-*-host.log` polling to abort hanging Electron crash dialogs immediately during bisect.
- **Optional HTTP health probe** (`--health-url`, zero-dep built-in `fetch`): verifies HTTP `2xx`, non-empty HTML/body, and absence of fatal crash markers.

Manual two-button inspection is strictly a **backup fallback** when autonomous checks cannot reproduce a visual glitch.

## Safety Guarantees

- **Opt-in only**: installing the plugin never auto-edits shortcuts or DSH startup files.
- **Marker protection**: `--install-launcher` and `--remove-launcher` refuse to touch any unrelated file lacking the `dsh-plugin-bisect-launcher` marker.
- **Isolated probing**: binary search runs inside temporary `os.tmpdir()` copies and never mutates your real `$DSH_HOME` while testing combinations.
- **Automatic backup & core protection**: creates `cordis.patch.yml.bak-<timestamp>` before editing and never disables core entries (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, etc.).
- **Lossless YAML edits & redacted issue reports**: preserves comments, CRLF/LF endings, overrides, and masks user paths / API keys.

## Non-goals

- Not a full plugin manager (no install, uninstall, marketplace search, or upgrade flow — DSH's built-in `dsh-plugin-manager` and community managers already cover that).
- Not a static bundle auditor or dependency topology viewer.
- Does not claim every DSH version's native reset clears all user settings; it targets recovery flows where `cordis.patch.yml` gets moved to `.bak-*` and reset to `[]`.

## End-to-End Demo Checklist (Real DSH)

1. Introduce a failing third-party plugin into a test profile.
2. Trigger a startup crash under `dsh-plugin-bisect --guard -- <dsh cmd>`.
3. Verify it isolates and disables only the failing plugin (keeping healthy plugins and overrides).
4. Test `.bak-*` rescue (`--from-bak`) and byte-identical rollback (`--restore`).
5. Record a short terminal/screen GIF + redacted Markdown report for the release notes.

## Development

```bash
npm test
```

## License

MIT
