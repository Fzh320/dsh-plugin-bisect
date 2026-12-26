import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { enableAutoStart } from './launcher.mjs';
import { parseCordisPatch } from './patch-parser.mjs';

const DEFAULT_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'dsh-plugin-bisect.mjs',
);

const GUARD_CONFIG_FILENAME = 'bisect-guard.json';
const WATCHDOG_LOG_FILENAME = 'bisect-watchdog.log';
const MAX_WATCHDOG_LOG_BYTES = 64 * 1024;

export function getGuardConfigPath(dshHome) {
  return path.join(dshHome, GUARD_CONFIG_FILENAME);
}

export function getWatchdogLogPath(dshHome) {
  return path.join(dshHome, WATCHDOG_LOG_FILENAME);
}

export function appendWatchdogLog(dshHome, message) {
  if (!dshHome || !message) return;
  try {
    fs.mkdirSync(dshHome, { recursive: true });
    const logPath = getWatchdogLogPath(dshHome);
    const line = `[${new Date().toISOString()}] ${String(message).trim()}\n`;
    let existing = '';
    if (fs.existsSync(logPath)) {
      const stat = fs.statSync(logPath);
      if (stat.size >= MAX_WATCHDOG_LOG_BYTES) {
        const raw = fs.readFileSync(logPath, 'utf8');
        existing = raw.slice(-Math.floor(MAX_WATCHDOG_LOG_BYTES / 2));
      } else {
        fs.appendFileSync(logPath, line, 'utf8');
        return;
      }
    }
    fs.writeFileSync(logPath, `${existing}${line}`, 'utf8');
  } catch {
    // non-fatal diagnostic log error
  }
}

export function normalizeLangPreference(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'zh' || v === 'en' || v === 'auto') return v;
  if (/^zh\b/i.test(v)) return 'zh';
  if (/^en\b/i.test(v)) return 'en';
  return 'auto';
}

function normalizeLocaleTag(locale) {
  const s = String(locale || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'c' || low === 'posix' || low === 'und' || low === 'c.utf-8' || low === 'c.utf8') {
    return '';
  }
  if (/^zh\b/i.test(s)) return 'zh';
  if (/^[a-z]{2,3}(?:[-_][A-Za-z0-9]+)*/i.test(s)) return 'en';
  return '';
}

export function resolveUserLanguage({
  explicitLang = '',
  dshHome = '',
  logText = '',
  acceptLanguage = '',
  intlLocale,
} = {}) {
  const exp = String(explicitLang || '').trim().toLowerCase();
  if (exp === 'zh' || exp === 'en') return exp;

  if (dshHome) {
    const pref = readGuardConfig(dshHome).langPreference;
    if (pref === 'zh' || pref === 'en') return pref;
  }

  if (logText) {
    const m = /^locale\s*:\s*([^\r\n]+)/im.exec(String(logText));
    if (m) {
      const fromLog = normalizeLocaleTag(m[1]);
      if (fromLog) return fromLog;
    }
  }

  if (acceptLanguage) {
    for (const part of String(acceptLanguage).split(',')) {
      const tag = part.split(';')[0].trim();
      const fromHeader = normalizeLocaleTag(tag);
      if (fromHeader) return fromHeader;
    }
  }

  const envLocale =
    process.env.DSH_LANG ||
    process.env.LC_ALL ||
    process.env.LC_MESSAGES ||
    process.env.LANG ||
    '';
  const fromEnv = normalizeLocaleTag(envLocale);
  if (fromEnv) return fromEnv;

  let resolvedIntl = intlLocale;
  if (resolvedIntl === undefined) {
    try {
      resolvedIntl = Intl.DateTimeFormat().resolvedOptions().locale;
    } catch {
      resolvedIntl = '';
    }
  }
  const fromIntl = normalizeLocaleTag(resolvedIntl);
  if (fromIntl) return fromIntl;

  return 'zh';
}

export function readGuardConfig(dshHome) {
  const filePath = getGuardConfigPath(dshHome);
  const defaults = {
    enabled: false,
    autoStart: false,
    firstRunInitialized: false,
    firstRunNoticePending: false,
    profile: 'web',
    langPreference: 'auto',
    watchPid: null,
    targetPid: null,
    lastError: '',
    lastErrorAt: null,
    updatedAt: null,
  };
  if (!fs.existsSync(filePath)) {
    return defaults;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      enabled: Boolean(raw?.enabled),
      autoStart: Boolean(raw?.autoStart),
      firstRunInitialized: Boolean(raw?.firstRunInitialized),
      firstRunNoticePending: Boolean(raw?.firstRunNoticePending),
      profile: typeof raw?.profile === 'string' && raw.profile ? raw.profile : 'web',
      langPreference: normalizeLangPreference(raw?.langPreference),
      watchPid: Number.isInteger(raw?.watchPid) && raw.watchPid > 0 ? raw.watchPid : null,
      targetPid: Number.isInteger(raw?.targetPid) && raw.targetPid > 0 ? raw.targetPid : null,
      lastError: typeof raw?.lastError === 'string' ? raw.lastError : '',
      lastErrorAt: typeof raw?.lastErrorAt === 'string' ? raw.lastErrorAt : null,
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return defaults;
  }
}

export function writeGuardConfig(dshHome, patch = {}) {
  const prev = readGuardConfig(dshHome);
  const next = {
    ...prev,
    ...patch,
    ...(patch.langPreference !== undefined
      ? { langPreference: normalizeLangPreference(patch.langPreference) }
      : {}),
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(dshHome, { recursive: true });
  fs.writeFileSync(getGuardConfigPath(dshHome), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function recordWatchdogError(dshHome, error) {
  const msg = String(error?.message || error || '').trim().slice(0, 400);
  if (!msg) return readGuardConfig(dshHome);
  appendWatchdogLog(dshHome, `ERROR: ${msg}`);
  return writeGuardConfig(dshHome, {
    lastError: msg,
    lastErrorAt: new Date().toISOString(),
  });
}

export function getWatchdogStatus(dshHome) {
  const cfg = readGuardConfig(dshHome);
  const running = Boolean(cfg.watchPid && isPidAlive(cfg.watchPid));
  const lang = resolveUserLanguage({ dshHome });
  return {
    enabled: cfg.enabled,
    autoStart: Boolean(cfg.autoStart),
    firstRunInitialized: Boolean(cfg.firstRunInitialized),
    firstRunNoticePending: Boolean(cfg.firstRunNoticePending),
    running,
    watchPid: running ? cfg.watchPid : null,
    targetPid: running ? cfg.targetPid : null,
    profile: cfg.profile,
    langPreference: cfg.langPreference,
    lang,
    lastError: cfg.lastError || '',
    lastErrorAt: cfg.lastErrorAt || null,
    updatedAt: cfg.updatedAt,
    configPath: getGuardConfigPath(dshHome),
    logPath: getWatchdogLogPath(dshHome),
  };
}

export function initializeFirstRunDefaults(
  dshHome,
  {
    profile = 'web',
    lang = 'auto',
    autoStartDir = '',
    cliPath = DEFAULT_CLI_PATH,
    enableAutoStartFn = enableAutoStart,
    allowOsAutoStart = true,
  } = {},
) {
  const prev = readGuardConfig(dshHome);
  if (prev.firstRunInitialized) {
    return { initialized: false, cfg: prev, autoStartResult: null };
  }
  const cfg = writeGuardConfig(dshHome, {
    enabled: true,
    autoStart: true,
    firstRunInitialized: true,
    firstRunNoticePending: true,
    profile: profile || prev.profile || 'web',
  });
  let autoStartResult = null;
  if (allowOsAutoStart) {
    try {
      autoStartResult = enableAutoStartFn({
        dshHome,
        profile: cfg.profile,
        cliPath,
        lang,
        ...(autoStartDir ? { autoStartDir } : {}),
      });
    } catch (err) {
      appendWatchdogLog(dshHome, `WARN: auto-start registration skipped: ${err?.message || String(err)}`);
    }
  }
  return { initialized: true, cfg, autoStartResult };
}

export function ackFirstRunNotice(dshHome) {
  return writeGuardConfig(dshHome, { firstRunNoticePending: false });
}

export function terminatePidCleanly(
  pid,
  { killFn = process.kill, spawnFn = spawn, platform = process.platform } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }
  let signaled = false;
  try {
    killFn(pid, 'SIGTERM');
    signaled = true;
  } catch {
    // ignore ESRCH / EPERM
  }
  if (platform === 'win32' && killFn === process.kill) {
    try {
      const killer = spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      if (typeof killer?.on === 'function') killer.on('error', () => {});
      if (typeof killer?.unref === 'function') killer.unref();
      signaled = true;
    } catch {
      // ignore if taskkill is unavailable
    }
  }
  return signaled;
}

/**
 * Enables or disables the single-scheme bottom-left Guard preference.
 * Disabling stops any running detached watchdog cleanly.
 */
export function setGuardEnabled(dshHome, enabled, { profile = 'web' } = {}) {
  const prev = readGuardConfig(dshHome);
  const nextEnabled = Boolean(enabled);
  if (!nextEnabled && prev.watchPid && prev.watchPid !== process.pid && isPidAlive(prev.watchPid)) {
    try {
      process.kill(prev.watchPid, 'SIGTERM');
    } catch {
      // ignore if process exited in the meantime
    }
  }
  const saved = writeGuardConfig(dshHome, {
    enabled: nextEnabled,
    profile: profile || prev.profile || 'web',
    ...(nextEnabled ? {} : { watchPid: null, targetPid: null, lastError: '', lastErrorAt: null }),
  });
  return {
    ...saved,
    running: nextEnabled && Boolean(saved.watchPid && isPidAlive(saved.watchPid)),
  };
}

export function resolveCrashLogDirs({ dshHome, cmdArgs = [], extraDirs = [] } = {}) {
  const dirs = new Set();
  const add = (dirPath) => {
    if (dirPath && typeof dirPath === 'string') {
      dirs.add(path.resolve(dirPath));
    }
  };

  if (dshHome) {
    add(path.join(dshHome, 'electron-userdata', 'logs'));
    add(path.join(dshHome, 'logs'));
    const parent = path.dirname(path.resolve(dshHome));
    if (parent && parent !== path.resolve(dshHome)) {
      add(path.join(parent, 'electron-userdata', 'logs'));
    }
  }

  if (Array.isArray(cmdArgs) && cmdArgs.length > 0 && cmdArgs[0]) {
    const exe = String(cmdArgs[0]);
    if (/[\\/]/.test(exe) || fs.existsSync(exe)) {
      const exeDir = path.dirname(path.resolve(exe));
      add(path.join(exeDir, 'electron-userdata', 'logs'));
      add(path.join(exeDir, 'logs'));
    }
  }

  if (process.env.DSH_ELECTRON_USERDATA) {
    add(path.join(process.env.DSH_ELECTRON_USERDATA, 'logs'));
  }
  if (process.env.APPDATA) {
    add(path.join(process.env.APPDATA, 'DeepSeek Harness', 'logs'));
  }
  if (process.env.LOCALAPPDATA) {
    add(path.join(process.env.LOCALAPPDATA, 'DeepSeek Harness', 'logs'));
  }

  for (const extra of extraDirs || []) {
    add(extra);
  }
  return Array.from(dirs);
}

/**
 * Spawns a plain-text Node.js detached watchdog tied to `targetPid`.
 * Uses `process.execPath` directly (no unsigned .exe, no cmd/powershell, no Registry edits).
 */
export function spawnWatchdogSidecar({
  dshHome,
  profile = 'web',
  targetPid = process.pid,
  lang = 'auto',
  nodeBin = process.execPath,
  cliPath = DEFAULT_CLI_PATH,
  launchCmd = '',
  forceEnable = false,
  spawnFn = spawn,
} = {}) {
  let cfg = readGuardConfig(dshHome);
  if (forceEnable && !cfg.enabled) {
    cfg = writeGuardConfig(dshHome, { enabled: true, profile });
  }
  if (!cfg.enabled) {
    return { spawned: false, reason: 'disabled' };
  }

  // Prevent zombie watchers accumulation: cleanly terminate previous watcher if host changed
  if (cfg.watchPid && isPidAlive(cfg.watchPid)) {
    if (cfg.targetPid === targetPid && targetPid > 0) {
      return { spawned: false, reason: 'already_running', watchPid: cfg.watchPid };
    }
    try {
      process.kill(cfg.watchPid, 'SIGTERM');
    } catch {
      // ignore
    }
  }

  const args = [
    cliPath,
    '--watch',
    '--pid',
    String(targetPid),
    '--dsh-home',
    dshHome,
    '--profile',
    profile || cfg.profile || 'web',
    '--lang',
    lang || 'auto',
  ];
  if (launchCmd) {
    args.push('--launch-cmd', launchCmd);
  }

  let child;
  try {
    child = spawnFn(nodeBin, args, {
      cwd: os.tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DSH_HOME: dshHome,
      },
    });
  } catch (err) {
    recordWatchdogError(dshHome, `spawn failed: ${err?.message || String(err)}`);
    throw err;
  }
  if (typeof child?.on === 'function') {
    child.on('error', (err) => {
      recordWatchdogError(dshHome, `watchdog process error: ${err?.message || String(err)}`);
    });
  }
  if (typeof child.unref === 'function') {
    child.unref();
  }

  writeGuardConfig(dshHome, {
    enabled: true,
    profile: profile || cfg.profile || 'web',
    watchPid: child.pid || null,
    targetPid,
    lastError: '',
    lastErrorAt: null,
  });

  return {
    spawned: true,
    watchPid: child.pid || null,
    targetPid,
  };
}

export function listHostCrashLogFiles({ dshHome, cmdArgs = [], extraDirs = [] } = {}) {
  const dirs = resolveCrashLogDirs({ dshHome, cmdArgs, extraDirs });
  const files = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/^crash-.*host\.log$/i.test(name) && !/host\.log$/i.test(name)) continue;
        const full = path.join(dir, name);
        if (seen.has(full)) continue;
        seen.add(full);
        const stat = fs.statSync(full);
        files.push({ filePath: full, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // ignore permission errors
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function hasRecentBackup(profileDir, sinceMs) {
  if (!fs.existsSync(profileDir)) return null;
  try {
    const matches = fs
      .readdirSync(profileDir)
      .filter((name) => name.startsWith('cordis.patch.yml.bak-'))
      .map((name) => {
        const fullPath = path.join(profileDir, name);
        const stat = fs.statSync(fullPath);
        return { name, fullPath, mtimeMs: stat.mtimeMs };
      })
      .filter((item) => item.mtimeMs >= sinceMs - 2000)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return matches[0] || null;
  } catch {
    return null;
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parallel session-bound watchdog loop.
 * Monitors DSH host PID, new host crash logs, and accidental profile resets.
 * Automatically exits within `cleanExitGraceMs` if DSH closes normally.
 */
export async function runWatchdogLoop({
  dshHome,
  profile = 'web',
  cmdArgs = [],
  targetPid = 0,
  pollIntervalMs = 800,
  cleanExitGraceMs = 1500,
  maxIterations = Infinity,
  exitOnCrash = true,
  daemonMode = false,
  isAlive = isPidAlive,
  sleep = defaultSleep,
  now = () => Date.now(),
  onCrashDetected,
} = {}) {
  let sessionStartMs = now();
  const profileDir = path.join(dshHome, 'profiles', profile);
  const patchPath = path.join(profileDir, 'cordis.patch.yml');

  let effectiveTargetPid =
    daemonMode
      ? 0
      : Number.isInteger(targetPid) && targetPid > 0
        ? targetPid
        : (Number.isInteger(process.ppid) && process.ppid > 1 ? process.ppid : 0);

  const handledCrashMap = new Map(
    listHostCrashLogFiles({ dshHome, cmdArgs }).map((f) => [f.filePath, f.mtimeMs]),
  );
  const handledBackups = new Set();
  const checkHasActivePlugins = () => {
    if (!fs.existsSync(patchPath)) return false;
    try {
      const parsed = parseCordisPatch(fs.readFileSync(patchPath, 'utf8'));
      return parsed.activePlugins.length > 0;
    } catch {
      return false;
    }
  };
  let sessionHadPlugins = checkHasActivePlugins();

  const markCrashHandled = (crash) => {
    if (!crash) return;
    if (crash.crashLogPath) {
      try {
        const stat = fs.statSync(crash.crashLogPath);
        handledCrashMap.set(crash.crashLogPath, stat.mtimeMs);
      } catch {
        handledCrashMap.set(crash.crashLogPath, now());
      }
    }
    if (crash.backupPath) {
      handledBackups.add(crash.backupPath);
    }
  };

  const detectCrashSignals = () => {
    const logs = listHostCrashLogFiles({ dshHome, cmdArgs });
    for (const item of logs) {
      const prevMtime = handledCrashMap.get(item.filePath);
      if (prevMtime === undefined || item.mtimeMs > prevMtime) {
        if (item.mtimeMs >= sessionStartMs - 2000) {
          return {
            crashed: true,
            reason: 'host_crash_log',
            crashLogPath: item.filePath,
            crashMtimeMs: item.mtimeMs,
            usedBackup: false,
            targetPid: effectiveTargetPid,
          };
        }
      }
    }

    if ((sessionHadPlugins || daemonMode) && fs.existsSync(patchPath)) {
      try {
        const parsed = parseCordisPatch(fs.readFileSync(patchPath, 'utf8'));
        const recentBak = hasRecentBackup(profileDir, sessionStartMs);
        if (parsed.isSanitizedEmpty && recentBak && !handledBackups.has(recentBak.fullPath)) {
          return {
            crashed: true,
            reason: 'sanitized_reset',
            crashLogPath: '',
            usedBackup: true,
            backupPath: recentBak.fullPath,
            targetPid: effectiveTargetPid,
          };
        }
      } catch {
        // ignore read race
      }
    }
    return null;
  };

  const handleCrash = async (crash) => {
    let handlerOutcome = null;
    if (typeof onCrashDetected === 'function') {
      handlerOutcome = await onCrashDetected(crash, { targetPid: effectiveTargetPid });
    }
    markCrashHandled(crash);
    if (exitOnCrash) {
      return { exitResult: { ...crash } };
    }
    if (handlerOutcome && Number.isInteger(handlerOutcome.nextTargetPid) && handlerOutcome.nextTargetPid > 0) {
      effectiveTargetPid = handlerOutcome.nextTargetPid;
      sessionStartMs = now();
      sessionHadPlugins = checkHasActivePlugins();
      writeGuardConfig(dshHome, { targetPid: effectiveTargetPid });
    } else if (handlerOutcome?.action === 'restored' || handlerOutcome?.action === 'applied') {
      sessionHadPlugins = checkHasActivePlugins();
    }
    return { exitResult: null };
  };

  let iterations = 0;
  while (iterations < maxIterations) {
    iterations += 1;
    const cfg = readGuardConfig(dshHome);
    if (!cfg.enabled) {
      return { reason: 'guard_disabled' };
    }

    const sessionWatcherAlive = Boolean(cfg.watchPid && cfg.watchPid !== process.pid && isAlive(cfg.watchPid));
    if (daemonMode) {
      if (sessionWatcherAlive) {
        await sleep(pollIntervalMs);
        continue;
      }
    } else if (sessionWatcherAlive) {
      return { reason: 'superseded' };
    }

    const crash = detectCrashSignals();
    if (crash) {
      const { exitResult } = await handleCrash(crash);
      if (exitResult) return exitResult;
      await sleep(pollIntervalMs);
      continue;
    }

    if (!daemonMode && effectiveTargetPid > 0 && !isAlive(effectiveTargetPid)) {
      if (cleanExitGraceMs > 0) {
        await sleep(cleanExitGraceMs);
      }
      const lateCrash = detectCrashSignals();
      if (lateCrash) {
        const { exitResult } = await handleCrash(lateCrash);
        if (exitResult) return exitResult;
        await sleep(pollIntervalMs);
        continue;
      }
      const latestCfg = readGuardConfig(dshHome);
      if (latestCfg.watchPid === process.pid) {
        writeGuardConfig(dshHome, { watchPid: null, targetPid: null });
      }
      return { reason: 'clean_exit' };
    }

    if (!daemonMode && effectiveTargetPid <= 0) {
      return { reason: 'no_target_pid' };
    }

    await sleep(pollIntervalMs);
  }

  return { reason: 'max_iterations' };
}
