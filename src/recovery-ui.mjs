import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';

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

export function openLocalUrl(url) {
  try {
    const safeUrl = String(url || '');
    if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(safeUrl)) {
      return false;
    }
    let child;
    if (process.platform === 'win32') {
      child = spawn('rundll32', ['url.dll,FileProtocolHandler', safeUrl], {
        detached: true,
        stdio: 'ignore',
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [safeUrl], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' });
    }
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Renders a self-contained, zero-dependency local crash-recovery dialog page.
 * Safe to open directly in any browser without external assets or CDN calls.
 */
export function renderRecoveryDialogHtml({
  token = '',
  lang = 'zh',
  initialState = {},
  previewMode = false,
} = {}) {
  const isEn = lang === 'en';
  const title = isEn ? 'DSH Crash Recovery · dsh-plugin-bisect' : 'DSH 启动异常恢复 · dsh-plugin-bisect';
  const bootstrap = safeJsonForScript({ token, lang, previewMode, initialState });

  return `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --subtle: #64748b;
      --accent: #0f172a;
      --ok: #047857;
      --ok-bg: #ecfdf5;
      --err: #be123c;
      --err-bg: #fff1f2;
      --warn: #b45309;
      --warn-bg: #fffbeb;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      -webkit-font-smoothing: antialiased;
    }
    .dialog {
      width: 100%;
      max-width: 560px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 18px;
      border-bottom: 1px solid var(--border);
      font-size: 13px;
    }
    .brand { font-weight: 600; color: var(--text); letter-spacing: -0.01em; }
    .meta { font-family: var(--mono); font-size: 12px; color: var(--subtle); }
    .body { padding: 20px 18px 18px; }
    h1 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.015em; }
    .desc { margin: 6px 0 0; font-size: 13.5px; line-height: 1.55; color: var(--muted); }
    .notice {
      margin-top: 14px;
      padding: 10px 12px;
      border: 1px solid #fde68a;
      background: var(--warn-bg);
      border-radius: 8px;
      font-size: 12.5px;
      line-height: 1.5;
      color: #78350f;
    }
    .logbox {
      margin-top: 14px;
      padding: 11px 12px;
      border: 1px solid var(--border);
      background: var(--bg);
      border-radius: 8px;
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.55;
      color: #334155;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 140px;
      overflow: auto;
    }
    .metrics {
      margin-top: 14px;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      padding: 12px 0;
      border-top: 1px solid #f1f5f9;
      border-bottom: 1px solid #f1f5f9;
      font-family: var(--mono);
    }
    .metric-label { font-family: var(--sans); font-size: 11.5px; color: var(--subtle); }
    .metric-value { margin-top: 3px; font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .metric-err { color: var(--err); }
    .metric-ok { color: var(--ok); }
    .steps {
      margin-top: 14px;
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
    .step-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 8px 12px;
      font-family: var(--mono);
      font-size: 12px;
      border-top: 1px solid #f1f5f9;
    }
    .step-row:first-child { border-top: none; }
    .ok-text { color: var(--ok); font-weight: 600; }
    .err-text { color: var(--err); font-weight: 600; }
    .actions {
      margin-top: 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .actions-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    button {
      appearance: none;
      cursor: pointer;
      border-radius: 8px;
      padding: 10px 14px;
      font-family: var(--sans);
      font-size: 13.5px;
      font-weight: 500;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      transition: background-color 0.12s ease;
    }
    button:hover { background: #f8fafc; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    button.primary:hover { background: #1e293b; }
    .diff-line-add {
      background: var(--err-bg);
      color: var(--err);
      font-weight: 600;
      display: block;
      margin: 0 -12px;
      padding: 0 12px;
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 18px;
      border-top: 1px solid var(--border);
      background: #fafafa;
      font-size: 12px;
      color: var(--subtle);
    }
    .link-btn {
      border: none;
      background: transparent;
      padding: 2px 6px;
      font-size: 12px;
      color: var(--muted);
    }
    .link-btn:hover { color: var(--text); background: transparent; }
  </style>
</head>
<body>
  <main class="dialog" id="app" aria-live="polite"></main>
  <script>
    const BOOT = ${bootstrap};
    let state = BOOT.initialState || {};
    const lang = BOOT.lang === 'en' ? 'en' : 'zh';
    const zh = {
      brand: 'dsh-plugin-bisect · 本地恢复弹窗',
      previewTag: '预览模式',
      promptTitle: '检测到 DSH 启动异常',
      promptDesc: '启动外壳已在进程外部拦截故障，尚未修改你的真实配置。建议直接运行全自动隔离二分。',
      bakTitle: '发现可救回的官方备份：',
      btnAuto: '全自动二分并禁用问题插件',
      btnRestore: '从最近备份恢复',
      btnClose: '暂不处理并退出',
      runningTitle: '正在隔离临时目录执行全自动二分…',
      runningDesc: '自动检查退出码、超时、致命日志与健康探针，无需人工盯屏。',
      doneTitle: '已定位并仅禁用 1 个问题插件',
      doneDesc: '原配置已自动备份，其余健康插件与偏好设置均原样保留。',
      mCulprit: '定位插件',
      mPreserved: '保留插件',
      mSteps: '二分步数',
      btnRelaunch: '重新启动 DSH',
      btnCopy: '复制脱敏报告',
      btnCopied: '已复制报告',
      restoredTitle: '已从备份恢复配置',
      restoredDesc: '原配置文件已还原为最近一次备份。',
      unresolvedTitle: '自动检测未能隔离单一插件',
      unresolvedDesc: '你的原配置未被修改。仅在这种兜底情况下可尝试人工二分查验。',
      footerNote: '仅监听 127.0.0.1 · 零第三方依赖',
      exitOk: '通过',
      exitFail: '异常',
      cancelledTitle: '已退出，未做任何修改',
      cancelledDesc: '你可以关闭此窗口。',
    };
    const en = {
      brand: 'dsh-plugin-bisect · Local Recovery',
      previewTag: 'Preview',
      promptTitle: 'DSH startup failure detected',
      promptDesc: 'The external guard intercepted the failure before modifying your profile. Run autonomous isolated bisect below.',
      bakTitle: 'Rescue backup found: ',
      btnAuto: 'Auto-bisect & disable faulty plugin',
      btnRestore: 'Restore latest backup',
      btnClose: 'Exit without changes',
      runningTitle: 'Running autonomous bisect in temp directory…',
      runningDesc: 'Checking exit code, timeout, fatal logs, and health probe automatically.',
      doneTitle: 'Isolated & disabled only 1 faulty plugin',
      doneDesc: 'A backup was saved and all healthy plugins and overrides remain intact.',
      mCulprit: 'Culprit',
      mPreserved: 'Preserved',
      mSteps: 'Steps',
      btnRelaunch: 'Relaunch DSH',
      btnCopy: 'Copy redacted report',
      btnCopied: 'Copied',
      restoredTitle: 'Profile restored from backup',
      restoredDesc: 'Your configuration was reverted to the latest backup file.',
      unresolvedTitle: 'Could not isolate a single culprit',
      unresolvedDesc: 'Original profile left untouched. Use manual bisect only as a backup fallback.',
      footerNote: '127.0.0.1 loopback only · Zero dependencies',
      exitOk: 'OK',
      exitFail: 'FAIL',
      cancelledTitle: 'Closed with no changes',
      cancelledDesc: 'You can close this window.',
    };
    const t = lang === 'en' ? en : zh;
    let copied = false;
    let pollTimer = null;

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    async function post(path) {
      const res = await fetch(path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Bisect-Token': BOOT.token,
        },
        body: '{}',
      });
      if (res.ok) {
        state = await res.json();
        render();
      }
    }

    async function refresh() {
      const res = await fetch('/api/state', { headers: { 'X-Bisect-Token': BOOT.token } });
      if (res.ok) {
        state = await res.json();
        render();
        if (state.phase === 'running') {
          clearTimeout(pollTimer);
          pollTimer = setTimeout(refresh, 250);
        }
      }
    }

    function renderSteps(steps) {
      if (!steps || !steps.length) return '';
      const rows = steps.map((s) => {
        const tag = !s.ok && s.reasons && s.reasons.length ? ' [' + s.reasons.join(',') + ']' : '';
        return '<div class="step-row">' +
          '<span>#' + esc(s.stepNumber) + '/' + esc(s.maxSteps) + ' (' + esc(s.enabledCount) + '/' + esc(s.disabledCount) + ')' + esc(tag) + '</span>' +
          '<span class="' + (s.ok ? 'ok-text' : 'err-text') + '">' + (s.ok ? t.exitOk : t.exitFail) + '</span>' +
          '</div>';
      }).join('');
      return '<div class="steps">' + rows + '</div>';
    }

    function renderDiff(diffPreview) {
      if (!diffPreview) return '';
      const lines = diffPreview.split(/\\r?\\n/).map((line) => {
        if (/^\\+\\s/.test(line)) {
          return '<span class="diff-line-add">' + esc(line) + '</span>';
        }
        return '<span style="display:block">' + esc(line) + '</span>';
      }).join('');
      return '<pre class="logbox">' + lines + '</pre>';
    }

    function render() {
      const el = document.getElementById('app');
      const phase = state.phase || 'prompt';
      let content = '';

      if (phase === 'prompt') {
        content =
          '<h1>' + esc(t.promptTitle) + '</h1>' +
          '<p class="desc">' + esc(t.promptDesc) + '</p>' +
          (state.usedBackup ? '<div class="notice">' + esc(t.bakTitle) + '<code>' + esc(state.sourceLabel) + '</code></div>' : '') +
          (state.errorExcerpt ? '<pre class="logbox">' + esc(state.errorExcerpt) + '</pre>' : '') +
          '<div class="actions">' +
            '<button class="primary" id="btnAuto">' + esc(t.btnAuto) + '</button>' +
            '<div class="actions-row">' +
              '<button style="flex:1" id="btnRestore">' + esc(t.btnRestore) + '</button>' +
              '<button style="flex:1" id="btnClose">' + esc(t.btnClose) + '</button>' +
            '</div>' +
          '</div>';
      } else if (phase === 'running') {
        content =
          '<h1>' + esc(t.runningTitle) + '</h1>' +
          '<p class="desc">' + esc(t.runningDesc) + '</p>' +
          renderSteps(state.steps);
      } else if (phase === 'resolved') {
        content =
          '<h1>' + esc(t.doneTitle) + '</h1>' +
          '<p class="desc">' + esc(t.doneDesc) + '</p>' +
          '<div class="metrics">' +
            '<div><div class="metric-label">' + esc(t.mCulprit) + '</div><div class="metric-value metric-err">' + esc(state.culprit || '-') + '</div></div>' +
            '<div><div class="metric-label">' + esc(t.mPreserved) + '</div><div class="metric-value metric-ok">' + esc(state.preservedCount) + '/' + esc(state.totalPlugins) + '</div></div>' +
            '<div><div class="metric-label">' + esc(t.mSteps) + '</div><div class="metric-value">' + esc((state.steps || []).length) + '</div></div>' +
          '</div>' +
          renderDiff(state.diffPreview) +
          '<div class="actions-row" style="margin-top:16px">' +
            '<button class="primary" style="flex:1" id="btnRelaunch">' + esc(t.btnRelaunch) + '</button>' +
            '<button id="btnCopy">' + esc(copied ? t.btnCopied : t.btnCopy) + '</button>' +
          '</div>';
      } else if (phase === 'restored') {
        content =
          '<h1>' + esc(t.restoredTitle) + '</h1>' +
          '<p class="desc">' + esc(t.restoredDesc) + '</p>' +
          (state.backupPath ? '<pre class="logbox">' + esc(state.backupPath) + '</pre>' : '') +
          '<div class="actions-row" style="margin-top:16px">' +
            '<button class="primary" id="btnRelaunch">' + esc(t.btnRelaunch) + '</button>' +
            '<button id="btnClose">' + esc(t.btnClose) + '</button>' +
          '</div>';
      } else if (phase === 'cancelled') {
        content = '<h1>' + esc(t.cancelledTitle) + '</h1><p class="desc">' + esc(t.cancelledDesc) + '</p>';
      } else {
        content =
          '<h1>' + esc(t.unresolvedTitle) + '</h1>' +
          '<p class="desc">' + esc(t.unresolvedDesc) + '</p>' +
          renderSteps(state.steps) +
          '<div class="actions-row" style="margin-top:16px">' +
            '<button id="btnClose">' + esc(t.btnClose) + '</button>' +
          '</div>';
      }

      el.innerHTML =
        '<div class="topbar">' +
          '<span class="brand">' + esc(t.brand) + '</span>' +
          '<span class="meta">' + esc(BOOT.previewMode ? t.previewTag : (state.sourceLabel || 'cordis.patch.yml')) + '</span>' +
        '</div>' +
        '<section class="body">' + content + '</section>' +
        '<footer class="footer">' +
          '<span>' + esc(t.footerNote) + '</span>' +
          (phase === 'resolved' || phase === 'unresolved' ? '<button class="link-btn" id="btnCloseFoot">' + esc(t.btnClose) + '</button>' : '') +
        '</footer>';

      const bind = (id, fn) => { const b = document.getElementById(id); if (b) b.onclick = fn; };
      bind('btnAuto', async () => {
        await post('/api/auto-bisect');
        if (state.phase === 'running') {
          pollTimer = setTimeout(refresh, 200);
        }
      });
      bind('btnRestore', () => post('/api/restore'));
      bind('btnRelaunch', () => post('/api/relaunch'));
      bind('btnClose', () => post('/api/close'));
      bind('btnCloseFoot', () => post('/api/close'));
      bind('btnCopy', async () => {
        try {
          await navigator.clipboard.writeText(state.report || '');
          copied = true;
          render();
          setTimeout(() => { copied = false; render(); }, 1500);
        } catch {}
      });
    }

    render();
  </script>
</body>
</html>`;
}

/**
 * Starts a loopback-only (127.0.0.1) CSRF-protected crash-recovery popup server.
 * Resolves with `{ url, token, close(), waitForAction() }`.
 */
export async function startRecoveryUiServer({
  lang = 'zh',
  sourceLabel = 'cordis.patch.yml',
  usedBackup = false,
  errorExcerpt = '',
  onAutoBisect,
  onRestore,
  openBrowser = true,
  previewMode = false,
} = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  const state = {
    phase: 'prompt',
    sourceLabel,
    usedBackup,
    errorExcerpt: String(errorExcerpt || '').slice(0, 1200),
    steps: [],
    culprit: null,
    preservedCount: 0,
    totalPlugins: 0,
    diffPreview: '',
    report: '',
    backupPath: '',
  };

  let resolveAction;
  let actionSettled = false;
  const actionPromise = new Promise((resolve) => {
    resolveAction = (payload) => {
      if (actionSettled) return;
      actionSettled = true;
      resolve(payload);
    };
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
      const html = renderRecoveryDialogHtml({
        token,
        lang,
        initialState: state,
        previewMode,
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
      });
      res.end(html);
      return;
    }

    const reqToken = req.headers['x-bisect-token'];
    if (reqToken !== token) {
      sendJson(403, { error: 'invalid_token' });
      return;
    }

    if (req.method === 'GET' && reqPath === '/api/state') {
      sendJson(200, state);
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/auto-bisect') {
      if (state.phase === 'running') {
        sendJson(200, state);
        return;
      }
      state.phase = 'running';
      state.steps = [];
      sendJson(200, state);

      Promise.resolve()
        .then(async () => {
          const outcome = await onAutoBisect({
            onStep(step) {
              state.steps.push({
                stepNumber: step.stepNumber,
                maxSteps: step.maxSteps,
                enabledCount: step.enabledCount,
                disabledCount: step.disabledCount,
                ok: step.ok,
                reasons: (step.reasons || []).map((r) => (typeof r === 'string' ? r : r.kind)),
              });
            },
          });
          if (outcome && outcome.culprit) {
            state.phase = 'resolved';
            state.culprit = outcome.culprit;
            state.preservedCount = outcome.preservedCount;
            state.totalPlugins = outcome.totalPlugins;
            state.diffPreview = outcome.diffPreview || '';
            state.report = outcome.report || '';
            state.backupPath = outcome.backupPath || '';
          } else {
            state.phase = 'unresolved';
          }
        })
        .catch(() => {
          state.phase = 'unresolved';
        });
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/restore') {
      const restored = (await onRestore?.()) || { restored: false };
      if (restored.restored) {
        state.phase = 'restored';
        state.backupPath = restored.backupPath || '';
      } else {
        state.phase = 'unresolved';
      }
      sendJson(200, state);
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/relaunch') {
      sendJson(200, { ...state, phase: 'cancelled' });
      resolveAction({ action: 'relaunch', state: { ...state } });
      setTimeout(() => server.close(), 120);
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/close') {
      state.phase = 'cancelled';
      sendJson(200, state);
      resolveAction({ action: 'cancelled', state: { ...state } });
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
    token,
    port: addr.port,
    getState: () => ({ ...state }),
    waitForAction: () => actionPromise,
    close: () =>
      new Promise((resolve) => {
        resolveAction({ action: 'closed', state: { ...state } });
        server.close(() => resolve());
      }),
  };
}
