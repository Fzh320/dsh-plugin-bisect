import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LAUNCHER_MARKER = 'dsh-plugin-bisect-launcher';

function escapePosixArg(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function escapeCmdArg(value) {
  return `"${String(value).replace(/"/g, '""').replace(/%/g, '%%')}"`;
}

function escapeDesktopExecArg(value) {
  const escaped = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${escaped}"`;
}

function splitCommandString(commandStr) {
  const input = String(commandStr || '').trim();
  if (!input) return ['dsh'];
  const tokens = [];
  let current = '';
  let quote = '';

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens.length ? tokens : ['dsh'];
}

export function detectDesktopDir({
  platform = process.platform,
  homeDir = os.homedir(),
  dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
} = {}) {
  const desktop = path.join(homeDir, 'Desktop');
  if (fs.existsSync(desktop)) {
    return desktop;
  }
  // Fallback when running on headless servers or containers without ~/Desktop
  if (platform === 'linux' && process.env.XDG_DESKTOP_DIR && fs.existsSync(process.env.XDG_DESKTOP_DIR)) {
    return process.env.XDG_DESKTOP_DIR;
  }
  return path.join(dshHome, 'launchers');
}

/**
 * Generates a standalone opt-in guard launcher specification.
 * Never modifies DSH binaries or overwrites the user's original shortcuts.
 */
export function buildGuardLauncherSpec({
  platform = process.platform,
  outDir,
  dshHome,
  profile = 'web',
  launchCmd = 'dsh',
  nodeBin = process.execPath || 'node',
  cliPath = 'npx dsh-plugin-bisect',
  useDirectCli = true,
  useUi = true,
  lang = 'zh',
} = {}) {
  const cmdTokens = Array.isArray(launchCmd)
    ? launchCmd.map(String).filter(Boolean)
    : splitCommandString(launchCmd);
  const resolvedOutDir = outDir || detectDesktopDir({ platform, dshHome });
  const baseArgs = ['--guard'];
  if (useUi) baseArgs.push('--ui');
  if (dshHome) baseArgs.push('--dsh-home', dshHome);
  if (profile) baseArgs.push('--profile', profile);
  if (lang === 'en' || lang === 'zh') baseArgs.push('--lang', lang);
  baseArgs.push('--', ...cmdTokens);

  if (platform === 'win32') {
    const fileName = 'DSH Guard.cmd';
    const commandLine = useDirectCli
      ? [escapeCmdArg(nodeBin), escapeCmdArg(cliPath), ...baseArgs.map(escapeCmdArg)].join(' ')
      : ['npx', 'dsh-plugin-bisect', ...baseArgs.map(escapeCmdArg)].join(' ');
    const lines = [
      '@echo off',
      `rem ${LAUNCHER_MARKER} (standalone opt-in launcher; original DSH shortcut untouched)`,
      'chcp 65001 >nul',
      commandLine,
      'if errorlevel 1 pause',
      '',
    ];
    return {
      platform: 'win32',
      fileName,
      filePath: path.win32.join(resolvedOutDir, fileName),
      executable: false,
      contents: lines.join('\r\n'),
      marker: LAUNCHER_MARKER,
    };
  }

  if (platform === 'darwin') {
    const fileName = 'DSH Guard.command';
    const commandLine = useDirectCli
      ? [escapePosixArg(nodeBin), escapePosixArg(cliPath), ...baseArgs.map(escapePosixArg)].join(' ')
      : ['npx', 'dsh-plugin-bisect', ...baseArgs.map(escapePosixArg)].join(' ');
    const lines = [
      '#!/bin/sh',
      `# ${LAUNCHER_MARKER} (standalone opt-in launcher; original DSH shortcut untouched)`,
      commandLine,
      'STATUS=$?',
      'if [ "$STATUS" -ne 0 ]; then',
      lang === 'en'
        ? '  printf "\\nPress Enter to close..."'
        : '  printf "\\n按回车键关闭窗口..."',
      '  read -r _',
      'fi',
      'exit "$STATUS"',
      '',
    ];
    return {
      platform: 'darwin',
      fileName,
      filePath: path.posix.join(resolvedOutDir, fileName),
      executable: true,
      contents: lines.join('\n'),
      marker: LAUNCHER_MARKER,
    };
  }

  const fileName = 'dsh-guard.desktop';
  const execParts = useDirectCli
    ? [escapeDesktopExecArg(nodeBin), escapeDesktopExecArg(cliPath), ...baseArgs.map(escapeDesktopExecArg)]
    : ['npx', 'dsh-plugin-bisect', ...baseArgs.map(escapeDesktopExecArg)];
  const displayName = lang === 'en' ? 'DSH (Guard)' : 'DSH（防崩守护启动）';
  const comment =
    lang === 'en'
      ? 'Launch DSH with pre-launch plugin bisect guard'
      : '使用启动前插件防崩守护启动 DSH';
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${displayName}`,
    `Comment=${comment}`,
    `Exec=${execParts.join(' ')}`,
    'Terminal=true',
    'Categories=Development;Utility;',
    `X-Created-By=${LAUNCHER_MARKER}`,
    '',
  ];
  return {
    platform: 'linux',
    fileName,
    filePath: path.posix.join(resolvedOutDir, fileName),
    executable: true,
    contents: lines.join('\n'),
    marker: LAUNCHER_MARKER,
  };
}

function isMarkedLauncherFile(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return text.includes(LAUNCHER_MARKER);
  } catch {
    return false;
  }
}

export function getGuardLauncherStatus(options = {}) {
  const spec = buildGuardLauncherSpec(options);
  const exists = fs.existsSync(spec.filePath);
  const managedByBisect = exists ? isMarkedLauncherFile(spec.filePath) : false;
  return {
    platform: spec.platform,
    fileName: spec.fileName,
    filePath: spec.filePath,
    exists,
    managedByBisect,
  };
}

/**
 * Safely creates the opt-in standalone guard launcher file.
 * Refuses to overwrite an unrelated existing file without our marker.
 */
export function createGuardLauncher(options = {}) {
  const spec = buildGuardLauncherSpec(options);
  const dir = path.dirname(spec.filePath);

  if (fs.existsSync(spec.filePath) && !isMarkedLauncherFile(spec.filePath)) {
    return {
      created: false,
      reason: 'unmanaged_file_exists',
      filePath: spec.filePath,
      fileName: spec.fileName,
      platform: spec.platform,
    };
  }

  const alreadyExisted = fs.existsSync(spec.filePath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(spec.filePath, spec.contents, 'utf8');
  if (spec.executable && process.platform !== 'win32') {
    fs.chmodSync(spec.filePath, 0o755);
  }

  return {
    created: true,
    alreadyExisted,
    platform: spec.platform,
    fileName: spec.fileName,
    filePath: spec.filePath,
    contents: spec.contents,
  };
}

/**
 * Safely removes only a launcher created by dsh-plugin-bisect.
 */
export function removeGuardLauncher(options = {}) {
  const spec = buildGuardLauncherSpec(options);
  const targetPath = options.filePath || spec.filePath;

  if (!fs.existsSync(targetPath)) {
    return {
      removed: false,
      reason: 'not_found',
      filePath: targetPath,
    };
  }

  if (!isMarkedLauncherFile(targetPath)) {
    return {
      removed: false,
      reason: 'unmanaged_file',
      filePath: targetPath,
    };
  }

  fs.unlinkSync(targetPath);
  return {
    removed: true,
    filePath: targetPath,
  };
}
