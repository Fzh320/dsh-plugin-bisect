import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  disableAutoStart,
  removeGuardLauncher,
} from './launcher.mjs';
import {
  getGuardConfigPath,
  getHostHeartbeatPath,
  getLegacyHostHeartbeatPath,
  getProcessStartTimeMs,
  getWatchdogLogPath,
  isPidAlive,
  isSameProcess,
  readFlagValue,
  readGuardConfig,
  terminatePidCleanly,
  writeGuardConfig,
} from './watchdog.mjs';

const RECOVERY_WINDOW_MARKER = 'dsh-bisect-ui-window';
const SELF_WATCHDOG_MARKERS = ['dsh-plugin-bisect', '--watch'];

/**
 * Reads a process command line for identity verification. Returns '' when it
 * cannot be determined; callers must fail safe (never kill unverified PIDs).
 */
export function getProcessCommandLine(
  pid,
  { platform = process.platform, spawnSyncFn = spawnSync } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  try {
    if (platform === 'win32') {
      const res = spawnSyncFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue).CommandLine`,
        ],
        { encoding: 'utf8', timeout: 4000, windowsHide: true },
      );
      return String(res?.stdout || '').trim();
    }
    const res = spawnSyncFn('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 3000,
    });
    return String(res?.stdout || '').trim();
  } catch {
    return '';
  }
}

function normalizePathForMatch(value) {
  let text = String(value || '').trim();
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
  text = text.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:\//.test(text)) text = text.toLowerCase();
  return text;
}

function isOwnWatchdogCommandLine(commandLine, { dshHome = '', profile = '' } = {}) {
  const text = String(commandLine || '').toLowerCase();
  if (!text) return false;
  if (!SELF_WATCHDOG_MARKERS.every((marker) => text.includes(marker.toLowerCase()))) return false;
  if (dshHome) {
    const actualHome = readFlagValue(commandLine, '--dsh-home');
    if (!actualHome || normalizePathForMatch(actualHome) !== normalizePathForMatch(dshHome)) return false;
  }
  if (profile) {
    const actualProfile = readFlagValue(commandLine, '--profile');
    if (!actualProfile || actualProfile.toLowerCase() !== String(profile).toLowerCase()) return false;
  }
  return true;
}

function isOwnRecoveryWindowCommandLine(commandLine) {
  const text = String(commandLine || '').toLowerCase();
  if (!text) return false;
  return (
    text.includes(RECOVERY_WINDOW_MARKER.toLowerCase()) &&
    text.includes('--app=http://127.0.0.1:')
  );
}

function listProcesses({ platform = process.platform, spawnSyncFn = spawnSync } = {}) {
  try {
    if (platform === 'win32') {
      const res = spawnSyncFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress',
        ],
        { encoding: 'utf8', timeout: 6000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      );
      const raw = String(res?.stdout || '').trim();
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows
        .map((r) => ({
          pid: Number(r?.ProcessId),
          commandLine: String(r?.CommandLine || ''),
        }))
        .filter((r) => Number.isInteger(r.pid) && r.pid > 0);
    }
    const res = spawnSyncFn('ps', ['-eo', 'pid=,args='], {
      encoding: 'utf8',
      timeout: 4000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return String(res?.stdout || '')
      .split('\n')
      .map((line) => {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        return match ? { pid: Number(match[1]), commandLine: match[2] } : null;
      })
      .filter((r) => r && r.pid > 0);
  } catch {
    return [];
  }
}

function safeRemoveFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { path: filePath, removed: false, reason: 'not_found' };
    fs.unlinkSync(filePath);
    return { path: filePath, removed: true };
  } catch (err) {
    return { path: filePath, removed: false, reason: String(err?.message || err) };
  }
}

function safeRemoveDir(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return { path: dirPath, removed: false, reason: 'not_found' };
    fs.rmSync(dirPath, { recursive: true, force: true });
    return { path: dirPath, removed: true };
  } catch (err) {
    return { path: dirPath, removed: false, reason: String(err?.message || err) };
  }
}

/**
 * One-step cleanup / uninstall for dsh-plugin-bisect:
 * - stops only verified watchdog processes (own CLI command line)
 * - closes only recovery windows launched with our unique --user-data-dir marker
 * - removes our own auto-start entry and desktop launcher (marker-checked)
 * - removes guard state, heartbeat, logs and our dsh-bisect-* temp directories
 * Never touches user files, DSH profiles/data or unrelated browser processes.
 */
export function runCleanup({
  dshHome,
  profile = 'web',
  platform = process.platform,
  autoStartDir = '',
  outDir = '',
  cliPath,
  tempDir = os.tmpdir(),
  killFn = terminatePidCleanly,
  spawnSyncFn = spawnSync,
  dryRun = false,
} = {}) {
  const result = {
    ok: true,
    dryRun: Boolean(dryRun),
    stoppedWatchdogs: [],
    skippedWatchdogs: [],
    closedRecoveryWindows: [],
    skippedWindows: [],
    autoStart: null,
    launcher: null,
    removedFiles: [],
    removedTempDirs: [],
    guardConfigRemoved: false,
  };

  if (!dshHome) {
    result.ok = false;
    result.error = 'missing_dsh_home';
    return result;
  }

  const cfg = readGuardConfig(dshHome);
  const targetProfile = profile || cfg.profile || 'web';

  // 1) Stop watchdog processes (configured PID + verified scan).
  const candidateWatchdogs = new Map();
  if (cfg.watchPid && isPidAlive(cfg.watchPid)) {
    candidateWatchdogs.set(cfg.watchPid, {
      commandLine: getProcessCommandLine(cfg.watchPid, { platform, spawnSyncFn }),
      startedAt: cfg.watchStartedAt,
    });
  }
  if (cfg.daemonPid && isPidAlive(cfg.daemonPid)) {
    candidateWatchdogs.set(cfg.daemonPid, {
      commandLine: getProcessCommandLine(cfg.daemonPid, { platform, spawnSyncFn }),
      startedAt: cfg.daemonStartedAt,
    });
  }
  for (const proc of listProcesses({ platform, spawnSyncFn })) {
    if (
      !isOwnWatchdogCommandLine(proc.commandLine, {
        dshHome,
        profile: targetProfile,
      })
    ) {
      continue;
    }
    if (!candidateWatchdogs.has(proc.pid)) {
      candidateWatchdogs.set(proc.pid, {
        commandLine: proc.commandLine,
        startedAt: getProcessStartTimeMs(proc.pid, { platform, spawnSyncFn }),
      });
    }
  }
  const liveWatchdogMatches = (pid) =>
    isOwnWatchdogCommandLine(getProcessCommandLine(pid, { platform, spawnSyncFn }), {
      dshHome,
      profile: targetProfile,
    });
  for (const [pid, info] of candidateWatchdogs) {
    if (pid === process.pid) continue;
    const cmdOk = isOwnWatchdogCommandLine(info.commandLine, {
      dshHome,
      profile: targetProfile,
    });
    const startOk =
      Number.isFinite(info.startedAt) && info.startedAt > 0
        ? isSameProcess(pid, info.startedAt, {
            queryStartTimeFn: (p) => getProcessStartTimeMs(p, { platform, spawnSyncFn }),
            isAliveFn: () => true,
          })
        : false;
    if (!cmdOk || !startOk) {
      result.skippedWatchdogs.push({
        pid,
        reason: !cmdOk ? 'unverified_command' : 'unverified_identity',
      });
      continue;
    }
    // Confirm the live process still has this exact plugin/home/profile command
    // line both before and immediately prior to stopping it (PID reuse guard).
    if (!liveWatchdogMatches(pid)) {
      result.skippedWatchdogs.push({ pid, reason: 'identity_mismatch' });
      continue;
    }
    if (dryRun) {
      result.stoppedWatchdogs.push({ pid, dryRun: true });
      continue;
    }
    if (!liveWatchdogMatches(pid)) {
      result.skippedWatchdogs.push({ pid, reason: 'identity_mismatch' });
      continue;
    }
    try {
      if (!killFn(pid)) {
        result.skippedWatchdogs.push({ pid, reason: 'kill_failed' });
        continue;
      }
      result.stoppedWatchdogs.push({ pid });
    } catch {
      result.skippedWatchdogs.push({ pid, reason: 'kill_failed' });
    }
  }

  // 2) Close only recovery UI windows launched with our unique user-data-dir marker.
  for (const proc of listProcesses({ platform, spawnSyncFn })) {
    if (!isOwnRecoveryWindowCommandLine(proc.commandLine)) continue;
    if (proc.pid === process.pid) continue;
    const liveWindowMatches = () =>
      isOwnRecoveryWindowCommandLine(
        getProcessCommandLine(proc.pid, { platform, spawnSyncFn }),
      );
    if (!liveWindowMatches()) {
      result.skippedWindows.push({ pid: proc.pid, reason: 'identity_mismatch' });
      continue;
    }
    if (dryRun) {
      result.closedRecoveryWindows.push({ pid: proc.pid, dryRun: true });
      continue;
    }
    if (!liveWindowMatches()) {
      result.skippedWindows.push({ pid: proc.pid, reason: 'identity_mismatch' });
      continue;
    }
    try {
      if (!killFn(proc.pid)) {
        result.skippedWindows.push({ pid: proc.pid, reason: 'kill_failed' });
        continue;
      }
      result.closedRecoveryWindows.push({ pid: proc.pid });
    } catch {
      result.skippedWindows.push({ pid: proc.pid, reason: 'kill_failed' });
    }
  }

  // 3) Remove our own auto-start and desktop launcher entries (marker-checked).
  try {
    const autoOpts = {
      platform,
      ...(autoStartDir ? { autoStartDir } : {}),
      dshHome,
      profile: targetProfile,
      ...(cliPath ? { cliPath } : {}),
    };
    result.autoStart = dryRun ? { dryRun: true } : disableAutoStart(autoOpts);
  } catch (err) {
    result.autoStart = { disabled: false, error: String(err?.message || err) };
  }
  try {
    const launcherOpts = {
      platform,
      ...(outDir ? { outDir } : {}),
      dshHome,
      profile: targetProfile,
      ...(cliPath ? { cliPath } : {}),
    };
    result.launcher = dryRun ? { dryRun: true } : removeGuardLauncher(launcherOpts);
  } catch (err) {
    result.launcher = { removed: false, error: String(err?.message || err) };
  }

  // 4) Remove our state / heartbeat / log files and our dsh-bisect-* temp dirs.
  const files = [
    getHostHeartbeatPath(dshHome, targetProfile),
    getLegacyHostHeartbeatPath(dshHome),
    getWatchdogLogPath(dshHome),
  ];
  if (!dryRun) {
    try {
      writeGuardConfig(dshHome, {
        enabled: false,
        autoStart: false,
        watchPid: null,
        targetPid: null,
        targetStartedAt: null,
        watchStartedAt: null,
        daemonPid: null,
        daemonStartedAt: null,
        firstRunNoticePending: false,
      });
    } catch {
      // ignore
    }
  }
  const guardConfigPath = getGuardConfigPath(dshHome);
  files.push(guardConfigPath);
  for (const filePath of files) {
    if (dryRun) {
      result.removedFiles.push({ path: filePath, dryRun: true });
    } else {
      result.removedFiles.push(safeRemoveFile(filePath));
    }
    if (filePath === guardConfigPath && !dryRun) result.guardConfigRemoved = true;
  }
  try {
    const entries = fs.readdirSync(tempDir);
    for (const name of entries) {
      if (!name.startsWith('dsh-bisect-')) continue;
      const full = path.join(tempDir, name);
      if (dryRun) {
        result.removedTempDirs.push({ path: full, dryRun: true });
      } else {
        result.removedTempDirs.push(safeRemoveDir(full));
      }
    }
  } catch {
    // temp dir may be unreadable; not fatal
  }

  return result;
}
