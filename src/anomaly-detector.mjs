import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function quoteCmdToken(token) {
  const s = String(token ?? '');
  if (!s) return '""';
  if (/[\s"&|<>^()]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Safely normalizes spawn invocations across platforms.
 * On Windows, Node.js refuses to spawn `.cmd`/`.bat` directly without a shell;
 * wrapping via `cmd.exe /d /s /c` with verbatim arguments prevents EINVAL/DEP0190
 * and preserves spaces inside paths and arguments.
 */
export function normalizeSpawnInvocation(
  command,
  args = [],
  { platform = process.platform, shell = false, comSpec = process.env.ComSpec || 'cmd.exe' } = {},
) {
  const cmdStr = String(command ?? '');
  if (shell) {
    return { command: cmdStr, args, shell: true, windowsVerbatimArguments: false };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmdStr)) {
    const line = [quoteCmdToken(cmdStr), ...args.map(quoteCmdToken)].join(' ');
    return {
      command: comSpec,
      args: ['/d', '/s', '/c', `"${line}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  return { command: cmdStr, args, shell: false, windowsVerbatimArguments: false };
}

/**
 * Fatal log signatures indicating a broken plugin or renderer even when the
 * process exits with code 0 (soft/silent startup or UI failures).
 */
export const DEFAULT_FATAL_PATTERNS = [
  { kind: 'missing_module', re: /\bERR_MODULE_NOT_FOUND\b/i },
  { kind: 'missing_module', re: /Cannot find (?:package|module)\s+['"][^'"]+['"]/i },
  { kind: 'runtime_error', re: /\b(?:SyntaxError|TypeError|ReferenceError)\s*:/ },
  { kind: 'unhandled_error', re: /\b(?:UnhandledPromiseRejection|uncaughtException|FATAL ERROR)\b/i },
  { kind: 'plugin_load_error', re: /Failed to load plugin\b/i },
  { kind: 'plugin_load_error', re: /web boot:\s*\d+\s*entr(?:y|ies)\s+did not activate/i },
  { kind: 'desktop_host_exit', re: /dsh desktop host exited with\s+(?!0\b)\d+(?:\s*:\s*[^\r\n]*)?/i },
  { kind: 'renderer_error', re: /\b(?:ChunkLoadError|Hydration failed|ErrorBoundary|Rendered empty root)\b/i },
];

/**
 * Evaluates objective runtime signals to decide autonomously whether a probe
 * succeeded or failed — no manual visual inspection required.
 */
export function inspectProbeResult({
  code = 0,
  signal = null,
  timedOut = false,
  stdout = '',
  stderr = '',
  healthChecked = false,
  healthOk = true,
  healthStatus = null,
  healthError = '',
  fatalPatterns = DEFAULT_FATAL_PATTERNS,
} = {}) {
  const reasons = [];

  if (timedOut) {
    reasons.push({
      kind: 'timeout',
      detail: 'Process exceeded startup/probe timeout without completing cleanly.',
    });
  }

  if (signal && !healthChecked) {
    reasons.push({
      kind: 'signal',
      detail: `Process terminated by signal ${signal}.`,
    });
  }

  if (typeof code === 'number' && code !== 0 && !healthChecked) {
    reasons.push({
      kind: 'exit_code',
      detail: `Process exited with non-zero code ${code}.`,
    });
  }

  const combinedLogs = [stderr, stdout].filter(Boolean).join('\n');
  if (combinedLogs) {
    const matchedKinds = new Set();
    for (const pattern of fatalPatterns) {
      if (matchedKinds.has(pattern.kind)) continue;
      const match = combinedLogs.match(pattern.re);
      if (match) {
        matchedKinds.add(pattern.kind);
        reasons.push({
          kind: pattern.kind,
          detail: match[0].slice(0, 140),
        });
      }
    }
  }

  if (healthChecked && !healthOk) {
    reasons.push({
      kind: 'health_check',
      detail:
        healthError ||
        (healthStatus !== null
          ? `Health endpoint returned HTTP ${healthStatus}.`
          : 'Health endpoint did not respond with a healthy page.'),
    });
  }

  return {
    ok: reasons.length === 0,
    reasons,
    summary:
      reasons.length === 0
        ? 'All autonomous checks passed.'
        : reasons.map((r) => `${r.kind}: ${r.detail}`).join(' | '),
  };
}

/**
 * Checks a local HTTP endpoint using built-in fetch (Node 18+, zero deps).
 * Verifies 2xx status, non-empty HTML/body, and absence of fatal crash markers.
 */
export async function probeHealthUrl(url, { timeoutMs = 2000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const body = await res.text();
    const trimmed = body.trim();
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    if (!trimmed) {
      return { ok: false, status: res.status, error: 'Empty response body' };
    }
    const fatalMatch = trimmed.match(/\b(?:ChunkLoadError|FATAL ERROR|Cannot find module|Internal Server Error)\b/i);
    if (fatalMatch) {
      return { ok: false, status: res.status, error: `Fatal marker in response: ${fatalMatch[0]}` };
    }
    return { ok: true, status: res.status, error: '' };
  } catch (error) {
    return {
      ok: false,
      status: null,
      error: error?.name === 'AbortError' ? 'Health probe timed out' : String(error?.message || error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function stopChildProcess(child) {
  try {
    if (!child.killed && child.exitCode === null) {
      child.kill('SIGTERM');
    }
  } catch {
    // ignore cleanup errors
  }
}

export function snapshotHostCrashLogs(dirs) {
  const mtimes = new Map();
  if (!Array.isArray(dirs) || dirs.length === 0) return mtimes;
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/^crash-.*-host\.log$/i.test(name)) continue;
        const fullPath = path.join(dir, name);
        try {
          const stat = fs.statSync(fullPath);
          mtimes.set(fullPath, stat.mtimeMs);
        } catch {
          // ignore unreadable file
        }
      }
    } catch {
      // ignore unreadable log dir
    }
  }
  return mtimes;
}

function readLatestHostCrashFromDirs(dirs, sinceMs = 0, initialCrashMtimes = null) {
  if (!Array.isArray(dirs) || dirs.length === 0) return null;
  const matches = [];
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/^crash-.*-host\.log$/i.test(name)) continue;
        const fullPath = path.join(dir, name);
        const stat = fs.statSync(fullPath);
        if (stat.size <= 0) continue;
        if (initialCrashMtimes instanceof Map) {
          const prevMtime = initialCrashMtimes.get(fullPath);
          if (prevMtime !== undefined && stat.mtimeMs <= prevMtime) continue;
          if (prevMtime === undefined || stat.mtimeMs > prevMtime) {
            matches.push({ fullPath, mtimeMs: stat.mtimeMs });
          }
        } else if (stat.mtimeMs >= sinceMs - 1000) {
          matches.push({ fullPath, mtimeMs: stat.mtimeMs });
        }
      }
    } catch {
      // ignore unreadable log dir
    }
  }
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (matches.length === 0) return null;
  try {
    const contents = fs.readFileSync(matches[0].fullPath, 'utf8').slice(-16384);
    return contents.trim() ? { filePath: matches[0].fullPath, contents } : null;
  } catch {
    return null;
  }
}

/**
 * Executes a probe command autonomously with timeout, fatal log detection,
 * crash-*-host.log fast abort, and optional HTTP health probing for long-running server processes.
 */
export function runAutoProbeProcess({
  command,
  args = [],
  env = {},
  shell = false,
  timeoutMs = 15000,
  healthUrl = '',
  healthIntervalMs = 250,
  crashLogDirs = [],
  crashPollIntervalMs = 200,
  sinceMs = Date.now(),
  initialCrashMtimes = null,
  fatalPatterns = DEFAULT_FATAL_PATTERNS,
} = {}) {
  return new Promise((resolve) => {
    // Capture baseline crash log mtimes right before spawning so pre-existing crash logs
    // from an earlier run never falsely fail this probe.
    const baselineCrashMtimes =
      initialCrashMtimes instanceof Map
        ? initialCrashMtimes
        : snapshotHostCrashLogs(crashLogDirs);

    const inv = normalizeSpawnInvocation(command, args, { shell });
    const childEnv = { ...process.env };
    if (!Object.prototype.hasOwnProperty.call(env, 'ELECTRON_RUN_AS_NODE')) {
      delete childEnv.ELECTRON_RUN_AS_NODE;
    }
    const child = spawn(inv.command, inv.args, {
      env: { ...childEnv, ...env },
      shell: inv.shell,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let pollTimer = null;
    let crashTimer = null;
    let timeoutTimer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (crashTimer) clearInterval(crashTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);

      const finalStderr = [payload.stderr ?? stderr, payload.crashContents]
        .filter(Boolean)
        .join('\n');
      const output = [finalStderr, stdout].filter(Boolean).join('\n').trim();
      const verdict = inspectProbeResult({
        ...payload,
        stdout,
        stderr: finalStderr,
        fatalPatterns,
      });
      resolve({
        ok: verdict.ok,
        code: payload.code ?? 1,
        signal: payload.signal ?? null,
        timedOut: Boolean(payload.timedOut),
        reasons: verdict.reasons,
        summary: verdict.summary,
        output,
      });
    };

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (error) => {
      finish({
        code: 1,
        signal: null,
        timedOut: false,
        stderr: stderr ? `${stderr}\n${error.message}` : error.message,
      });
    });

    child.on('close', (code, signal) => {
      const crashFile = readLatestHostCrashFromDirs(crashLogDirs, sinceMs, baselineCrashMtimes);
      if (healthUrl && !settled) {
        probeHealthUrl(healthUrl, { timeoutMs: 1200 }).then((health) => {
          finish({
            code: code ?? 1,
            signal,
            timedOut: false,
            crashContents: crashFile?.contents || '',
            healthChecked: true,
            healthOk: health.ok && (code ?? 1) === 0 && !crashFile,
            healthStatus: health.status,
            healthError: (code ?? 1) !== 0 ? `Exited with code ${code}` : health.error,
          });
        });
        return;
      }
      finish({
        code: code ?? 1,
        signal,
        timedOut: false,
        crashContents: crashFile?.contents || '',
      });
    });

    if (Array.isArray(crashLogDirs) && crashLogDirs.length > 0) {
      crashTimer = setInterval(() => {
        if (settled) return;
        const crashFile = readLatestHostCrashFromDirs(crashLogDirs, sinceMs, baselineCrashMtimes);
        if (!crashFile) return;
        const verdict = inspectProbeResult({
          code: 0,
          stderr: [stderr, crashFile.contents].filter(Boolean).join('\n'),
          stdout,
          fatalPatterns,
        });
        if (!verdict.ok) {
          stopChildProcess(child);
          finish({
            code: 1,
            signal: null,
            timedOut: false,
            crashContents: crashFile.contents,
          });
        }
      }, crashPollIntervalMs);
    }

    if (healthUrl) {
      let polling = false;
      pollTimer = setInterval(async () => {
        if (settled || polling) return;
        polling = true;
        try {
          const health = await probeHealthUrl(healthUrl, { timeoutMs: 1000 });
          if (health.ok && !settled) {
            stopChildProcess(child);
            finish({
              code: 0,
              signal: null,
              timedOut: false,
              healthChecked: true,
              healthOk: true,
              healthStatus: health.status,
            });
          }
        } finally {
          polling = false;
        }
      }, healthIntervalMs);
    }

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      const crashFile = readLatestHostCrashFromDirs(crashLogDirs, sinceMs, baselineCrashMtimes);
      stopChildProcess(child);
      finish({
        code: 1,
        signal: null,
        timedOut: true,
        crashContents: crashFile?.contents || '',
        healthChecked: Boolean(healthUrl),
        healthOk: false,
        healthError: healthUrl ? `Health check at ${healthUrl} did not pass within ${timeoutMs}ms` : '',
      });
    }, timeoutMs);
  });
}
