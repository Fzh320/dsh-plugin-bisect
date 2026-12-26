import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LAUNCHER_MARKER = 'dsh-plugin-bisect-launcher';
export const AUTOSTART_MARKER = 'dsh-plugin-bisect-autostart';
const DEFAULT_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'dsh-plugin-bisect.mjs',
);

function joinDirAndFile(dir, file) {
  const s = String(dir || '');
  return /^[A-Za-z]:[\\/]/.test(s) || s.includes('\\')
    ? path.win32.join(s, file)
    : path.posix.join(s, file);
}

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

export function splitCommandString(commandStr) {
  const input = String(commandStr || '').trim();
  if (!input) return ['dsh'];

  // Preserve unquoted Windows/macOS executable paths with spaces (e.g. E:\Program Files\DeepSeek Harness.exe)
  if (!input.startsWith('"') && !input.startsWith("'")) {
    if (fs.existsSync(input)) {
      return [input];
    }
    const exeMatch = /^((?:[A-Za-z]:[\\/]|\/)[^\n"']*?\.(?:exe|cmd|bat|com))(?:\s+(.*))?$/i.exec(input);
    if (exeMatch) {
      const rest = exeMatch[2] ? splitCommandString(exeMatch[2]) : [];
      return [exeMatch[1], ...rest];
    }
  }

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
 * Safely scans common DSH desktop / CLI paths on disk so the setup UI can offer
 * one-click path fill without touching or modifying any installation files.
 */
export function detectDshLaunchCandidates({
  platform = process.platform,
  dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  cwd = process.cwd(),
  execPath = process.execPath,
  logText = '',
} = {}) {
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (cmd, labelZh, labelEn, exists = false) => {
    const clean = String(cmd || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    candidates.push({ cmd: clean, labelZh, labelEn, exists });
  };

  if (process.env.DSH_LAUNCH_CMD) {
    pushCandidate(process.env.DSH_LAUNCH_CMD, '环境变量 DSH_LAUNCH_CMD', 'Env DSH_LAUNCH_CMD', true);
  }

  const probePaths = [];
  const homeParent = dshHome ? path.dirname(path.resolve(dshHome)) : '';

  const binNames =
    platform === 'win32'
      ? ['DeepSeek Harness.exe']
      : platform === 'darwin'
        ? ['DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', 'DeepSeek Harness']
        : ['deepseek-harness', 'DeepSeek Harness'];

  if (execPath) {
    const execBase = path.basename(execPath).toLowerCase();
    if (execBase.includes('deepseek') || execBase.includes('dsh')) {
      probePaths.push(execPath);
    }
    const execDir = path.dirname(execPath);
    for (const binName of binNames) {
      probePaths.push(path.join(execDir, binName));
    }
  }

  if (logText) {
    const asarRegex = /file:\/\/\/([A-Za-z]:\/[^\s)'"]+?|(?!\/?[A-Za-z]:)[^\s)'"]+?)\/resources\/app\.asar/gi;
    let m;
    while ((m = asarRegex.exec(String(logText))) !== null) {
      let decoded = m[1];
      try {
        decoded = decodeURIComponent(m[1]);
      } catch {
        // keep raw path segment if URI percent-encoding is malformed
      }
      const appDir =
        platform === 'win32'
          ? decoded.replace(/\//g, '\\')
          : decoded.startsWith('/')
            ? decoded
            : `/${decoded}`;
      for (const binName of binNames) {
        probePaths.push(path.join(appDir, binName));
      }
      if (platform === 'darwin') {
        const contentsDir = path.dirname(appDir);
        probePaths.push(path.join(contentsDir, 'MacOS', 'DeepSeek Harness'));
      }
    }
  }

  if (platform === 'win32') {
    if (homeParent) probePaths.push(path.join(homeParent, 'DeepSeek Harness.exe'));
    if (cwd) probePaths.push(path.join(cwd, 'DeepSeek Harness.exe'));
    if (process.env.LOCALAPPDATA) {
      probePaths.push(
        path.join(process.env.LOCALAPPDATA, 'Programs', 'deepseek-harness', 'DeepSeek Harness.exe'),
        path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
      );
    }
    if (process.env.ProgramFiles) {
      probePaths.push(path.join(process.env.ProgramFiles, 'DeepSeek Harness', 'DeepSeek Harness.exe'));
    }
  } else if (platform === 'darwin') {
    probePaths.push(
      '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      path.join(os.homedir(), 'Applications', 'DeepSeek Harness.app', 'Contents', 'MacOS', 'DeepSeek Harness'),
    );
  } else {
    if (homeParent) probePaths.push(path.join(homeParent, 'deepseek-harness'));
    probePaths.push('/usr/local/bin/dsh', '/opt/DeepSeek Harness/deepseek-harness');
  }

  for (const fullPath of probePaths) {
    try {
      if (fs.existsSync(fullPath)) {
        pushCandidate(fullPath, '本机已检测到桌面客户端', 'Detected desktop binary', true);
      }
    } catch {
      // ignore permission errors
    }
  }

  pushCandidate('dsh web', '默认 Web 模式启动命令', 'Default Web launch command', false);
  return candidates;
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
  cliPath = DEFAULT_CLI_PATH,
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
      filePath: joinDirAndFile(resolvedOutDir, fileName),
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
      filePath: joinDirAndFile(resolvedOutDir, fileName),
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
    filePath: joinDirAndFile(resolvedOutDir, fileName),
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

export function detectAutoStartDir({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  if (platform === 'win32') {
    const appData = env.APPDATA || path.win32.join(homeDir, 'AppData', 'Roaming');
    return path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  }
  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'LaunchAgents');
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.posix.join(homeDir, '.config');
  return path.posix.join(xdgConfig, 'autostart');
}

export function buildAutoStartSpec({
  platform = process.platform,
  autoStartDir,
  dshHome,
  profile = 'web',
  nodeBin = process.execPath || 'node',
  cliPath = DEFAULT_CLI_PATH,
  lang = 'auto',
} = {}) {
  const dir = autoStartDir || detectAutoStartDir({ platform });
  const args = ['--watch-daemon'];
  if (dshHome) args.push('--dsh-home', dshHome);
  if (profile) args.push('--profile', profile);
  if (lang === 'en' || lang === 'zh') args.push('--lang', lang);

  if (platform === 'win32') {
    const fileName = 'DSH Guard Autostart.cmd';
    const cmdLine = [escapeCmdArg(nodeBin), escapeCmdArg(cliPath), ...args.map(escapeCmdArg)].join(' ');
    const lines = [
      '@echo off',
      `rem ${AUTOSTART_MARKER}`,
      'set ELECTRON_RUN_AS_NODE=1',
      `start "" /b /min ${cmdLine}`,
      '',
    ];
    return {
      platform: 'win32',
      fileName,
      filePath: joinDirAndFile(dir, fileName),
      executable: false,
      contents: lines.join('\r\n'),
      marker: AUTOSTART_MARKER,
    };
  }

  if (platform === 'darwin') {
    const fileName = 'com.dsh-plugin-bisect.guard.plist';
    const plistArgs = [nodeBin, cliPath, ...args]
      .map((a) => `    <string>${String(a).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`)
      .join('\n');
    const contents = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<!-- ${AUTOSTART_MARKER} -->`,
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key><string>com.dsh-plugin-bisect.guard</string>',
      '  <key>ProgramArguments</key>',
      '  <array>',
      plistArgs,
      '  </array>',
      '  <key>EnvironmentVariables</key>',
      '  <dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>',
      '  <key>RunAtLoad</key><true/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    return {
      platform: 'darwin',
      fileName,
      filePath: joinDirAndFile(dir, fileName),
      executable: false,
      contents,
      marker: AUTOSTART_MARKER,
    };
  }

  const fileName = 'dsh-guard-autostart.desktop';
  const execParts = [escapeDesktopExecArg(nodeBin), escapeDesktopExecArg(cliPath), ...args.map(escapeDesktopExecArg)];
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=DSH Crash Guard',
    `Exec=env ELECTRON_RUN_AS_NODE=1 ${execParts.join(' ')}`,
    'Hidden=false',
    'NoDisplay=true',
    'X-GNOME-Autostart-enabled=true',
    `X-Created-By=${AUTOSTART_MARKER}`,
    '',
  ];
  return {
    platform: 'linux',
    fileName,
    filePath: joinDirAndFile(dir, fileName),
    executable: false,
    contents: lines.join('\n'),
    marker: AUTOSTART_MARKER,
  };
}

function isMarkedAutoStartFile(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    return fs.readFileSync(filePath, 'utf8').includes(AUTOSTART_MARKER);
  } catch {
    return false;
  }
}

export function getAutoStartStatus(options = {}) {
  const spec = buildAutoStartSpec(options);
  const exists = fs.existsSync(spec.filePath);
  const managedByBisect = exists ? isMarkedAutoStartFile(spec.filePath) : false;
  return {
    platform: spec.platform,
    fileName: spec.fileName,
    filePath: spec.filePath,
    exists,
    managedByBisect,
    enabled: Boolean(exists && managedByBisect),
  };
}

export function enableAutoStart(options = {}) {
  const spec = buildAutoStartSpec(options);
  const dir = path.dirname(spec.filePath);
  if (fs.existsSync(spec.filePath) && !isMarkedAutoStartFile(spec.filePath)) {
    return {
      enabled: false,
      reason: 'unmanaged_file_exists',
      filePath: spec.filePath,
    };
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(spec.filePath, spec.contents, 'utf8');
  return {
    enabled: true,
    filePath: spec.filePath,
    fileName: spec.fileName,
    platform: spec.platform,
  };
}

export function disableAutoStart(options = {}) {
  const spec = buildAutoStartSpec(options);
  const targetPath = options.filePath || spec.filePath;
  if (!fs.existsSync(targetPath)) {
    return { disabled: true, removed: false, reason: 'not_found', filePath: targetPath };
  }
  if (!isMarkedAutoStartFile(targetPath)) {
    return { disabled: false, removed: false, reason: 'unmanaged_file', filePath: targetPath };
  }
  fs.unlinkSync(targetPath);
  return { disabled: true, removed: true, filePath: targetPath };
}

