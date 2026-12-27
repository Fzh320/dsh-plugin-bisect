import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { disableAutoStart, enableAutoStart } from './launcher.mjs';
import { parseCordisPatch } from './patch-parser.mjs';

const DEFAULT_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'dsh-plugin-bisect.mjs',
);

const GUARD_CONFIG_FILENAME = 'bisect-guard.json';
const WATCHDOG_LOG_FILENAME = 'bisect-watchdog.log';
const LEGACY_HOST_HEARTBEAT_FILENAME = 'bisect-host.json';
const MAX_WATCHDOG_LOG_BYTES = 64 * 1024;

/** Version of the first-run consent flow. Bump to re-ask after a policy change. */
export const CONSENT_VERSION = 1;
/** A host heartbeat older than this is considered stale. */
export const HOST_HEARTBEAT_STALE_MS = 6000;
/** How often the in-process host heartbeat is refreshed while a profile is running. */
export const HOST_HEARTBEAT_INTERVAL_MS = 1200;
/** Consecutive healthy heartbeat time required before auto-closing a recovery window. */
export const HOST_HEALTHY_STABLE_MS = 4000;
/**
 * How long the session watchdog keeps polling for a delayed host crash log after
 * the DSH host PID exits. Real Electron hosts can write the crash log several
 * seconds after exit, so a clean exit is only declared after this window.
 */
export const CRASH_OBSERVATION_WINDOW_MS = 10000;

export function getGuardConfigPath(dshHome) {
  return path.join(dshHome, GUARD_CONFIG_FILENAME);
}

function sanitizeProfileSegment(profile) {
  const raw = String(profile || 'web').trim();
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return safe || 'web';
}

export function getHostHeartbeatPath(dshHome, profile = 'web') {
  return path.join(dshHome, `bisect-host-${sanitizeProfileSegment(profile)}.json`);
}

export function getRecoveryUiLockPath(dshHome, profile = 'web') {
  return path.join(dshHome, `bisect-recovery-${sanitizeProfileSegment(profile)}.json`);
}

export function getLegacyHostHeartbeatPath(dshHome) {
  return path.join(dshHome, LEGACY_HOST_HEARTBEAT_FILENAME);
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
    consentVersion: 0,
    consentPending: false,
    consentAcknowledgedAt: null,
    profile: 'web',
    langPreference: 'auto',
    watchPid: null,
    watchStartedAt: null,
    targetPid: null,
    targetStartedAt: null,
    daemonPid: null,
    daemonStartedAt: null,
    lastHandledCrashLog: '',
    lastHandledCrashMtime: null,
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
      consentVersion: Number.isInteger(raw?.consentVersion) && raw.consentVersion > 0 ? raw.consentVersion : 0,
      consentPending: Boolean(raw?.consentPending),
      consentAcknowledgedAt:
        typeof raw?.consentAcknowledgedAt === 'string' ? raw.consentAcknowledgedAt : null,
      profile: typeof raw?.profile === 'string' && raw.profile ? raw.profile : 'web',
      langPreference: normalizeLangPreference(raw?.langPreference),
      watchPid: Number.isInteger(raw?.watchPid) && raw.watchPid > 0 ? raw.watchPid : null,
      watchStartedAt:
        Number.isFinite(raw?.watchStartedAt) && raw.watchStartedAt > 0
          ? Math.round(raw.watchStartedAt)
          : null,
      targetPid: Number.isInteger(raw?.targetPid) && raw.targetPid > 0 ? raw.targetPid : null,
      targetStartedAt:
        Number.isFinite(raw?.targetStartedAt) && raw.targetStartedAt > 0
          ? Math.round(raw.targetStartedAt)
          : null,
      daemonPid: Number.isInteger(raw?.daemonPid) && raw.daemonPid > 0 ? raw.daemonPid : null,
      daemonStartedAt:
        Number.isFinite(raw?.daemonStartedAt) && raw.daemonStartedAt > 0
          ? Math.round(raw.daemonStartedAt)
          : null,
      lastHandledCrashLog:
        typeof raw?.lastHandledCrashLog === 'string' ? raw.lastHandledCrashLog : '',
      lastHandledCrashMtime:
        Number.isFinite(raw?.lastHandledCrashMtime) && raw.lastHandledCrashMtime > 0
          ? raw.lastHandledCrashMtime
          : null,
      lastError: typeof raw?.lastError === 'string' ? raw.lastError : '',
      lastErrorAt: typeof raw?.lastErrorAt === 'string' ? raw.lastErrorAt : null,
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return defaults;
  }
}

const ATOMIC_RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 150, 200, 250, 300];

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {}
  }
}

function isRetryableRenameError(err) {
  const code = err && err.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
}

function renameWithRetry(tmpPath, filePath) {
  let lastError = null;
  for (let attempt = 0; attempt <= ATOMIC_RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastError = err;
      if (!isRetryableRenameError(err) || attempt >= ATOMIC_RENAME_RETRY_DELAYS_MS.length) {
        throw err;
      }
      sleepSync(ATOMIC_RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError;
}

function cleanupStaleAtomicTemps(filePath) {
  try {
    const dir = path.dirname(filePath);
    const prefix = `${path.basename(filePath)}.`;
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (now - stat.mtimeMs > 10 * 60 * 1000) fs.unlinkSync(fullPath);
      } catch {}
    }
  } catch {}
}

/**
 * Replaces a JSON file atomically without ever deleting the previous valid copy
 * first. On Windows a rename over a file another process is reading can fail
 * transiently with EBUSY/EPERM; retry with backoff while keeping the old file
 * intact. If every retry fails, only our temp file is removed and the caller
 * still sees the previous valid configuration.
 */
function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx');
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    try { fs.fsyncSync(fd); } catch {}
    fs.closeSync(fd);
    fd = null;
    renameWithRetry(tmpPath, filePath);
    cleanupStaleAtomicTemps(filePath);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function withFileLock(lockPath, fn) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 3000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 15000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) throw new Error('guard_config_lock_timeout');
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function withGuardConfigLock(dshHome, fn) {
  return withFileLock(`${getGuardConfigPath(dshHome)}.lock`, fn);
}

function withGuardDaemonLock(dshHome, fn) {
  return withFileLock(`${getGuardConfigPath(dshHome)}.daemon.lock`, fn);
}

export function writeGuardConfig(dshHome, patch = {}) {
  return withGuardConfigLock(dshHome, () => {
    const prev = readGuardConfig(dshHome);
    const next = {
      ...prev,
      ...patch,
      ...(patch.langPreference !== undefined
        ? { langPreference: normalizeLangPreference(patch.langPreference) }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(getGuardConfigPath(dshHome), next);
    return next;
  });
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

function parseStartTimeOutput(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Best-effort process start time (ms since epoch). Used only to make sure a
 * recorded PID still belongs to the process we started before terminating it.
 * Returns null when the identity cannot be established (callers must fail safe).
 */
export function getProcessStartTimeMs(
  pid,
  { platform = process.platform, spawnSyncFn = spawnSync } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (platform === 'win32') {
      const res = spawnSyncFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')`,
        ],
        { encoding: 'utf8', timeout: 3000, windowsHide: true },
      );
      return parseStartTimeOutput(res?.stdout);
    }
    const res = spawnSyncFn('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 3000,
      env: { ...process.env, LC_ALL: 'C' },
    });
    const parsed = parseStartTimeOutput(res?.stdout);
    if (parsed) return parsed;
    if (platform === 'linux') {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const close = stat.lastIndexOf(')');
        const fields = stat.slice(close + 2).split(' ');
        const startTicks = Number(fields[19]);
        const btimeMatch = /^btime\s+(\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
        const ticks = 100;
        if (Number.isFinite(startTicks) && btimeMatch) {
          return Number(btimeMatch[1]) * 1000 + Math.round((startTicks / ticks) * 1000);
        }
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

export function isSameProcess(
  pid,
  expectedStartTimeMs,
  {
    toleranceMs = 3000,
    queryStartTimeFn = getProcessStartTimeMs,
    isAliveFn = isPidAlive,
  } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(expectedStartTimeMs)) return false;
  if (!isAliveFn(pid)) return false;
  const actual = queryStartTimeFn(pid);
  if (!Number.isFinite(actual)) return false;
  return Math.abs(actual - expectedStartTimeMs) <= toleranceMs;
}

/**
 * Cross-process heartbeat written by each running DSH host. A recovery UI uses it
 * to detect that the same profile has come back healthy (not just a new PID).
 */
export function readHostHeartbeat(dshHome, profile = 'web') {
  if (!dshHome) return null;
  try {
    const primary = getHostHeartbeatPath(dshHome, profile);
    const legacy = getLegacyHostHeartbeatPath(dshHome);
    const filePath = fs.existsSync(primary) ? primary : legacy;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const hostPid = Number.isInteger(raw?.hostPid) && raw.hostPid > 0 ? raw.hostPid : null;
    const heartbeatAt = Number.isFinite(raw?.heartbeatAt) ? raw.heartbeatAt : null;
    if (!hostPid || !heartbeatAt) return null;
    return {
      profile: typeof raw?.profile === 'string' && raw.profile ? raw.profile : 'web',
      hostPid,
      startedAt: Number.isFinite(raw?.startedAt) ? raw.startedAt : null,
      heartbeatAt,
      exitedAt: typeof raw?.exitedAt === 'string' ? raw.exitedAt : null,
    };
  } catch {
    return null;
  }
}

export function writeHostHeartbeat(
  dshHome,
  { profile = 'web', hostPid = process.pid, startedAt, exitedAt = null, now = Date.now() } = {},
) {
  if (!dshHome) return null;
  const prev = readHostHeartbeat(dshHome, profile);
  const resolvedStartedAt =
    Number.isFinite(startedAt)
      ? startedAt
      : prev && prev.hostPid === hostPid && Number.isFinite(prev.startedAt)
        ? prev.startedAt
        : now;
  const payload = {
    profile: profile || prev?.profile || 'web',
    hostPid,
    startedAt: resolvedStartedAt,
    heartbeatAt: now,
    exitedAt,
  };
  writeJsonAtomic(getHostHeartbeatPath(dshHome, payload.profile), payload);
  return payload;
}

export function markHostExited(
  dshHome,
  { profile = 'web', hostPid = process.pid, now = Date.now() } = {},
) {
  if (!dshHome) return null;
  const prev = readHostHeartbeat(dshHome, profile);
  if (!prev || prev.hostPid !== hostPid) return prev;
  return writeHostHeartbeat(dshHome, {
    profile: profile || prev.profile,
    hostPid,
    startedAt: prev.startedAt ?? now,
    exitedAt: new Date(now).toISOString(),
    now,
  });
}

export function isHostHealthy({
  dshHome,
  profile = 'web',
  now = Date.now(),
  staleMs = HOST_HEARTBEAT_STALE_MS,
  isAlive = isPidAlive,
  heartbeat,
} = {}) {
  const hb = heartbeat !== undefined ? heartbeat : readHostHeartbeat(dshHome, profile);
  if (!hb || hb.exitedAt) return false;
  if (profile && hb.profile && hb.profile !== profile) return false;
  if (!Number.isFinite(hb.heartbeatAt) || now - hb.heartbeatAt > staleMs) return false;
  if (now - hb.heartbeatAt < -staleMs) return false;
  if (!isAlive(hb.hostPid)) return false;
  return true;
}

export function startHostHeartbeat({
  dshHome,
  profile = 'web',
  intervalMs = HOST_HEARTBEAT_INTERVAL_MS,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  if (!dshHome) return { tick() { return null; }, stop() {} };
  let stopped = false;
  const startedAt = now() - Math.round(process.uptime() * 1000);
  const tick = () => {
    if (stopped) return null;
    try {
      return writeHostHeartbeat(dshHome, { profile, hostPid: process.pid, startedAt, now: now() });
    } catch {
      return null;
    }
  };
  tick();
  const timer = setIntervalFn(tick, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return {
    tick,
    stop() {
      if (stopped) return;
      stopped = true;
      clearIntervalFn(timer);
      try { markHostExited(dshHome, { profile, hostPid: process.pid }); } catch {}
    },
  };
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
  const sessionRunning = Boolean(cfg.watchPid && isPidAlive(cfg.watchPid));
  const daemonRunning = Boolean(cfg.daemonPid && isPidAlive(cfg.daemonPid));
  const running = sessionRunning || daemonRunning;
  const lang = resolveUserLanguage({ dshHome });
  return {
    enabled: cfg.enabled,
    autoStart: Boolean(cfg.autoStart),
    firstRunInitialized: Boolean(cfg.firstRunInitialized),
    firstRunNoticePending: Boolean(cfg.firstRunNoticePending),
    consentPending: Boolean(cfg.consentPending),
    consentVersion: cfg.consentVersion,
    consentAcknowledgedAt: cfg.consentAcknowledgedAt,
    hostHealthy: isHostHealthy({ dshHome, profile: cfg.profile }),
    running,
    watchPid: sessionRunning ? cfg.watchPid : null,
    targetPid: running ? cfg.targetPid : null,
    daemonRunning,
    daemonPid: daemonRunning ? cfg.daemonPid : null,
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

/** Reads a process command line for identity verification; '' when unavailable. */
export function queryProcessCommandLine(pid, { platform = process.platform, spawnSyncFn = spawnSync } = {}) {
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

/**
 * True only when the PID still runs this package's watchdog loop for the same
 * profile/DSH home. Used before terminating a recorded watchdog PID so a reused
 * PID belonging to an unrelated process is never killed.
 */
export function readFlagValue(commandLine, flag) {
  const text = String(commandLine || '');
  const idx = text.toLowerCase().lastIndexOf(String(flag).toLowerCase());
  if (idx < 0) return '';
  let rest = text.slice(idx + String(flag).length).trimStart();
  if (rest.startsWith('=')) rest = rest.slice(1).trimStart();
  if (!rest) return '';
  if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    return end > 0 ? rest.slice(1, end) : '';
  }
  if (rest.startsWith("'")) {
    const end = rest.indexOf("'", 1);
    return end > 0 ? rest.slice(1, end) : '';
  }
  return rest.split(/\s+/)[0] || '';
}

function normalizeIdentityPath(value) {
  let text = String(value || '').trim();
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
  if (text.startsWith("'") && text.endsWith("'")) text = text.slice(1, -1);
  text = text.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:\//.test(text)) text = text.toLowerCase();
  return text;
}

export function isOwnWatchdogProcess(
  pid,
  {
    dshHome = '',
    profile = '',
    expectedStartedAt = null,
    platform = process.platform,
    spawnSyncFn = spawnSync,
    queryStartTimeFn = getProcessStartTimeMs,
    isAliveFn = isPidAlive,
    mode = 'any',
  } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !isAliveFn(pid)) return false;
  const cmd = queryProcessCommandLine(pid, { platform, spawnSyncFn });
  const text = cmd.toLowerCase();
  if (!text) return false;
  if (!text.includes('dsh-plugin-bisect') || !text.includes('--watch')) return false;
  const isDaemon = text.includes('--watch-daemon');
  if (mode === 'daemon' && !isDaemon) return false;
  if (mode === 'session' && isDaemon) return false;
  if (dshHome) {
    const actualHome = normalizeIdentityPath(readFlagValue(cmd, '--dsh-home'));
    if (!actualHome || actualHome !== normalizeIdentityPath(dshHome)) return false;
  }
  if (profile) {
    const actualProfile = readFlagValue(cmd, '--profile').toLowerCase();
    if (!actualProfile || actualProfile !== String(profile).toLowerCase()) return false;
  }
  if (Number.isFinite(expectedStartedAt)) {
    const actualStarted = queryStartTimeFn(pid, { platform });
    if (!Number.isFinite(actualStarted)) return false;
    if (Math.abs(actualStarted - expectedStartedAt) > 3000) return false;
  }
  return true;
}

export function terminateOwnWatchdog(
  pid,
  {
    dshHome = '',
    profile = '',
    expectedStartedAt = null,
    platform = process.platform,
    spawnSyncFn = spawnSync,
    isOwnWatchdogFn = isOwnWatchdogProcess,
    mode = 'any',
  } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !isPidAlive(pid)) return false;
  const verify = () =>
    Boolean(
      isOwnWatchdogFn(pid, { dshHome, profile, expectedStartedAt, platform, spawnSyncFn, mode }),
    );
  // Confirm identity, then confirm again immediately before asking the OS to stop
  // it, so a reused PID or a process that changed role is never killed.
  if (!verify()) return false;
  if (!isPidAlive(pid) || !verify()) return false;
  try {
    return terminatePidCleanly(pid, { platform });
  } catch {
    return false;
  }
}

/**
 * First-run initialization. Never enables the guard or registers login auto-start
 * before the user has explicitly consented. Existing v0.4.8 installs that silently
 * enabled auto-start are migrated back to the safe default and asked once.
 */
export function initializeFirstRunDefaults(
  dshHome,
  {
    profile = 'web',
    lang = 'auto',
    autoStartDir = '',
    cliPath = DEFAULT_CLI_PATH,
    enableAutoStartFn = enableAutoStart,
    disableAutoStartFn = disableAutoStart,
    allowOsAutoStart = true,
    platform = process.platform,
  } = {},
) {
  const prev = readGuardConfig(dshHome);
  const legacySilentAutoStart = Boolean(
    prev.firstRunInitialized &&
      !(Number.isFinite(prev.consentVersion) && prev.consentVersion >= CONSENT_VERSION),
  );
  if (prev.firstRunInitialized && !legacySilentAutoStart) {
    return { initialized: false, cfg: prev, autoStartResult: null, migrated: false };
  }
  let autoStartResult = null;
  if (legacySilentAutoStart) {
    if (allowOsAutoStart) {
      try {
        autoStartResult = disableAutoStartFn({
          platform,
          ...(autoStartDir ? { autoStartDir } : {}),
          dshHome,
          profile: prev.profile || profile || 'web',
          cliPath,
        });
      } catch (err) {
        appendWatchdogLog(dshHome, `WARN: removing legacy auto-start failed: ${err?.message || String(err)}`);
      }
    }
    terminateOwnWatchdog(prev.watchPid, {
      dshHome,
      profile: prev.profile || profile || 'web',
      platform,
      mode: 'session',
    });
    terminateOwnWatchdog(prev.daemonPid, {
      dshHome,
      profile: prev.profile || profile || 'web',
      platform,
      mode: 'daemon',
    });
  }
  const cfg = writeGuardConfig(dshHome, {
    enabled: false,
    autoStart: false,
    firstRunInitialized: true,
    firstRunNoticePending: false,
    consentVersion: CONSENT_VERSION,
    consentPending: true,
    consentAcknowledgedAt: null,
    profile: profile || prev.profile || 'web',
    watchPid: null,
    watchStartedAt: null,
    targetPid: null,
    targetStartedAt: null,
    daemonPid: null,
    daemonStartedAt: null,
    lastHandledCrashLog: '',
    lastHandledCrashMtime: null,
  });
  if (legacySilentAutoStart) {
    appendWatchdogLog(dshHome, 'INFO: migrated legacy silent auto-start; consent requested once');
  }
  return {
    initialized: true,
    migrated: legacySilentAutoStart,
    needsConsent: true,
    cfg,
    autoStartResult,
  };
}

export function ackFirstRunNotice(dshHome) {
  return writeGuardConfig(dshHome, { firstRunNoticePending: false });
}

/**
 * Persists the user's explicit first-run consent choice. Accepting saves the
 * selected guard/auto-start options; declining persists a refusal so the prompt
 * is never shown again for this consent version.
 */
export function completeFirstRunConsent(
  dshHome,
  {
    accepted = false,
    enableGuard = false,
    autoStart = false,
    profile = 'web',
    lang = 'auto',
    autoStartDir = '',
    cliPath = DEFAULT_CLI_PATH,
    platform = process.platform,
    allowOsAutoStart = true,
    enableAutoStartFn = enableAutoStart,
    disableAutoStartFn = disableAutoStart,
    setGuardEnabledFn = setGuardEnabled,
  } = {},
) {
  const prev = readGuardConfig(dshHome);
  // The first-run consent is a one-shot transition. Repeated or concurrent
  // submissions after it has resolved must not rewrite user settings or spawn
  // another watchdog.
  if (!prev.consentPending) {
    return {
      ...prev,
      ok: false,
      outcome: 'already_resolved',
      accepted: Boolean(prev.consentAcknowledgedAt),
    };
  }
  if (typeof accepted !== 'boolean' || typeof enableGuard !== 'boolean' || typeof autoStart !== 'boolean') {
    return { ...prev, ok: false, outcome: 'invalid_request' };
  }
  const targetProfile = profile || prev.profile || 'web';
  const wantGuard = Boolean(accepted && enableGuard);
  const wantAutoStart = Boolean(accepted && autoStart && wantGuard);
  if (allowOsAutoStart) {
    try {
      if (wantAutoStart) {
        enableAutoStartFn({
          platform,
          ...(autoStartDir ? { autoStartDir } : {}),
          dshHome,
          profile: targetProfile,
          cliPath,
          lang,
        });
      } else {
        disableAutoStartFn({
          platform,
          ...(autoStartDir ? { autoStartDir } : {}),
          dshHome,
          profile: targetProfile,
          cliPath,
        });
      }
    } catch (err) {
      appendWatchdogLog(dshHome, `WARN: auto-start update failed: ${err?.message || String(err)}`);
    }
  }
  try {
    setGuardEnabledFn(dshHome, wantGuard, { profile: targetProfile });
  } catch {}
  const saved = writeGuardConfig(dshHome, {
    enabled: wantGuard,
    autoStart: wantAutoStart,
    firstRunInitialized: true,
    firstRunNoticePending: false,
    consentVersion: CONSENT_VERSION,
    consentPending: false,
    consentAcknowledgedAt: new Date().toISOString(),
    profile: targetProfile,
    ...(wantGuard
      ? {}
      : {
          watchPid: null,
          watchStartedAt: null,
          targetPid: null,
          targetStartedAt: null,
          daemonPid: null,
          daemonStartedAt: null,
        }),
  });
  return { ...saved, ok: true, outcome: accepted ? 'accepted' : 'declined' };
}

export function terminatePidCleanly(
  pid,
  { killFn = process.kill, spawnFn = spawn, platform = process.platform, tree = true } = {},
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
      const killer = spawnFn(
        'taskkill',
        tree ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/F'],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        },
      );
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
export function setGuardEnabled(dshHome, enabled, { profile = 'web', platform = process.platform } = {}) {
  const prev = readGuardConfig(dshHome);
  const nextEnabled = Boolean(enabled);
  if (!nextEnabled) {
    if (prev.watchPid) {
      terminateOwnWatchdog(prev.watchPid, {
        dshHome,
        profile: prev.profile || profile,
        expectedStartedAt: prev.watchStartedAt,
        platform,
        mode: 'session',
      });
    }
    if (prev.daemonPid) {
      terminateOwnWatchdog(prev.daemonPid, {
        dshHome,
        profile: prev.profile || profile,
        expectedStartedAt: prev.daemonStartedAt,
        platform,
        mode: 'daemon',
      });
    }
  }
  const saved = writeGuardConfig(dshHome, {
    enabled: nextEnabled,
    profile: profile || prev.profile || 'web',
    ...(nextEnabled
      ? {}
      : {
          watchPid: null,
          watchStartedAt: null,
          targetPid: null,
          targetStartedAt: null,
          daemonPid: null,
          daemonStartedAt: null,
          lastError: '',
          lastErrorAt: null,
        }),
  });
  return {
    ...saved,
    running:
      nextEnabled &&
      Boolean(
        (saved.watchPid && isPidAlive(saved.watchPid)) ||
          (saved.daemonPid && isPidAlive(saved.daemonPid)),
      ),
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
  platform = process.platform,
  targetStartedAt,
  isOwnWatchdogFn = isOwnWatchdogProcess,
} = {}) {
  let cfg = readGuardConfig(dshHome);
  if (forceEnable && !cfg.enabled) {
    cfg = writeGuardConfig(dshHome, { enabled: true, profile });
  }
  if (!cfg.enabled) {
    return { spawned: false, reason: 'disabled' };
  }

  // Prevent zombie watchers accumulation: cleanly terminate previous watcher if host changed.
  // Identity is verified before trusting or stopping the recorded PID.
  if (cfg.watchPid && isPidAlive(cfg.watchPid)) {
    const verifiedOld = Boolean(
      isOwnWatchdogFn(cfg.watchPid, {
        dshHome,
        profile: cfg.profile || profile,
        expectedStartedAt: cfg.watchStartedAt,
        platform,
        mode: 'session',
      }),
    );
    if (cfg.targetPid === targetPid && targetPid > 0 && verifiedOld) {
      return { spawned: false, reason: 'already_running', watchPid: cfg.watchPid };
    }
    if (verifiedOld && cfg.targetPid !== targetPid) {
      terminateOwnWatchdog(cfg.watchPid, {
        dshHome,
        profile: cfg.profile || profile,
        expectedStartedAt: cfg.watchStartedAt,
        platform,
        isOwnWatchdogFn,
        mode: 'session',
      });
    }
  }

  const resolvedTargetStartedAt =
    Number.isFinite(targetStartedAt)
      ? Math.round(targetStartedAt)
      : targetPid === process.pid
        ? Date.now() - Math.round(process.uptime() * 1000)
        : getProcessStartTimeMs(targetPid, { platform });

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
  if (Number.isFinite(resolvedTargetStartedAt)) {
    args.push('--pid-started-at', String(resolvedTargetStartedAt));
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

  let watchStartedAt = Date.now();
  if (Number.isInteger(child.pid) && child.pid > 0) {
    const queriedStart = getProcessStartTimeMs(child.pid, { platform });
    if (Number.isFinite(queriedStart)) watchStartedAt = Math.round(queriedStart);
  }

  writeGuardConfig(dshHome, {
    enabled: true,
    profile: profile || cfg.profile || 'web',
    watchPid: child.pid || null,
    watchStartedAt,
    targetPid,
    targetStartedAt: Number.isFinite(resolvedTargetStartedAt) ? resolvedTargetStartedAt : null,
    lastError: '',
    lastErrorAt: null,
  });

  return {
    spawned: true,
    watchPid: child.pid || null,
    targetPid,
  };
}

/**
 * Launches the resident background guard daemon. Unlike the session watchdog it
 * is not bound to a DSH host PID and keeps running after DSH exits, so a delayed
 * crash log or a crash during the next launch is still caught. Deduplicated via
 * the config daemonPid and verified process identity.
 */
export function spawnWatchdogDaemon({
  dshHome,
  profile = 'web',
  lang = 'auto',
  nodeBin = process.execPath,
  cliPath = DEFAULT_CLI_PATH,
  launchCmd = '',
  spawnFn = spawn,
  platform = process.platform,
  isOwnWatchdogFn = isOwnWatchdogProcess,
} = {}) {
  return withGuardDaemonLock(dshHome, () => {
    const cfg = readGuardConfig(dshHome);
    if (!cfg.enabled) {
      return { spawned: false, reason: 'disabled' };
    }
    const targetProfile = profile || cfg.profile || 'web';
    if (cfg.daemonPid && isPidAlive(cfg.daemonPid)) {
      const verifiedOld = Boolean(
        isOwnWatchdogFn(cfg.daemonPid, {
          dshHome,
          profile: cfg.profile || targetProfile,
          expectedStartedAt: cfg.daemonStartedAt,
          platform,
          mode: 'daemon',
        }),
      );
      if (verifiedOld) {
        return { spawned: false, reason: 'already_running', daemonPid: cfg.daemonPid };
      }
    }
    const args = [
      cliPath,
      '--watch-daemon',
      '--dsh-home',
      dshHome,
      '--profile',
      targetProfile,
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
      recordWatchdogError(dshHome, `daemon spawn failed: ${err?.message || String(err)}`);
      throw err;
    }
    if (typeof child?.on === 'function') {
      child.on('error', (err) => {
        recordWatchdogError(dshHome, `daemon process error: ${err?.message || String(err)}`);
      });
    }
    if (typeof child.unref === 'function') child.unref();
    const daemonStartedAt = Date.now();
    writeGuardConfig(dshHome, {
      enabled: true,
      profile: targetProfile,
      daemonPid: child.pid || null,
      daemonStartedAt,
      lastError: '',
      lastErrorAt: null,
    });
    return { spawned: Boolean(child.pid), daemonPid: child.pid || null, daemonStartedAt };
  });
}

/**
 * Registers the current --watch-daemon process in guard config, refusing to
 * claim the slot when another verified daemon for this DSH home is alive.
 */
export function registerWatchdogDaemon(
  dshHome,
  {
    profile = 'web',
    platform = process.platform,
    pid = process.pid,
    startedAt,
    isOwnWatchdogFn = isOwnWatchdogProcess,
  } = {},
) {
  return withGuardDaemonLock(dshHome, () => {
    const cfg = readGuardConfig(dshHome);
    if (!cfg.enabled) {
      return { registered: false, reason: 'disabled' };
    }
    if (cfg.daemonPid && cfg.daemonPid !== pid && isPidAlive(cfg.daemonPid)) {
      const verifiedOld = Boolean(
        isOwnWatchdogFn(cfg.daemonPid, {
          dshHome,
          profile: cfg.profile || profile,
          expectedStartedAt: cfg.daemonStartedAt,
          platform,
          mode: 'daemon',
        }),
      );
      if (verifiedOld) {
        return {
          registered: false,
          reason: 'already_running',
          daemonPid: cfg.daemonPid,
          daemonStartedAt: cfg.daemonStartedAt,
        };
      }
    }
    const queriedStart = Number.isFinite(startedAt)
      ? startedAt
      : getProcessStartTimeMs(pid, { platform });
    const resolvedStartedAt =
      Number.isFinite(queriedStart) && queriedStart > 0 ? Math.round(queriedStart) : Date.now();
    writeGuardConfig(dshHome, {
      daemonPid: pid,
      daemonStartedAt: resolvedStartedAt,
      ...(profile ? { profile } : {}),
    });
    return { registered: true, daemonPid: pid, daemonStartedAt: resolvedStartedAt };
  });
}

export function releaseWatchdogDaemon(dshHome, pid = process.pid) {
  try {
    withGuardDaemonLock(dshHome, () => {
      const cfg = readGuardConfig(dshHome);
      if (cfg.daemonPid === pid) {
        writeGuardConfig(dshHome, { daemonPid: null, daemonStartedAt: null });
      }
    });
  } catch {
    // non-fatal: a stale daemonPid is identity-verified before any reuse/termination
  }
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
  cleanExitGraceMs = CRASH_OBSERVATION_WINDOW_MS,
  maxIterations = Infinity,
  exitOnCrash = true,
  daemonMode = false,
  isAlive = isPidAlive,
  sleep = defaultSleep,
  now = () => Date.now(),
  onCrashDetected,
  targetStartedAt = null,
} = {}) {
  let sessionStartMs = now();
  let currentTargetStartedAt = Number.isFinite(targetStartedAt) ? targetStartedAt : null;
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
  const initialCfg = readGuardConfig(dshHome);
  if (initialCfg.lastHandledCrashLog && Number.isFinite(initialCfg.lastHandledCrashMtime)) {
    handledCrashMap.set(initialCfg.lastHandledCrashLog, initialCfg.lastHandledCrashMtime);
  }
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
      let recordedMtime = now();
      try {
        const stat = fs.statSync(crash.crashLogPath);
        recordedMtime = stat.mtimeMs;
      } catch {
        // fall back to now()
      }
      handledCrashMap.set(crash.crashLogPath, recordedMtime);
      if (!exitOnCrash) {
        try {
          writeGuardConfig(dshHome, {
            lastHandledCrashLog: crash.crashLogPath,
            lastHandledCrashMtime: recordedMtime,
          });
        } catch {
          // non-fatal: the in-memory map still prevents duplicate handling here
        }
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
      handlerOutcome = await onCrashDetected(crash, {
        targetPid: effectiveTargetPid,
        targetStartedAt: currentTargetStartedAt,
        dshHome,
        profile,
      });
    }
    markCrashHandled(crash);
    if (exitOnCrash) {
      return { exitResult: { ...crash } };
    }
    if (handlerOutcome && Number.isInteger(handlerOutcome.nextTargetPid) && handlerOutcome.nextTargetPid > 0) {
      effectiveTargetPid = handlerOutcome.nextTargetPid;
      currentTargetStartedAt = Number.isFinite(handlerOutcome.nextTargetStartedAt)
        ? handlerOutcome.nextTargetStartedAt
        : null;
      sessionStartMs = now();
      sessionHadPlugins = checkHasActivePlugins();
      writeGuardConfig(dshHome, {
        targetPid: effectiveTargetPid,
        targetStartedAt: currentTargetStartedAt,
      });
    } else if (handlerOutcome?.action === 'restored' || handlerOutcome?.action === 'applied') {
      sessionHadPlugins = checkHasActivePlugins();
    }
    return { exitResult: null };
  };

  const adoptHostHeartbeat = () => {
    if (!daemonMode) return;
    const hb = readHostHeartbeat(dshHome);
    if (!hb || hb.exitedAt || !Number.isInteger(hb.hostPid) || hb.hostPid <= 0) return;
    if (hb.profile && profile && hb.profile !== profile) return;
    if (!isAlive(hb.hostPid)) return;
    if (hb.hostPid === effectiveTargetPid) return;
    effectiveTargetPid = hb.hostPid;
    currentTargetStartedAt = Number.isFinite(hb.startedAt) ? hb.startedAt : null;
    writeGuardConfig(dshHome, {
      targetPid: effectiveTargetPid,
      targetStartedAt: currentTargetStartedAt,
    });
  };

  let iterations = 0;
  while (iterations < maxIterations) {
    iterations += 1;
    const cfg = readGuardConfig(dshHome);
    if (!cfg.enabled) {
      return { reason: 'guard_disabled' };
    }
    if (cfg.lastHandledCrashLog && Number.isFinite(cfg.lastHandledCrashMtime)) {
      const prevMtime = handledCrashMap.get(cfg.lastHandledCrashLog);
      if (prevMtime === undefined || cfg.lastHandledCrashMtime > prevMtime) {
        handledCrashMap.set(cfg.lastHandledCrashLog, cfg.lastHandledCrashMtime);
      }
    }

    adoptHostHeartbeat();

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
      // Electron can write the host crash log several seconds after the host
      // process exits. Keep polling for the whole observation window before
      // classifying the exit as normal.
      const pollStep = Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? pollIntervalMs : 800;
      let remainingObservationMs = Math.max(
        0,
        Number.isFinite(cleanExitGraceMs) ? cleanExitGraceMs : CRASH_OBSERVATION_WINDOW_MS,
      );
      let observationCrashHandled = false;
      while (true) {
        const observedCfg = readGuardConfig(dshHome);
        if (!observedCfg.enabled) return { reason: 'guard_disabled' };
        const lateCrash = detectCrashSignals();
        if (lateCrash) {
          const { exitResult } = await handleCrash(lateCrash);
          if (exitResult) return exitResult;
          observationCrashHandled = true;
          break;
        }
        if (remainingObservationMs <= 0) break;
        const step = Math.min(pollStep, remainingObservationMs);
        await sleep(step);
        remainingObservationMs -= step;
      }
      if (observationCrashHandled) {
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
