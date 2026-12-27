import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  buildGuardLauncherSpec,
  createGuardLauncher,
  detectDesktopDir,
  detectDshLaunchCandidates,
  disableAutoStart,
  enableAutoStart,
  getAutoStartStatus,
  getGuardLauncherStatus,
  removeGuardLauncher,
} from './launcher.mjs';
import {
  APP_ICON_LINK_TAGS,
  handleAppIconRequest,
  openLocalUrl,
} from './recovery-ui.mjs';
import {
  ackFirstRunNotice,
  normalizeLangPreference,
  readGuardConfig,
  recordWatchdogError,
  resolveUserLanguage,
  setGuardEnabled,
  spawnWatchdogDaemon,
  writeGuardConfig,
} from './watchdog.mjs';
import { runCleanup } from './cleanup.mjs';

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
    ? 'DeepSeek Harness · Guard Setup'
    : '启动入口与守护配置';
  const bootstrap = safeJsonForScript({ token, lang, initialState });

  return `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#0f172a" media="(prefers-color-scheme: dark)" />
  <meta name="theme-color" content="#ffffff" />
  ${APP_ICON_LINK_TAGS}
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
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100vh;
      background: var(--canvas);
      color: var(--ink);
      font-family: var(--sans);
      -webkit-font-smoothing: antialiased;
    }
    body {
      padding: 12px;
      display: flex;
      flex-direction: column;
    }
    .panel {
      width: 100%;
      flex: 1;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 18px;
      box-shadow: var(--shadow);
      overflow: hidden;
    }
    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 18px;
      border-bottom: 1px solid var(--divider);
      background: var(--surface);
    }
    .card-brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      color: var(--ink);
      letter-spacing: -0.01em;
    }
    .version {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-muted);
    }
    .header-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      -webkit-app-region: no-drag;
    }
    .win-controls {
      display: none;
      align-items: center;
      gap: 2px;
      flex-shrink: 0;
      -webkit-app-region: no-drag;
    }
    html.shell .win-controls { display: flex; }
    .win-btn {
      width: 30px;
      height: 28px;
      border: 0;
      padding: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--ink-muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .win-btn:hover { background: var(--hover); color: var(--ink); }
    .win-btn.win-btn-close:hover { background: #dc2626; color: #ffffff; }
    .win-btn:focus-visible { outline: 2px solid var(--ink); outline-offset: 1px; }
    html.shell,
    html.shell body { background: transparent; }
    html.shell body { padding: 0; }
    html.shell .panel {
      border: 1px solid var(--border);
      border-radius: 18px;
      box-shadow: none;
      overflow: hidden;
    }
    html.shell .card-header {
      -webkit-app-region: drag;
      user-select: none;
      padding-left: 16px;
      padding-right: 8px;
      min-height: 40px;
    }
    html.shell .card-brand { min-width: 0; pointer-events: none; }
    html.shell .card-brand span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .kicker {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-muted);
      margin-bottom: 4px;
    }
    .body { flex: 1; padding: 14px 18px 12px; }
    h1 {
      margin: 0;
      font-size: 16.5px;
      font-weight: 600;
      letter-spacing: -0.015em;
      line-height: 1.35;
    }
    .subhint {
      margin: 5px 0 0;
      font-size: 13px;
      line-height: 1.5;
      color: var(--ink-secondary);
    }
    .summary {
      margin-top: 12px;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      padding: 10px 0;
      border-top: 1px solid var(--divider);
      border-bottom: 1px solid var(--divider);
      font-variant-numeric: tabular-nums;
    }
    .stat-label { font-size: 11px; color: var(--ink-muted); }
    .stat-val {
      margin-top: 2px;
      font-family: var(--mono);
      font-size: 12.5px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ok { color: var(--emerald); }
    .warn { color: var(--amber); }
    .form-grid {
      margin-top: 12px;
      display: grid;
      gap: 10px;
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
      border-radius: 10px;
      background: var(--subtle);
    }
    .seg-btn {
      appearance: none;
      border: none;
      background: transparent;
      padding: 4px 10px;
      border-radius: 8px;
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
      border-radius: 10px;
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
      border-radius: 8px;
      padding: 4px 9px;
      font-size: 11.5px;
      cursor: pointer;
    }
    .cand-btn:hover { background: var(--hover); color: var(--ink); }
    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12.5px;
      color: var(--ink-secondary);
      cursor: pointer;
    }
    .guard-card {
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 12px;
      background: var(--subtle);
      display: grid;
      gap: 7px;
    }
    .guard-hint {
      font-size: 11.5px;
      line-height: 1.45;
      color: var(--ink-muted);
    }
    .feedback {
      margin-top: 14px;
      padding: 10px 12px;
      border-radius: 10px;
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
      margin-top: 10px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--subtle);
      overflow: hidden;
    }
    .preview-head {
      padding: 7px 11px;
      border-bottom: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-secondary);
      word-break: break-all;
    }
    .preview-code {
      margin: 0;
      padding: 8px 11px;
      font-family: var(--mono);
      font-size: 11px;
      line-height: 1.45;
      color: var(--ink-code);
      white-space: pre-wrap;
      word-break: break-all;
      max-height: 76px;
      overflow: auto;
    }
    .footer {
      margin-top: auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 20px;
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
      border-radius: 10px;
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
    const SHELL = !!(window.bisectShell && window.bisectShell.isShell);
    if (SHELL) {
      try { document.documentElement.classList.add('shell'); } catch {}
    }
    const zh = {
      title: '启动入口与守护配置',
      winMinimize: '最小化',
      winClose: '关闭窗口',
      sProfile: '配置集',
      sPlugins: '插件 / 备份',
      sLauncher: '入口状态',
      installedOk: '已创建',
      notInstalled: '未创建',
      unmanagedFile: '已有同名文件',
      langLabel: '界面语言',
      langAuto: '自动',
      platformLabel: '系统平台',
      cmdLabel: 'DSH 启动命令或程序路径',
      outLabel: '保存位置（默认桌面）',
      guardEnableToggle: '启用并行防崩守护（默认关闭，需手动开启）',
      autoStartToggle: '开机自启',
      autoStartHint: '说明：防崩守护默认关闭，首次开启前会先征求你的同意；开机自启默认不勾选。保存后可随时在此更改。',
      consentRequired: '请先在主界面完成首次防崩守护同意弹窗，再修改此处的守护设置。',
      btnRestore: '恢复备份',
      btnTestPopup: '预览弹窗',
      btnClose: '完成',
      closedTitle: '设置已关闭',
      closedSub: '你可以关闭此窗口。',
      noBackup: '无备份',
      pluginsUnit: '个插件',
    };
    const en = {
      title: 'Guard Launcher Setup',
      winMinimize: 'Minimize',
      winClose: 'Close window',
      sProfile: 'Profile',
      sPlugins: 'Plugins / Backup',
      sLauncher: 'Launcher',
      installedOk: 'Created',
      notInstalled: 'Not created',
      unmanagedFile: 'Existing file',
      langLabel: 'Language',
      langAuto: 'Auto',
      platformLabel: 'Platform',
      cmdLabel: 'DSH command or executable path',
      outLabel: 'Save folder (defaults to Desktop)',
      guardEnableToggle: 'Enable parallel Crash Guard (off by default, opt-in)',
      autoStartToggle: 'Start automatically on login',
      autoStartHint: 'Note: Crash Guard is off by default and asks for your consent before being enabled. Login auto-start is unchecked by default and can be changed here anytime.',
      consentRequired: 'Please answer the first-run Crash Guard consent dialog in the main window before changing Guard settings here.',
      btnRestore: 'Restore Backup',
      btnTestPopup: 'Preview Popup',
      btnClose: 'Done',
      closedTitle: 'Setup closed',
      closedSub: 'You may close this window.',
      noBackup: 'none',
      pluginsUnit: 'plugins',
    };
    let form = {
      langPreference: state.langPreference || 'auto',
      platform: state.platform || '',
      launchCmd: state.launchCmd || 'dsh web',
      outDir: state.outDir || '',
      useUi: state.useUi !== false,
      guardEnabled: Boolean(state.guardEnabled),
      autoStart: Boolean(state.autoStart),
    };
    let closed = false;

    function esc(v) {
      return String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function tryCloseWindow() {
      if (window.bisectShell && window.bisectShell.isShell && typeof window.bisectShell.close === 'function') {
        try { window.bisectShell.close(); return; } catch {}
      }
      try { window.open('', '_self'); } catch {}
      try { window.close(); } catch {}
      setTimeout(() => { try { window.close(); } catch {} }, 80);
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
      if (!res.ok) {
        try {
          const err = await res.json();
          state = { ...state, feedback: { ok: false, message: err?.message || 'Request failed' } };
          render();
        } catch {}
        return;
      }
      if (res.ok) {
        state = await res.json();
        if (state.langPreference) {
          form.langPreference = state.langPreference;
        }
        if (typeof state.guardEnabled === 'boolean') {
          form.guardEnabled = state.guardEnabled;
        }
        if (typeof state.autoStart === 'boolean') {
          form.autoStart = state.autoStart;
        }
        render();
      }
    }

    function shieldHeaderSvg() {
      return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
        '<path d="M8 1.5L13.5 3.8V7.6C13.5 11.1 11.1 13.8 8 14.8C4.9 13.8 2.5 11.1 2.5 7.6V3.8L8 1.5Z" stroke="#2563eb" stroke-width="1.4" fill="rgba(37,99,235,0.12)"/>' +
        '<path d="M5.7 8.1L7.3 9.7L10.5 6.4" stroke="#2563eb" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
        '</svg>';
    }

    function bindShellControls() {
      if (!SHELL) return;
      const minBtn = document.getElementById('btnWinMin');
      if (minBtn) minBtn.onclick = () => {
        try {
          if (window.bisectShell && typeof window.bisectShell.minimize === 'function') {
            window.bisectShell.minimize();
          }
        } catch {}
      };
      const closeBtn = document.getElementById('btnWinClose');
      if (closeBtn) closeBtn.onclick = async () => {
        try {
          await fetch('/api/close', { method: 'POST', headers: { 'X-Bisect-Token': BOOT.token } });
        } catch {}
        tryCloseWindow();
      };
    }

    function render() {
      const el = document.getElementById('app');
      const curLang = (state.lang || lang) === 'en' ? 'en' : 'zh';
      const t = curLang === 'en' ? en : zh;
      document.documentElement.lang = curLang === 'en' ? 'en' : 'zh-CN';
      document.title = t.title;
      const winControlsHtml = SHELL
        ? '<div class="win-controls">' +
            '<button class="win-btn" id="btnWinMin" type="button" aria-label="' + esc(t.winMinimize) + '" title="' + esc(t.winMinimize) + '">' +
              '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>' +
            '</button>' +
            '<button class="win-btn win-btn-close" id="btnWinClose" type="button" aria-label="' + esc(t.winClose) + '" title="' + esc(t.winClose) + '">' +
              '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>' +
            '</button>' +
          '</div>'
        : '';
      const cardHead =
        '<header class="card-header">' +
          '<div class="card-brand">' + shieldHeaderSvg() + '<span>' + esc(t.title) + '</span></div>' +
          '<div class="header-right">' +
            '<span class="version">v' + esc(state.version || '') + '</span>' +
            winControlsHtml +
          '</div>' +
        '</header>';

      if (closed) {
        el.innerHTML =
          cardHead +
          '<section class="body"><h1>' + esc(t.closedTitle) + '</h1><p class="subhint">' + esc(t.closedSub) + '</p></section>';
        bindShellControls();
        return;
      }

      const doctor = state.doctor || {};
      const launcher = state.launcher || {};
      const candidates = state.candidates || [];
      const feedback = state.feedback || null;

      const candHtml = candidates.map((c, idx) =>
        '<button type="button" class="cand-btn" data-cand="' + idx + '">' +
        esc((curLang === 'en' ? c.labelEn : c.labelZh) + ': ' + c.cmd) +
        '</button>'
      ).join('');

      el.innerHTML =
        cardHead +
        '<section class="body">' +
          '<div class="summary">' +
            '<div><div class="stat-label">' + esc(t.sProfile) + '</div><div class="stat-val">' + esc(doctor.profile || 'web') + '</div></div>' +
            '<div><div class="stat-label">' + esc(t.sPlugins) + '</div><div class="stat-val">' + esc((doctor.activePluginCount ?? 0) + ' ' + t.pluginsUnit + ' / ' + (doctor.latestBackupName || t.noBackup)) + '</div></div>' +
          '</div>' +
          '<div class="form-grid">' +
            '<div class="row-between">' +
              '<span style="font-size:12px;font-weight:500;color:var(--ink-secondary)">' + esc(t.langLabel) + '</span>' +
              '<div class="segmented" role="group" aria-label="' + esc(t.langLabel) + '">' +
                [
                  { id: 'auto', label: t.langAuto },
                  { id: 'zh', label: '中文' },
                  { id: 'en', label: 'English' },
                ].map((opt) =>
                  '<button type="button" class="seg-btn ' + (form.langPreference === opt.id ? 'active' : '') + '" data-lang="' + opt.id + '">' + esc(opt.label) + '</button>'
                ).join('') +
              '</div>' +
            '</div>' +
            '<div class="row-between">' +
              '<span style="font-size:12px;font-weight:500;color:var(--ink-secondary)">' + esc(t.platformLabel) + '</span>' +
              '<span style="font-size:12px;font-weight:600">' + esc(form.platform === 'win32' ? 'Windows' : form.platform === 'darwin' ? 'macOS' : form.platform === 'linux' ? 'Linux' : (state.platform || '')) + '</span>' +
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
            '<div class="guard-card">' +
              '<label class="checkbox-row">' +
                '<input id="guardEnabledCheck" type="checkbox" ' + (form.guardEnabled ? 'checked' : '') + (state.consentPending ? ' disabled' : '') + ' />' +
                '<span>' + esc(t.guardEnableToggle) + '</span>' +
              '</label>' +
              '<label class="checkbox-row">' +
                '<input id="autoStartCheck" type="checkbox" ' + (form.autoStart ? 'checked' : '') + (state.consentPending ? ' disabled' : '') + ' />' +
                '<span>' + esc(t.autoStartToggle) + '</span>' +
              '</label>' +
              '<div class="guard-hint">' + esc(state.consentPending ? t.consentRequired : t.autoStartHint) + '</div>' +
            '</div>' +
          '</div>' +
          (feedback && !feedback.ok ? '<div class="feedback err">' + esc(feedback.message) + '</div>' : '') +
        '</section>' +
        '<footer class="footer">' +
          '<div class="btn-group">' +
            '<button type="button" class="btn btn-ghost" id="btnClose">' + esc(t.btnClose) + '</button>' +
          '</div>' +
          '<div class="btn-group">' +
            '<button type="button" class="btn btn-secondary" id="btnRestore"' + (doctor.latestBackupName ? '' : ' disabled') + '>' + esc(t.btnRestore) + '</button>' +
            '<button type="button" class="btn btn-secondary" id="btnTestPopup">' + esc(t.btnTestPopup) + '</button>' +
          '</div>' +
        '</footer>';

      const launchInput = document.getElementById('launchCmdInput');
      const outInput = document.getElementById('outDirInput');
      const guardCheck = document.getElementById('guardEnabledCheck');
      const autoStartCheck = document.getElementById('autoStartCheck');

      if (launchInput) launchInput.oninput = (e) => { form.launchCmd = e.target.value; };
      if (outInput) outInput.oninput = (e) => { form.outDir = e.target.value; };
      if (guardCheck) guardCheck.onchange = (e) => {
        form.guardEnabled = e.target.checked;
        callApi('/api/guard-settings', { enabled: form.guardEnabled, autoStart: form.autoStart, platform: form.platform });
      };
      if (autoStartCheck) autoStartCheck.onchange = (e) => {
        form.autoStart = e.target.checked;
        callApi('/api/guard-settings', { enabled: form.guardEnabled, autoStart: form.autoStart, platform: form.platform });
      };

      el.querySelectorAll('[data-lang]').forEach((btn) => {
        btn.onclick = () => {
          form.langPreference = btn.getAttribute('data-lang') || 'auto';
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

      document.getElementById('btnRestore').onclick = () => callApi('/api/restore', form);
      document.getElementById('btnTestPopup').onclick = () => callApi('/api/preview-recovery', {});
      document.getElementById('btnClose').onclick = async () => {
        await fetch('/api/close', { method: 'POST', headers: { 'X-Bisect-Token': BOOT.token } });
        closed = true;
        render();
        tryCloseWindow();
      };
      bindShellControls();
    }

    function centerWindow() {
      try {
        const w = 600;
        const h = 500;
        const availW = window.screen?.availWidth || window.screen?.width || 0;
        const availH = window.screen?.availHeight || window.screen?.height || 0;
        if (availW > w && availH > h) {
          const left = (window.screen.availLeft || 0) + Math.round((availW - w) / 2);
          const top = (window.screen.availTop || 0) + Math.round((availH - h) / 2);
          window.moveTo(left, top);
        }
      } catch {}
    }

    centerWindow();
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
  autoStartDir = '',
  launchCmd = '',
  lang = 'auto',
  platform = process.platform,
  openBrowser = true,
  cliPath,
  version = '0.5.2-2',
  getDoctorSummary,
  buildLauncherPreview = buildGuardLauncherSpec,
  onRestoreBackup,
  onOpenRecoveryPreview,
} = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  const setupDataDir = path.join(
    os.tmpdir(),
    `dsh-bisect-${crypto.randomBytes(3).toString('hex')}`,
  );
  let setupDataDirCleaned = false;
  let setupCleanupTimer = null;
  const writeSetupOwnerLock = () => {
    try {
      fs.mkdirSync(setupDataDir, { recursive: true });
      fs.writeFileSync(
        path.join(setupDataDir, '.bisect-owner.json'),
        JSON.stringify({ pid: process.pid, startedAt: null, createdAt: Date.now() }),
        'utf8',
      );
    } catch {
      // best effort; a missing lock only makes cleanup more conservative
    }
  };
  const cleanupSetupDataDir = () => {
    if (setupDataDirCleaned) return;
    try {
      fs.rmSync(setupDataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      setupDataDirCleaned = true;
    } catch (error) {
      if (error?.code === 'ENOENT') setupDataDirCleaned = true;
    }
  };
  const scheduleSetupDataCleanup = (delayMs = 1500) => {
    if (setupDataDirCleaned || setupCleanupTimer) return;
    setupCleanupTimer = setTimeout(() => {
      setupCleanupTimer = null;
      cleanupSetupDataDir();
    }, delayMs);
    if (typeof setupCleanupTimer.unref === 'function') setupCleanupTimer.unref();
  };
  writeSetupOwnerLock();
  process.once('exit', cleanupSetupDataDir);
  const resolvedPlatform = normalizePlatform(platform);
  const candidates = detectDshLaunchCandidates({ platform: resolvedPlatform, dshHome });
  const initialCmd =
    launchCmd ||
    candidates.find((c) => c.exists)?.cmd ||
    candidates[0]?.cmd ||
    'dsh web';
  const defaultOutDir = outDir || detectDesktopDir({ platform: resolvedPlatform, dshHome });
  const initialGuardCfg = dshHome ? readGuardConfig(dshHome) : null;
  const initialLangPref =
    lang === 'zh' || lang === 'en'
      ? lang
      : initialGuardCfg
        ? initialGuardCfg.langPreference
        : 'auto';

  const currentPrefs = {
    platform: resolvedPlatform,
    launchCmd: initialCmd,
    outDir: defaultOutDir,
    useUi: true,
    langPreference: initialLangPref,
  };

  let feedback = null;
  let lastAcceptLanguage = '';

  const resolveActiveLang = (acceptLanguage = lastAcceptLanguage) =>
    resolveUserLanguage({
      explicitLang: currentPrefs.langPreference,
      dshHome,
      acceptLanguage,
    });

  const computeState = (acceptLanguage = lastAcceptLanguage) => {
    const activeLang = resolveActiveLang(acceptLanguage);
    const launcherLang = currentPrefs.langPreference === 'auto' ? 'auto' : activeLang;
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
      lang: launcherLang,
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
          lang: launcherLang,
        })
      : { filePath: launcher.filePath, contents: '' };
    const guardCfg = dshHome ? readGuardConfig(dshHome) : { enabled: false, autoStart: false, consentPending: false };
    const autoStartStatus = getAutoStartStatus({
      platform: currentPrefs.platform,
      ...(autoStartDir ? { autoStartDir } : {}),
      dshHome,
      profile: doctor.profile || profile || 'web',
      cliPath,
      lang: launcherLang,
    });

    return {
      version,
      lang: activeLang,
      langPreference: currentPrefs.langPreference,
      platform: currentPrefs.platform,
      launchCmd: currentPrefs.launchCmd,
      outDir: currentPrefs.outDir,
      useUi: currentPrefs.useUi,
      guardEnabled: Boolean(guardCfg.enabled),
      autoStart: Boolean(guardCfg.autoStart || autoStartStatus.enabled),
      consentPending: Boolean(guardCfg.consentPending),
      autoStartStatus,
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
    new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      req.on('data', (c) => {
        total += c.length;
        if (total > 65536) {
          tooLarge = true;
          return;
        }
        chunks.push(c);
      });
      req.on('error', reject);
      req.on('end', () => {
        if (tooLarge) {
          const err = new Error('payload_too_large');
          err.statusCode = 413;
          reject(err);
          return;
        }
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            const err = new Error('invalid_json');
            err.statusCode = 400;
            reject(err);
            return;
          }
          resolve(parsed);
        } catch {
          const err = new Error('invalid_json');
          err.statusCode = 400;
          reject(err);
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

    const hostHeader = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHeader)) {
      sendJson(403, { ok: false, error: 'invalid_host' });
      return;
    }

    const readBodySafe = async (request, response) => {
      try {
        return await readBody(request);
      } catch (err) {
        sendJson(err?.statusCode === 413 ? 413 : 400, { ok: false, error: err?.message || 'invalid_json' });
        return null;
      }
    };

    if (handleAppIconRequest(req, res, reqPath)) {
      return;
    }

    if (req.method === 'GET' && reqPath === '/') {
      lastAcceptLanguage = req.headers['accept-language'] || lastAcceptLanguage;
      const snapshot = computeState(lastAcceptLanguage);
      const html = renderSetupDialogHtml({
        token,
        lang: snapshot.lang,
        initialState: snapshot,
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'none'; img-src 'self' data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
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
      const body = await readBodySafe(req, res);
      if (body === null) return;
      if (typeof body.launchCmd === 'string') currentPrefs.launchCmd = body.launchCmd;
      if (typeof body.outDir === 'string') currentPrefs.outDir = body.outDir;
      if (typeof body.useUi === 'boolean') currentPrefs.useUi = body.useUi;
      if (typeof body.langPreference === 'string') {
        currentPrefs.langPreference = normalizeLangPreference(body.langPreference);
        if (dshHome) {
          writeGuardConfig(dshHome, { langPreference: currentPrefs.langPreference });
        }
      }
      feedback = null;
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/guard-settings') {
      const body = await readBodySafe(req, res);
      if (body === null) return;
      const activeLang = resolveActiveLang();
      const targetProfile = (getDoctorSummary ? getDoctorSummary().profile : null) || profile || 'web';
      const allowOsWrite = Boolean(autoStartDir) || !process.env.NODE_TEST_CONTEXT;

      if (dshHome) {
        const cfgBefore = readGuardConfig(dshHome);
        const nextEnabled =
          typeof body.enabled === 'boolean' ? body.enabled : Boolean(cfgBefore.enabled);
        const nextAutoStart =
          typeof body.autoStart === 'boolean' ? body.autoStart : Boolean(cfgBefore.autoStart);
        if (cfgBefore.consentPending) {
          sendJson(409, {
            ok: false,
            error: 'consent_required',
            message:
              activeLang === 'en'
                ? 'Answer the first-run Crash Guard consent dialog in the main window first.'
                : '请先在主界面的首次同意弹窗中确认防崩守护设置。',
          });
          return;
        } else {
          if (typeof body.enabled === 'boolean') {
            setGuardEnabled(dshHome, body.enabled, { profile: targetProfile });
            if (body.enabled && !process.env.NODE_TEST_CONTEXT) {
              try {
                spawnWatchdogDaemon({
                  dshHome,
                  profile: targetProfile,
                  lang: currentPrefs.langPreference === 'auto' ? 'auto' : activeLang,
                  cliPath,
                });
              } catch (err) {
                recordWatchdogError(
                  dshHome,
                  `daemon spawn failed: ${err?.message || String(err)}`,
                );
              }
            }
          }
          if (typeof body.autoStart === 'boolean') {
            if (body.autoStart) {
              if (allowOsWrite) {
                enableAutoStart({
                  platform: currentPrefs.platform,
                  ...(autoStartDir ? { autoStartDir } : {}),
                  dshHome,
                  profile: targetProfile,
                  cliPath,
                  lang: currentPrefs.langPreference === 'auto' ? 'auto' : activeLang,
                });
              }
            } else if (allowOsWrite) {
              disableAutoStart({
                platform: currentPrefs.platform,
                ...(autoStartDir ? { autoStartDir } : {}),
                dshHome,
                profile: targetProfile,
                cliPath,
              });
            }
            writeGuardConfig(dshHome, { autoStart: body.autoStart });
          }
          ackFirstRunNotice(dshHome);
        }
      }

      const nextState = computeState();
      feedback = {
        ok: true,
        message:
          activeLang === 'en'
            ? `Saved: Guard ${nextState.guardEnabled ? 'On' : 'Off'}, Login Auto-Start ${nextState.autoStart ? 'On' : 'Off'}.`
            : `已保存设置：并行守护${nextState.guardEnabled ? '已开启' : '已关闭'}，开机自启${nextState.autoStart ? '已开启' : '已关闭'}。`,
      };
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/install-launcher') {
      const body = await readBodySafe(req, res);
      if (body === null) return;
      if (typeof body.launchCmd === 'string' && body.launchCmd.trim()) {
        currentPrefs.launchCmd = body.launchCmd.trim();
      }
      if (typeof body.outDir === 'string' && body.outDir.trim()) {
        currentPrefs.outDir = body.outDir.trim();
      }
      if (typeof body.useUi === 'boolean') currentPrefs.useUi = body.useUi;
      if (typeof body.langPreference === 'string') {
        currentPrefs.langPreference = normalizeLangPreference(body.langPreference);
        if (dshHome) {
          writeGuardConfig(dshHome, { langPreference: currentPrefs.langPreference });
        }
      }

      const activeLang = resolveActiveLang();
      const launcherLang = currentPrefs.langPreference === 'auto' ? 'auto' : activeLang;
      const doctor = getDoctorSummary ? getDoctorSummary() : { profile: profile || 'web' };
      const resInstall = createGuardLauncher({
        platform: currentPrefs.platform,
        outDir: currentPrefs.outDir || defaultOutDir,
        dshHome,
        profile: doctor.profile || profile || 'web',
        launchCmd: currentPrefs.launchCmd,
        useUi: currentPrefs.useUi,
        cliPath,
        lang: launcherLang,
      });

      feedback = resInstall.created
        ? {
            ok: true,
            message:
              activeLang === 'en'
                ? `Guard launcher created: ${resInstall.filePath}`
                : `已创建防崩启动入口：${resInstall.filePath}（之后双击它启动 DSH）`,
          }
        : {
            ok: false,
            message:
              activeLang === 'en'
                ? `Skipped existing file: ${resInstall.filePath}`
                : `检测到同名文件，已跳过覆盖：${resInstall.filePath}`,
          };

      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/remove-launcher') {
      const body = await readBodySafe(req, res);
      if (body === null) return;
      if (typeof body.outDir === 'string' && body.outDir.trim()) {
        currentPrefs.outDir = body.outDir.trim();
      }
      const activeLang = resolveActiveLang();
      const doctor = getDoctorSummary ? getDoctorSummary() : { profile: profile || 'web' };
      const resRemove = removeGuardLauncher({
        platform: currentPrefs.platform,
        outDir: currentPrefs.outDir || defaultOutDir,
        dshHome,
        profile: doctor.profile || profile || 'web',
        lang: activeLang,
      });
      feedback = resRemove.removed
        ? {
            ok: true,
            message:
              activeLang === 'en'
                ? `Removed guard launcher: ${resRemove.filePath}`
                : `已移除启动入口：${resRemove.filePath}`,
          }
        : {
            ok: false,
            message:
              activeLang === 'en'
                ? `Nothing removed (${resRemove.reason}): ${resRemove.filePath}`
                : `未移除文件（${resRemove.reason}）：${resRemove.filePath}`,
          };
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/cleanup') {
      const body = await readBodySafe(req, res);
      if (body === null) return;
      const activeLang = resolveActiveLang();
      const doctor = getDoctorSummary ? getDoctorSummary() : { profile: profile || 'web' };
      const res = runCleanup({
        dshHome,
        profile: doctor.profile || profile || 'web',
        platform: currentPrefs.platform,
        autoStartDir,
        outDir: currentPrefs.outDir || defaultOutDir,
        cliPath,
      });
      feedback = res.ok
        ? {
            ok: true,
            message:
              activeLang === 'en'
                ? `Cleanup done: stopped ${res.stoppedWatchdogs.length} watchdog(s), closed ${res.closedRecoveryWindows.length} recovery window(s); auto-start, launcher, state and temp files were removed. User files and DSH data were not touched.`
                : `清理完成：已停止 ${res.stoppedWatchdogs.length} 个看门狗、关闭 ${res.closedRecoveryWindows.length} 个恢复窗口，并移除开机自启、启动器、状态与临时文件；未删除用户文件和 DSH 数据。`,
          }
        : {
            ok: false,
            message: activeLang === 'en' ? 'Cleanup failed. Please check permissions.' : '清理失败，请检查权限。',
          };
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/restore') {
      const activeLang = resolveActiveLang();
      const restored = (await onRestoreBackup?.()) || { restored: false };
      feedback = restored.restored
        ? {
            ok: true,
            message:
              activeLang === 'en'
                ? `Restored backup: ${restored.backupPath}`
                : `已还原最近备份：${restored.backupPath}`,
          }
        : {
            ok: false,
            message:
              activeLang === 'en'
                ? 'No backup file found to restore.'
                : '未找到可恢复的备份文件。',
          };
      sendJson(200, computeState());
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/preview-recovery') {
      const activeLang = resolveActiveLang();
      const previewInfo = await onOpenRecoveryPreview?.({ lang: activeLang });
      feedback = previewInfo?.url
        ? {
            ok: true,
            message:
              activeLang === 'en'
                ? `Opened recovery preview at ${previewInfo.url}`
                : `已打开恢复弹窗预览：${previewInfo.url}`,
          }
        : {
            ok: false,
            message: activeLang === 'en' ? 'Preview unavailable.' : '暂无法启动恢复弹窗预览。',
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

  server.on('close', () => scheduleSetupDataCleanup());
  const windowOptions = {
    preferElectronShell: true,
    frame: false,
    toFront: true,
    windowWidth: 600,
    windowHeight: 500,
    userDataDir: setupDataDir,
  };
  if (openBrowser) {
    openLocalUrl(url, windowOptions);
  }

  return {
    url,
    port: addr.port,
    token,
    getState: computeState,
    waitForClose: () => actionPromise,
    focus: () => {
      writeSetupOwnerLock();
      try { openLocalUrl(url, windowOptions); } catch {}
    },
    close: () =>
      new Promise((resolve) => {
        resolveAction({ action: 'closed' });
        server.close(() => resolve());
      }),
  };
}
