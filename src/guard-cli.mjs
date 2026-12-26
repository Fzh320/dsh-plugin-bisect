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
  runPreflight,
} from './bisect-engine.mjs';
import {
  inspectProbeResult,
  normalizeSpawnInvocation,
  runAutoProbeProcess,
} from './anomaly-detector.mjs';
import { createGuardLauncher, getGuardLauncherStatus, removeGuardLauncher } from './launcher.mjs';
import {
  isSelfBisectPlugin,
  mergeProfilePlugins,
  parseCordisPatch,
  setDisabledPluginsInYaml,
  summarizePatchDiff,
} from './patch-parser.mjs';
import { startRecoveryUiServer } from './recovery-ui.mjs';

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
  const resolvedHome =
    dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const profilesRoot = path.join(resolvedHome, 'profiles');

  let resolvedProfile = profile || '';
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
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirSyncRecursive(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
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
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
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

export function createIsolatedDshHome({ sourceDshHome, profile, yaml }) {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-'));
  const targetProfileDir = path.join(tempHome, 'profiles', profile);
  fs.mkdirSync(targetProfileDir, { recursive: true });

  const sourceProfileDir = path.join(sourceDshHome, 'profiles', profile);
  if (fs.existsSync(sourceProfileDir)) {
    for (const entry of fs.readdirSync(sourceProfileDir, { withFileTypes: true })) {
      if (
        entry.name === PATCH_FILENAME ||
        entry.name.startsWith(BAK_PREFIX) ||
        entry.name === 'logs'
      ) {
        continue;
      }
      const srcPath = path.join(sourceProfileDir, entry.name);
      const destPath = path.join(targetProfileDir, entry.name);
      if (entry.name === 'node_modules' && (entry.isDirectory() || entry.isSymbolicLink())) {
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
      if (entry.isDirectory()) {
        copyDirSyncRecursive(srcPath, destPath);
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  fs.writeFileSync(path.join(targetProfileDir, PATCH_FILENAME), yaml, 'utf8');
  return {
    tempHome,
    cleanup() {
      fs.rmSync(tempHome, { recursive: true, force: true });
    },
  };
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
      };
      const crashLogDirs = resolveCrashLogDirs({
        dshHome: isolated.tempHome,
        cmdArgs,
      });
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
          });
      return {
        ok: result.ok,
        code: result.code,
        reasons: result.reasons,
        summary: result.summary,
        output: result.output,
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
  onStep,
}) {
  const preflight = runPreflight(yaml, errorLog, { extraPlugins: bundlePlugins });
  const mergedEntries = mergeProfilePlugins(preflight.parsed.entries, bundlePlugins);
  const active = mergedEntries.filter((p) => !p.disabled && !isSelfBisectPlugin(p));

  // Fast path: if the startup log explicitly names a single plugin in the patch or bundle,
  // verify disabling just that one first before falling back to full bisect.
  if (preflight.directSuspectIds.length === 1) {
    const suspectId = preflight.directSuspectIds[0];
    const suspectEntry = active.find((p) => p.id === suspectId);
    if (suspectEntry && !suspectEntry.protected) {
      const candidateYaml = setDisabledPluginsInYaml(yaml, [suspectId]);
      const probe = await runner({
        yaml: candidateYaml,
        disabledIds: [suspectId],
        enabledIds: active.filter((p) => p.id !== suspectId).map((p) => p.id),
        stepNumber: 1,
        fastPath: true,
      });
      if (onStep) {
        onStep({
          stepNumber: 1,
          maxSteps: probe.ok ? 1 : maxStepsFor(active.length),
          enabledCount: Math.max(0, active.length - 1),
          disabledCount: 1,
          ok: probe.ok,
          reasons: probe.reasons || [],
          summary: probe.summary || '',
          fastPath: true,
        });
      }
      if (probe.ok) {
        return {
          outcome: 'found',
          culprit: suspectEntry,
          patchedYaml: candidateYaml,
          totalPlugins: active.length,
          preservedCount: active.length - 1,
          history: [
            {
              step: 1,
              verdict: 'fast_path',
              testedEnabledIds: active.filter((p) => p.id !== suspectId).map((p) => p.id),
              testedDisabledIds: [suspectId],
              remainingCount: 1,
            },
          ],
          diff: summarizePatchDiff(yaml, candidateYaml),
          preflight,
        };
      }
    }
  }

  let session = createBisectSession(active);

  if (session.status === 'done' && session.outcome === 'found' && session.culprit) {
    const candidateYaml = setDisabledPluginsInYaml(yaml, [session.culprit.id]);
    return {
      outcome: 'found',
      culprit: session.culprit,
      patchedYaml: candidateYaml,
      totalPlugins: active.length,
      preservedCount: Math.max(0, active.length - 1),
      history: session.history,
      diff: summarizePatchDiff(yaml, candidateYaml),
      preflight,
    };
  }

  while (session.status === 'running') {
    // We disable the second half; if startup still fails, the culprit is in the enabled half.
    const testYaml = setDisabledPluginsInYaml(yaml, session.disabledIds);
    const probe = await runner({
      yaml: testYaml,
      disabledIds: session.disabledIds,
      enabledIds: session.enabledIds,
      stepNumber: session.stepNumber,
      maxSteps: session.maxSteps,
    });

    if (onStep) {
      onStep({
        stepNumber: session.stepNumber,
        maxSteps: session.maxSteps,
        enabledCount: session.enabledIds.length,
        disabledCount: session.disabledIds.length,
        ok: probe.ok,
        reasons: probe.reasons || [],
        summary: probe.summary || '',
      });
    }

    session = probe.ok ? answerGood(session) : answerBad(session);
  }

  if (session.outcome === 'found' && session.culprit) {
    const patchedYaml = setDisabledPluginsInYaml(yaml, [session.culprit.id]);
    return {
      outcome: 'found',
      culprit: session.culprit,
      patchedYaml,
      totalPlugins: active.length,
      preservedCount: Math.max(0, active.length - 1),
      history: session.history,
      diff: summarizePatchDiff(yaml, patchedYaml),
      preflight,
    };
  }

  return {
    outcome: session.outcome || 'no_culprit',
    culprit: null,
    patchedYaml: yaml,
    totalPlugins: active.length,
    preservedCount: active.length,
    history: session.history,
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

    if (!json && useUi) {
      const errorLog = initialErrorLog;
      const ui = await startRecoveryUiServer({
        lang,
        sourceLabel: source.sourceLabel,
        usedBackup: source.usedBackup,
        errorExcerpt: errorLog || initialVerdict.summary || `Exit code ${initial.code}`,
        openBrowser,
        onAutoBisect: async ({ onStep }) => {
          if (!source.yaml && bundlePlugins.length === 0) {
            return { culprit: null };
          }
          const result = await runAutoBisect({
            yaml: source.yaml,
            bundlePlugins,
            runner,
            errorLog,
            onStep,
          });
          if (result.outcome !== 'found' || !result.culprit) {
            return { culprit: null };
          }
          let backupPath = null;
          if (!dryRun) {
            fs.mkdirSync(target.profileDir, { recursive: true });
            if (fs.existsSync(target.patchPath)) {
              backupPath = createTimestampedBackup(target.patchPath);
            }
            fs.writeFileSync(target.patchPath, result.patchedYaml, 'utf8');
          }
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
            preservedCount: result.preservedCount,
            totalPlugins: result.totalPlugins,
            diffPreview: buildDiffPreview(source.yaml, result.patchedYaml),
            report,
            backupPath: backupPath || '',
          };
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
      if (state.culprit) {
        return {
          exitCode: 0,
          action: dryRun ? 'dry_run' : 'disabled_culprit',
          culprit: state.culprit,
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
        io.write(JSON.stringify({ status: 'unresolved', action: 'none', fallbackRecommended: true, ...result }));
      } else {
        io.write(copy.noCulprit);
        if (copy.fallbackHint) io.write(copy.fallbackHint);
      }
      return { exitCode: initial.code, action: 'unresolved', result };
    }

    let backupPath = null;
    if (!dryRun) {
      fs.mkdirSync(target.profileDir, { recursive: true });
      if (fs.existsSync(target.patchPath)) {
        backupPath = createTimestampedBackup(target.patchPath);
      }
      fs.writeFileSync(target.patchPath, result.patchedYaml, 'utf8');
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
  };
}

export function parseArgs(argv) {
  const options = {
    guard: false,
    doctor: false,
    restore: false,
    installLauncher: false,
    removeLauncher: false,
    fromBak: false,
    dryRun: false,
    json: false,
    ui: false,
    previewUi: false,
    help: false,
    lang: 'zh',
    dshHome: '',
    profile: '',
    checkCmd: '',
    healthUrl: '',
    timeoutMs: 15000,
    launchCmd: '',
    outDir: '',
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
    else if (arg === '--doctor') options.doctor = true;
    else if (arg === '--restore') options.restore = true;
    else if (arg === '--install-launcher') options.installLauncher = true;
    else if (arg === '--remove-launcher') options.removeLauncher = true;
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
    else if (arg === '--launch-cmd' && argv[i + 1]) options.launchCmd = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) options.outDir = argv[++i];
  }

  return options;
}

function printHelp() {
  process.stdout.write(`dsh-plugin-bisect - Zero-dependency pre-launch crash guard & autonomous plugin bisector for DSH

Usage:
  dsh-plugin-bisect --guard [--ui | --no-ui] [--health-url <url>] [--timeout-ms <ms>] -- <dsh launch command...>
  dsh-plugin-bisect --doctor [--dsh-home <dir>] [--profile <name>] [--json]
  dsh-plugin-bisect --preview-ui [--lang zh|en]
  dsh-plugin-bisect --install-launcher [--launch-cmd "<cmd>"] [--out-dir <dir>]
  dsh-plugin-bisect --remove-launcher [--out-dir <dir>]
  dsh-plugin-bisect --check "<probe command>" [--health-url <url>] [--timeout-ms <ms>] [--from-bak] [--dry-run]
  dsh-plugin-bisect --restore [--dsh-home <dir>] [--profile <name>]

Options:
  --guard             Wrap DSH launch; silent on exit 0, runs autonomous bisect on crash
  --doctor            Inspect DSH profile, bundles, backups, crash-*-host.log & launcher (read-only)
  --ui                Open local loopback crash-recovery popup dialog on failure
  --no-ui             Use terminal recovery menu even when invoked with --ui
  --preview-ui        Launch an interactive preview of the recovery popup dialog (safe mock data)
  --health-url <url>  Autonomous HTTP health probe (verifies 2xx, non-empty body, no fatal markers)
  --timeout-ms <ms>   Startup/probe timeout before treating a hang as failure (default: 15000)
  --install-launcher  Create a separate opt-in guard shortcut (never touches original DSH)
  --remove-launcher   Remove only the guard shortcut created by dsh-plugin-bisect
  --launch-cmd <cmd>  DSH launch command used inside the generated launcher (default: dsh)
  --out-dir <dir>     Output directory for the generated launcher (defaults to Desktop)
  --check <cmd>       Probe command used in isolated temp DSH_HOME copies
  --from-bak          Rescue plugins/settings from newest cordis.patch.yml.bak-*
  --restore           Restore the newest cordis.patch.yml.bak-* backup
  --dsh-home <dir>    Override $DSH_HOME (defaults to $DSH_HOME or ~/.dsh)
  --profile <name>    Override profile name (auto-detects web/default)
  --dry-run           Preview culprit & report without modifying real config
  --json              Print machine-readable JSON result
  --lang zh|en        Output language (default: zh)
  -h, --help          Show this help text
`);
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }

  const target = detectDshProfile({ dshHome: opts.dshHome, profile: opts.profile });
  const copy = getCopy(opts.lang);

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

  if (opts.previewUi) {
    const sampleError =
      'dsh desktop host exited with 1: demo-crash-plugin: intentional crash for dsh-plugin-bisect demo\n' +
      '诊断报告：\n' +
      'E:\\dsh-clean\\electron-userdata\\logs\\crash-2026-12-25T20-09-28-286Z-host.log';
    const ui = await startRecoveryUiServer({
      lang: opts.lang,
      sourceLabel: 'cordis.patch.yml (preview)',
      usedBackup: false,
      errorExcerpt: sampleError,
      previewMode: true,
      openBrowser: true,
      onAutoBisect: async ({ onStep }) => {
        const delay = (ms) => new Promise((r) => setTimeout(r, ms));
        onStep({ stepNumber: 1, maxSteps: 1, enabledCount: 7, disabledCount: 1, ok: true, reasons: [], fastPath: true });
        await delay(320);
        return {
          culprit: 'demo-crash-plugin',
          preservedCount: 7,
          totalPlugins: 8,
          diffPreview: [
            '    - id: demo-crash-plugin',
            "      name: 'demo-crash-plugin'",
            '+     disabled: true',
          ].join('\n'),
          report: buildIssueReport({
            culprit: { id: 'demo-crash-plugin', name: 'demo-crash-plugin' },
            totalPlugins: 8,
            preservedCount: 7,
            history: [{ step: 1 }],
            errorLog: sampleError,
            sourceLabel: 'cordis.patch.yml (preview)',
            lang: opts.lang,
          }),
          backupPath: 'cordis.patch.yml.bak-preview',
        };
      },
      onRestore: async () => ({ restored: true, backupPath: 'cordis.patch.yml.bak-preview' }),
    });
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
      process.stdout.write(`${copy.noCulprit}\n`);
      return 1;
    }
    let backupPath = null;
    if (!opts.dryRun) {
      if (fs.existsSync(target.patchPath)) {
        backupPath = createTimestampedBackup(target.patchPath);
      }
      fs.writeFileSync(target.patchPath, result.patchedYaml, 'utf8');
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
