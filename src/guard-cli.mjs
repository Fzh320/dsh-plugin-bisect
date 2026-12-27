import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  answerBad,
  answerGood,
  buildIssueReport,
  createBisectSession,
  extractErrorHints,
  maxStepsFor,
  redactReportText,
  runPreflight,
} from './bisect-engine.mjs';
import {
  inspectProbeResult,
  normalizeSpawnInvocation,
  runAutoProbeProcess,
  snapshotHostCrashLogs,
} from './anomaly-detector.mjs';
import {
  buildGuardLauncherSpec,
  createGuardLauncher,
  detectDshLaunchCandidates,
  getGuardLauncherStatus,
  removeGuardLauncher,
  splitCommandString,
} from './launcher.mjs';
import {
  getPluginRole,
  isSelfBisectPlugin,
  mergeProfilePlugins,
  parseCordisPatch,
  setDisabledPluginsInYaml,
  summarizePatchDiff,
} from './patch-parser.mjs';
import { startRecoveryUiServer } from './recovery-ui.mjs';
import { startSetupUiServer } from './setup-ui.mjs';
import { runCleanup } from './cleanup.mjs';
import {
  HOST_HEALTHY_STABLE_MS,
  getProcessStartTimeMs,
  getWatchdogStatus,
  isHostHealthy,
  isPidAlive,
  isSameProcess,
  queryProcessCommandLine,
  readGuardConfig,
  recordWatchdogError,
  registerWatchdogDaemon,
  releaseWatchdogDaemon,
  resolveCrashLogDirs,
  resolveUserLanguage,
  runWatchdogLoop,
  setGuardEnabled,
  spawnWatchdogDaemon,
  terminatePidCleanly,
} from './watchdog.mjs';

function buildDiffPreview(originalYaml, patchedYaml) {
  const origLines = String(originalYaml || '').split(/\r?\n/);
  const nextLines = String(patchedYaml || '').split(/\r?\n/);
  const origSet = new Set(origLines);
  const changedIdx = [];
  nextLines.forEach((line, idx) => {
    if (!origSet.has(line) && (/disabled:\s*true/.test(line) || /^-\s+id:\s+/.test(line.trim()))) {
      changedIdx.push(idx);
    }
  });
  if (changedIdx.length === 0) return '';
  const start = Math.max(0, changedIdx[0] - 2);
  const end = Math.min(nextLines.length, changedIdx[changedIdx.length - 1] + 2);
  const out = [];
  for (let i = start; i < end; i += 1) {
    out.push(`${changedIdx.includes(i) ? '+ ' : '  '}${nextLines[i]}`);
  }
  return out.join('\n');
}

function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function listPackageDirsInNodeModules(nmDir) {
  if (!nmDir || !fs.existsSync(nmDir)) return [];
  const dirs = [];
  for (const entry of fs.readdirSync(nmDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(nmDir, entry.name);
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('@')) {
      try {
        for (const scoped of fs.readdirSync(full, { withFileTypes: true })) {
          if (scoped.isDirectory() || scoped.isSymbolicLink()) {
            dirs.push(path.join(full, scoped.name));
          }
        }
      } catch {
        // ignore unreadable scope directory
      }
    } else {
      dirs.push(full);
    }
  }
  return dirs;
}

/**
 * Discovers DSH bundle plugins declared via `package.json` `dsh.bundle.patch`
 * inside the profile directory (dependencies, node_modules, bundles/*) so
 * bisect can find and override plugins not explicitly listed in `cordis.patch.yml`.
 */
export function discoverBundlePlugins({ dshHome, profileDir } = {}) {
  if (!profileDir) return [];
  const candidateDirs = new Set();

  const profilePkg = readJsonFileSafe(path.join(profileDir, 'package.json'));
  const depNames = new Set([
    ...Object.keys(profilePkg?.dependencies || {}),
    ...Object.keys(profilePkg?.optionalDependencies || {}),
    ...Object.keys(profilePkg?.devDependencies || {}),
  ]);

  for (const depName of depNames) {
    if (depName === 'dsh-plugin-bisect') continue;
    const profileDep = path.join(profileDir, 'node_modules', depName);
    if (fs.existsSync(profileDep)) {
      candidateDirs.add(profileDep);
    } else if (dshHome) {
      const homeDep = path.join(dshHome, 'node_modules', depName);
      if (fs.existsSync(homeDep)) candidateDirs.add(homeDep);
    }
  }

  for (const dir of listPackageDirsInNodeModules(path.join(profileDir, 'node_modules'))) {
    candidateDirs.add(dir);
  }

  const bundlesDir = path.join(profileDir, 'bundles');
  if (fs.existsSync(bundlesDir)) {
    for (const entry of fs.readdirSync(bundlesDir, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        candidateDirs.add(path.join(bundlesDir, entry.name));
      }
    }
  }

  const discovered = [];
  const seenIds = new Set();

  for (const pkgDir of candidateDirs) {
    const pkgJson = readJsonFileSafe(path.join(pkgDir, 'package.json'));
    if (!pkgJson || pkgJson.name === 'dsh-plugin-bisect') continue;
    const patchField = pkgJson.dsh?.bundle?.patch;
    const patchRelList = Array.isArray(patchField)
      ? patchField
      : typeof patchField === 'string' && patchField.trim()
        ? [patchField]
        : [];
    if (patchRelList.length === 0) continue;

    const resolvedPkgRoot = path.resolve(pkgDir);
    for (const relPatch of patchRelList) {
      const fullPatchPath = path.resolve(resolvedPkgRoot, String(relPatch));
      if (!fullPatchPath.startsWith(resolvedPkgRoot + path.sep) && fullPatchPath !== resolvedPkgRoot) {
        continue;
      }
      if (!fs.existsSync(fullPatchPath)) continue;
      let patchYaml = '';
      try {
        patchYaml = fs.readFileSync(fullPatchPath, 'utf8');
      } catch {
        continue;
      }
      const parsed = parseCordisPatch(patchYaml);
      for (const entry of parsed.entries) {
        if (isSelfBisectPlugin(entry)) continue;
        if (!entry.id || seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        discovered.push({
          ...entry,
          section: 'bundle',
          source: 'bundle',
          bundlePackage: pkgJson.name || path.basename(pkgDir),
          bundlePatchPath: fullPatchPath,
          disabledLine: -1,
        });
      }
    }
  }

  return discovered;
}

const CLI_ENTRY_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'dsh-plugin-bisect.mjs',
);
const PATCH_FILENAME = 'cordis.patch.yml';
const BAK_PREFIX = `${PATCH_FILENAME}.bak-`;

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
    '-',
    String(date.getMilliseconds()).padStart(3, '0'),
  ].join('');
}

export function detectDshProfile({ dshHome, profile } = {}) {
  const envProfileDir = process.env.DSH_PROFILE_DIR ? path.resolve(process.env.DSH_PROFILE_DIR) : '';
  if (envProfileDir && fs.existsSync(envProfileDir)) {
    const parent = path.dirname(envProfileDir);
    const resolvedHome =
      dshHome ||
      (path.basename(parent) === 'profiles' ? path.dirname(parent) : path.join(os.homedir(), '.dsh'));
    const resolvedProfile = profile || path.basename(envProfileDir);
    return {
      dshHome: resolvedHome,
      profile: resolvedProfile,
      profileDir: envProfileDir,
      patchPath: path.join(envProfileDir, PATCH_FILENAME),
    };
  }

  const resolvedHome =
    dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const profilesRoot = path.join(resolvedHome, 'profiles');

  let resolvedProfile = profile || (process.env.DSH_PROFILE ? process.env.DSH_PROFILE.trim() : '');
  if (!resolvedProfile && fs.existsSync(profilesRoot)) {
    const candidates = fs
      .readdirSync(profilesRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    if (candidates.includes('web')) {
      resolvedProfile = 'web';
    } else if (candidates.includes('default')) {
      resolvedProfile = 'default';
    } else if (candidates.length > 0) {
      resolvedProfile = candidates[0];
    }
  }
  if (!resolvedProfile) {
    resolvedProfile = 'web';
  }

  const profileDir = path.join(profilesRoot, resolvedProfile);
  const patchPath = path.join(profileDir, PATCH_FILENAME);

  return {
    dshHome: resolvedHome,
    profile: resolvedProfile,
    profileDir,
    patchPath,
  };
}

export function findLatestBackup(profileDir) {
  if (!fs.existsSync(profileDir)) return null;
  const backups = fs
    .readdirSync(profileDir)
    .filter((name) => name.startsWith(BAK_PREFIX))
    .map((name) => {
      const fullPath = path.join(profileDir, name);
      const stat = fs.statSync(fullPath);
      return { name, fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return backups[0] || null;
}

export function createTimestampedBackup(patchPath) {
  if (!fs.existsSync(patchPath)) return null;
  const profileDir = path.dirname(patchPath);
  const backupPath = path.join(profileDir, `${BAK_PREFIX}${formatTimestamp()}`);
  fs.copyFileSync(patchPath, backupPath);
  return backupPath;
}

export function restoreLatestBackup(profileDir) {
  const latest = findLatestBackup(profileDir);
  if (!latest) {
    return { restored: false, reason: 'no_backup' };
  }
  const patchPath = path.join(profileDir, PATCH_FILENAME);
  fs.copyFileSync(latest.fullPath, patchPath);
  return {
    restored: true,
    backupPath: latest.fullPath,
    patchPath,
  };
}

function copyDirSyncRecursive(srcDir, destDir) {
  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  try {
    fs.mkdirSync(destDir, { recursive: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (
      ISOLATED_ROOT_SKIP.has(entry.name) ||
      entry.name.startsWith(BAK_PREFIX) ||
      entry.name.endsWith('.bak')
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        const linkTarget = fs.readlinkSync(srcPath);
        if (process.platform === 'win32') {
          let isDirLink = false;
          try {
            isDirLink = fs.statSync(srcPath).isDirectory();
          } catch {
            isDirLink = false;
          }
          fs.symlinkSync(linkTarget, destPath, isDirLink ? 'junction' : 'file');
        } else {
          fs.symlinkSync(linkTarget, destPath);
        }
      } catch {
        // Ignore broken or permission-restricted symlinks/junctions
      }
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(srcPath);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      copyDirSyncRecursive(srcPath, destPath);
    } else if (stat.isFile()) {
      try {
        fs.copyFileSync(srcPath, destPath);
      } catch {
        // Ignore locked or transient Windows files
      }
    }
  }
}

export { resolveCrashLogDirs };

export function readRecentHostCrashLog({
  dshHome,
  cmdArgs = [],
  extraDirs = [],
  errorText = '',
  sinceMs = 0,
} = {}) {
  const candidateDirs = resolveCrashLogDirs({ dshHome, cmdArgs, extraDirs });
  const matches = [];
  const seenFiles = new Set();

  const tryAddFile = (fullPath, forceCheck = false) => {
    if (!fullPath || seenFiles.has(fullPath) || !fs.existsSync(fullPath)) return;
    seenFiles.add(fullPath);
    try {
      const stat = fs.statSync(fullPath);
      if (forceCheck || stat.mtimeMs >= sinceMs - 2000) {
        matches.push({ fullPath, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // ignore unreadable file
    }
  };

  if (errorText) {
    const pathMatches =
      String(errorText).match(/(?:[A-Za-z]:\\[^\s'"<>]+|\/[^\s'"<>]+)crash-[^\s'"<>]*-host\.log/gi) || [];
    for (const explicitPath of pathMatches) {
      tryAddFile(explicitPath, true);
    }
  }

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/^crash-.*-host\.log$/i.test(name)) continue;
        tryAddFile(path.join(dir, name), false);
      }
    } catch {
      // ignore unreadable log dir
    }
  }

  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (matches.length === 0) return null;
  try {
    return {
      filePath: matches[0].fullPath,
      contents: fs.readFileSync(matches[0].fullPath, 'utf8').slice(-16384),
    };
  } catch {
    return null;
  }
}

function appendBoundedTail(current, chunkStr, maxChars = 65536) {
  const combined = current + chunkStr;
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

const ISOLATED_ROOT_SKIP = new Set([
  'profiles',
  'electron-userdata',
  'logs',
  'cache',
  'Cache',
  'GPUCache',
  'Code Cache',
  'Crashpad',
  'Cookies',
  'Local Storage',
  'Session Storage',
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile',
  '.git',
  'tmp',
  'bisect-guard.json',
  'bisect-watchdog.log',
  '.bisect-owner.json',
  // Large user-state directories are not needed to probe plugin startup.
  'attachments',
  'sessions',
  'storages',
  'workspace',
  'backup',
  'electron-appdata',
  'electron-localappdata',
  'tmp-storyboard',
  'plugin-src',
  'soul-md',
  'save-money-log',
  'token-diet',
  'budget-guard',
  'skills',
]);

const ISOLATED_ROOT_SKIP_PREFIXES = ['edge-check-profile', 'dsh-bisect-'];
const ISOLATED_ROOT_JUNCTION_DIRS = new Set([
  'node_modules',
  'bundles',
  'plugins',
  'electron',
  'dsh-runtimes',
  'tools',
  'vendor',
  'models',
]);

function shouldSkipIsolatedEntry(name) {
  return (
    ISOLATED_ROOT_SKIP.has(name) ||
    ISOLATED_ROOT_SKIP_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    name.startsWith('cordis.patch.yml.bak-') ||
    name.endsWith('.bak')
  );
}

const ISOLATED_TEMP_NAME_RE = /^dsh-bisect-[A-Za-z0-9]{6}$/;
const ISOLATED_OWNER_FILE = '.bisect-owner.json';
let ownProcessStartCache;

function getOwnProcessStart() {
  if (ownProcessStartCache === undefined) {
    ownProcessStartCache = getProcessStartTimeMs(process.pid, { platform: process.platform });
  }
  return ownProcessStartCache;
}

function writeIsolatedOwnerLock(dir) {
  try {
    fs.writeFileSync(
      path.join(dir, ISOLATED_OWNER_FILE),
      JSON.stringify({
        pid: process.pid,
        startedAt: Number.isFinite(getOwnProcessStart()) ? getOwnProcessStart() : null,
        createdAt: Date.now(),
      }),
      'utf8',
    );
  } catch {
    // best effort; cleanup stays conservative without a readable lock
  }
}

function isIsolatedOwnerActive(dir) {
  let lock = null;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(dir, ISOLATED_OWNER_FILE), 'utf8'));
  } catch {
    return false;
  }
  const pid = Number(lock?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;
  const startedAt = Number(lock?.startedAt);
  if (!Number.isFinite(startedAt)) return true;
  const actual = getProcessStartTimeMs(pid, { platform: process.platform });
  if (!Number.isFinite(actual)) return true;
  return Math.abs(actual - startedAt) <= 3000;
}

function isSafeIsolatedTempRoot(dir) {
  try {
    const resolved = path.resolve(dir);
    const tmpRoot = path.resolve(os.tmpdir());
    return path.dirname(resolved) === tmpRoot && ISOLATED_TEMP_NAME_RE.test(path.basename(resolved));
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function withRemoveRetry(fn, maxAttempts = 10, delayMs = 80) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      const code = error?.code;
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code) || attempt >= maxAttempts - 1) {
        throw error;
      }
      sleepSync(delayMs);
    }
  }
}

function removeIsolatedLinkNoFollow(linkPath) {
  try {
    fs.unlinkSync(linkPath);
    return;
  } catch (error) {
    if (!['EPERM', 'EISDIR', 'ENOTDIR', 'EACCES'].includes(error?.code)) throw error;
  }
  fs.rmdirSync(linkPath);
}

function removeIsolatedTreeNoFollow(target) {
  withRemoveRetry(() => {
    let stat = null;
    try {
      stat = fs.lstatSync(target);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      removeIsolatedLinkNoFollow(target);
      return;
    }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(target)) {
        removeIsolatedTreeNoFollow(path.join(target, name));
      }
      fs.rmdirSync(target);
      return;
    }
    fs.unlinkSync(target);
  });
}

function cleanupIsolatedDshHome(tempHome) {
  try {
    if (!isSafeIsolatedTempRoot(tempHome)) {
      throw new Error(`refusing to clean path outside the isolated temp root: ${tempHome}`);
    }
    let rootStat = null;
    try {
      rootStat = fs.lstatSync(tempHome);
    } catch (error) {
      if (error?.code === 'ENOENT') return true;
      throw error;
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error(`refusing to clean non-directory or link: ${tempHome}`);
    }
    removeIsolatedTreeNoFollow(tempHome);
    return true;
  } catch (error) {
    try {
      process.stderr.write(`[dsh-plugin-bisect] failed to remove temporary probe home ${tempHome}: ${error?.message || error}\n`);
    } catch {
      // ignore logging failures
    }
    return false;
  }
}

const ACTIVE_ISOLATED_HOMES = new Set();
let exitCleanupHooked = false;

function trackIsolatedHome(tempHome) {
  ACTIVE_ISOLATED_HOMES.add(tempHome);
  if (!exitCleanupHooked) {
    exitCleanupHooked = true;
    process.once('exit', () => {
      for (const dir of ACTIVE_ISOLATED_HOMES) cleanupIsolatedDshHome(dir);
    });
  }
}

function cleanupStaleIsolatedHomes(maxAgeMs = 2 * 60 * 60 * 1000) {
  const tmpRoot = os.tmpdir();
  let entries = [];
  try {
    entries = fs.readdirSync(tmpRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const entry of entries) {
    if (!entry.isDirectory() || !ISOLATED_TEMP_NAME_RE.test(entry.name)) continue;
    const dir = path.join(tmpRoot, entry.name);
    if (ACTIVE_ISOLATED_HOMES.has(dir)) continue;
    try {
      if (fs.statSync(dir).mtimeMs > cutoff) continue;
    } catch {
      continue;
    }
    if (isIsolatedOwnerActive(dir)) continue;
    cleanupIsolatedDshHome(dir);
  }
}

export function createIsolatedDshHome({ sourceDshHome, profile, yaml }) {
  cleanupStaleIsolatedHomes();
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-'));
  trackIsolatedHome(tempHome);
  writeIsolatedOwnerLock(tempHome);
  const targetProfileDir = path.join(tempHome, 'profiles', profile);
  try {
  fs.mkdirSync(targetProfileDir, { recursive: true });

  // Share safe root-level DSH entries (e.g. bundles, plugins, shared configs) without touching the real home
  if (sourceDshHome && fs.existsSync(sourceDshHome)) {
    try {
      for (const entry of fs.readdirSync(sourceDshHome, { withFileTypes: true })) {
        if (shouldSkipIsolatedEntry(entry.name)) {
          continue;
        }
        const srcPath = path.join(sourceDshHome, entry.name);
        const destPath = path.join(tempHome, entry.name);
        let stat;
        try {
          stat = fs.statSync(srcPath);
        } catch {
          // Skip broken symlinks or unreadable entries safely
          continue;
        }
        if (stat.isDirectory()) {
          if (ISOLATED_ROOT_JUNCTION_DIRS.has(entry.name)) {
            try {
              fs.symlinkSync(
                srcPath,
                destPath,
                process.platform === 'win32' ? 'junction' : 'dir',
              );
              continue;
            } catch {
              // Fall back to copy if symlink/junction is disallowed
            }
          }
          try {
            copyDirSyncRecursive(srcPath, destPath);
          } catch {
            // ignore unreadable optional root folder
          }
        } else if (stat.isFile()) {
          try {
            fs.copyFileSync(srcPath, destPath);
          } catch {
            // ignore unreadable optional root file
          }
        }
      }
    } catch {
      // ignore if root home cannot be enumerated
    }
  }

  const sourceProfileDir = path.join(sourceDshHome, 'profiles', profile);
  if (fs.existsSync(sourceProfileDir)) {
    let profileEntries = [];
    try {
      profileEntries = fs.readdirSync(sourceProfileDir, { withFileTypes: true });
    } catch {
      profileEntries = [];
    }
    for (const entry of profileEntries) {
      if (entry.name === PATCH_FILENAME || shouldSkipIsolatedEntry(entry.name)) {
        continue;
      }
      const srcPath = path.join(sourceProfileDir, entry.name);
      const destPath = path.join(targetProfileDir, entry.name);
      let stat;
      try {
        stat = fs.statSync(srcPath);
      } catch {
        // Skip broken symlinks/junctions or unreadable entries safely
        continue;
      }
      if (stat.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'bundles' || entry.name === 'plugins') {
          try {
            fs.symlinkSync(
              srcPath,
              destPath,
              process.platform === 'win32' ? 'junction' : 'dir',
            );
            continue;
          } catch {
            // Fall back to copy if symlink/junction is disallowed
          }
        }
        try {
          copyDirSyncRecursive(srcPath, destPath);
        } catch {
          // ignore locked/unreadable profile subdirectory
        }
      } else if (stat.isFile()) {
        try {
          fs.copyFileSync(srcPath, destPath);
        } catch {
          // ignore locked/unreadable profile file (e.g. Windows EBUSY)
        }
      }
    }
  }

  fs.writeFileSync(path.join(targetProfileDir, PATCH_FILENAME), yaml, 'utf8');
  } catch (error) {
    ACTIVE_ISOLATED_HOMES.delete(tempHome);
    cleanupIsolatedDshHome(tempHome);
    throw error;
  }
  return {
    tempHome,
    cleanup() {
      ACTIVE_ISOLATED_HOMES.delete(tempHome);
      return cleanupIsolatedDshHome(tempHome);
    },
  };
}

function writeTextFileAtomic(filePath, content) {
  parseCordisPatch(content);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx');
    fs.writeFileSync(fd, content, 'utf8');
    try { fs.fsyncSync(fd); } catch {}
    fs.closeSync(fd);
    fd = null;
    const delays = [10, 25, 50, 100, 150, 200, 250];
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        break;
      } catch (err) {
        if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(err?.code) || attempt >= delays.length) {
          throw err;
        }
        const waitMs = delays[attempt];
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs); } catch {}
      }
    }
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function executeProcess(
  command,
  args,
  { env, shell = false, capture = false, tee = false } = {},
) {
  return new Promise((resolve) => {
    const inv = normalizeSpawnInvocation(command, args, { shell });
    const stdio = capture
      ? [tee ? 'inherit' : 'ignore', 'pipe', 'pipe']
      : 'inherit';
    const child = spawn(inv.command, inv.args, {
      env: { ...process.env, ...env },
      shell: inv.shell,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      stdio,
    });

    let stdout = '';
    let stderr = '';
    if (capture) {
      child.stdout?.on('data', (chunk) => {
        const text = chunk.toString();
        stdout = appendBoundedTail(stdout, text);
        if (tee) process.stdout.write(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        const text = chunk.toString();
        stderr = appendBoundedTail(stderr, text);
        if (tee) process.stderr.write(chunk);
      });
    }

    child.on('error', (error) => {
      resolve({
        code: 1,
        signal: null,
        stdout,
        stderr: stderr ? `${stderr}\n${error.message}` : error.message,
      });
    });

    child.on('close', (code, signal) => {
      resolve({ code: code ?? 1, signal: signal ?? null, stdout, stderr });
    });
  });
}

function buildProbeRunner({
  cmdArgs,
  checkCmd,
  sourceDshHome,
  profile,
  timeoutMs = 15000,
  healthUrl = '',
}) {
  return async ({ yaml }) => {
    const isolated = createIsolatedDshHome({ sourceDshHome, profile, yaml });
    try {
      const probeStartedAt = Date.now();
      const isolatedElectronUserData = path.join(isolated.tempHome, 'electron-userdata');
      const env = {
        DSH_HOME: isolated.tempHome,
        DSH_ELECTRON_USERDATA: isolatedElectronUserData,
        DSH_BISECT_PROBE: '1',
        ELECTRON_NO_ATTACH_CONSOLE: '1',
      };
      const crashLogDirs = resolveCrashLogDirs({
        dshHome: isolated.tempHome,
        cmdArgs,
      });
      const initialCrashMtimes = snapshotHostCrashLogs(crashLogDirs);
      const result = checkCmd
        ? await runAutoProbeProcess({
            command: checkCmd,
            args: [],
            env,
            shell: true,
            timeoutMs,
            healthUrl,
            crashLogDirs,
            sinceMs: probeStartedAt,
            initialCrashMtimes,
          })
        : await runAutoProbeProcess({
            command: cmdArgs[0],
            args: cmdArgs.slice(1),
            env,
            shell: false,
            timeoutMs,
            healthUrl,
            crashLogDirs,
            sinceMs: probeStartedAt,
            initialCrashMtimes,
          });
      const displayCmd = checkCmd || (Array.isArray(cmdArgs) ? cmdArgs.join(' ') : '');
      const rawOutput = [result.stderr, result.stdout, result.output].filter(Boolean).join('\n').trim();
      return {
        ok: result.ok,
        code: result.code,
        reasons: result.reasons,
        summary: result.summary,
        output: rawOutput ? rawOutput.slice(-1200) : '',
        command: displayCmd,
      };
    } finally {
      isolated.cleanup();
    }
  };
}

/**
 * Runs binary-search isolation without touching the real profile YAML.
 * Calls `runner({ yaml, disabledIds, enabledIds, stepNumber })` which must
 * return `{ ok: boolean, output?: string }`.
 */
export async function runAutoBisect({
  yaml,
  runner,
  errorLog = '',
  bundlePlugins = [],
  maxCulprits = 8,
  onStep,
  onProgress,
}) {
  const preflight = runPreflight(yaml, errorLog, { extraPlugins: bundlePlugins });
  const mergedEntries = mergeProfilePlugins(preflight.parsed.entries, bundlePlugins);
  const active = mergedEntries.filter((p) => !p.disabled && !isSelfBisectPlugin(p));
  const testable = active.filter((p) => !p.protected);
  const testableById = new Map(testable.map((p) => [p.id, p]));

  const emitStep = (stepInfo) => {
    if (onStep) onStep(stepInfo);
  };

  const stepRunner = async (params = {}) => {
    const stepNumber = Number.isFinite(Number(params.stepNumber)) ? Number(params.stepNumber) : 1;
    const explicitMax = Number.isFinite(Number(params.maxSteps)) ? Number(params.maxSteps) : 0;
    const fallbackMax = typeof maxStepsFor === 'function' ? maxStepsFor(active.length) : stepNumber;
    if (onProgress) {
      onProgress({
        running: true,
        stepNumber,
        maxSteps: Math.max(stepNumber, explicitMax || fallbackMax),
        enabledCount: Array.isArray(params.enabledIds) ? params.enabledIds.length : 0,
        disabledCount: Array.isArray(params.disabledIds) ? params.disabledIds.length : 0,
      });
    }
    return runner(params);
  };

  const makeFoundResult = (culpritEntries, history) => {
    const uniqueEntries = [];
    const seen = new Set();
    for (const entry of culpritEntries) {
      if (entry && !seen.has(entry.id)) {
        seen.add(entry.id);
        uniqueEntries.push(entry);
      }
    }
    const culpritIds = uniqueEntries.map((e) => e.id);
    const patchedYaml = setDisabledPluginsInYaml(yaml, culpritIds);
    return {
      outcome: 'found',
      culprit: uniqueEntries[0] || null,
      culprits: uniqueEntries,
      culpritIds,
      patchedYaml,
      totalPlugins: active.length,
      preservedCount: Math.max(0, active.length - culpritIds.length),
      history,
      diff: summarizePatchDiff(yaml, patchedYaml),
      preflight,
    };
  };

  const pruneRedundant = async (confirmedIds, history) => {
    if (confirmedIds.length <= 1) return confirmedIds;
    let kept = [...confirmedIds];
    for (const candidateId of [...confirmedIds]) {
      const trial = kept.filter((id) => id !== candidateId);
      const trialYaml = setDisabledPluginsInYaml(yaml, trial);
      const trialStep = history.length + 1;
      const trialProbe = await stepRunner({
        yaml: trialYaml,
        disabledIds: trial,
        enabledIds: active.filter((p) => !trial.includes(p.id)).map((p) => p.id),
        stepNumber: trialStep,
        pruneCheck: true,
      });
      emitStep({
        stepNumber: trialStep,
        maxSteps: Math.max(trialStep, typeof maxStepsFor === 'function' ? maxStepsFor(active.length) : trialStep),
        enabledCount: Math.max(0, active.length - trial.length),
        disabledCount: trial.length,
        ok: trialProbe.ok,
        reasons: trialProbe.reasons || [],
        summary: trialProbe.summary || '',
        pruneCheck: true,
      });
      history.push({
        step: history.length + 1,
        verdict: trialProbe.ok ? 'prune_drop' : 'prune_keep',
        testedEnabledIds: active.filter((p) => !trial.includes(p.id)).map((p) => p.id),
        testedDisabledIds: trial,
        remainingCount: kept.length,
      });
      if (trialProbe.ok) {
        kept = trial;
      }
    }
    return kept;
  };

  const formatProbeDiagnostics = (probe) => {
    if (!probe) return '';
    const lines = [];
    if (probe.command) lines.push(`cmd: ${probe.command}`);
    if (probe.code !== undefined && probe.code !== null) lines.push(`exit_code: ${probe.code}`);
    if (probe.summary) {
      lines.push(`summary: ${probe.summary}`);
    } else if (Array.isArray(probe.reasons) && probe.reasons.length > 0) {
      const reasonText = probe.reasons
        .map((r) => (typeof r === 'string' ? r : `${r.kind}${r.detail ? `: ${r.detail}` : ''}`))
        .join(' | ');
      if (reasonText) lines.push(`summary: ${reasonText}`);
    }
    const outTail = String(probe.output || '').trim().slice(-900);
    if (outTail) lines.push(`output:\n${outTail}`);
    return redactReportText(lines.join('\n'));
  };

  const makePartialResult = (partialEntries, history, lastProbe) => {
    const uniqueEntries = [];
    const seen = new Set();
    for (const entry of partialEntries) {
      if (entry && !seen.has(entry.id)) {
        seen.add(entry.id);
        uniqueEntries.push(entry);
      }
    }
    const partialCulpritIds = uniqueEntries.map((e) => e.id);
    return {
      outcome: 'partial',
      culprit: null,
      culprits: [],
      culpritIds: [],
      partialCulprits: uniqueEntries,
      partialCulpritIds,
      patchedYaml: yaml,
      totalPlugins: active.length,
      preservedCount: active.length,
      history,
      diff: [],
      probeDiagnostics: formatProbeDiagnostics(lastProbe),
      preflight,
    };
  };

  // Strict final verification gate: NEVER return outcome 'found' unless disabling
  // the exact final minimalIds set actually passed a full startup verification.
  const sameIdSet = (a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    const setB = new Set(b);
    return a.every((id) => setB.has(id));
  };

  const finalizeFoundResult = async (
    candidateIds,
    history,
    { alreadyVerifiedIds = null, knownPassing = true } = {},
  ) => {
    const dedupedIds = Array.from(new Set(candidateIds.filter((id) => testableById.has(id))));

    // When exiting multi-culprit search without a passing retest (e.g. hit maxCulprits or
    // exhausted candidates), check the full deduped set FIRST before pruning so we never
    // waste probes or drop real suspects from partialCulpritIds.
    if (!knownPassing) {
      const preVerifyStep = history.length + 1;
      const preProbe = await stepRunner({
        yaml: setDisabledPluginsInYaml(yaml, dedupedIds),
        disabledIds: dedupedIds,
        enabledIds: active.filter((p) => !dedupedIds.includes(p.id)).map((p) => p.id),
        stepNumber: preVerifyStep,
        finalVerify: true,
      });
      emitStep({
        stepNumber: preVerifyStep,
        maxSteps: preVerifyStep,
        enabledCount: Math.max(0, active.length - dedupedIds.length),
        disabledCount: dedupedIds.length,
        ok: preProbe.ok,
        reasons: preProbe.reasons || [],
        summary: preProbe.summary || '',
        finalVerify: true,
      });
      history.push({
        step: preVerifyStep,
        verdict: preProbe.ok ? 'final_verify_ok' : 'final_verify_failed',
        testedEnabledIds: active.filter((p) => !dedupedIds.includes(p.id)).map((p) => p.id),
        testedDisabledIds: dedupedIds,
        remainingCount: 0,
      });
      if (!preProbe.ok) {
        return makePartialResult(
          dedupedIds.map((id) => testableById.get(id)).filter(Boolean),
          history,
          preProbe,
        );
      }
      alreadyVerifiedIds = dedupedIds;
    }

    const minimalIds = await pruneRedundant(dedupedIds, history);
    if (alreadyVerifiedIds && sameIdSet(minimalIds, alreadyVerifiedIds)) {
      return makeFoundResult(
        minimalIds.map((id) => testableById.get(id)).filter(Boolean),
        history,
      );
    }
    const verifyStep = history.length + 1;
    const finalProbe = await stepRunner({
      yaml: setDisabledPluginsInYaml(yaml, minimalIds),
      disabledIds: minimalIds,
      enabledIds: active.filter((p) => !minimalIds.includes(p.id)).map((p) => p.id),
      stepNumber: verifyStep,
      finalVerify: true,
    });
    emitStep({
      stepNumber: verifyStep,
      maxSteps: verifyStep,
      enabledCount: Math.max(0, active.length - minimalIds.length),
      disabledCount: minimalIds.length,
      ok: finalProbe.ok,
      reasons: finalProbe.reasons || [],
      summary: finalProbe.summary || '',
      finalVerify: true,
    });
    history.push({
      step: verifyStep,
      verdict: finalProbe.ok ? 'final_verify_ok' : 'final_verify_failed',
      testedEnabledIds: active.filter((p) => !minimalIds.includes(p.id)).map((p) => p.id),
      testedDisabledIds: minimalIds,
      remainingCount: 0,
    });
    if (!finalProbe.ok) {
      return makePartialResult(
        minimalIds.map((id) => testableById.get(id)).filter(Boolean),
        history,
        finalProbe,
      );
    }
    return makeFoundResult(
      minimalIds.map((id) => testableById.get(id)).filter(Boolean),
      history,
    );
  };

  // Layer 1: Fast path for single OR multiple direct suspects named in crash logs
  const directSuspects = preflight.directSuspectIds
    .filter((id) => testableById.has(id));
  if (directSuspects.length >= 1) {
    const candidateYaml = setDisabledPluginsInYaml(yaml, directSuspects);
    const probe = await stepRunner({
      yaml: candidateYaml,
      disabledIds: directSuspects,
      enabledIds: active.filter((p) => !directSuspects.includes(p.id)).map((p) => p.id),
      stepNumber: 1,
      fastPath: true,
    });
    emitStep({
      stepNumber: 1,
      maxSteps: probe.ok ? 1 : maxStepsFor(active.length),
      enabledCount: Math.max(0, active.length - directSuspects.length),
      disabledCount: directSuspects.length,
      ok: probe.ok,
      reasons: probe.reasons || [],
      summary: probe.summary || '',
      fastPath: true,
    });
    if (probe.ok) {
      const history = [
        {
          step: 1,
          verdict: 'fast_path',
          testedEnabledIds: active.filter((p) => !directSuspects.includes(p.id)).map((p) => p.id),
          testedDisabledIds: directSuspects,
          remainingCount: directSuspects.length,
        },
      ];
      return finalizeFoundResult(directSuspects, history, { alreadyVerifiedIds: directSuspects });
    }
  }

  // Standard single-pass binary search (logarithmic fast path for 1 broken plugin)
  let session = createBisectSession(active);
  let verifyFirstCulpritFailed = false;
  let initialConfirmed = [];
  let combinedHistory = [];

  if (session.status === 'done' && session.outcome === 'found' && session.culprit) {
    const candidateIds = [session.culprit.id];
    const checkProbe = await stepRunner({
      yaml: setDisabledPluginsInYaml(yaml, candidateIds),
      disabledIds: candidateIds,
      enabledIds: active.filter((p) => !candidateIds.includes(p.id)).map((p) => p.id),
      stepNumber: 1,
      verify: true,
    });
    emitStep({
      stepNumber: 1,
      maxSteps: 1,
      enabledCount: Math.max(0, active.length - candidateIds.length),
      disabledCount: candidateIds.length,
      ok: checkProbe.ok,
      reasons: checkProbe.reasons || [],
      summary: checkProbe.summary || '',
      verify: true,
    });
    if (checkProbe.ok) {
      return makeFoundResult([session.culprit], session.history);
    }
    verifyFirstCulpritFailed = true;
    initialConfirmed = [session.culprit.id];
  } else {
    while (session.status === 'running') {
      const testYaml = setDisabledPluginsInYaml(yaml, session.disabledIds);
      const probe = await stepRunner({
        yaml: testYaml,
        disabledIds: session.disabledIds,
        enabledIds: session.enabledIds,
        stepNumber: session.stepNumber,
        maxSteps: session.maxSteps,
      });

      emitStep({
        stepNumber: session.stepNumber,
        maxSteps: session.maxSteps,
        enabledCount: session.enabledIds.length,
        disabledCount: session.disabledIds.length,
        ok: probe.ok,
        reasons: probe.reasons || [],
        summary: probe.summary || '',
      });

      session = probe.ok ? answerGood(session) : answerBad(session);
    }

    combinedHistory = [...session.history];
    if (session.outcome === 'found' && session.culprit) {
      // Verify disabling this single culprit actually fixes startup (catches 2+ broken plugins)
      const singleId = [session.culprit.id];
      const verifyStep = combinedHistory.length + 1;
      const verifyProbe = await stepRunner({
        yaml: setDisabledPluginsInYaml(yaml, singleId),
        disabledIds: singleId,
        enabledIds: active.filter((p) => p.id !== session.culprit.id).map((p) => p.id),
        stepNumber: verifyStep,
        verify: true,
      });
      emitStep({
        stepNumber: verifyStep,
        maxSteps: verifyStep,
        enabledCount: Math.max(0, active.length - singleId.length),
        disabledCount: singleId.length,
        ok: verifyProbe.ok,
        reasons: verifyProbe.reasons || [],
        summary: verifyProbe.summary || '',
        verify: true,
      });
      if (verifyProbe.ok) {
        return makeFoundResult([session.culprit], combinedHistory);
      }
      verifyFirstCulpritFailed = true;
      initialConfirmed = [session.culprit.id];
    }
  }

  // Layer 3 check: test clean baseline with ALL testable third-party plugins disabled
  const allTestableIds = testable.map((p) => p.id);
  if (allTestableIds.length > 0) {
    const baselineProbe = await stepRunner({
      yaml: setDisabledPluginsInYaml(yaml, allTestableIds),
      disabledIds: allTestableIds,
      enabledIds: active.filter((p) => p.protected).map((p) => p.id),
      stepNumber: combinedHistory.length + 1,
      baselineCheck: true,
    });
    emitStep({
      stepNumber: combinedHistory.length + 1,
      maxSteps: combinedHistory.length + 1,
      enabledCount: active.filter((p) => p.protected).length,
      disabledCount: allTestableIds.length,
      ok: baselineProbe.ok,
      reasons: baselineProbe.reasons || [],
      summary: baselineProbe.summary || '',
      baselineCheck: true,
    });
    combinedHistory.push({
      step: combinedHistory.length + 1,
      verdict: baselineProbe.ok ? 'baseline_ok' : 'baseline_failed',
      testedEnabledIds: active.filter((p) => p.protected).map((p) => p.id),
      testedDisabledIds: allTestableIds,
      remainingCount: 0,
    });
    if (!baselineProbe.ok) {
      return {
        outcome: 'baseline_failed',
        culprit: null,
        culprits: [],
        culpritIds: [],
        patchedYaml: yaml,
        totalPlugins: active.length,
        preservedCount: active.length,
        history: combinedHistory,
        diff: [],
        probeDiagnostics: formatProbeDiagnostics(baselineProbe),
        preflight,
      };
    }

    // Layer 2: Multi-culprit iterative monotone prefix search
    // Finds every independently broken plugin (2, 3, ... up to maxCulprits)
    const confirmedIds = verifyFirstCulpritFailed ? [...initialConfirmed] : [];
    let remainingIds = allTestableIds.filter((id) => !confirmedIds.includes(id));

    while (remainingIds.length > 0 && confirmedIds.length < maxCulprits) {
      // Binary search for the smallest prefix of remainingIds that fails
      let lo = 0;
      let hi = remainingIds.length - 1;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const keepPrefix = remainingIds.slice(0, mid + 1);
        const disableList = [...confirmedIds, ...remainingIds.slice(mid + 1)];
        const stepNum = combinedHistory.length + 1;
        const probe = await stepRunner({
          yaml: setDisabledPluginsInYaml(yaml, disableList),
          disabledIds: disableList,
          enabledIds: [...active.filter((p) => p.protected).map((p) => p.id), ...keepPrefix],
          stepNumber: stepNum,
          multiPass: true,
        });
        emitStep({
          stepNumber: stepNum,
          maxSteps: stepNum + Math.ceil(Math.log2(Math.max(2, hi - lo + 1))),
          enabledCount: active.filter((p) => p.protected).length + keepPrefix.length,
          disabledCount: disableList.length,
          ok: probe.ok,
          reasons: probe.reasons || [],
          summary: probe.summary || '',
          multiPass: true,
        });
        combinedHistory.push({
          step: stepNum,
          verdict: probe.ok ? 'good' : 'bad',
          testedEnabledIds: keepPrefix,
          testedDisabledIds: disableList,
          remainingCount: hi - lo + 1,
        });
        if (probe.ok) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }

      const foundId = remainingIds[lo];
      if (!foundId) break;
      confirmedIds.push(foundId);
      remainingIds = remainingIds.filter((id) => id !== foundId);

      // Re-test with all confirmed culprits disabled; stop once startup passes
      const verifyStep = combinedHistory.length + 1;
      const retest = await stepRunner({
        yaml: setDisabledPluginsInYaml(yaml, confirmedIds),
        disabledIds: confirmedIds,
        enabledIds: active.filter((p) => !confirmedIds.includes(p.id)).map((p) => p.id),
        stepNumber: verifyStep,
        multiVerify: true,
      });
      emitStep({
        stepNumber: verifyStep,
        maxSteps: verifyStep,
        enabledCount: Math.max(0, active.length - confirmedIds.length),
        disabledCount: confirmedIds.length,
        ok: retest.ok,
        reasons: retest.reasons || [],
        summary: retest.summary || '',
        multiVerify: true,
      });
      combinedHistory.push({
        step: verifyStep,
        verdict: retest.ok ? 'multi_resolved' : 'multi_continue',
        testedEnabledIds: remainingIds,
        testedDisabledIds: [...confirmedIds],
        remainingCount: remainingIds.length,
      });
      if (retest.ok) {
        return finalizeFoundResult(confirmedIds, combinedHistory, { knownPassing: true });
      }
    }

    if (confirmedIds.length > 0) {
      return finalizeFoundResult(confirmedIds, combinedHistory, { knownPassing: false });
    }
  }

  return {
    outcome: session.outcome || 'no_culprit',
    culprit: null,
    culprits: [],
    culpritIds: [],
    patchedYaml: yaml,
    totalPlugins: active.length,
    preservedCount: active.length,
    history: combinedHistory,
    diff: [],
    preflight,
  };
}

function loadSourcePatch({ profileDir, patchPath, fromBak = false }) {
  const exists = fs.existsSync(patchPath);
  const currentYaml = exists ? fs.readFileSync(patchPath, 'utf8') : '';
  const parsedCurrent = exists ? parseCordisPatch(currentYaml) : null;

  if (fromBak || !exists || parsedCurrent?.isSanitizedEmpty) {
    const latestBackup = findLatestBackup(profileDir);
    if (latestBackup) {
      return {
        sourcePath: latestBackup.fullPath,
        sourceLabel: path.basename(latestBackup.fullPath),
        yaml: fs.readFileSync(latestBackup.fullPath, 'utf8'),
        usedBackup: true,
      };
    }
  }

  return {
    sourcePath: patchPath,
    sourceLabel: path.basename(patchPath),
    yaml: currentYaml,
    usedBackup: false,
  };
}

function getCopy(lang) {
  if (lang === 'en') {
    return {
      crashHeader: (code) => `\n[dsh-plugin-bisect] DSH exited with code ${code}.`,
      bakDetected: (name) =>
        `Detected sanitized profile. Rescue source found: ${name}`,
      menu: [
        '  [1] Self-check & disable only the faulty plugin (keeps healthy plugins & settings)',
        '  [2] Restore previous backup',
        '  [3] Exit without changes',
      ].join('\n'),
      promptChoice: 'Choose [1/2/3] (default 1): ',
      checking: 'Running isolated binary-search check in temp directory...',
      stepLine: (s, m, en, dis, ok) =>
        `  Step ${s}/${m}: ${en} enabled / ${dis} disabled -> ${ok ? 'boot OK' : 'still failing'}`,
      found: (id, preserved, total) =>
        `\nIsolated culprit: ${id}\nPreserved ${preserved}/${total} plugins and all profile settings.`,
      backupSaved: (p) => `Backup saved to: ${p}`,
      dryRunNote: '(dry-run) No profile files were modified.',
      noCulprit:
        '\nCould not isolate a single faulty plugin. Original profile was left untouched.',
      restored: (p) => `Restored profile from: ${p}`,
      noBackup: 'No cordis.patch.yml.bak-* backup found in profile directory.',
      noPatch: (p) => `Patch file not found: ${p}`,
      relaunchPrompt: 'Relaunch DSH now? [Y/n]: ',
      exitedClean: 'No changes made.',
      reportHint: '\n--- Redacted Issue Report ---',
    };
  }
  return {
    crashHeader: (code) => `\n[dsh-plugin-bisect] 检测到 DSH 启动异常退出（退出码 ${code}）。`,
    bakDetected: (name) => `检测到当前配置已被重置，发现可救回的备份：${name}`,
    menu: [
      '  [1] 自检并仅禁用问题插件（保留其余插件和个人配置）',
      '  [2] 从最近备份恢复',
      '  [3] 暂不处理并退出',
    ].join('\n'),
    promptChoice: '请选择 [1/2/3]（默认 1）：',
    checking: '正在隔离临时目录中执行二分自检（不会直接修改你的真实配置）...',
    stepLine: (s, m, en, dis, ok) =>
      `  第 ${s}/${m} 步：启用 ${en} 个 / 禁用 ${dis} 个 -> ${ok ? '启动正常' : '仍然报错'}`,
    found: (id, preserved, total) =>
      `\n已定位问题插件：${id}\n已保留其余 ${preserved}/${total} 个插件及全部个人配置。`,
    backupSaved: (p) => `已自动备份原配置至：${p}`,
    dryRunNote: '（演练模式）未写入任何真实配置文件。',
    noCulprit: '\n未能定位到单一故障插件，你的原配置未被修改。',
    restored: (p) => `已从备份恢复配置：${p}`,
    noBackup: '未在配置目录找到 cordis.patch.yml.bak-* 备份文件。',
    noPatch: (p) => `未找到配置文件：${p}`,
    relaunchPrompt: '是否现在重新启动 DSH？[Y/n]：',
    exitedClean: '未做任何修改。',
    reportHint: '\n--- 可直接提交 Issue 的脱敏报告 ---',
    fallbackHint: '（自动检测未能复现或隔离单一插件，仅在这种兜底情况下再改用人工查验模式。）',
  };
}

function createDefaultIO() {
  let rl = null;
  return {
    write(line) {
      process.stdout.write(`${line}\n`);
    },
    async prompt(question) {
      if (!process.stdin.isTTY) return '1';
      if (!rl) {
        rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout,
        });
      }
      const answer = await rl.question(question);
      return answer.trim();
    },
    close() {
      rl?.close();
      rl = null;
    },
  };
}

export function buildUiPluginList(
  yamlText,
  bundlePlugins = [],
  disableSet = new Set(),
  { preserveExistingDisabled = true, origDisabledIds = null } = {},
) {
  const parsed = parseCordisPatch(yamlText || '');
  const merged = mergeProfilePlugins(parsed.entries, bundlePlugins);
  const byId = new Map();
  for (const p of merged) {
    if (isSelfBisectPlugin(p)) continue;
    const prev = byId.get(p.id);
    const mergedEntry = {
      ...prev,
      ...p,
      id: p.id,
      name: p.name || prev?.name || p.id,
      protected: Boolean(p.protected || prev?.protected),
      disabled: Boolean(p.disabled),
    };
    mergedEntry.pluginRole = mergedEntry.pluginRole || getPluginRole(mergedEntry);
    byId.set(p.id, mergedEntry);
  }
  return [...byId.values()].map((p) => {
    const pluginRole = p.pluginRole || getPluginRole(p);
    return {
      id: p.id,
      name: p.name,
      protected: p.protected,
      pluginRole,
      isBuiltin: pluginRole === 'builtin',
      originallyDisabled: origDisabledIds ? origDisabledIds.has(p.id) : Boolean(p.disabled),
      disabled: p.protected
        ? false
        : Boolean((preserveExistingDisabled && p.disabled) || disableSet.has(p.id)),
    };
  });
}

export async function runGuardMode({
  cmdArgs,
  dshHome,
  profile,
  checkCmd,
  timeoutMs = 15000,
  healthUrl = '',
  fromBak = false,
  dryRun = false,
  json = false,
  useUi = false,
  openBrowser = true,
  lang = 'zh',
  io = createDefaultIO(),
  probeRunner,
  launchRunner,
  nonInteractiveChoice,
  autoRelaunch,
}) {
  const copy = getCopy(lang);
  const target = detectDshProfile({ dshHome, profile });

  try {
    const runLaunch =
      launchRunner ||
      (() =>
        executeProcess(cmdArgs[0], cmdArgs.slice(1), {
          env: { DSH_HOME: target.dshHome },
          shell: false,
          capture: true,
          tee: !json,
        }));

    // 1. Launch DSH normally with live tee capture. Check exit code, logs, and recent host crash file.
    const launchStartedAt = Date.now();
    const initial = await runLaunch();
    const initialRawText = [initial.stderr, initial.stdout].filter(Boolean).join('\n');
    const crashFile = readRecentHostCrashLog({
      dshHome: target.dshHome,
      cmdArgs,
      errorText: initialRawText,
      sinceMs: launchStartedAt,
    });
    const combinedInitialStderr = [initial.stderr, crashFile?.contents].filter(Boolean).join('\n');
    const initialVerdict = inspectProbeResult({
      code: initial.code,
      signal: initial.signal,
      timedOut: initial.timedOut,
      stdout: initial.stdout || '',
      stderr: combinedInitialStderr,
      healthChecked: initial.healthChecked,
      healthOk: initial.healthOk,
      healthStatus: initial.healthStatus,
      healthError: initial.healthError,
    });
    if (initialVerdict.ok) {
      if (json) {
        io.write(JSON.stringify({ status: 'ok', exitCode: 0, action: 'none' }));
      }
      return { exitCode: 0, action: 'none' };
    }

    const initialErrorLog = [combinedInitialStderr, initial.stdout].filter(Boolean).join('\n');

    // 2. Crash intercepted externally before/outside DSH boot!
    const source = loadSourcePatch({
      profileDir: target.profileDir,
      patchPath: target.patchPath,
      fromBak,
    });

    const runner =
      probeRunner ||
      buildProbeRunner({
        cmdArgs,
        checkCmd,
        sourceDshHome: target.dshHome,
        profile: target.profile,
        timeoutMs,
        healthUrl,
      });

    const bundlePlugins = discoverBundlePlugins({
      dshHome: target.dshHome,
      profileDir: target.profileDir,
    });

    const buildUiPlugins = (
      yamlText,
      disableSet,
      { preserveExistingDisabled = true, origDisabledIds = null } = {},
    ) =>
      buildUiPluginList(yamlText, bundlePlugins, disableSet, {
        preserveExistingDisabled,
        origDisabledIds,
      });

    if (!json && useUi) {
      const errorLog = initialErrorLog;
      let savedBackupPath = '';
      const ui = await startRecoveryUiServer({
        lang,
        dshHome: target.dshHome,
        profile: target.profile,
        sourceLabel: source.sourceLabel,
        usedBackup: source.usedBackup,
        errorExcerpt: errorLog || initialVerdict.summary || `Exit code ${initial.code}`,
        openBrowser,
        onAutoBisect: async ({ onStep, onProgress }) => {
          if (!source.yaml && bundlePlugins.length === 0) {
            return { culprit: null };
          }
          const result = await runAutoBisect({
            yaml: source.yaml,
            bundlePlugins,
            runner,
            errorLog,
            onStep,
            onProgress,
          });
          if (result.outcome === 'baseline_failed') {
            return {
              baselineFailed: true,
              culprit: null,
              culprits: [],
              probeDiagnostics: result.probeDiagnostics || '',
              report: buildIssueReport({
                culprit: null,
                totalPlugins: result.totalPlugins,
                preservedCount: result.totalPlugins,
                history: result.history,
                errorLog,
                probeDiagnostics: result.probeDiagnostics || '',
                sourceLabel: source.sourceLabel,
                lang,
              }),
            };
          }
          if (result.outcome === 'partial') {
            const partialIds = Array.isArray(result.partialCulpritIds) ? result.partialCulpritIds : [];
            const plugins = buildUiPlugins(source.yaml, new Set(partialIds));
            return {
              partial: true,
              culprit: null,
              culprits: partialIds,
              preservedCount: Math.max(0, result.totalPlugins - partialIds.length),
              totalPlugins: result.totalPlugins,
              plugins,
              probeDiagnostics: result.probeDiagnostics || '',
              selectionSaved: false,
              diffPreview: '',
              report: buildIssueReport({
                culprit: null,
                totalPlugins: result.totalPlugins,
                preservedCount: Math.max(0, result.totalPlugins - partialIds.length),
                history: result.history,
                errorLog,
                probeDiagnostics: result.probeDiagnostics || '',
                sourceLabel: source.sourceLabel,
                lang,
              }),
            };
          }
          if (result.outcome !== 'found' || !result.culprit) {
            return {
              culprit: null,
              culprits: [],
              preservedCount: result.totalPlugins,
              totalPlugins: result.totalPlugins,
              plugins: buildUiPlugins(source.yaml, new Set()),
              report: buildIssueReport({
                culprit: null,
                totalPlugins: result.totalPlugins,
                preservedCount: result.totalPlugins,
                history: result.history,
                errorLog,
                sourceLabel: source.sourceLabel,
                lang,
              }),
            };
          }
          const culpritIds = Array.isArray(result.culpritIds) && result.culpritIds.length
            ? result.culpritIds
            : [result.culprit.id];
          const defaultDisabled = new Set(culpritIds);
          const plugins = buildUiPlugins(source.yaml, defaultDisabled);
          const report = buildIssueReport({
            culprit: result.culprit,
            totalPlugins: result.totalPlugins,
            preservedCount: result.preservedCount,
            history: result.history,
            errorLog,
            sourceLabel: source.sourceLabel,
            lang,
          });
          return {
            culprit: result.culprit.id,
            culprits: culpritIds,
            preservedCount: result.preservedCount,
            totalPlugins: result.totalPlugins,
            plugins,
            selectionSaved: false,
            diffPreview: buildDiffPreview(source.yaml, result.patchedYaml),
            report,
            backupPath: '',
          };
        },
        onApplySelection: async ({ disabledIds, enabledIds }) => {
          try {
            const origDisabledIds = new Set(
              buildUiPlugins(source.yaml, new Set(), { preserveExistingDisabled: true })
                .filter((p) => p.originallyDisabled)
                .map((p) => p.id),
            );
            const updatedYaml = setDisabledPluginsInYaml(source.yaml, disabledIds, {
              enableIds: enabledIds,
              appendOverrides: true,
            });
            if (!dryRun) {
              fs.mkdirSync(target.profileDir, { recursive: true });
              if (!savedBackupPath && fs.existsSync(target.patchPath)) {
                savedBackupPath = createTimestampedBackup(target.patchPath) || '';
              }
              writeTextFileAtomic(target.patchPath, updatedYaml);
            }
            const disabledSet = new Set(disabledIds);
            const plugins = buildUiPlugins(updatedYaml, disabledSet, {
              preserveExistingDisabled: false,
              origDisabledIds,
            });
            const preservedCount = plugins.filter((p) => p.protected || !p.disabled).length;
            return {
              plugins,
              preservedCount,
              totalPlugins: plugins.length,
              diffPreview: buildDiffPreview(source.yaml, updatedYaml),
              backupPath: savedBackupPath,
            };
          } catch (err) {
            return { error: err?.message ? String(err.message) : 'Failed to write cordis.patch.yml' };
          }
        },
        onRestore: async () => restoreLatestBackup(target.profileDir),
      });

      io.write(
        lang === 'en'
          ? `[dsh-plugin-bisect] Recovery dialog opened at: ${ui.url}`
          : `[dsh-plugin-bisect] 已打开本地恢复弹窗：${ui.url}`,
      );

      const { action, state } = await ui.waitForAction();
      if (action === 'relaunch' && !dryRun && cmdArgs.length > 0) {
        const relaunch = await runLaunch();
        return {
          exitCode: relaunch.code,
          action: state.culprit ? 'disabled_and_relaunched' : 'restored_and_relaunched',
          culprit: state.culprit || undefined,
          backupPath: state.backupPath || null,
          report: state.report || undefined,
        };
      }
      if (state.phase === 'restored') {
        return { exitCode: 0, action: 'restored', backupPath: state.backupPath || null };
      }
      if (state.culprit || state.selectionSaved) {
        return {
          exitCode: 0,
          action: dryRun ? 'dry_run' : (state.culprit ? 'disabled_culprit' : 'disabled_selection'),
          culprit: state.culprit || undefined,
          backupPath: state.backupPath || null,
          report: state.report || undefined,
        };
      }
      return { exitCode: initial.code, action: 'cancelled' };
    }

    if (!json) {
      io.write(copy.crashHeader(initial.code));
      if (source.usedBackup) {
        io.write(copy.bakDetected(source.sourceLabel));
      }
      io.write(copy.menu);
    }

    const choice =
      nonInteractiveChoice !== undefined
        ? String(nonInteractiveChoice)
        : (await io.prompt(copy.promptChoice)) || '1';

    if (choice === '3') {
      if (!json) io.write(copy.exitedClean);
      return { exitCode: initial.code, action: 'cancelled' };
    }

    if (choice === '2') {
      const restored = restoreLatestBackup(target.profileDir);
      if (restored.restored) {
        if (!json) io.write(copy.restored(restored.backupPath));
        return { exitCode: 0, action: 'restored', backupPath: restored.backupPath };
      }
      if (!json) io.write(copy.noBackup);
      return { exitCode: 1, action: 'restore_failed' };
    }

    // Choice 1: Isolated auto-bisect
    if (!source.yaml && bundlePlugins.length === 0) {
      if (!json) io.write(copy.noPatch(target.patchPath));
      return { exitCode: 1, action: 'missing_patch' };
    }

    if (!json) io.write(copy.checking);

    const result = await runAutoBisect({
      yaml: source.yaml,
      bundlePlugins,
      runner,
      errorLog: initialErrorLog,
      onStep: json
        ? undefined
        : ({ stepNumber, maxSteps, enabledCount, disabledCount, ok, reasons }) => {
            const tag = !ok && reasons?.length ? ` [${reasons.map((r) => r.kind).join(',')}]` : '';
            io.write(`${copy.stepLine(stepNumber, maxSteps, enabledCount, disabledCount, ok)}${tag}`);
          },
    });

    if (result.outcome !== 'found' || !result.culprit) {
      if (json) {
        const status =
          result.outcome === 'partial'
            ? 'partial'
            : result.outcome === 'baseline_failed'
              ? 'baseline_failed'
              : 'unresolved';
        io.write(JSON.stringify({ status, action: 'none', fallbackRecommended: true, ...result }));
      } else if (result.outcome === 'partial') {
        const ids = (result.partialCulpritIds || []).join(', ');
        io.write(
          lang === 'en'
            ? `\nPartial culprits found (${ids || 'unknown'}), but final startup verification still failed. Original profile was left untouched.`
            : `\n仅定位到部分嫌疑插件（${ids || '未知'}），但最终启动验证仍未通过，原配置未改动。`,
        );
        if (result.probeDiagnostics) {
          io.write(`\n--- ${lang === 'en' ? 'Probe diagnostics' : '探针诊断摘要'} ---\n${result.probeDiagnostics}`);
        }
      } else if (result.outcome === 'baseline_failed') {
        io.write(
          lang === 'en'
            ? '\nStartup still fails with all third-party plugins disabled. Original profile was left untouched.'
            : '\n禁用全部第三方插件后仍无法启动，原配置未改动。',
        );
        if (result.probeDiagnostics) {
          io.write(`\n--- ${lang === 'en' ? 'Probe diagnostics' : '探针诊断摘要'} ---\n${result.probeDiagnostics}`);
        }
      } else {
        io.write(copy.noCulprit);
        if (copy.fallbackHint) io.write(copy.fallbackHint);
      }
      return { exitCode: initial.code, action: result.outcome || 'unresolved', result };
    }

    let backupPath = null;
    if (!dryRun) {
      fs.mkdirSync(target.profileDir, { recursive: true });
      if (fs.existsSync(target.patchPath)) {
        backupPath = createTimestampedBackup(target.patchPath);
      }
      writeTextFileAtomic(target.patchPath, result.patchedYaml);
    }

    const report = buildIssueReport({
      culprit: result.culprit,
      totalPlugins: result.totalPlugins,
      preservedCount: result.preservedCount,
      history: result.history,
      errorLog: initialErrorLog,
      sourceLabel: source.sourceLabel,
      lang,
    });

    if (json) {
      io.write(
        JSON.stringify({
          status: 'fixed',
          action: dryRun ? 'dry_run' : 'disabled_culprit',
          culprit: result.culprit.id,
          preservedCount: result.preservedCount,
          totalPlugins: result.totalPlugins,
          backupPath,
          sourceLabel: source.sourceLabel,
          diff: result.diff,
          report,
        }),
      );
    } else {
      io.write(copy.found(result.culprit.id, result.preservedCount, result.totalPlugins));
      if (backupPath) io.write(copy.backupSaved(backupPath));
      if (dryRun) io.write(copy.dryRunNote);
      io.write(copy.reportHint);
      io.write(report);
    }

    if (!dryRun && cmdArgs.length > 0) {
      const shouldRelaunch =
        autoRelaunch !== undefined
          ? Boolean(autoRelaunch)
          : !json &&
            /^($|y|yes)$/i.test(await io.prompt(copy.relaunchPrompt));

      if (shouldRelaunch) {
        const relaunch = await runLaunch();
        return {
          exitCode: relaunch.code,
          action: 'disabled_and_relaunched',
          culprit: result.culprit.id,
          backupPath,
          report,
        };
      }
    }

    return {
      exitCode: 0,
      action: dryRun ? 'dry_run' : 'disabled_culprit',
      culprit: result.culprit.id,
      backupPath,
      report,
    };
  } finally {
    io.close?.();
  }
}

export function runDoctor({ dshHome, profile, cmdArgs = [], lang = 'zh' } = {}) {
  const target = detectDshProfile({ dshHome, profile });
  const source = loadSourcePatch({
    profileDir: target.profileDir,
    patchPath: target.patchPath,
    fromBak: false,
  });
  const latestBackup = findLatestBackup(target.profileDir);
  const bundlePlugins = discoverBundlePlugins({
    dshHome: target.dshHome,
    profileDir: target.profileDir,
  });
  const recentCrashLog = readRecentHostCrashLog({
    dshHome: target.dshHome,
    cmdArgs,
    sinceMs: 0,
  });
  const preflight = runPreflight(source.yaml || '', recentCrashLog?.contents || '', {
    extraPlugins: bundlePlugins,
  });
  const launcher = getGuardLauncherStatus({
    dshHome: target.dshHome,
    profile: target.profile,
    cliPath: CLI_ENTRY_PATH,
    lang,
  });

  const mergedEntries = mergeProfilePlugins(preflight.parsed.entries, bundlePlugins);
  const activePlugins = mergedEntries.filter((p) => !p.disabled && !p.protected && !isSelfBisectPlugin(p));
  const hints = recentCrashLog ? extractErrorHints(recentCrashLog.contents) : [];

  const watchdog = getWatchdogStatus(target.dshHome);

  return {
    dshHome: target.dshHome,
    profile: target.profile,
    patchPath: target.patchPath,
    patchExists: fs.existsSync(target.patchPath),
    isSanitizedEmpty: preflight.parsed.isSanitizedEmpty,
    sourceLabel: source.sourceLabel,
    usedBackup: source.usedBackup,
    latestBackup: latestBackup?.fullPath || null,
    activePluginCount: activePlugins.length,
    bundlePluginCount: bundlePlugins.length,
    protectedCount: mergedEntries.filter((p) => p.protected).length,
    directSuspectIds: preflight.directSuspectIds,
    issues: preflight.issues,
    recentCrashLogPath: recentCrashLog?.filePath || null,
    crashHints: hints,
    launcher,
    watchdog,
  };
}

export async function openRecoveryPreviewDialog({
  lang = 'zh',
  openBrowser = true,
} = {}) {
  const sampleError =
    'dsh desktop host exited with 1: demo-crash-plugin: intentional crash for dsh-plugin-bisect demo\n' +
    '诊断报告：\n' +
    'E:\\dsh-clean\\electron-userdata\\logs\\crash-2026-12-25T20-09-28-286Z-host.log';
  const basePlugins = [
    { id: 'core-web', name: '@deepseek-ai/dsh-web-app', protected: true, pluginRole: 'core', isBuiltin: false, disabled: false },
    { id: 'ui-settings', name: '@deepseek-ai/dsh-ui-settings', protected: false, pluginRole: 'builtin', isBuiltin: true, disabled: false },
    { id: 'plain-workspace', name: 'dsh-plain-workspace', protected: false, pluginRole: 'builtin', isBuiltin: true, disabled: false },
    { id: 'demo-crash-plugin', name: 'demo-crash-plugin', protected: false, pluginRole: 'third_party', isBuiltin: false, disabled: true },
    { id: 'session-bookmarks', name: 'dsh-session-bookmarks', protected: false, pluginRole: 'builtin', isBuiltin: true, disabled: false },
  ];
  const makeDiffFromDisabled = (disabledIds) =>
    disabledIds.length
      ? disabledIds.map((id) => `    - id: ${id}\n+     disabled: true`).join('\n')
      : '# 全部插件保持启用（未禁用任何插件）';

  return startRecoveryUiServer({
    lang,
    sourceLabel: 'cordis.patch.yml (preview)',
    usedBackup: false,
    errorExcerpt: sampleError,
    previewMode: true,
    openBrowser,
    onAutoBisect: async ({ onStep, onProgress }) => {
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      if (onProgress) {
        onProgress({ running: true, stepNumber: 1, maxSteps: 1, enabledCount: 5, disabledCount: 1 });
        await delay(120);
      }
      onStep({
        stepNumber: 1,
        maxSteps: 1,
        enabledCount: 5,
        disabledCount: 1,
        ok: true,
        reasons: [],
        fastPath: true,
      });
      await delay(320);
      return {
        culprit: 'demo-crash-plugin',
        preservedCount: 5,
        totalPlugins: basePlugins.length,
        plugins: basePlugins.map((p) => ({ ...p })),
        selectionSaved: false,
        diffPreview: makeDiffFromDisabled(['demo-crash-plugin']),
        report: buildIssueReport({
          culprit: { id: 'demo-crash-plugin', name: 'demo-crash-plugin' },
          totalPlugins: basePlugins.length,
          preservedCount: 5,
          history: [{ step: 1 }],
          errorLog: sampleError,
          sourceLabel: 'cordis.patch.yml (preview)',
          lang,
        }),
        backupPath: 'cordis.patch.yml.bak-preview',
      };
    },
    onApplySelection: async ({ disabledIds }) => {
      const disabledSet = new Set(disabledIds);
      const next = basePlugins.map((p) =>
        p.protected ? { ...p, disabled: false } : { ...p, disabled: disabledSet.has(p.id) },
      );
      return {
        plugins: next,
        preservedCount: next.filter((p) => p.protected || !p.disabled).length,
        totalPlugins: next.length,
        diffPreview: makeDiffFromDisabled(disabledIds),
        backupPath: 'cordis.patch.yml.bak-preview',
      };
    },
    onRestore: async () => ({ restored: true, backupPath: 'cordis.patch.yml.bak-preview' }),
  });
}

export async function openSetupUi({
  dshHome,
  profile,
  outDir = '',
  autoStartDir = '',
  launchCmd = '',
  lang = 'auto',
  platform = process.platform,
  openBrowser = true,
} = {}) {
  const target = detectDshProfile({ dshHome, profile });
  const initialLang = resolveUserLanguage({ explicitLang: lang, dshHome: target.dshHome });
  let activePreviewServer = null;
  const setupServer = await startSetupUiServer({
    dshHome: target.dshHome,
    profile: target.profile,
    outDir,
    autoStartDir,
    launchCmd,
    lang,
    platform,
    openBrowser,
    cliPath: CLI_ENTRY_PATH,
    version: '0.5.2-2',
    getDoctorSummary: () =>
      runDoctor({ dshHome: target.dshHome, profile: target.profile, lang: initialLang }),
    buildLauncherPreview: (opts) => buildGuardLauncherSpec(opts),
    onRestoreBackup: async () => restoreLatestBackup(target.profileDir),
    onOpenRecoveryPreview: async ({ lang: previewLang } = {}) => {
      if (activePreviewServer) {
        try {
          await activePreviewServer.close();
        } catch {
          // ignore
        }
      }
      activePreviewServer = await openRecoveryPreviewDialog({
        lang: previewLang || initialLang,
        openBrowser,
      });
      return { url: activePreviewServer.url };
    },
  });

  const originalClose = setupServer.close;
  setupServer.close = async () => {
    if (activePreviewServer) {
      await activePreviewServer.close().catch(() => {});
      activePreviewServer = null;
    }
    return originalClose();
  };
  return setupServer;
}

export function parseArgs(argv) {
  const options = {
    guard: false,
    watch: false,
    watchDaemon: false,
    enableGuard: false,
    disableGuard: false,
    setup: false,
    doctor: false,
    restore: false,
    installLauncher: false,
    removeLauncher: false,
    cleanup: false,
    fromBak: false,
    dryRun: false,
    json: false,
    ui: false,
    previewUi: false,
    help: false,
    lang: 'auto',
    dshHome: '',
    profile: '',
    checkCmd: '',
    healthUrl: '',
    timeoutMs: 15000,
    launchCmd: '',
    outDir: '',
    watchPid: 0,
    pidStartedAt: null,
    cmdArgs: [],
  };

  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterDoubleDash) {
      options.cmdArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg === '--guard') options.guard = true;
    else if (arg === '--watch') options.watch = true;
    else if (arg === '--watch-daemon') options.watchDaemon = true;
    else if (arg === '--enable-guard') options.enableGuard = true;
    else if (arg === '--disable-guard') options.disableGuard = true;
    else if (arg === '--setup' || arg === '--launcher-ui') options.setup = true;
    else if (arg === '--doctor') options.doctor = true;
    else if (arg === '--restore') options.restore = true;
    else if (arg === '--install-launcher') options.installLauncher = true;
    else if (arg === '--remove-launcher') options.removeLauncher = true;
    else if (arg === '--cleanup' || arg === '--uninstall') options.cleanup = true;
    else if (arg === '--from-bak') options.fromBak = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--ui') options.ui = true;
    else if (arg === '--no-ui') options.ui = false;
    else if (arg === '--preview-ui') options.previewUi = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--lang' && argv[i + 1]) options.lang = argv[++i];
    else if (arg === '--dsh-home' && argv[i + 1]) options.dshHome = argv[++i];
    else if (arg === '--profile' && argv[i + 1]) options.profile = argv[++i];
    else if (arg === '--check' && argv[i + 1]) options.checkCmd = argv[++i];
    else if (arg === '--health-url' && argv[i + 1]) options.healthUrl = argv[++i];
    else if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed > 0) options.timeoutMs = parsed;
    }
    else if (arg === '--pid' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed >= 0) options.watchPid = parsed;
    }
    else if (arg === '--pid-started-at' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed > 0) options.pidStartedAt = parsed;
    }
    else if (arg === '--launch-cmd' && argv[i + 1]) options.launchCmd = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) options.outDir = argv[++i];
  }

  return options;
}

function printHelp() {
  process.stdout.write(`dsh-plugin-bisect - Zero-dependency crash guard & autonomous plugin bisector for DSH

Usage:
  dsh-plugin-bisect --enable-guard | --disable-guard [--dsh-home <dir>] [--profile <name>]
  dsh-plugin-bisect --watch --pid <dshPid> [--launch-cmd <cmd>] [--dsh-home <dir>] [--profile <name>]
  dsh-plugin-bisect --watch-daemon [--dsh-home <dir>] [--profile <name>]
  dsh-plugin-bisect --setup | --launcher-ui [--dsh-home <dir>] [--profile <name>]
  dsh-plugin-bisect --install-launcher | --remove-launcher [--out-dir <dir>] -- <dsh launch command...>
  dsh-plugin-bisect --cleanup | --uninstall [--dsh-home <dir>] [--profile <name>] [--json]
  dsh-plugin-bisect --guard [--ui | --no-ui] [--health-url <url>] [--timeout-ms <ms>] -- <dsh launch command...>
  dsh-plugin-bisect --doctor [--dsh-home <dir>] [--profile <name>] [--json]
  dsh-plugin-bisect --preview-ui [--lang zh|en]
  dsh-plugin-bisect --restore [--dsh-home <dir>] [--profile <name>]

Options:
  --enable-guard      Enable bottom-left parallel Guard watchdog preference
  --disable-guard     Disable Guard preference and stop running watchdog
  --watch --pid <id>  Run persistent session watchdog (suppresses native dialog + multi-crash loop)
  --watch-daemon      Run login startup resident crash monitor daemon
  --setup             Open fallback standalone Guard Launcher & Auto-Start settings (--launcher-ui)
  --install-launcher  Create desktop standalone DSH Guard launcher shortcut
  --remove-launcher   Remove installed desktop DSH Guard launcher shortcut
  --cleanup, --uninstall  One-step cleanup: stop watchdog, close recovery windows, remove auto-start/launcher and temp files (keeps user files and DSH data)
  --guard             Wrap DSH launch; silent on exit 0, runs autonomous bisect on crash
  --doctor            Inspect DSH profile, bundles, backups, crash-*-host.log & watchdog status
  --ui                Open local loopback crash-recovery popup dialog on failure
  --preview-ui        Launch an interactive preview of the recovery popup dialog (safe mock data)
  --restore           Restore the newest cordis.patch.yml.bak-* backup
  --dsh-home <dir>    Override $DSH_HOME (defaults to $DSH_HOME or ~/.dsh)
  --profile <name>    Override profile name (DSH_PROFILE_DIR > DSH_PROFILE > web/default)
  --dry-run           Preview culprit(s) & report without modifying real config
  --json              Print machine-readable JSON result
  --lang auto|zh|en   Output language (default: auto)
  -h, --help          Show this help text
`);
}

export function parseShellPidFromCrashLog(text) {
  const match = /shell pid:\s*(\d+)/i.exec(String(text || ''));
  if (!match) return 0;
  const pid = Number.parseInt(match[1], 10);
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

export function normalizePathForMatch(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * Closes the Electron shell that owns DSH's native crash dialog after a host
 * crash. Only the specific shell recorded in the crash log is eligible, and its
 * command line, user-data-dir and start time are verified twice. Never kills a
 * tree (the watchdog may be a descendant) or another DSH/browser instance.
 */
export function closeNativeErrorShell({
  crashLogText,
  crashLogPath,
  target,
  watchedPid,
  terminatePidFn,
  isSameProcessFn,
  isAlive,
  queryCommandLineFn = queryProcessCommandLine,
  getStartTimeFn = getProcessStartTimeMs,
}) {
  const shellPid = parseShellPidFromCrashLog(crashLogText);
  if (shellPid <= 0 || shellPid === process.pid || shellPid === watchedPid) return false;
  if (!isAlive(shellPid)) return false;

  let userDataDir = '';
  if (crashLogPath) {
    const logDir = path.dirname(path.resolve(crashLogPath));
    if (path.basename(logDir).toLowerCase() === 'logs') {
      userDataDir = path.dirname(logDir);
    }
  }
  if (!userDataDir && target?.dshHome) {
    userDataDir = path.join(target.dshHome, 'electron-userdata');
  }
  const expectedDir = normalizePathForMatch(userDataDir);
  if (!expectedDir) return false;

  const shellStartedAt = getStartTimeFn(shellPid);
  if (!Number.isFinite(shellStartedAt)) return false;

  const verify = () => {
    if (!isAlive(shellPid)) return false;
    const cmd = queryCommandLineFn(shellPid);
    const lower = cmd.toLowerCase();
    if (!lower) return false;
    if (!lower.includes('deepseek') && !lower.includes('dsh')) return false;
    if (!normalizePathForMatch(cmd).includes(expectedDir)) return false;
    if (lower.includes('dsh-plugin-bisect') && lower.includes('--watch')) return false;
    return isSameProcessFn(shellPid, shellStartedAt);
  };

  if (!verify()) return false;
  // Re-verify immediately before terminating to rule out PID reuse.
  if (!verify()) return false;
  try {
    return Boolean(terminatePidFn(shellPid, { tree: false }));
  } catch {
    return false;
  }
}

export async function runCrashRecoveryCycle({
  target,
  crash,
  watchedPid = 0,
  watchedStartedAt = null,
  explicitLaunchCmd = '',
  startupDetectedBinary = '',
  rawLangOpt = 'auto',
  checkCmd = '',
  timeoutMs = 15000,
  healthUrl = '',
  openBrowser = true,
  wakeIntervalMs = 2000,
  uiStaleMs = 7500,
  terminatePidFn = terminatePidCleanly,
  startUiFn = startRecoveryUiServer,
  relaunchFn,
  isAlive = isPidAlive,
  isSameProcessFn = isSameProcess,
  readConfigFn = readGuardConfig,
  hostHealthyFn,
  nowFn = Date.now,
  onUiCreated,
} = {}) {
  const source = loadSourcePatch({
    profileDir: target.profileDir,
    patchPath: target.patchPath,
    fromBak: Boolean(crash?.usedBackup),
  });
  const bundlePlugins = discoverBundlePlugins({
    dshHome: target.dshHome,
    profileDir: target.profileDir,
  });
  let crashLogText = '';
  if (crash?.crashLogPath && fs.existsSync(crash.crashLogPath)) {
    try {
      crashLogText = fs.readFileSync(crash.crashLogPath, 'utf8');
    } catch {
      // ignore
    }
  }
  const crashLang = resolveUserLanguage({
    explicitLang: rawLangOpt,
    dshHome: target.dshHome,
    logText: crashLogText,
  });
  const crashDetectedBinary = !explicitLaunchCmd
    ? detectDshLaunchCandidates({
        dshHome: target.dshHome,
        platform: process.platform,
        logText: crashLogText,
      }).find((c) => c.exists)?.cmd || ''
    : '';
  const effectiveLaunchCmd = explicitLaunchCmd || crashDetectedBinary || startupDetectedBinary || '';
  const effectiveLaunchTokens = effectiveLaunchCmd ? splitCommandString(effectiveLaunchCmd) : [];

  // Suppress DSH's native error dialog cleanly only when we have a confirmed relaunch path
  let suppressedNativeDialog = false;
  if (
    effectiveLaunchTokens.length > 0 &&
    watchedPid > 0 &&
    Number.isFinite(watchedStartedAt) &&
    isSameProcessFn(watchedPid, watchedStartedAt)
  ) {
    suppressedNativeDialog = Boolean(terminatePidFn(watchedPid));
  }

  // The host is usually already gone when recovery runs; the Electron shell
  // that shows the native error dialog can still be alive. Close only that
  // verified shell so the error window does not linger after recovery starts.
  let nativeDialogClosed = false;
  if (effectiveLaunchTokens.length > 0) {
    try {
      nativeDialogClosed = closeNativeErrorShell({
        crashLogText,
        crashLogPath: crash?.crashLogPath || '',
        target,
        watchedPid,
        terminatePidFn,
        isSameProcessFn,
        isAlive,
      });
    } catch {
      nativeDialogClosed = false;
    }
    if (nativeDialogClosed) suppressedNativeDialog = true;
  }

  const buildPluginsList = (
    yamlText,
    disableSet,
    { preserveExistingDisabled = true, origDisabledIds = null } = {},
  ) =>
    buildUiPluginList(yamlText, bundlePlugins, disableSet, {
      preserveExistingDisabled,
      origDisabledIds,
    });

  let savedBackupPath = '';
  const ui = await startUiFn({
    lang: crashLang,
    dshHome: target.dshHome,
    profile: target.profile,
    sourceLabel: source.sourceLabel,
    usedBackup: source.usedBackup,
    errorExcerpt:
      crashLogText ||
      (crashLang === 'en'
        ? crash?.reason === 'sanitized_reset'
          ? 'Settings were reset after a crash; a backup was found.'
          : 'DSH stopped unexpectedly.'
        : crash?.reason === 'sanitized_reset'
          ? '检测到配置在崩溃后被重置，已自动找到备份。'
          : '检测到应用意外停止。'),
    openBrowser,
    onAutoBisect: async ({ onStep, onProgress }) => {
      const preflight = runPreflight(source.yaml || '', crashLogText, {
        extraPlugins: bundlePlugins,
      });
      const parsed = parseCordisPatch(source.yaml || '');
      const merged = mergeProfilePlugins(parsed.entries, bundlePlugins).filter(
        (p) => !p.disabled && !p.protected && !isSelfBisectPlugin(p),
      );

      const canProbe = Boolean(effectiveLaunchCmd || checkCmd);
      if (canProbe) {
        const runner = buildProbeRunner({
          cmdArgs: effectiveLaunchTokens,
          checkCmd,
          sourceDshHome: target.dshHome,
          profile: target.profile,
          timeoutMs: timeoutMs || 15000,
          healthUrl: healthUrl || '',
        });
        const bisectRes = await runAutoBisect({
          yaml: source.yaml,
          runner,
          errorLog: crashLogText,
          bundlePlugins,
          onStep,
          onProgress,
        });
        if (bisectRes.outcome === 'baseline_failed') {
          return {
            baselineFailed: true,
            culprit: null,
            culprits: [],
            probeDiagnostics: bisectRes.probeDiagnostics || '',
            report: buildIssueReport({
              culprit: null,
              totalPlugins: bisectRes.totalPlugins,
              preservedCount: bisectRes.totalPlugins,
              history: bisectRes.history,
              errorLog: crashLogText,
              probeDiagnostics: bisectRes.probeDiagnostics || '',
              sourceLabel: source.sourceLabel,
              lang: crashLang,
            }),
          };
        }
        if (bisectRes.outcome === 'partial') {
          const partialIds = Array.isArray(bisectRes.partialCulpritIds) ? bisectRes.partialCulpritIds : [];
          return {
            partial: true,
            culprit: null,
            culprits: partialIds,
            preservedCount: Math.max(0, merged.length - partialIds.length),
            totalPlugins: merged.length,
            plugins: buildPluginsList(source.yaml, new Set(partialIds)),
            probeDiagnostics: bisectRes.probeDiagnostics || '',
            selectionSaved: false,
            diffPreview: '',
            report: buildIssueReport({
              culprit: null,
              totalPlugins: merged.length,
              preservedCount: Math.max(0, merged.length - partialIds.length),
              history: bisectRes.history,
              errorLog: crashLogText,
              probeDiagnostics: bisectRes.probeDiagnostics || '',
              sourceLabel: source.sourceLabel,
              lang: crashLang,
            }),
            backupPath: '',
          };
        }
        if (bisectRes.outcome === 'found' && bisectRes.culprit) {
          const culpritIds = Array.isArray(bisectRes.culpritIds) && bisectRes.culpritIds.length
            ? bisectRes.culpritIds
            : [bisectRes.culprit.id];
          const defaultDisabled = new Set(culpritIds);
          const previewYaml = setDisabledPluginsInYaml(source.yaml || '', culpritIds);
          return {
            culprit: culpritIds[0],
            culprits: culpritIds,
            preservedCount: Math.max(0, merged.length - culpritIds.length),
            totalPlugins: merged.length,
            plugins: buildPluginsList(source.yaml, defaultDisabled),
            selectionSaved: false,
            diffPreview: buildDiffPreview(source.yaml, previewYaml),
            report: buildIssueReport({
              culprit: bisectRes.culprit,
              totalPlugins: merged.length,
              preservedCount: Math.max(0, merged.length - culpritIds.length),
              history: bisectRes.history,
              errorLog: crashLogText,
              sourceLabel: source.sourceLabel,
              lang: crashLang,
            }),
            backupPath: '',
          };
        }
        return {
          culprit: null,
          culprits: [],
          preservedCount: merged.length,
          totalPlugins: merged.length,
          plugins: buildPluginsList(source.yaml, new Set()),
          probeDiagnostics: bisectRes.probeDiagnostics || '',
          selectionSaved: false,
          diffPreview: '',
          report: buildIssueReport({
            culprit: null,
            totalPlugins: merged.length,
            preservedCount: merged.length,
            history: bisectRes.history,
            errorLog: crashLogText,
            probeDiagnostics: bisectRes.probeDiagnostics || '',
            sourceLabel: source.sourceLabel,
            lang: crashLang,
          }),
          backupPath: '',
        };
      }

      const suspects = preflight.directSuspectIds.filter((id) => merged.some((p) => p.id === id));
      if (suspects.length > 0) {
        onStep({
          stepNumber: 1,
          maxSteps: 1,
          enabledCount: Math.max(0, merged.length - suspects.length),
          disabledCount: suspects.length,
          ok: true,
          reasons: ['crash_log_signature'],
          fastPath: true,
        });
        const defaultDisabled = new Set(suspects);
        const previewYaml = setDisabledPluginsInYaml(source.yaml || '', suspects);
        return {
          culprit: suspects[0],
          culprits: suspects,
          preservedCount: Math.max(0, merged.length - suspects.length),
          totalPlugins: merged.length,
          plugins: buildPluginsList(source.yaml, defaultDisabled),
          selectionSaved: false,
          diffPreview: buildDiffPreview(source.yaml, previewYaml),
          report: buildIssueReport({
            culprit: { id: suspects.join(', '), name: suspects.join(', ') },
            totalPlugins: merged.length,
            preservedCount: Math.max(0, merged.length - suspects.length),
            history: [{ step: 1, verdict: 'crash_log_signature' }],
            errorLog: crashLogText,
            sourceLabel: source.sourceLabel,
            lang: crashLang,
          }),
          backupPath: '',
        };
      }

      return {
        culprit: null,
        culprits: [],
        preservedCount: merged.length,
        totalPlugins: merged.length,
        plugins: buildPluginsList(source.yaml, new Set()),
        selectionSaved: false,
        diffPreview: '',
        report: buildIssueReport({
          culprit: null,
          totalPlugins: merged.length,
          preservedCount: merged.length,
          history: [],
          errorLog: crashLogText,
          sourceLabel: source.sourceLabel,
          lang: crashLang,
        }),
        backupPath: '',
      };
    },
    onApplySelection: async ({ disabledIds, enabledIds }) => {
      try {
        const origDisabledIds = new Set(
          buildPluginsList(source.yaml, new Set(), { preserveExistingDisabled: true })
            .filter((p) => p.originallyDisabled)
            .map((p) => p.id),
        );
        const updatedYaml = setDisabledPluginsInYaml(source.yaml || '', disabledIds, {
          enableIds: enabledIds,
          appendOverrides: true,
        });
        fs.mkdirSync(target.profileDir, { recursive: true });
        if (!savedBackupPath && fs.existsSync(target.patchPath)) {
          savedBackupPath = createTimestampedBackup(target.patchPath) || '';
        }
        writeTextFileAtomic(target.patchPath, updatedYaml);
        const plugins = buildPluginsList(updatedYaml, new Set(disabledIds), {
          preserveExistingDisabled: false,
          origDisabledIds,
        });
        return {
          plugins,
          preservedCount: plugins.filter((p) => p.protected || !p.disabled).length,
          totalPlugins: plugins.length,
          diffPreview: buildDiffPreview(source.yaml, updatedYaml),
          backupPath: savedBackupPath,
        };
      } catch (err) {
        return { error: err?.message ? String(err.message) : 'Failed to write cordis.patch.yml' };
      }
    },
    onRestore: async () => restoreLatestBackup(target.profileDir),
  });

  if (typeof onUiCreated === 'function') {
    onUiCreated(ui);
  }

  let wakeMonitor = null;
  let healthySinceMs = 0;
  let lastUiOpenAt = 0;
  const UI_OPEN_MIN_INTERVAL_MS = 5000;
  if (wakeIntervalMs > 0) {
    wakeMonitor = setInterval(() => {
      try {
        if (ui.isSettled?.()) return;
        const cfg = readConfigFn(target.dshHome);
        const nowMs = nowFn();
        const profile = target.profile || cfg.profile || 'web';
        const healthy = hostHealthyFn
          ? Boolean(hostHealthyFn({ profile, now: nowMs }))
          : isHostHealthy({ dshHome: target.dshHome, profile, now: nowMs });
        if (healthy) {
          if (!healthySinceMs) healthySinceMs = nowMs;
        } else {
          healthySinceMs = 0;
        }
        const hostRecovered = healthySinceMs > 0 && nowMs - healthySinceMs >= HOST_HEALTHY_STABLE_MS;
        if (!cfg.enabled || hostRecovered) {
          Promise.resolve(ui.forceClose?.()).catch(() => {});
          return;
        }
        if (!ui.isUiAlive?.(uiStaleMs)) {
          if (!lastUiOpenAt || nowMs - lastUiOpenAt >= UI_OPEN_MIN_INTERVAL_MS) {
            lastUiOpenAt = nowMs;
            const opened = ui.openWindow?.();
            if (opened && typeof opened.catch === 'function') opened.catch(() => {});
          }
        }
      } catch {
        // A transient config read / health probe / window error must never
        // throw out of the interval callback and terminate the watchdog.
      }
    }, wakeIntervalMs);
  }

  let actionResult;
  try {
    actionResult = await ui.waitForAction();
  } finally {
    if (wakeMonitor) clearInterval(wakeMonitor);
  }

  let nextTargetPid = 0;
  let nextTargetStartedAt = null;
  if (actionResult && actionResult.action === 'relaunch' && effectiveLaunchTokens.length > 0) {
    const relaunchTokens = effectiveLaunchTokens.slice();
    // Keep the desktop shell on the same isolated Electron user-data-dir after a
    // recovery relaunch (the watchdog's launch command only has the executable).
    if (
      /\.exe$/i.test(relaunchTokens[0]) &&
      !relaunchTokens.some((t) => /^--user-data-dir(=|$)/i.test(t)) &&
      crash?.crashLogPath
    ) {
      const crashLogDir = path.dirname(path.resolve(crash.crashLogPath));
      if (path.basename(crashLogDir).toLowerCase() === 'logs') {
        relaunchTokens.push('--user-data-dir=' + path.dirname(crashLogDir));
      }
    }
    if (typeof relaunchFn === 'function') {
      const launched = await relaunchFn(relaunchTokens);
      nextTargetPid = Number.isInteger(launched?.pid) ? launched.pid : 0;
    } else {
      const inv = normalizeSpawnInvocation(
        relaunchTokens[0],
        relaunchTokens.slice(1),
        { shell: false },
      );
      const relaunchEnv = { ...process.env, DSH_HOME: target.dshHome };
      if (target.profile) relaunchEnv.DSH_PROFILE = target.profile;
      delete relaunchEnv.ELECTRON_RUN_AS_NODE;
      const child = spawn(inv.command, inv.args, {
        detached: true,
        stdio: 'ignore',
        shell: inv.shell,
        windowsVerbatimArguments: inv.windowsVerbatimArguments,
        env: relaunchEnv,
      });
      nextTargetPid = Number.isInteger(child?.pid) ? child.pid : 0;
      if (typeof child?.unref === 'function') child.unref();
    }
  }
  if (nextTargetPid > 0) {
    nextTargetStartedAt = getProcessStartTimeMs(nextTargetPid, { platform: process.platform });
  }

  try {
    await ui.close();
  } catch {
    // ignore
  }

  return {
    action: actionResult?.action || 'closed',
    nextTargetPid,
    nextTargetStartedAt,
    suppressedNativeDialog,
    nativeDialogClosed,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }

  const target = detectDshProfile({ dshHome: opts.dshHome, profile: opts.profile });
  const rawLangOpt = opts.lang;
  opts.lang = resolveUserLanguage({ explicitLang: rawLangOpt, dshHome: target.dshHome });
  const copy = getCopy(opts.lang);

  if (opts.cleanup) {
    const res = runCleanup({
      dshHome: target.dshHome,
      profile: target.profile,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else {
      process.stdout.write(
        opts.lang === 'en'
          ? `Cleanup completed: stopped ${res.stoppedWatchdogs.length} watchdog(s), closed ${res.closedRecoveryWindows.length} recovery window(s), removed auto-start/launcher, state and temp files. User files and DSH data were not touched.\n`
          : `清理完成：已停止 ${res.stoppedWatchdogs.length} 个看门狗、关闭 ${res.closedRecoveryWindows.length} 个恢复窗口，移除了开机自启/桌面启动器、状态与临时文件；未删除用户文件和 DSH 数据。\n`,
      );
    }
    return res.ok ? 0 : 1;
  }

  if (opts.installLauncher) {
    const res = createGuardLauncher({
      outDir: opts.outDir || undefined,
      dshHome: target.dshHome,
      profile: target.profile,
      launchCmd: opts.launchCmd || (opts.cmdArgs.length ? opts.cmdArgs : 'dsh'),
      cliPath: CLI_ENTRY_PATH,
      lang: opts.lang,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else if (res.created) {
      process.stdout.write(
        opts.lang === 'en'
          ? `Created standalone guard launcher: ${res.filePath}\nOriginal DSH shortcut and binaries were not modified.\n`
          : `已生成独立防崩启动入口：${res.filePath}\n原 DSH 主程序与原快捷方式均未改动。\n`,
      );
    } else {
      process.stdout.write(
        opts.lang === 'en'
          ? `Refused to overwrite unrelated file: ${res.filePath}\n`
          : `检测到同名非本工具文件，已跳过覆盖：${res.filePath}\n`,
      );
    }
    return res.created ? 0 : 1;
  }

  if (opts.removeLauncher) {
    const res = removeGuardLauncher({
      outDir: opts.outDir || undefined,
      dshHome: target.dshHome,
      profile: target.profile,
      lang: opts.lang,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else if (res.removed) {
      process.stdout.write(
        opts.lang === 'en'
          ? `Removed guard launcher: ${res.filePath}\n`
          : `已移除防崩启动入口：${res.filePath}\n`,
      );
    } else {
      process.stdout.write(
        opts.lang === 'en'
          ? `Nothing removed (${res.reason}): ${res.filePath}\n`
          : `未移除文件（${res.reason}）：${res.filePath}\n`,
      );
    }
    return res.removed ? 0 : 1;
  }

  if (opts.doctor) {
    const info = runDoctor({
      dshHome: target.dshHome,
      profile: target.profile,
      cmdArgs: opts.cmdArgs,
      lang: opts.lang,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
    } else if (opts.lang === 'en') {
      const lines = [
        `[dsh-plugin-bisect] Doctor summary (${info.profile})`,
        `  DSH home: ${info.dshHome}`,
        `  Patch file: ${info.patchPath} (${info.patchExists ? (info.isSanitizedEmpty ? 'sanitized []' : 'present') : 'missing'})`,
        `  Latest backup: ${info.latestBackup || 'none'}`,
        `  Plugins: ${info.activePluginCount} testable (${info.bundlePluginCount} bundle, ${info.protectedCount} protected)`,
        `  Recent crash log: ${info.recentCrashLogPath || 'none'}`,
        `  Direct suspects: ${info.directSuspectIds.length ? info.directSuspectIds.join(', ') : 'none'}`,
        `  Watchdog: ${info.watchdog.enabled ? (info.watchdog.running ? `running (pid ${info.watchdog.watchPid})` : 'enabled but not running') : 'disabled'}${info.watchdog.lastError ? ` | last error: ${info.watchdog.lastError}` : ''}`,
        `  Guard launcher: ${info.launcher.exists ? info.launcher.filePath : 'not installed'}`,
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
    } else {
      const lines = [
        `[dsh-plugin-bisect] 环境体检摘要（${info.profile}）`,
        `  DSH 目录：${info.dshHome}`,
        `  配置文件：${info.patchPath}（${info.patchExists ? (info.isSanitizedEmpty ? '已被重置为 []' : '正常存在') : '未找到'}）`,
        `  最近备份：${info.latestBackup || '无'}`,
        `  插件数量：${info.activePluginCount} 个可排查插件（含 ${info.bundlePluginCount} 个 bundle 插件，${info.protectedCount} 个核心保护项）`,
        `  最近崩溃日志：${info.recentCrashLogPath || '无'}`,
        `  日志直接点名：${info.directSuspectIds.length ? info.directSuspectIds.join(', ') : '无'}`,
        `  并行看门狗：${info.watchdog.enabled ? (info.watchdog.running ? `运行中（PID ${info.watchdog.watchPid}）` : '已开启但未运行') : '已关闭'}${info.watchdog.lastError ? ` | 最近错误：${info.watchdog.lastError}` : ''}`,
        `  独立启动入口：${info.launcher.exists ? info.launcher.filePath : '尚未生成'}`,
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
    }
    return 0;
  }

  if (opts.restore) {
    const res = restoreLatestBackup(target.profileDir);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else if (res.restored) {
      process.stdout.write(`${copy.restored(res.backupPath)}\n`);
    } else {
      process.stdout.write(`${copy.noBackup}\n`);
    }
    return res.restored ? 0 : 1;
  }

  if (opts.enableGuard || opts.disableGuard) {
    const nextEnabled = Boolean(opts.enableGuard);
    let updated = setGuardEnabled(target.dshHome, nextEnabled, { profile: target.profile });
    if (nextEnabled) {
      try {
        const daemonInfo = spawnWatchdogDaemon({
          dshHome: target.dshHome,
          profile: target.profile,
          lang: opts.lang || 'auto',
        });
        updated = {
          ...updated,
          daemonSpawned: Boolean(daemonInfo.spawned),
          daemonReason: daemonInfo.reason || '',
          daemonPid: daemonInfo.daemonPid || updated.daemonPid || null,
        };
      } catch (err) {
        const daemonError = err?.message ? String(err.message) : 'daemon_spawn_failed';
        recordWatchdogError(target.dshHome, daemonError);
        updated = { ...updated, daemonSpawned: false, daemonError };
      }
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(updated)}\n`);
    } else {
      process.stdout.write(
        opts.lang === 'en'
          ? `Guard watchdog ${nextEnabled ? 'enabled' : 'disabled'} (${target.dshHome})\n`
          : `防崩看门狗已${nextEnabled ? '开启' : '关闭'}（${target.dshHome}）\n`,
      );
    }
    return 0;
  }

  if (opts.watch || opts.watchDaemon) {
    const explicitLaunchCmd =
      opts.launchCmd ||
      (opts.cmdArgs.length ? opts.cmdArgs.join(' ') : '') ||
      process.env.DSH_LAUNCH_CMD ||
      '';
    const startupDetectedBinary =
      detectDshLaunchCandidates({ dshHome: target.dshHome, platform: process.platform }).find((c) => c.exists)?.cmd ||
      '';
    const initialLaunchCmd = explicitLaunchCmd || startupDetectedBinary || '';
    const initialLaunchTokens = initialLaunchCmd ? splitCommandString(initialLaunchCmd) : [];
    let daemonRegistration = null;
    if (opts.watchDaemon) {
      daemonRegistration = registerWatchdogDaemon(target.dshHome, { profile: target.profile });
      if (!daemonRegistration.registered) {
        const skipResult = {
          reason: daemonRegistration.reason || 'daemon_not_registered',
          daemonPid: daemonRegistration.daemonPid || null,
        };
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(skipResult)}\n`);
        } else {
          process.stdout.write(`Guard daemon not started: ${skipResult.reason}\n`);
        }
        return 0;
      }
    }
    let activeUi = null;
    let outcome;
    try {
      outcome = await runWatchdogLoop({
        dshHome: target.dshHome,
        profile: target.profile,
        cmdArgs: initialLaunchTokens,
        targetPid: opts.watchDaemon ? 0 : (opts.watchPid !== undefined ? opts.watchPid : 0),
        targetStartedAt: opts.pidStartedAt,
        exitOnCrash: false,
        daemonMode: Boolean(opts.watchDaemon),
        onCrashDetected: async (crash, loopCtx) => {
          const cycleRes = await runCrashRecoveryCycle({
            target,
            crash,
            watchedPid: loopCtx?.targetPid || opts.watchPid || 0,
            watchedStartedAt: loopCtx?.targetStartedAt || opts.pidStartedAt || null,
            explicitLaunchCmd,
            startupDetectedBinary,
            rawLangOpt,
            checkCmd: opts.checkCmd,
            timeoutMs: opts.timeoutMs,
            healthUrl: opts.healthUrl,
            openBrowser: true,
            onUiCreated: (ui) => { activeUi = ui; },
          });
          activeUi = null;
          return cycleRes;
        },
      });
    } catch (err) {
      recordWatchdogError(target.dshHome, `watch loop error: ${err?.message || String(err)}`);
      throw err;
    } finally {
      if (daemonRegistration?.registered) {
        releaseWatchdogDaemon(target.dshHome, daemonRegistration.daemonPid || process.pid);
      }
    }

    if (activeUi) {
      try {
        await activeUi.close();
      } catch {
        // ignore
      }
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(outcome)}\n`);
    }
    return 0;
  }

  if (opts.setup) {
    const ui = await openSetupUi({
      dshHome: target.dshHome,
      profile: target.profile,
      outDir: opts.outDir,
      launchCmd: opts.launchCmd || (opts.cmdArgs.length ? opts.cmdArgs.join(' ') : ''),
      lang: rawLangOpt,
      openBrowser: true,
    });
    process.stdout.write(
      opts.lang === 'en'
        ? `Guard launcher setup UI opened: ${ui.url}\nClose the page or press Done to exit.\n`
        : `启动入口配置界面已打开：${ui.url}\n完成配置并点击「完成退出」即可结束。\n`,
    );
    await ui.waitForClose();
    return 0;
  }

  if (opts.previewUi) {
    const ui = await openRecoveryPreviewDialog({ lang: opts.lang, openBrowser: true });
    process.stdout.write(
      opts.lang === 'en'
        ? `Recovery dialog preview ready: ${ui.url}\nClose the dialog to exit.\n`
        : `恢复弹窗预览已启动：${ui.url}\n关闭弹窗即可退出预览。\n`,
    );
    await ui.waitForAction();
    return 0;
  }

  if (opts.guard) {
    if (opts.cmdArgs.length === 0) {
      process.stderr.write('Error: --guard requires a command after `--`.\n');
      return 1;
    }
    const res = await runGuardMode({
      cmdArgs: opts.cmdArgs,
      dshHome: target.dshHome,
      profile: target.profile,
      checkCmd: opts.checkCmd,
      timeoutMs: opts.timeoutMs,
      healthUrl: opts.healthUrl,
      fromBak: opts.fromBak,
      dryRun: opts.dryRun,
      json: opts.json,
      useUi: opts.ui,
      lang: opts.lang,
    });
    return res.exitCode;
  }

  if (opts.checkCmd) {
    const source = loadSourcePatch({
      profileDir: target.profileDir,
      patchPath: target.patchPath,
      fromBak: opts.fromBak,
    });
    const bundlePlugins = discoverBundlePlugins({
      dshHome: target.dshHome,
      profileDir: target.profileDir,
    });
    if (!source.yaml && bundlePlugins.length === 0) {
      process.stderr.write(`${copy.noPatch(target.patchPath)}\n`);
      return 1;
    }
    const runner = buildProbeRunner({
      cmdArgs: [],
      checkCmd: opts.checkCmd,
      sourceDshHome: target.dshHome,
      profile: target.profile,
      timeoutMs: opts.timeoutMs,
      healthUrl: opts.healthUrl,
    });
    const result = await runAutoBisect({
      yaml: source.yaml,
      bundlePlugins,
      runner,
      onStep: opts.json
        ? undefined
        : ({ stepNumber, maxSteps, enabledCount, disabledCount, ok }) => {
            process.stdout.write(
              `${copy.stepLine(stepNumber, maxSteps, enabledCount, disabledCount, ok)}\n`,
            );
          },
    });
    if (result.outcome !== 'found' || !result.culprit) {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ status: result.outcome || 'unresolved', ...result })}\n`);
      } else if (result.outcome === 'partial') {
        const ids = (result.partialCulpritIds || []).join(', ');
        process.stdout.write(
          opts.lang === 'en'
            ? `\nPartial culprits found (${ids || 'unknown'}), but final startup verification still failed. Original profile left untouched.\n`
            : `\n仅定位到部分嫌疑插件（${ids || '未知'}），但最终启动验证仍未通过，原配置未改动。\n`,
        );
        if (result.probeDiagnostics) {
          process.stdout.write(`\n--- ${opts.lang === 'en' ? 'Probe diagnostics' : '探针诊断摘要'} ---\n${result.probeDiagnostics}\n`);
        }
      } else if (result.outcome === 'baseline_failed') {
        process.stdout.write(
          opts.lang === 'en'
            ? '\nStartup still fails with all third-party plugins disabled. Original profile left untouched.\n'
            : '\n禁用全部第三方插件后仍无法启动，原配置未改动。\n',
        );
        if (result.probeDiagnostics) {
          process.stdout.write(`\n--- ${opts.lang === 'en' ? 'Probe diagnostics' : '探针诊断摘要'} ---\n${result.probeDiagnostics}\n`);
        }
      } else {
        process.stdout.write(`${copy.noCulprit}\n`);
      }
      return 1;
    }
    let backupPath = null;
    if (!opts.dryRun) {
      if (fs.existsSync(target.patchPath)) {
        backupPath = createTimestampedBackup(target.patchPath);
      }
      writeTextFileAtomic(target.patchPath, result.patchedYaml);
    }
    const report = buildIssueReport({
      culprit: result.culprit,
      totalPlugins: result.totalPlugins,
      preservedCount: result.preservedCount,
      history: result.history,
      sourceLabel: source.sourceLabel,
      lang: opts.lang,
    });
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ status: 'fixed', culprit: result.culprit.id, backupPath, report, diff: result.diff })}\n`,
      );
    } else {
      process.stdout.write(
        `${copy.found(result.culprit.id, result.preservedCount, result.totalPlugins)}\n`,
      );
      if (backupPath) process.stdout.write(`${copy.backupSaved(backupPath)}\n`);
      if (opts.dryRun) process.stdout.write(`${copy.dryRunNote}\n`);
      process.stdout.write(`${copy.reportHint}\n${report}\n`);
    }
    return 0;
  }

  printHelp();
  return 0;
}
