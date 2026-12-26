import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  buildGuardLauncherSpec,
  createGuardLauncher,
  detectDesktopDir,
  detectDshLaunchCandidates,
  getGuardLauncherStatus,
  removeGuardLauncher,
} from './launcher.mjs';
import { openLocalUrl } from './recovery-ui.mjs';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function normalizePlatform(value) {
  if (value === 'win32' || value === 'darwin' || value === 'linux') return value;
  return process.platform === 'darwin' || process.platform === 'win32'
    ? process.platform
    : 'linux';
}

export function renderSetupDialogHtml({
  token = '',
  lang = 'zh',
  initialState = {},
} = {}) {
  const isEn = lang === 'en';
  const title = isEn
    ? 'dsh-plugin-bisect · Guard Launcher Setup'
    : 'dsh-plugin-bisect · 启动入口配置';
  const bootstrap = safeJsonForScript({ token, lang, initialState });

  return `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --canvas: #f8fafc;
      --surface: #ffffff;
      --subtle: #f8fafc;
      --hover: #f1f5f9;
      --border: #e2e8f0;
      --divider: #f1f5f9;
      --ink: #0f172a;
      --ink-secondary: #475569;
      --ink-code: #334155;
      --ink-muted: #64748b;
      --emerald: #059669;
      --emerald-bg: #ecfdf5;
      --emerald-border: #a7f3d0;
      --emerald-text: #065f46;
      --amber: #d97706;
      --crimson: #dc2626;
      --crimson-bg: #fef2f2;
      --crimson-border: #fecaca;
      --crimson-text: #991b1b;
      --btn-primary-bg: #0f172a;
      --btn-primary-fg: #ffffff;
      --btn-primary-hover: #1e293b;
      --shadow: 0 18px 42px -12px rgba(15, 23, 42, 0.1);
      --mono: "JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, SFMono-Regular, Menlo, monospace;
      --sans: "Plus Jakarta Sans", "PingFang SC", "Microsoft YaHei UI", -apple-system, BlinkMacSystemFont, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --canvas: #0b1120;
        --surface: #0f172a;
        --subtle: #111c33;
        --hover: #1e293b;
        --border: #25334d;
        --divider: #1e293b;
        --ink: #f1f5f9;
        --ink-secondary: #cbd5e1;
        --ink-code: #e2e8f0;
        --ink-muted: #94a3b8;
        --emerald: #34d399;
        --emerald-bg: rgba(16, 185, 129, 0.12);
        --emerald-border: rgba(52, 211, 153, 0.35);
        --emerald-text: #a7f3d0;
        --amber: #fbbf24;
        --crimson: #f87171;
        --crimson-bg: rgba(220, 38, 38, 0.14);
        --crimson-border: rgba(248, 113, 113, 0.35);
        --crimson-text: #fecaca;
        --btn-primary-bg: #f1f5f9;
        --btn-primary-fg: #0f172a;
        --btn-primary-hover: #e2e8f0;
        --shadow: 0 22px 48px -12px rgba(2, 6, 23, 0.6);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: var(--canvas);
      color: var(--ink);
      font-family: var(--sans);
      -webkit-font-smoothing: antialiased;
    }
    .panel {
      width: 100%;
      max-width: 680px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      overflow: hidden;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 46px;
      padding: 0 14px 0 20px;
      border-bottom: 1px solid var(--divider);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13.5px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    .topbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .meta {
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--ink-muted);
    }
    .win-close {
      appearance: none;
      border: none;
      background: transparent;
      width: 28px;
      height: 28px;
      border-radius: 6px;
      color: var(--ink-muted);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .win-close:hover { background: var(--hover); color: var(--ink); }
    .body { padding: 22px 24px; }
    h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.015em;
      line-height: 1.35;
    }
    .subhint {
      margin: 6px 0 0;
      font-size: 13.5px;
      line-height: 1.55;
      color: var(--ink-secondary);
    }
    .summary {
      margin-top: 16px;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
      padding: 12px 0;
      border-top: 1px solid var(--divider);
      border-bottom: 1px solid var(--divider);
      font-variant-numeric: tabular-nums;
    }
    .stat-label { font-size: 11.5px; color: var(--ink-muted); }
    .stat-val {
      margin-top: 3px;
      font-family: var(--mono);
      font-size: 13px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ok { color: var(--emerald); }
    .warn { color: var(--amber); }
    .form-grid {
      margin-top: 16px;
      display: grid;
      gap: 12px;
    }
    .row-between {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .segmented {
      display: inline-flex;
      padding: 2px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--subtle);
    }
    .seg-btn {
      appearance: none;
      border: none;
      background: transparent;
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 500;
      color: var(--ink-muted);
      cursor: pointer;
    }
    .seg-btn.active {
      background: var(--surface);
      color: var(--ink);
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.18);
    }
    .field label {
      display: block;
      font-size: 12px;
      font-weight: 500;
      color: var(--ink-secondary);
      margin-bottom: 5px;
    }
    .input {
      width: 100%;
      padding: 8px 11px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--subtle);
      color: var(--ink);
      font-family: var(--mono);
      font-size: 12.5px;
      outline: none;
    }
    .input:focus {
      background: var(--surface);
      border-color: var(--ink);
    }
    .candidates {
      margin-top: 6px;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .cand-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink-secondary);
      border-radius: 6px;
      padding: 4px 9px;
      font-size: 11.5px;
      cursor: pointer;
    }
    .cand-btn:hover { background: var(--hover); color: var(--ink); }
    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      color: var(--ink-secondary);
      cursor: pointer;
    }
    .feedback {
      margin-top: 14px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--emerald-border);
      background: var(--emerald-bg);
      color: var(--emerald-text);
      font-size: 12.5px;
      line-height: 1.5;
    }
    .feedback.err {
      border-color: var(--crimson-border);
      background: var(--crimson-bg);
      color: var(--crimson-text);
    }
    .preview-box {
      margin-top: 14px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--subtle);
      overflow: hidden;
    }
    .preview-head {
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--ink-secondary);
      word-break: break-all;
    }
    .preview-code {
      margin: 0;
      padding: 10px 12px;
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.55;
      color: var(--ink-code);
      white-space: pre-wrap;
      word-break: break-all;
    }
    .footer {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 14px 20px;
      background: var(--subtle);
      border-top: 1px solid var(--divider);
    }
    .btn-group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .btn {
      appearance: none;
      cursor: pointer;
      padding: 8px 14px;
      border-radius: 8px;
      font-family: var(--sans);
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      transition: background-color 0.14s ease, border-color 0.14s ease;
    }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-primary { background: var(--btn-primary-bg); color: var(--btn-primary-fg); border: 1px solid var(--btn-primary-bg); }
    .btn-primary:hover:not(:disabled) { background: var(--btn-primary-hover); border-color: var(--btn-primary-hover); }
    .btn-secondary { background: var(--surface); color: var(--ink-code); border: 1px solid var(--border); }
    .btn-secondary:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
    .btn-ghost { background: transparent; color: var(--ink-muted); border: 1px solid transparent; padding: 8px 10px; }
    .btn-ghost:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
    @media (max-width: 560px) {
      .summary { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <main class="panel" id="app" aria-live="polite"></main>
  <script>
    const BOOT = ${bootstrap};
    let state = BOOT.initialState || {};
    const lang = BOOT.lang === 'en' ? 'en' : 'zh';
    const zh = {
      title: '启动入口与守护配置',
      subtitle: '不改动 DSH 原程序与原快捷方式，只额外生成独立的守护启动入口；平时无感透传，崩溃时自动弹出二分恢复窗口。',
      sProfile: '当前配置集',
      sPlugins: '可排查插件 / 备份',
      sLauncher: '守护入口状态',
      installedOk: '已生成受保护入口',
      notInstalled: '尚未生成',
      platformLabel: '目标平台',
      cmdLabel: 'DSH 启动命令或桌面可执行文件路径',
      outLabel: '入口写入目录（默认桌面）',
      uiToggle: '崩溃时自动弹出图形恢复窗口（--ui）',
      targetPrefix: '目标文件：',
      btnCreate: '创建 / 更新防崩启动入口',
      btnRemove: '移除入口',
      btnRestore: '恢复最近 .bak 备份',
      btnTestPopup: '预览崩溃弹窗',
      btnClose: '完成退出',
      closedTitle: '配置向导已关闭',
      closedSub: '你可以关闭此浏览器标签页。',
      noBackup: '无备份',
      pluginsUnit: '个插件',
    };
    const en = {
      title: 'Guard Launcher Setup',
      subtitle: 'Never modifies DSH binaries or your original shortcut. Creates an opt-in guard launcher that passes through silently unless DSH crashes.',
      sProfile: 'Profile',
      sPlugins: 'Plugins / Latest backup',
      sLauncher: 'Guard launcher status',
      installedOk: 'Created & protected',
      notInstalled: 'Not created yet',
      platformLabel: 'Platform',
      cmdLabel: 'DSH launch command or desktop executable path',
      outLabel: 'Output directory (defaults to Desktop)',
      uiToggle: 'Open graphical crash recovery dialog on crash (--ui)',
      targetPrefix: 'Target file: ',
      btnCreate: 'Create / Update Guard Launcher',
      btnRemove: 'Remove launcher',
      btnRestore: 'Restore latest backup',
      btnTestPopup: 'Preview recovery popup',
      btnClose: 'Done',
      closedTitle: 'Setup wizard closed',
      closedSub: 'You may close this browser tab.',
      noBackup: 'none',
      pluginsUnit: 'plugins',
    };
    const t = lang === 'en' ? en : zh;
    let form = {
      platform: state.platform || 'win32',
      launchCmd: state.launchCmd || 'dsh web',
      outDir: state.outDir || '',
      useUi: state.useUi !== false,
    };
    let closed = false;

    function esc(v) {
      return String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    async function callApi(path, body) {
      const res = await fetch(path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Bisect-Token': BOOT.token,
        },
        body: JSON.stringify(body || {}),
      });
      if (res.ok) {
        state = await res.json();
        render();
      }
    }

    function render() {
      const el = document.getElementById('app');
      if (closed) {
        el.innerHTML =
          '<div class="topbar"><div class="brand">dsh-plugin-bisect</div><div class="topbar-right"><span class="meta">127.0.0.1</span></div></div>' +
          '<section class="body"><h1>' + esc(t.closedTitle) + '</h1><p class="subhint">' + esc(t.closedSub) + '</p></section>';
        return;
      }

      const doctor = state.doctor || {};
      const launcher = state.launcher || {};
      const candidates = state.candidates || [];
      const feedback = state.feedback || null;
      const preview = state.preview || {};

      const candHtml = candidates.map((c, idx) =>
        '<button type="button" class="cand-btn" data-cand="' + idx + '">' +
        esc((lang === 'en' ? c.labelEn : c.labelZh) + ': ' + c.cmd) +
        '</button>'
      ).join('');

      const statusText = launcher.exists
        ? (launcher.managedByBisect ? t.installedOk : 'Existing unmanaged file')
        : t.notInstalled;

      el.innerHTML =
        '<div class="topbar">' +
          '<div class="brand">' +
            '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' +
              '<circle cx="8" cy="8" r="7" fill="' + (launcher.exists ? '#059669' : '#0f172a') + '"/>' +
              '<path d="M5 8.2L7 10.2L11 6" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
            '</svg>' +
            '<span>dsh-plugin-bisect · v' + esc(state.version || '0.4.4') + '</span>' +
          '</div>' +
          '<div class="topbar-right">' +
            '<span class="meta">127.0.0.1 · setup</span>' +
            '<button class="win-close" id="btnCloseTop" aria-label="Close">✕</button>' +
          '</div>' +
        '</div>' +
        '<section class="body">' +
          '<h1>' + esc(t.title) + '</h1>' +
          '<p class="subhint">' + esc(t.subtitle) + '</p>' +
          '<div class="summary">' +
            '<div><div class="stat-label">' + esc(t.sProfile) + '</div><div class="stat-val">' + esc(doctor.profile || 'web') + '</div></div>' +
            '<div><div class="stat-label">' + esc(t.sPlugins) + '</div><div class="stat-val">' + esc((doctor.activePluginCount ?? 0) + ' ' + t.pluginsUnit + ' / ' + (doctor.latestBackupName || t.noBackup)) + '</div></div>' +
            '<div><div class="stat-label">' + esc(t.sLauncher) + '</div><div class="stat-val ' + (launcher.exists ? 'ok' : 'warn') + '">' + esc(statusText) + '</div></div>' +
          '</div>' +
          '<div class="form-grid">' +
            '<div class="row-between">' +
              '<span style="font-size:12px;font-weight:500;color:#475569">' + esc(t.platformLabel) + '</span>' +
              '<div class="segmented" role="group" aria-label="' + esc(t.platformLabel) + '">' +
                ['win32', 'darwin', 'linux'].map((p) => {
                  const lbl = p === 'win32' ? 'Windows' : p === 'darwin' ? 'macOS' : 'Linux';
                  return '<button type="button" class="seg-btn ' + (form.platform === p ? 'active' : '') + '" data-plat="' + p + '">' + lbl + '</button>';
                }).join('') +
              '</div>' +
            '</div>' +
            '<div class="field">' +
              '<label for="launchCmdInput">' + esc(t.cmdLabel) + '</label>' +
              '<input id="launchCmdInput" class="input" type="text" value="' + esc(form.launchCmd) + '" />' +
              (candidates.length ? '<div class="candidates">' + candHtml + '</div>' : '') +
            '</div>' +
            '<div class="field">' +
              '<label for="outDirInput">' + esc(t.outLabel) + '</label>' +
              '<input id="outDirInput" class="input" type="text" value="' + esc(form.outDir) + '" />' +
            '</div>' +
            '<label class="checkbox-row">' +
              '<input id="useUiCheck" type="checkbox" ' + (form.useUi ? 'checked' : '') + ' />' +
              '<span>' + esc(t.uiToggle) + '</span>' +
            '</label>' +
          '</div>' +
          (feedback ? '<div class="feedback ' + (feedback.ok ? '' : 'err') + '">' + esc(feedback.message) + '</div>' : '') +
          '<div class="preview-box">' +
            '<div class="preview-head">' + esc(t.targetPrefix + (preview.filePath || launcher.filePath || '')) + '</div>' +
            '<pre class="preview-code">' + esc(preview.contents || '') + '</pre>' +
          '</div>' +
        '</section>' +
        '<footer class="footer">' +
          '<div class="btn-group">' +
            '<button type="button" class="btn btn-ghost" id="btnClose">' + esc(t.btnClose) + '</button>' +
            '<button type="button" class="btn btn-secondary" id="btnRestore"' + (doctor.latestBackupName ? '' : ' disabled') + '>' + esc(t.btnRestore) + '</button>' +
            '<button type="button" class="btn btn-secondary" id="btnTestPopup">' + esc(t.btnTestPopup) + '</button>' +
          '</div>' +
          '<div class="btn-group">' +
            '<button type="button" class="btn btn-secondary" id="btnRemove"' + (launcher.exists && launcher.managedByBisect ? '' : ' disabled') + '>' + esc(t.btnRemove) + '</button>' +
            '<button type="button" class="btn btn-primary" id="btnCreate">' + esc(t.btnCreate) + '</button>' +
          '</div>' +
        '</footer>';

      const launchInput = document.getElementById('launchCmdInput');
      const outInput = document.getElementById('outDirInput');
      const uiCheck = document.getElementById('useUiCheck');

      if (launchInput) launchInput.oninput = (e) => { form.launchCmd = e.target.value; };
      if (outInput) outInput.oninput = (e) => { form.outDir = e.target.value; };
      if (uiCheck) uiCheck.onchange = (e) => {
        form.useUi = e.target.checked;
        callApi('/api/preview', form);
      };

      el.querySelectorAll('[data-plat]').forEach((btn) => {
        btn.onclick = () => {
          form.platform = btn.getAttribute('data-plat');
          callApi('/api/preview', form);
        };
      });
      el.querySelectorAll('[data-cand]').forEach((btn) => {
        btn.onclick = () => {
          const idx = Number(btn.getAttribute('data-cand'));
          if (candidates[idx]) {
            form.launchCmd = candidates[idx].cmd;
            callApi('/api/preview', form);
          }
        };
      });

      document.getElementById('btnCreate').onclick = () => callApi('/api/install-launcher', form);
      document.getElementById('btnRemove').onclick = () => callApi('/api/remove-launcher', form);
      document.getElementById('btnRestore').onclick = () => callApi('/api/restore', form);
      document.getElementById('btnTestPopup').onclick = () => callApi('/api/preview-recovery', {});
      document.getElementById('btnClose').onclick = async () => {
        await fetch('/api/close', { method: 'POST', headers: { 'X-Bisect-Token': BOOT.token } });
        closed = true;
        render();
      };
      document.getElementById('btnCloseTop').onclick = () => document.getElementById('btnClose').click();
    }

    render();
  </script>
</body>
</html>`;
}

/**
 * Starts a loopback-only (127.0.0.1) CSRF-protected interactive Guard Setup UI server.
 * Lets users configure their real DSH command/exe and create or remove the opt-in
 * desktop guard launcher without terminal typing.
 */
export async function startSetupUiServer({
  dshHome,
  profile,
  outDir = '',
  launchCmd = '',
  lang = 'zh',
  platform = process.platform,
  openBrowser = true,
  cliPath,
  version = '0.4.4',
  getDoctorSummary,
  buildLauncherPreview = buildGuardLauncherSpec,
  onRestoreBackup,
  onOpenRecoveryPreview,
} = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  const resolvedPlatform = normalizePlatform(platform);
  const candidates = detectDshLaunchCandidates({ platform: resolvedPlatform, dshHome });
  const initialCmd =
    launchCmd ||
    candidates.find((c) => c.exists)?.cmd ||
    candidates[0]?.cmd ||
    'dsh web';
  const defaultOutDir = outDir || detectDesktopDir({ platform: resolvedPlatform, dshHome });

  const currentPrefs = {
    platform: resolvedPlatform,
    launchCmd: initialCmd,
    outDir: defaultOutDir,
    useUi: true,
  };

  let feedback = null;

  const computeState = () => {
    const doctor = getDoctorSummary ? getDoctorSummary() : {
      profile: profile || 'web',
      activePluginCount: 0,
      latestBackup: null,
    };
    const latestBackupName = doctor.latestBackup ? path.basename(doctor.latestBackup) : null;
    const launcher = getGuardLauncherStatus({
      platform: currentPrefs.platform,
      outDir: currentPrefs.outDir || defaultOutDir,
      dshHome,
      profile: doctor.profile || profile || 'web',
      launchCmd: currentPrefs.launchCmd,
      useUi: currentPrefs.useUi,
      cliPath,
      lang,
    });
    const preview = buildLauncherPreview
      ? buildLauncherPreview({
          platform: currentPrefs.platform,
          outDir: currentPrefs.outDir || defaultOutDir,
          dshHome,
          profile: doctor.profile || profile || 'web',
          launchCmd: currentPrefs.launchCmd,
          useUi: currentPrefs.useUi,
          cliPath,
          lang,
        })
      : { filePath: launcher.filePath, contents: '' };

    return {
      version,
      platform: currentPrefs.platform,
      launchCmd: currentPrefs.launchCmd,
      outDir: currentPrefs.outDir,
      useUi: currentPrefs.useUi,
      candidates,
      doctor: { ...doctor, latestBackupName },
      launcher,
      preview: { filePath: preview.filePath, contents: preview.contents },
      feedback,
    };
  };

  let resolveAction;
  let settled = false;
  const actionPromise = new Promise((resolve) => {
    resolveAction = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
  });

  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total <= 65536) chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
          resolve({});
        }
      });
    });

  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    const sendJson = (code, data) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && reqPath === '/') {
      const html = renderSetupDialogHtml({
        token,
        lang,
        initialState: computeState(),
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
      });
      res.end(html);
      return;
    }

    if (req.headers['x-bisect-token'] !== token) {
      sendJson(403, { error: 'invalid_token' });
      return;
    }

    if (req.method === 'GET' && reqPath === '/api/status') {
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/preview') {
      const body = await readBody(req);
      if (body.platform) currentPrefs.platform = normalizePlatform(body.platform);
      if (typeof body.launchCmd === 'string') currentPrefs.launchCmd = body.launchCmd;
      if (typeof body.outDir === 'string') currentPrefs.outDir = body.outDir;
      if (typeof body.useUi === 'boolean') currentPrefs.useUi = body.useUi;
      feedback = null;
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/install-launcher') {
      const body = await readBody(req);
      if (body.platform) currentPrefs.platform = normalizePlatform(body.platform);
      if (typeof body.launchCmd === 'string' && body.launchCmd.trim()) {
        currentPrefs.launchCmd = body.launchCmd.trim();
      }
      if (typeof body.outDir === 'string' && body.outDir.trim()) {
        currentPrefs.outDir = body.outDir.trim();
      }
      if (typeof body.useUi === 'boolean') currentPrefs.useUi = body.useUi;

      const doctor = getDoctorSummary ? getDoctorSummary() : { profile: profile || 'web' };
      const resInstall = createGuardLauncher({
        platform: currentPrefs.platform,
        outDir: currentPrefs.outDir || defaultOutDir,
        dshHome,
        profile: doctor.profile || profile || 'web',
        launchCmd: currentPrefs.launchCmd,
        useUi: currentPrefs.useUi,
        cliPath,
        lang,
      });

      feedback = resInstall.created
        ? {
            ok: true,
            message:
              lang === 'en'
                ? `Guard launcher written cleanly to: ${resInstall.filePath}`
                : `已生成独立防崩启动入口：${resInstall.filePath}（之后请双击它启动 DSH）`,
          }
        : {
            ok: false,
            message:
              lang === 'en'
                ? `Skipped existing unmanaged file: ${resInstall.filePath}`
                : `检测到同名非本工具文件，已跳过覆盖：${resInstall.filePath}`,
          };

      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/remove-launcher') {
      const body = await readBody(req);
      if (body.platform) currentPrefs.platform = normalizePlatform(body.platform);
      if (typeof body.outDir === 'string' && body.outDir.trim()) {
        currentPrefs.outDir = body.outDir.trim();
      }
      const doctor = getDoctorSummary ? getDoctorSummary() : { profile: profile || 'web' };
      const resRemove = removeGuardLauncher({
        platform: currentPrefs.platform,
        outDir: currentPrefs.outDir || defaultOutDir,
        dshHome,
        profile: doctor.profile || profile || 'web',
        lang,
      });
      feedback = resRemove.removed
        ? {
            ok: true,
            message:
              lang === 'en'
                ? `Removed guard launcher: ${resRemove.filePath}`
                : `已安全移除防崩启动入口：${resRemove.filePath}`,
          }
        : {
            ok: false,
            message:
              lang === 'en'
                ? `Nothing removed (${resRemove.reason}): ${resRemove.filePath}`
                : `未移除文件（${resRemove.reason}）：${resRemove.filePath}`,
          };
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/restore') {
      const restored = (await onRestoreBackup?.()) || { restored: false };
      feedback = restored.restored
        ? {
            ok: true,
            message:
              lang === 'en'
                ? `Restored latest backup: ${restored.backupPath}`
                : `已还原最近备份：${restored.backupPath}`,
          }
        : {
            ok: false,
            message:
              lang === 'en'
                ? 'No backup file found to restore.'
                : '未在配置目录找到可恢复的 .bak 备份文件。',
          };
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/preview-recovery') {
      const previewInfo = await onOpenRecoveryPreview?.();
      feedback = previewInfo?.url
        ? {
            ok: true,
            message:
              lang === 'en'
                ? `Opened recovery dialog preview at ${previewInfo.url}`
                : `已在浏览器打开崩溃恢复弹窗预览：${previewInfo.url}`,
          }
        : {
            ok: false,
            message: lang === 'en' ? 'Preview unavailable.' : '暂无法启动恢复弹窗预览。',
          };
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/close') {
      sendJson(200, { closed: true });
      resolveAction({ action: 'closed' });
      setTimeout(() => server.close(), 120);
      return;
    }

    sendJson(404, { error: 'not_found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/`;

  if (openBrowser) {
    openLocalUrl(url);
  }

  return {
    url,
    port: addr.port,
    token,
    getState: computeState,
    waitForClose: () => actionPromise,
    close: () =>
      new Promise((resolve) => {
        resolveAction({ action: 'closed' });
        server.close(() => resolve());
      }),
  };
}
