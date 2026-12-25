# Upstream PR Proposal: Add "Self-check & disable faulty plugin" to DSH Crash Recovery Dialog

> Status: Draft proposal for DeepSeek Harness (`packages/app-boot`)

## Problem

When a third-party plugin breaks after a DSH update, the native crash recovery flow (`sanitizeProfile` in `packages/app-boot/src/profile-sanitize.ts`) currently offers a single destructive action:

- **Disable third-party plugins, back up profile patch & restart** (`禁用第三方插件、备份 profile patch 并重启`, alongside `Exit` / `Restart` / `Get diagnostic report`) — moves `cordis.patch.yml` to `cordis.patch.yml.bak-<timestamp>` and resets the profile patch.

While safe, this forces users to lose all healthy plugins, locale/theme overrides, and custom profile settings, then manually re-enable plugins one by one to find the single offender.

## Minimal Proposed Change

Add a secondary button right next to the existing recovery button in the native boot-failure dialog:

| Existing Button | Proposed Button |
| --- | --- |
| `Disable third-party plugins, back up profile patch & restart` | `Self-check & disable faulty plugin` |

### How it works

1. Keeps `cordis.patch.yml.bak-<timestamp>` intact (no change to existing backup safety).
2. Copies the failing profile into an isolated temp `DSH_HOME` directory.
3. Runs a zero-dependency binary search (`dsh-plugin-bisect`) against the isolated copy, disabling half of the non-core third-party plugins per step (≤ ⌈log₂ N⌉ checks; e.g., ≤ 4 checks for 16 plugins).
4. Fast-paths immediately if the boot error log (or `crash-*-host.log`) explicitly names a single plugin (e.g., `ERR_MODULE_NOT_FOUND` or `dsh desktop host exited with 1: <plugin-id>: ...`).
5. Writes `disabled: true` **only** on the isolated culprit inside `cordis.patch.yml`, preserving comments, healthy plugins, and user settings.
6. Optionally copies a path-/key-redacted Markdown report for reporting the bug upstream.

## Why It Fits DSH

- **Zero new runtime dependencies**: built solely on Node.js built-ins (`node:fs`, `node:os`, `node:path`, `node:child_process`).
- **Strictly additive**: existing `[Disable third-party plugins, back up profile patch & restart]` behavior stays untouched as the fallback.
- **No core plugin risk**: built-in core entries (`@deepseek-ai/dsh-web-app`, `@deepseek-ai/dsh-base`, etc.) are always protected during bisect.
- **Standalone bridge available today**: users can already run `npx dsh-plugin-bisect --guard --ui -- <dsh cmd>` outside DSH before upstream adoption.

## Open Questions for Maintainers

1. Should the recovery dialog invoke the bisector via an embedded helper inside `packages/app-boot` or shell out to a bundled zero-dep script?
2. For GUI-only boot regressions (process exits 0, renderer stays blank), should the dialog offer the two-button manual check (`Working` / `Still broken`)?
