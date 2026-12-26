import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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
  resolveUserLanguage,
  setGuardEnabled,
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
      border-radius: 14px;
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
      font-size: 12.5px;
      color: var(--ink-secondary);
      cursor: pointer;
    }
    .guard-card {
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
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
      margin-top: 10px;
      border: 1px solid var(--border);
      border-radius: 8px;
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
      subtitle: '不修改原程序，只在需要时创建独立的防崩启动入口；平时正常启动，崩溃时自动弹出修复窗口。',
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
      uiToggle: '崩溃时弹出修复窗口',
      guardEnableToggle: '启用并行防崩守护（默认关闭，需手动开启）',
      autoStartToggle: '随系统启动后台守护（可选，默认不勾选）',
      autoStartHint: '说明：防崩守护默认关闭，首次开启前会先征求你的同意；开机自启默认不勾选。保存后可随时在此更改。',
      consentRequired: '请先在主界面完成首次防崩守护同意弹窗，再修改此处的守护设置。',
      targetPrefix: '目标路径：',
      btnCreate: '创建 / 更新入口',
      btnRemove: '移除入口',
      btnRestore: '恢复备份',
      btnTestPopup: '预览弹窗',
      btnCleanup: '一键清理',
      btnClose: '完成',
      closedTitle: '设置已关闭',
      closedSub: '你可以关闭此窗口。',
      noBackup: '无备份',
      pluginsUnit: '个插件',
    };
    const en = {
      title: 'Guard Launcher Setup',
      subtitle: 'Leaves DSH intact and creates a safe launcher shortcut. Passes through normally unless a crash happens.',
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
      uiToggle: 'Show recovery window when a crash happens',
      guardEnableToggle: 'Enable parallel Crash Guard (off by default, opt-in)',
      autoStartToggle: 'Start Crash Guard automatically on login (optional, unchecked by default)',
      autoStartHint: 'Note: Crash Guard is off by default and asks for your consent before being enabled. Login auto-start is unchecked by default and can be changed here anytime.',
      consentRequired: 'Please answer the first-run Crash Guard consent dialog in the main window before changing Guard settings here.',
      targetPrefix: 'File: ',
      btnCreate: 'Create / Update',
      btnRemove: 'Remove',
      btnRestore: 'Restore Backup',
      btnTestPopup: 'Preview Popup',
      btnCleanup: 'Clean up',
      btnClose: 'Done',
      closedTitle: 'Setup closed',
      closedSub: 'You may close this window.',
      noBackup: 'none',
      pluginsUnit: 'plugins',
    };
    let form = {
      langPreference: state.langPreference || 'auto',
      platform: state.platform || 'win32',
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

    function render() {
      const el = document.getElementById('app');
      const curLang = (state.lang || lang) === 'en' ? 'en' : 'zh';
      const t = curLang === 'en' ? en : zh;
      document.documentElement.lang = curLang === 'en' ? 'en' : 'zh-CN';
      document.title = t.title;
      const cardHead =
        '<header class="card-header">' +
          '<div class="card-brand">' + shieldHeaderSvg() + '<span>' + esc(t.title) + '</span></div>' +
        '</header>';

      if (closed) {
        el.innerHTML =
          cardHead +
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
        esc((curLang === 'en' ? c.labelEn : c.labelZh) + ': ' + c.cmd) +
        '</button>'
      ).join('');

      const statusText = launcher.exists
        ? (launcher.managedByBisect ? t.installedOk : t.unmanagedFile)
        : t.notInstalled;

      el.innerHTML =
        cardHead +
        '<section class="body">' +
          '<p class="subhint" style="margin-top:0">' + esc(t.subtitle) + '</p>' +
          '<div class="summary">' +
            '<div><div class="stat-label">' + esc(t.sProfile) + '</div><div class="stat-val">' + esc(doctor.profile || 'web') + '</div></div>' +
            '<div><div class="stat-label">' + esc(t.sPlugins) + '</div><div class="stat-val">' + esc((doctor.activePluginCount ?? 0) + ' ' + t.pluginsUnit + ' / ' + (doctor.latestBackupName || t.noBackup)) + '</div></div>' +
            '<div><div class="stat-label">' + esc(t.sLauncher) + '</div><div class="stat-val ' + (launcher.exists ? 'ok' : 'warn') + '">' + esc(statusText) + '</div></div>' +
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
            '<div class="guard-card">' +
              '<label class="checkbox-row">' +
                '<input id="guardEnabledCheck" type="checkbox" ' + (form.guardEnabled ? 'checked' : '') + (state.consentPending ? ' disabled' : '') + ' />' +
                '<span>' + esc(t.guardEnableToggle) + '</span>' +
              '</label>' +
              '<label class="checkbox-row">' +
                '<input id="autoStartCheck" type="checkbox" ' + (form.autoStart ? 'checked' : '') + (state.consentPending ? ' disabled' : '') + ' />' +
                '<span>' + esc(t.autoStartToggle) + '</span>' +
              '</label>' +
              '<label class="checkbox-row">' +
                '<input id="useUiCheck" type="checkbox" ' + (form.useUi ? 'checked' : '') + ' />' +
                '<span>' + esc(t.uiToggle) + '</span>' +
              '</label>' +
              '<div class="guard-hint">' + esc(state.consentPending ? t.consentRequired : t.autoStartHint) + '</div>' +
            '</div>' +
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
            '<button type="button" class="btn btn-ghost" id="btnCleanup">' + esc(t.btnCleanup) + '</button>' +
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
      const guardCheck = document.getElementById('guardEnabledCheck');
      const autoStartCheck = document.getElementById('autoStartCheck');
      const uiCheck = document.getElementById('useUiCheck');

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
      if (uiCheck) uiCheck.onchange = (e) => {
        form.useUi = e.target.checked;
        callApi('/api/preview', form);
      };

      el.querySelectorAll('[data-lang]').forEach((btn) => {
        btn.onclick = () => {
          form.langPreference = btn.getAttribute('data-lang') || 'auto';
          callApi('/api/preview', form);
        };
      });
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
      document.getElementById('btnCleanup').onclick = () => callApi('/api/cleanup', { platform: form.platform });
      document.getElementById('btnTestPopup').onclick = () => callApi('/api/preview-recovery', {});
      document.getElementById('btnClose').onclick = async () => {
        await fetch('/api/close', { method: 'POST', headers: { 'X-Bisect-Token': BOOT.token } });
        closed = true;
        render();
        tryCloseWindow();
      };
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
  version = '0.4.9',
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
      const body = await readBody(req);
      if (body.platform) currentPrefs.platform = normalizePlatform(body.platform);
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
      const body = await readBody(req);
      if (body.platform) currentPrefs.platform = normalizePlatform(body.platform);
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
      const body = await readBody(req);
      if (body.platform) currentPrefs.platform = normalizePlatform(body.platform);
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
      const body = await readBody(req);
      if (body.platform) currentPrefs.platform = normalizePlatform(body.platform);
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
      const body = await readBody(req);
      if (body.platform) currentPrefs.platform = normalizePlatform(body.platform);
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

  if (openBrowser) {
    openLocalUrl(url, { windowWidth: 600, windowHeight: 500 });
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
