import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import zlib from 'node:zlib';
import {
  getProcessStartTimeMs,
  isSameProcess,
  resolveUserLanguage,
  terminatePidCleanly,
} from './watchdog.mjs';

export const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="shieldBg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#3b82f6"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient></defs><rect x="1" y="1" width="30" height="30" rx="8" fill="#0f172a" stroke="#334155" stroke-width="1"/><path d="M16 5.2L25 8.9V15.8C25 21.3 21.2 25.8 16 27.2C10.8 25.8 7 21.3 7 15.8V8.9L16 5.2Z" fill="url(#shieldBg)"/><path d="M11.6 16.2L14.6 19.2L20.6 12.9" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let b = 0; b < 8; b += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function pointToSegDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function isInsideShield(x, y) {
  if (y < 5.2 || y > 27.2 || x < 7.0 || x > 25.0) return false;
  const dx = Math.abs(x - 16);
  if (y < 8.9) {
    const maxDx = ((y - 5.2) / 3.7) * 9.0;
    return dx <= maxDx;
  }
  if (y <= 15.8) return dx <= 9.0;
  const normY = (y - 15.8) / 11.4;
  const maxDx = 9.0 * Math.sqrt(Math.max(0, 1 - normY * normY));
  return dx <= maxDx;
}

function sampleIconPixel(px, py) {
  const clampedX = Math.max(8.5, Math.min(23.5, px));
  const clampedY = Math.max(8.5, Math.min(23.5, py));
  const cornerDist = Math.hypot(px - clampedX, py - clampedY);
  if (cornerDist > 7.5) {
    return [0, 0, 0, 0];
  }
  let r = 15;
  let g = 23;
  let b = 42;
  if (cornerDist > 6.5) {
    r = 51;
    g = 65;
    b = 85;
  }
  if (isInsideShield(px, py)) {
    const t = Math.max(0, Math.min(1, (py - 5.2) / 22.0));
    r = Math.round(59 + (29 - 59) * t);
    g = Math.round(130 + (78 - 130) * t);
    b = Math.round(246 + (216 - 246) * t);
  }
  const checkDist = Math.min(
    pointToSegDist(px, py, 11.6, 16.2, 14.6, 19.2),
    pointToSegDist(px, py, 14.6, 19.2, 20.6, 12.9),
  );
  if (checkDist <= 1.35) {
    r = 255;
    g = 255;
    b = 255;
  }
  return [r, g, b, 255];
}

export function buildAppIconPngBuffer(size = 128) {
  const dim = Math.max(16, Math.min(256, Math.round(Number(size) || 128)));
  const raw = Buffer.alloc(dim * (1 + dim * 4));
  const ss = 4;
  const invSamples = 1 / (ss * ss);
  for (let y = 0; y < dim; y += 1) {
    const rowOff = y * (1 + dim * 4);
    raw[rowOff] = 0;
    for (let x = 0; x < dim; x += 1) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      for (let sy = 0; sy < ss; sy += 1) {
        const py = ((y + (sy + 0.5) / ss) / dim) * 32;
        for (let sx = 0; sx < ss; sx += 1) {
          const px = ((x + (sx + 0.5) / ss) / dim) * 32;
          const [sr, sg, sb, sa] = sampleIconPixel(px, py);
          if (sa > 0) {
            sumR += sr;
            sumG += sg;
            sumB += sb;
            sumA += sa;
          }
        }
      }
      const p = rowOff + 1 + x * 4;
      if (sumA === 0) {
        raw[p] = 0;
        raw[p + 1] = 0;
        raw[p + 2] = 0;
        raw[p + 3] = 0;
      } else {
        const weight = sumA / 255;
        raw[p] = Math.round(sumR / weight);
        raw[p + 1] = Math.round(sumG / weight);
        raw[p + 2] = Math.round(sumB / weight);
        raw[p + 3] = Math.round(sumA * invSamples);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const APP_ICON_PNG_32 = buildAppIconPngBuffer(32);
const APP_ICON_PNG_64 = buildAppIconPngBuffer(64);
const APP_ICON_PNG_128 = buildAppIconPngBuffer(128);
const APP_ICON_ICO = (() => {
  const frames = [
    { size: 32, buf: APP_ICON_PNG_32 },
    { size: 64, buf: APP_ICON_PNG_64 },
    { size: 128, buf: APP_ICON_PNG_128 },
  ];
  const header = Buffer.from([0, 0, 1, 0, frames.length, 0]);
  const dirTable = Buffer.alloc(frames.length * 16);
  let offset = header.length + dirTable.length;
  frames.forEach((frame, idx) => {
    const pos = idx * 16;
    const dimByte = frame.size >= 256 ? 0 : frame.size;
    dirTable[pos] = dimByte;
    dirTable[pos + 1] = dimByte;
    dirTable[pos + 4] = 1;
    dirTable[pos + 6] = 32;
    dirTable.writeUInt32LE(frame.buf.length, pos + 8);
    dirTable.writeUInt32LE(offset, pos + 12);
    offset += frame.buf.length;
  });
  return Buffer.concat([header, dirTable, ...frames.map((f) => f.buf)]);
})();

export const APP_ICON_LINK_TAGS =
  `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(APP_ICON_SVG)}" />\n` +
  `  <link rel="icon" type="image/png" sizes="32x32" href="data:image/png;base64,${APP_ICON_PNG_32.toString('base64')}" />\n` +
  `  <link rel="icon" type="image/png" sizes="128x128" href="data:image/png;base64,${APP_ICON_PNG_128.toString('base64')}" />\n` +
  `  <link rel="shortcut icon" href="/favicon.ico" />`;

export function handleAppIconRequest(req, res, reqPath) {
  if (req.method !== 'GET') return false;
  if (reqPath === '/favicon.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(APP_ICON_SVG);
    return true;
  }
  if (reqPath === '/favicon.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    res.end(APP_ICON_PNG_128);
    return true;
  }
  if (reqPath === '/favicon.ico') {
    res.writeHead(200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'no-store' });
    res.end(APP_ICON_ICO);
    return true;
  }
  return false;
}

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

/**
 * Resolves a standalone Chromium `--app` window invocation (no tabs, no address bar)
 * using browsers already installed on the host machine. Zero unsigned binaries.
 */
export function buildAppWindowSpec(
  url,
  {
    platform = process.platform,
    existsSync = fs.existsSync,
    env = process.env,
    tempDir = os.tmpdir(),
    userDataDir,
    width = 600,
    height = 500,
    x,
    y,
  } = {},
) {
  const safeUrl = String(url || '');
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(safeUrl)) {
    return null;
  }

  const candidates = [];
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pfx86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA || '';
    candidates.push(
      { browser: 'edge', bin: path.join(pfx86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { browser: 'edge', bin: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { browser: 'chrome', bin: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { browser: 'chrome', bin: path.join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    );
    if (localApp) {
      candidates.push(
        { browser: 'chrome', bin: path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') },
        { browser: 'edge', bin: path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      );
    }
  } else if (platform === 'darwin') {
    candidates.push(
      { browser: 'edge', bin: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { browser: 'chrome', bin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { browser: 'chromium', bin: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
    );
  } else {
    const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
    const linuxBins = [
      { browser: 'edge', name: 'microsoft-edge' },
      { browser: 'chrome', name: 'google-chrome' },
      { browser: 'chromium', name: 'chromium' },
      { browser: 'chromium', name: 'chromium-browser' },
    ];
    for (const item of linuxBins) {
      for (const dir of pathDirs) {
        candidates.push({ browser: item.browser, bin: path.join(dir, item.name) });
      }
    }
    candidates.push(
      { browser: 'chrome', bin: '/usr/bin/google-chrome' },
      { browser: 'chromium', bin: '/usr/bin/chromium' },
      { browser: 'chromium', bin: '/usr/bin/chromium-browser' },
      { browser: 'edge', bin: '/usr/bin/microsoft-edge' },
    );
  }

  const found = candidates.find((c) => {
    try {
      return c.bin && existsSync(c.bin);
    } catch {
      return false;
    }
  });
  if (!found) return null;

  const resolvedUserDataDir = userDataDir || path.join(tempDir, 'dsh-bisect-ui-window');
  const args = [
    `--app=${safeUrl}`,
    `--window-size=${width},${height}`,
  ];
  if (Number.isInteger(x) && Number.isInteger(y)) {
    args.push(`--window-position=${x},${y}`);
  }
  args.push(
    '--new-window',
    `--user-data-dir=${resolvedUserDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  );
  return {
    browser: found.browser,
    command: found.bin,
    args,
    userDataDir: resolvedUserDataDir,
  };
}

function openFallbackBrowser(safeUrl, { spawnFn = spawn, platform = process.platform } = {}) {
  try {
    let child;
    if (platform === 'win32') {
      child = spawnFn('rundll32', ['url.dll,FileProtocolHandler', safeUrl], {
        detached: true,
        stdio: 'ignore',
      });
    } else if (platform === 'darwin') {
      child = spawnFn('open', [safeUrl], { detached: true, stdio: 'ignore' });
    } else {
      child = spawnFn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' });
    }
    if (typeof child?.on === 'function') {
      child.on('error', () => {});
    }
    if (typeof child?.unref === 'function') {
      child.unref();
    }
    return true;
  } catch {
    return false;
  }
}

export function openLocalUrl(
  url,
  {
    preferAppWindow = true,
    spawnFn = spawn,
    platform = process.platform,
    appWindowSpec,
    windowWidth,
    windowHeight,
    userDataDir,
    onSpawnChild,
  } = {},
) {
  try {
    const safeUrl = String(url || '');
    if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(safeUrl)) {
      return false;
    }

    if (preferAppWindow) {
      const appSpec =
        appWindowSpec !== undefined
          ? appWindowSpec
          : buildAppWindowSpec(safeUrl, {
              platform,
              ...(userDataDir ? { userDataDir } : {}),
              ...(Number.isInteger(windowWidth) && windowWidth > 0 ? { width: windowWidth } : {}),
              ...(Number.isInteger(windowHeight) && windowHeight > 0 ? { height: windowHeight } : {}),
            });
      if (appSpec) {
        try {
          let fellBack = false;
          const appChild = spawnFn(appSpec.command, appSpec.args, {
            detached: true,
            stdio: 'ignore',
            windowsHide: false,
          });
          if (typeof onSpawnChild === 'function') {
            try { onSpawnChild(appChild); } catch {}
          }
          if (typeof appChild?.on === 'function') {
            appChild.on('error', () => {
              if (fellBack) return;
              fellBack = true;
              openFallbackBrowser(safeUrl, { spawnFn, platform });
            });
          }
          if (typeof appChild?.unref === 'function') {
            appChild.unref();
          }
          return true;
        } catch {
          // Fall through cleanly to default browser
        }
      }
    }

    return openFallbackBrowser(safeUrl, { spawnFn, platform });
  } catch {
    return false;
  }
}

/**
 * Renders a clean, self-contained, zero-dependency local crash-recovery dialog.
 * Safe to open directly in any browser without external assets or CDN calls.
 */
export function renderRecoveryDialogHtml({
  token = '',
  lang = 'zh',
  initialState = {},
  previewMode = false,
} = {}) {
  const isEn = lang === 'en';
  const title = isEn ? 'DeepSeek Harness · Crash Recovery' : 'DeepSeek Harness · 故障恢复';
  const bootstrap = safeJsonForScript({ token, lang, previewMode, initialState });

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
      --border-strong: #cbd5e1;
      --divider: #f1f5f9;
      --ink: #0f172a;
      --ink-secondary: #475569;
      --ink-code: #334155;
      --ink-muted: #64748b;
      --crimson: #dc2626;
      --crimson-bg: #fef2f2;
      --crimson-border: #fecaca;
      --crimson-text: #991b1b;
      --emerald: #059669;
      --emerald-bg: #ecfdf5;
      --emerald-border: #a7f3d0;
      --emerald-text: #065f46;
      --amber: #d97706;
      --amber-bg: #fffbeb;
      --amber-border: #fde68a;
      --amber-text: #92400e;
      --btn-primary-bg: #0f172a;
      --btn-primary-fg: #ffffff;
      --btn-primary-hover: #1e293b;
      --shadow: 0 18px 42px -12px rgba(15, 23, 42, 0.12);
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
        --border-strong: #334155;
        --divider: #1e293b;
        --ink: #f1f5f9;
        --ink-secondary: #cbd5e1;
        --ink-code: #e2e8f0;
        --ink-muted: #94a3b8;
        --crimson: #f87171;
        --crimson-bg: rgba(220, 38, 38, 0.14);
        --crimson-border: rgba(248, 113, 113, 0.35);
        --crimson-text: #fecaca;
        --emerald: #34d399;
        --emerald-bg: rgba(16, 185, 129, 0.12);
        --emerald-border: rgba(52, 211, 153, 0.35);
        --emerald-text: #a7f3d0;
        --amber: #fbbf24;
        --amber-bg: rgba(217, 119, 6, 0.14);
        --amber-border: rgba(251, 191, 36, 0.35);
        --amber-text: #fde68a;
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
    .dialog {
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
    .body {
      flex: 1;
      padding: 16px 18px 14px;
      background: var(--surface);
    }
    .content-row {
      display: flex;
      align-items: flex-start;
      gap: 12px;
    }
    .status-icon {
      flex-shrink: 0;
      margin-top: 1px;
    }
    .content-main {
      min-width: 0;
      flex: 1;
    }
    h1 {
      margin: 0;
      font-size: 16.5px;
      font-weight: 600;
      letter-spacing: -0.015em;
      line-height: 1.35;
      color: var(--ink);
    }
    .subhint {
      margin: 5px 0 0;
      font-size: 13px;
      line-height: 1.5;
      color: var(--ink-secondary);
    }
    .error-block {
      margin: 10px 0 0;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--subtle);
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.5;
      color: var(--ink-code);
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 112px;
      overflow: auto;
    }
    .diag-section {
      margin-top: 10px;
    }
    .diag-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--ink-secondary);
      margin-bottom: 4px;
    }
    .diag-block {
      margin-top: 0;
      max-height: 118px;
    }
    .notice {
      margin-top: 12px;
      padding: 10px 12px;
      border: 1px solid var(--amber-border);
      border-radius: 8px;
      background: var(--amber-bg);
      font-size: 12.5px;
      line-height: 1.5;
      color: var(--amber-text);
    }
    .metrics {
      margin-top: 14px;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
      padding: 12px 0;
      border-top: 1px solid var(--divider);
      border-bottom: 1px solid var(--divider);
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
    }
    .metric-label { font-family: var(--sans); font-size: 11.5px; color: var(--ink-muted); }
    .metric-value { margin-top: 3px; font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .metric-err { color: var(--crimson); }
    .metric-ok { color: var(--emerald); }
    .steps {
      margin-top: 14px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--subtle);
      overflow: hidden;
    }
    .step-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 8px 12px;
      font-family: var(--mono);
      font-size: 12px;
      border-top: 1px solid var(--divider);
      color: var(--ink-code);
    }
    .step-row:first-child { border-top: none; }
    .ok-text { color: var(--emerald); font-weight: 600; }
    .err-text { color: var(--crimson); font-weight: 600; }
    .diffbox {
      margin: 10px 0 0;
      padding: 9px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--subtle);
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.5;
      color: var(--ink-code);
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 96px;
      overflow: auto;
    }
    .diff-line-add {
      background: var(--crimson-bg);
      color: var(--crimson);
      font-weight: 600;
      display: block;
      margin: 0 -12px;
      padding: 0 12px;
    }
    .filter-bar {
      margin-top: 10px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .filter-input {
      flex: 1;
      min-width: 140px;
      height: 28px;
      padding: 0 9px;
      border: 1px solid var(--border);
      border-radius: 7px;
      background: var(--subtle);
      color: var(--ink);
      font-family: var(--sans);
      font-size: 12px;
      outline: none;
    }
    .filter-input:focus {
      border-color: var(--border-strong);
      background: var(--surface);
    }
    .filter-link {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink-secondary);
      height: 28px;
      padding: 0 8px;
      border-radius: 7px;
      font-size: 11.5px;
      cursor: pointer;
      white-space: nowrap;
    }
    .filter-link:hover { background: var(--hover); color: var(--ink); }
    .filter-link.active {
      border-color: var(--crimson-border);
      background: var(--crimson-bg);
      color: var(--crimson);
    }
    .plugin-list {
      margin-top: 8px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      max-height: 140px;
      overflow-y: auto;
    }
    .plugin-empty {
      padding: 16px 12px;
      text-align: center;
      font-size: 12px;
      color: var(--ink-muted);
    }
    .plugin-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 12px;
      border-top: 1px solid var(--divider);
      font-size: 12.5px;
    }
    .plugin-row:first-child { border-top: none; }
    .plugin-row.is-culprit { background: var(--crimson-bg); }
    .plugin-label {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
      cursor: pointer;
    }
    .plugin-label.locked { cursor: default; opacity: 0.78; }
    .plugin-name {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tag {
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      padding: 1px 6px;
      border-radius: 5px;
      font-size: 10.5px;
      font-weight: 600;
      line-height: 1.45;
      border: 1px solid var(--border);
      white-space: nowrap;
    }
    .tag-culprit {
      background: var(--crimson-bg);
      border-color: var(--crimson-border);
      color: var(--crimson-text);
    }
    .tag-core {
      background: var(--subtle);
      border-color: var(--border-strong);
      color: var(--ink-secondary);
    }
    .tag-builtin {
      background: var(--hover);
      border-color: var(--border);
      color: var(--ink-muted);
    }
    .tag-muted {
      background: var(--amber-bg);
      border-color: var(--amber-border);
      color: var(--amber-text);
    }
    .plugin-status {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
      font-size: 12px;
      font-weight: 500;
      white-space: nowrap;
    }
    .status-running { color: var(--emerald); }
    .status-disabled { color: var(--crimson); }
    .status-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      display: inline-block;
    }
    .status-running .status-dot { background: var(--emerald); }
    .status-disabled .status-dot { background: var(--crimson); }
    .apply-banner {
      margin-top: 10px;
      padding: 8px 12px;
      border: 1px solid var(--emerald-border);
      border-radius: 8px;
      background: var(--emerald-bg);
      color: var(--emerald-text);
      font-size: 12.5px;
    }
    .apply-error-banner {
      margin-top: 10px;
      padding: 8px 12px;
      border: 1px solid var(--crimson-border);
      border-radius: 8px;
      background: var(--crimson-bg);
      color: var(--crimson-text);
      font-size: 12.5px;
    }
    .footer-bar {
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
    .footer-group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .btn {
      appearance: none;
      cursor: pointer;
      padding: 7px 14px;
      font-family: var(--sans);
      font-size: 13px;
      font-weight: 500;
      line-height: 1.35;
      border-radius: 8px;
      white-space: nowrap;
      transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
    }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary {
      background: var(--btn-primary-bg);
      color: var(--btn-primary-fg);
      border: 1px solid var(--btn-primary-bg);
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--btn-primary-hover);
      border-color: var(--btn-primary-hover);
    }
    .btn-secondary {
      background: var(--surface);
      color: var(--ink-code);
      border: 1px solid var(--border);
    }
    .btn-secondary:hover:not(:disabled) {
      background: var(--hover);
      color: var(--ink);
      border-color: var(--border-strong);
    }
    .btn-ghost {
      background: transparent;
      color: var(--ink-muted);
      border: 1px solid transparent;
      padding: 7px 10px;
    }
    .btn-ghost:hover:not(:disabled) {
      background: var(--hover);
      color: var(--ink);
    }
    .btn:focus-visible {
      outline: 2px solid var(--ink);
      outline-offset: 2px;
    }
  </style>
</head>
<body>
  <main class="dialog" id="app" aria-live="polite"></main>
  <script>
    const BOOT = ${bootstrap};
    let state = BOOT.initialState || {};
    const lang = BOOT.lang === 'en' ? 'en' : 'zh';
    const zh = {
      winTitle: 'DeepSeek Harness · 故障恢复',
      promptTitle: '应用无法启动或已意外停止',
      promptHint: '原配置尚未修改。点击下方按钮自动排查有问题的插件，或直接从备份恢复。',
      bakTitle: '已自动定位备份：',
      btnExit: '关闭',
      btnRelaunch: '重启 DSH',
      btnAuto: '自动排查问题插件',
      btnRestore: '从备份恢复',
      btnReport: '复制报告',
      btnCopied: '已复制',
      runningTitle: '正在排查问题插件…',
      runningHint: '正在测试各插件的启动状态，请稍候。',
      doneTitle: '已找到并禁用问题插件',
      doneSelectTitle: '已定位问题插件，请确认保留列表',
      doneMultiTitle: (n) => '已定位 ' + n + ' 个问题插件，请确认',
      manualSelectTitle: '未能自动定位，请手动勾选插件',
      manualSelectHint: '勾选表示保持启用，取消勾选表示禁用。点击「应用并关闭」后生效。',
      baselineFailedTitle: '禁用全部第三方插件后仍无法启动',
      baselineFailedHint: '这通常说明问题出在主程序或运行环境，原配置尚未改动，可恢复备份或复制报告。',
      partialTitle: '仅定位到部分嫌疑，仍无法正常启动',
      partialHint: '原配置尚未改动，可继续调整勾选、恢复备份或复制报告。',
      diagTitle: '探针诊断摘要',
      doneHint: '其余插件和个人设置已原样保留。',
      doneSelectHint: '取消勾选即禁用对应插件；确认无误后点击应用或重启即可。',
      statusRunning: '启用',
      statusDisabled: '已禁用',
      statusCore: '核心保护',
      tagCore: '🔒 核心保护 · 不可关闭',
      tagBuiltin: '系统内置',
      tagFaulty: '⚠ 出错插件',
      tagPreDisabled: '原已禁用',
      btnApply: '应用并关闭',
      appliedNotice: '已备份原配置并保存更改。',
      filterPlaceholder: '搜索插件名称或 ID…',
      filterDisabledOnly: '仅看已禁用',
      filterResetDefault: '恢复推荐',
      filterEmpty: '没有匹配的插件',
      mCulprit: '问题插件',
      mPreserved: '保持启用',
      mSteps: '排查步数',
      restoredTitle: '已恢复最近备份',
      restoredHint: '已还原至最近一份有效配置备份。',
      unresolvedTitle: '未能自动隔离问题插件',
      unresolvedHint: '原配置未修改，可尝试从备份恢复或复制诊断报告。',
      cancelledTitle: '已退出，未做修改',
      cancelledHint: '你可以关闭此窗口。',
      exitOk: '通过',
      exitFail: '异常',
    };
    const en = {
      winTitle: 'DeepSeek Harness · Crash Recovery',
      promptTitle: 'App failed to start or stopped unexpectedly',
      promptHint: 'Your settings have not been changed. Check for faulty plugins automatically, or restore a backup.',
      bakTitle: 'Backup found: ',
      btnExit: 'Close',
      btnRelaunch: 'Restart DSH',
      btnAuto: 'Find Faulty Plugin',
      btnRestore: 'Restore Backup',
      btnReport: 'Copy Report',
      btnCopied: 'Copied',
      runningTitle: 'Checking plugins…',
      runningHint: 'Testing plugins safely in the background, please wait.',
      doneTitle: 'Faulty plugin disabled',
      doneSelectTitle: 'Faulty plugin found — review plugins',
      doneMultiTitle: (n) => 'Found ' + n + ' faulty plugins — review list',
      manualSelectTitle: 'Choose plugins manually',
      manualSelectHint: 'Checked = Enabled, Unchecked = Disabled. Click Save & Close to apply.',
      baselineFailedTitle: 'Still fails with all third-party plugins disabled',
      baselineFailedHint: 'This points to an app or environment issue. Your config was left unchanged.',
      partialTitle: 'Partial suspects found — startup still fails',
      partialHint: 'Your config is unchanged. Adjust checkboxes, restore backup, or copy report.',
      diagTitle: 'Diagnostics',
      doneHint: 'Healthy plugins and personal settings were kept intact.',
      doneSelectHint: 'Uncheck to disable a plugin, then apply or restart.',
      statusRunning: 'Enabled',
      statusDisabled: 'Disabled',
      statusCore: 'Required',
      tagCore: '🔒 Core · Required',
      tagBuiltin: 'Built-in',
      tagFaulty: '⚠ Faulty',
      tagPreDisabled: 'Pre-disabled',
      btnApply: 'Save & Close',
      appliedNotice: 'Backup saved and changes applied.',
      filterPlaceholder: 'Search plugin…',
      filterDisabledOnly: 'Disabled only',
      filterResetDefault: 'Recommended',
      filterEmpty: 'No matching plugins',
      mCulprit: 'Faulty',
      mPreserved: 'Enabled',
      mSteps: 'Checks',
      restoredTitle: 'Backup restored',
      restoredHint: 'Reverted to the latest backup file.',
      unresolvedTitle: 'Could not isolate faulty plugin',
      unresolvedHint: 'No changes were made. Restore a backup or copy the report.',
      cancelledTitle: 'Exited without changes',
      cancelledHint: 'You can close this window.',
      exitOk: 'OK',
      exitFail: 'FAIL',
    };
    const t = lang === 'en' ? en : zh;
    let copied = false;
    let pollTimer = null;
    let draftPlugins = null;
    let filterQuery = '';
    let showDisabledOnly = false;

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function iconSmallStatus(kind) {
      if (kind === 'ok') {
        return '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' +
          '<circle cx="8" cy="8" r="7" fill="#059669"/>' +
          '<path d="M5 8.2L7 10.2L11 6" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
          '</svg>';
      }
      if (kind === 'warn') {
        return '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' +
          '<circle cx="8" cy="8" r="7" fill="#d97706"/>' +
          '<rect x="7.2" y="4" width="1.6" height="5" rx="0.8" fill="#ffffff"/>' +
          '<circle cx="8" cy="11" r="0.9" fill="#ffffff"/>' +
          '</svg>';
      }
      return '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' +
        '<circle cx="8" cy="8" r="7" fill="#dc2626"/>' +
        '<path d="M5.5 5.5L10.5 10.5M10.5 5.5L5.5 10.5" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round"/>' +
        '</svg>';
    }

    function iconLargeStatus(kind) {
      if (kind === 'ok') {
        return '<svg class="status-icon" width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">' +
          '<circle cx="16" cy="16" r="15" fill="#ecfdf5" stroke="#a7f3d0" stroke-width="1"/>' +
          '<path d="M10.2 16.4L14.2 20.4L21.8 12.2" fill="none" stroke="#059669" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>' +
          '</svg>';
      }
      if (kind === 'warn') {
        return '<svg class="status-icon" width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">' +
          '<circle cx="16" cy="16" r="15" fill="#fffbeb" stroke="#fde68a" stroke-width="1"/>' +
          '<rect x="14.7" y="9" width="2.6" height="9" rx="1.3" fill="#d97706"/>' +
          '<circle cx="16" cy="21.8" r="1.5" fill="#d97706"/>' +
          '</svg>';
      }
      return '<svg class="status-icon" width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">' +
        '<circle cx="16" cy="16" r="15" fill="#fef2f2" stroke="#fecaca" stroke-width="1"/>' +
        '<path d="M11.2 11.2L20.8 20.8M20.8 11.2L11.2 20.8" stroke="#dc2626" stroke-width="2.2" stroke-linecap="round"/>' +
        '</svg>';
    }

    async function post(path, payload) {
      const res = await fetch(path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Bisect-Token': BOOT.token,
        },
        body: JSON.stringify(payload || {}),
      });
      if (res.ok) {
        state = await res.json();
        if (Array.isArray(state.plugins) && state.plugins.length > 0 && !draftPlugins) {
          draftPlugins = state.plugins.map((p) => ({ ...p }));
        }
        render();
      }
    }

    async function refresh() {
      const res = await fetch('/api/state', { headers: { 'X-Bisect-Token': BOOT.token } });
      if (res.ok) {
        state = await res.json();
        if (Array.isArray(state.plugins) && state.plugins.length > 0 && !draftPlugins) {
          draftPlugins = state.plugins.map((p) => ({ ...p }));
        }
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

    function renderDiagnostics(diagText) {
      if (!diagText) return '';
      return '<div class="diag-section">' +
        '<div class="diag-label">' + esc(t.diagTitle) + '</div>' +
        '<pre class="error-block diag-block">' + esc(diagText) + '</pre>' +
      '</div>';
    }

    function renderDiff(diffPreview) {
      if (!diffPreview) return '';
      const lines = diffPreview.split(/\\r?\\n/).map((line) => {
        if (/^\\+\\s/.test(line)) {
          return '<span class="diff-line-add">' + esc(line) + '</span>';
        }
        return '<span style="display:block">' + esc(line) + '</span>';
      }).join('');
      return '<pre class="diffbox">' + lines + '</pre>';
    }

    function buildLiveDiff(plugins) {
      const disabled = (plugins || []).filter((p) => !p.protected && p.disabled);
      if (!disabled.length) {
        return lang === 'en'
          ? '# All plugins kept running (none disabled)'
          : '# 全部插件保持运行（未禁用任何插件）';
      }
      return disabled.map((p) => '    - id: ' + p.id + '\\n+     disabled: true').join('\\n');
    }

    function buildPluginRowsHtml(plugins) {
      const culpritList = Array.isArray(state.culprits) && state.culprits.length
        ? state.culprits
        : (state.culprit ? [state.culprit] : []);
      const culpritSet = new Set(culpritList);
      const q = filterQuery.trim().toLowerCase();
      const matched = [];
      for (let idx = 0; idx < plugins.length; idx += 1) {
        const p = plugins[idx];
        const isLocked = Boolean(p.protected);
        const isRunning = isLocked || !p.disabled;
        if (showDisabledOnly && isRunning) continue;
        if (q) {
          const hay = (String(p.id || '') + ' ' + String(p.name || '')).toLowerCase();
          if (!hay.includes(q)) continue;
        }
        const isCulprit = culpritSet.has(p.id);
        const isBuiltin = !isLocked && p.pluginRole === 'builtin';
        const tagsHtml = [
          isCulprit ? '<span class="tag tag-culprit">' + esc(t.tagFaulty) + '</span>' : '',
          isLocked ? '<span class="tag tag-core">' + esc(t.tagCore) + '</span>' : '',
          isBuiltin ? '<span class="tag tag-builtin">' + esc(t.tagBuiltin) + '</span>' : '',
          p.originallyDisabled && !isCulprit ? '<span class="tag tag-muted">' + esc(t.tagPreDisabled) + '</span>' : '',
        ].filter(Boolean).join('');
        const statusLabel = isLocked ? t.statusCore : (isRunning ? t.statusRunning : t.statusDisabled);
        matched.push(
          '<div class="plugin-row ' + (isCulprit ? 'is-culprit' : '') + '">' +
            '<label class="plugin-label ' + (isLocked ? 'locked' : '') + '">' +
              '<input type="checkbox" data-pidx="' + idx + '" ' + (isRunning ? 'checked' : '') + ' ' + (isLocked ? 'disabled' : '') + ' />' +
              '<span class="plugin-name">' + esc(p.id || p.name) + '</span>' +
              tagsHtml +
            '</label>' +
            '<span class="plugin-status ' + (isRunning ? 'status-running' : 'status-disabled') + '">' +
              '<span class="status-dot"></span>' +
              esc(statusLabel) +
            '</span>' +
          '</div>'
        );
      }
      if (!matched.length) {
        return '<div class="plugin-empty">' + esc(t.filterEmpty) + '</div>';
      }
      return matched.join('');
    }

    function renderPluginChecklist(plugins) {
      if (!plugins || !plugins.length) return '';
      const hasCulprits = (Array.isArray(state.culprits) && state.culprits.length > 0) || Boolean(state.culprit);
      return (
        '<div class="filter-bar">' +
          '<input type="search" class="filter-input" id="pluginFilterInput" value="' + esc(filterQuery) + '" placeholder="' + esc(t.filterPlaceholder) + '" aria-label="' + esc(t.filterPlaceholder) + '" />' +
          '<button type="button" class="filter-link ' + (showDisabledOnly ? 'active' : '') + '" id="btnFilterDisabled">' + esc(t.filterDisabledOnly) + '</button>' +
          (hasCulprits
            ? '<button type="button" class="filter-link" id="btnResetRecommended">' + esc(t.filterResetDefault) + '</button>'
            : '') +
        '</div>' +
        '<div class="plugin-list" id="pluginListRows">' + buildPluginRowsHtml(plugins) + '</div>'
      );
    }

    function buildClipboardReport() {
      if (state.report) return state.report;
      const safeExcerpt = String(state.errorExcerpt || '')
        .replace(/[A-Za-z]:\\\\Users\\\\[^\\\\\\s'"]+/g, '<HOME>')
        .replace(/\\/Users\\/[^/\\s'"]+/g, '<HOME>')
        .replace(/\\/home\\/[^/\\s'"]+/g, '<HOME>')
        .replace(/\\b(sk-[A-Za-z0-9_-]{8,})\\b/g, '<REDACTED_KEY>');
      const diag = state.probeDiagnostics ? '\\n\\n### Probe Diagnostics\\n\`\`\`text\\n' + state.probeDiagnostics + '\\n\`\`\`' : '';
      return '### DSH Crash Diagnostic Report (dsh-plugin-bisect)\\n\\n' +
        '- Source: ' + (state.sourceLabel || 'cordis.patch.yml') + '\\n\\n' +
        '\`\`\`text\\n' + safeExcerpt + '\\n\`\`\`' + diag;
    }

    function render() {
      const el = document.getElementById('app');
      const phase = state.phase || 'prompt';
      let iconKind = 'error';
      let bodyHtml = '';
      let footerLeft = '';
      let footerRight = '';

      if (phase === 'prompt') {
        iconKind = 'error';
        bodyHtml =
          '<h1>' + esc(t.promptTitle) + '</h1>' +
          '<p class="subhint">' + esc(t.promptHint) + '</p>' +
          (state.usedBackup ? '<div class="notice">' + esc(t.bakTitle) + '<code>' + esc(state.sourceLabel) + '</code></div>' : '') +
          (state.errorExcerpt ? '<div class="error-block">' + esc(state.errorExcerpt) + '</div>' : '');
        footerLeft =
          '<button class="btn btn-ghost" id="btnClose">' + esc(t.btnExit) + '</button>' +
          '<button class="btn btn-secondary" id="btnCopy">' + esc(copied ? t.btnCopied : t.btnReport) + '</button>';
        footerRight =
          '<button class="btn btn-secondary" id="btnRestore">' + esc(t.btnRestore) + '</button>' +
          '<button class="btn btn-primary" id="btnAuto">' + esc(t.btnAuto) + '</button>';
      } else if (phase === 'running') {
        iconKind = 'warn';
        bodyHtml =
          '<h1>' + esc(t.runningTitle) + '</h1>' +
          '<p class="subhint">' + esc(t.runningHint) + '</p>' +
          renderSteps(state.steps);
        footerRight =
          '<button class="btn btn-primary" disabled>' + esc(t.runningTitle) + '</button>';
      } else if (phase === 'resolved') {
        iconKind = 'ok';
        const activeList = draftPlugins || state.plugins || [];
        const hasChecklist = activeList.length > 0;
        const culpritList = Array.isArray(state.culprits) && state.culprits.length
          ? state.culprits
          : (state.culprit ? [state.culprit] : []);
        const runningCount = hasChecklist
          ? activeList.filter((p) => p.protected || !p.disabled).length
          : state.preservedCount;
        const totalCount = hasChecklist ? activeList.length : state.totalPlugins;
        const culpritSummary = culpritList.length ? culpritList.join(', ') : '-';
        const resolvedTitle = !hasChecklist
          ? t.doneTitle
          : culpritList.length > 1
            ? t.doneMultiTitle(culpritList.length)
            : culpritList.length === 1
              ? t.doneSelectTitle
              : t.manualSelectTitle;
        const resolvedHint = !hasChecklist
          ? t.doneHint
          : culpritList.length > 0
            ? t.doneSelectHint
            : t.manualSelectHint;
        const liveDiff = hasChecklist ? buildLiveDiff(activeList) : state.diffPreview;

        bodyHtml =
          '<h1>' + esc(resolvedTitle) + '</h1>' +
          '<p class="subhint">' + esc(resolvedHint) + '</p>' +
          '<div class="metrics">' +
            '<div><div class="metric-label">' + esc(t.mCulprit) + '</div><div class="metric-value metric-err" title="' + esc(culpritSummary) + '">' + esc(culpritSummary) + '</div></div>' +
            '<div><div class="metric-label">' + esc(t.mPreserved) + '</div><div class="metric-value metric-ok">' + esc(runningCount) + '/' + esc(totalCount) + '</div></div>' +
            '<div><div class="metric-label">' + esc(t.mSteps) + '</div><div class="metric-value">' + esc((state.steps || []).length) + '</div></div>' +
          '</div>' +
          (hasChecklist ? renderPluginChecklist(activeList) : '') +
          (state.applyError ? '<div class="apply-error-banner">' + esc(state.applyError) + '</div>' : '') +
          (state.selectionSaved && !state.applyError ? '<div class="apply-banner">' + esc(t.appliedNotice) + '</div>' : '') +
          renderDiff(state.selectionSaved && state.diffPreview ? state.diffPreview : liveDiff);
        footerLeft =
          '<button class="btn btn-ghost" id="btnClose">' + esc(t.btnExit) + '</button>';
        footerRight =
          '<button class="btn btn-secondary" id="btnCopy">' + esc(copied ? t.btnCopied : t.btnReport) + '</button>' +
          (hasChecklist
            ? '<button class="btn ' + (state.selectionSaved ? 'btn-secondary' : 'btn-primary') + '" id="btnApply">' + esc(t.btnApply) + '</button>'
            : '') +
          '<button class="btn ' + (hasChecklist && !state.selectionSaved ? 'btn-secondary' : 'btn-primary') + '" id="btnRelaunch">' + esc(t.btnRelaunch) + '</button>';
      } else if (phase === 'partial') {
        iconKind = 'warn';
        const activeList = draftPlugins || state.plugins || [];
        const hasChecklist = activeList.length > 0;
        const partialList = Array.isArray(state.culprits) ? state.culprits : [];
        const runningCount = hasChecklist
          ? activeList.filter((p) => p.protected || !p.disabled).length
          : state.preservedCount;
        const totalCount = hasChecklist ? activeList.length : state.totalPlugins;
        bodyHtml =
          '<h1>' + esc(t.partialTitle) + '</h1>' +
          '<p class="subhint">' + esc(t.partialHint) + '</p>' +
          '<div class="metrics">' +
            '<div><div class="metric-label">' + esc(t.mCulprit) + '</div><div class="metric-value metric-err" title="' + esc(partialList.join(', ')) + '">' + esc(partialList.join(', ') || '-') + '</div></div>' +
            '<div><div class="metric-label">' + esc(t.mPreserved) + '</div><div class="metric-value">' + esc(runningCount) + '/' + esc(totalCount) + '</div></div>' +
            '<div><div class="metric-label">' + esc(t.mSteps) + '</div><div class="metric-value">' + esc((state.steps || []).length) + '</div></div>' +
          '</div>' +
          renderDiagnostics(state.probeDiagnostics) +
          (hasChecklist ? renderPluginChecklist(activeList) : '') +
          (state.applyError ? '<div class="apply-error-banner">' + esc(state.applyError) + '</div>' : '') +
          (state.selectionSaved && !state.applyError ? '<div class="apply-banner">' + esc(t.appliedNotice) + '</div>' : '');
        footerLeft =
          '<button class="btn btn-ghost" id="btnClose">' + esc(t.btnExit) + '</button>' +
          '<button class="btn btn-secondary" id="btnCopy">' + esc(copied ? t.btnCopied : t.btnReport) + '</button>';
        footerRight =
          (hasChecklist ? '<button class="btn btn-secondary" id="btnApply">' + esc(t.btnApply) + '</button>' : '') +
          (state.selectionSaved ? '<button class="btn btn-secondary" id="btnRelaunch">' + esc(t.btnRelaunch) + '</button>' : '') +
          '<button class="btn btn-primary" id="btnRestore">' + esc(t.btnRestore) + '</button>';
      } else if (phase === 'baseline_failed') {
        iconKind = 'error';
        bodyHtml =
          '<h1>' + esc(t.baselineFailedTitle) + '</h1>' +
          '<p class="subhint">' + esc(t.baselineFailedHint) + '</p>' +
          renderSteps(state.steps) +
          renderDiagnostics(state.probeDiagnostics);
        footerLeft =
          '<button class="btn btn-ghost" id="btnClose">' + esc(t.btnExit) + '</button>' +
          '<button class="btn btn-secondary" id="btnCopy">' + esc(copied ? t.btnCopied : t.btnReport) + '</button>';
        footerRight =
          '<button class="btn btn-primary" id="btnRestore">' + esc(t.btnRestore) + '</button>';
      } else if (phase === 'restored') {
        iconKind = 'ok';
        bodyHtml =
          '<h1>' + esc(t.restoredTitle) + '</h1>' +
          '<p class="subhint">' + esc(t.restoredHint) + '</p>' +
          (state.backupPath ? '<pre class="diffbox">' + esc(state.backupPath) + '</pre>' : '');
        footerLeft =
          '<button class="btn btn-ghost" id="btnClose">' + esc(t.btnExit) + '</button>';
        footerRight =
          '<button class="btn btn-primary" id="btnRelaunch">' + esc(t.btnRelaunch) + '</button>';
      } else if (phase === 'cancelled') {
        iconKind = 'warn';
        bodyHtml = '<h1>' + esc(t.cancelledTitle) + '</h1><p class="subhint">' + esc(t.cancelledHint) + '</p>';
      } else {
        iconKind = 'error';
        bodyHtml =
          '<h1>' + esc(t.unresolvedTitle) + '</h1>' +
          '<p class="subhint">' + esc(t.unresolvedHint) + '</p>' +
          renderSteps(state.steps) +
          renderDiagnostics(state.probeDiagnostics);
        footerLeft =
          '<button class="btn btn-ghost" id="btnClose">' + esc(t.btnExit) + '</button>' +
          '<button class="btn btn-secondary" id="btnCopy">' + esc(copied ? t.btnCopied : t.btnReport) + '</button>';
        footerRight =
          '<button class="btn btn-primary" id="btnRestore">' + esc(t.btnRestore) + '</button>';
      }

      const hasFooter = Boolean(footerLeft || footerRight);
      el.innerHTML =
        '<header class="card-header">' +
          '<div class="card-brand">' +
            iconSmallStatus(iconKind) +
            '<span>' + esc(t.winTitle) + '</span>' +
          '</div>' +
        '</header>' +
        '<section class="body">' +
          '<div class="content-row">' +
            iconLargeStatus(iconKind) +
            '<div class="content-main">' +
              bodyHtml +
            '</div>' +
          '</div>' +
        '</section>' +
        (hasFooter
          ? '<footer class="footer-bar">' +
              '<div class="footer-group">' + footerLeft + '</div>' +
              '<div class="footer-group">' + footerRight + '</div>' +
            '</footer>'
          : '');

      function tryCloseWindow() {
        try { window.open('', '_self'); } catch {}
        try { window.close(); } catch {}
        setTimeout(() => { try { window.close(); } catch {} }, 80);
      }

      const bind = (id, fn) => { const b = document.getElementById(id); if (b) b.onclick = fn; };
      const bindCheckboxes = () => {
        el.querySelectorAll('[data-pidx]').forEach((chk) => {
          chk.onchange = () => {
            const idx = Number(chk.getAttribute('data-pidx'));
            if (draftPlugins && draftPlugins[idx] && !draftPlugins[idx].protected) {
              draftPlugins[idx].disabled = !chk.checked;
              state.selectionSaved = false;
              render();
            }
          };
        });
      };
      bindCheckboxes();
      const filterInput = document.getElementById('pluginFilterInput');
      if (filterInput) {
        filterInput.oninput = () => {
          filterQuery = filterInput.value || '';
          const rowsEl = document.getElementById('pluginListRows');
          if (rowsEl) {
            rowsEl.innerHTML = buildPluginRowsHtml(draftPlugins || state.plugins || []);
            bindCheckboxes();
          }
        };
      }
      bind('btnFilterDisabled', () => {
        showDisabledOnly = !showDisabledOnly;
        render();
      });
      bind('btnResetRecommended', () => {
        const culpritList = Array.isArray(state.culprits) && state.culprits.length
          ? state.culprits
          : (state.culprit ? [state.culprit] : []);
        const culpritSet = new Set(culpritList);
        const base = draftPlugins || state.plugins || [];
        draftPlugins = base.map((p) =>
          p.protected
            ? { ...p, disabled: false }
            : { ...p, disabled: Boolean(p.originallyDisabled || culpritSet.has(p.id)) }
        );
        state.selectionSaved = false;
        filterQuery = '';
        showDisabledOnly = false;
        render();
      });
      bind('btnAuto', async () => {
        draftPlugins = null;
        filterQuery = '';
        showDisabledOnly = false;
        await post('/api/auto-bisect');
        if (state.phase === 'running') {
          pollTimer = setTimeout(refresh, 200);
        }
      });
      bind('btnApply', async () => {
        const list = draftPlugins || state.plugins || [];
        const disabledIds = list.filter((p) => !p.protected && p.disabled).map((p) => p.id);
        const enabledIds = list.filter((p) => p.protected || !p.disabled).map((p) => p.id);
        await post('/api/apply-selection', { disabledIds, enabledIds });
        if (state.selectionSaved && !state.applyError) {
          await post('/api/close');
          tryCloseWindow();
          return;
        }
        if (Array.isArray(state.plugins) && state.plugins.length > 0) {
          draftPlugins = state.plugins.map((p) => ({ ...p }));
          render();
        }
      });
      bind('btnRestore', async () => {
        await post('/api/restore');
        if (state.phase === 'restored') {
          await post('/api/close');
          tryCloseWindow();
        }
      });
      bind('btnRelaunch', async () => {
        const list = draftPlugins || state.plugins || [];
        if (list.length > 0 && !state.selectionSaved) {
          const disabledIds = list.filter((p) => !p.protected && p.disabled).map((p) => p.id);
          const enabledIds = list.filter((p) => p.protected || !p.disabled).map((p) => p.id);
          await post('/api/apply-selection', { disabledIds, enabledIds });
          if (state.applyError || !state.selectionSaved) {
            return;
          }
        }
        await post('/api/relaunch');
        tryCloseWindow();
      });
      bind('btnClose', async () => {
        await post('/api/close');
        tryCloseWindow();
      });
      bind('btnCopy', async () => {
        try {
          await navigator.clipboard.writeText(buildClipboardReport());
          copied = true;
          render();
          setTimeout(() => { copied = false; render(); }, 1500);
        } catch {}
      });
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
    if (!BOOT.previewMode) {
      setInterval(async () => {
        try {
          const res = await fetch('/api/heartbeat', {
            method: 'POST',
            headers: { 'X-Bisect-Token': BOOT.token },
          });
          if (res.ok) {
            const hb = await res.json();
            if (hb?.autoClosed) {
              try { window.open('', '_self'); } catch {}
              try { window.close(); } catch {}
            }
          }
        } catch {}
      }, 1000);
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
  lang = 'auto',
  dshHome = '',
  sourceLabel = 'cordis.patch.yml',
  usedBackup = false,
  errorExcerpt = '',
  onAutoBisect,
  onApplySelection,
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
    culprits: [],
    preservedCount: 0,
    totalPlugins: 0,
    plugins: [],
    selectionSaved: false,
    applyError: '',
    diffPreview: '',
    probeDiagnostics: '',
    report: '',
    backupPath: '',
  };

  let resolveAction;
  let actionSettled = false;
  let lastHeartbeatAt = Date.now();
  let forceClosePromise = null;
  const trackedAppWindows = [];
  const windowUserDataDir = path.join(
    os.tmpdir(),
    `dsh-bisect-ui-window-${process.pid}-${token.slice(0, 8)}`,
  );
  const closeTrackedAppWindows = () => {
    for (const item of trackedAppWindows) {
      try {
        if (!item?.pid) continue;
        if (
          Number.isFinite(item.startedAt) &&
          !isSameProcess(item.pid, item.startedAt)
        ) {
          continue;
        }
        terminatePidCleanly(item.pid);
      } catch {
        // ignore
      }
    }
  };
  const actionPromise = new Promise((resolve) => {
    resolveAction = (payload) => {
      if (actionSettled) return;
      actionSettled = true;
      resolve(payload);
    };
  });

  const readJsonBody = (req) =>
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
      lastHeartbeatAt = Date.now();
      const pageLang =
        lang === 'zh' || lang === 'en'
          ? lang
          : resolveUserLanguage({
              explicitLang: lang,
              dshHome,
              logText: state.errorExcerpt,
              acceptLanguage: req.headers['accept-language'] || '',
            });
      const html = renderRecoveryDialogHtml({
        token,
        lang: pageLang,
        initialState: state,
        previewMode,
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

    const reqToken = req.headers['x-bisect-token'];
    if (reqToken !== token) {
      sendJson(403, { error: 'invalid_token' });
      return;
    }

    lastHeartbeatAt = Date.now();

    if (req.method === 'POST' && reqPath === '/api/heartbeat') {
      sendJson(200, { ok: true, autoClosed: state.phase === 'auto_closed' });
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
      state.plugins = [];
      state.culprit = null;
      state.culprits = [];
      state.selectionSaved = false;
      state.applyError = '';
      state.diffPreview = '';
      state.probeDiagnostics = '';
      state.report = '';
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
          const culpritList = Array.isArray(outcome?.culprits) && outcome.culprits.length
            ? outcome.culprits
            : (outcome?.culprit ? [outcome.culprit] : []);
          const pluginList = Array.isArray(outcome?.plugins) ? outcome.plugins : [];
          if (outcome && outcome.baselineFailed) {
            state.phase = 'baseline_failed';
            state.report = outcome.report || '';
            state.probeDiagnostics = outcome.probeDiagnostics || '';
            state.culprit = null;
            state.culprits = [];
            state.plugins = [];
          } else if (outcome && outcome.partial) {
            state.phase = 'partial';
            state.culprit = null;
            state.culprits = culpritList;
            state.preservedCount = outcome.preservedCount;
            state.totalPlugins = outcome.totalPlugins;
            state.plugins = pluginList;
            state.probeDiagnostics = outcome.probeDiagnostics || '';
            state.selectionSaved = false;
            state.applyError = '';
            state.diffPreview = '';
            state.report = outcome.report || '';
            state.backupPath = '';
          } else if (outcome && (culpritList.length > 0 || pluginList.length > 0)) {
            state.phase = 'resolved';
            state.culprit = culpritList[0] || null;
            state.culprits = culpritList;
            state.preservedCount = outcome.preservedCount;
            state.totalPlugins = outcome.totalPlugins;
            state.plugins = pluginList;
            state.selectionSaved = Boolean(outcome.selectionSaved);
            state.applyError = '';
            state.probeDiagnostics = '';
            state.diffPreview = outcome.diffPreview || '';
            state.report = outcome.report || '';
            state.backupPath = outcome.backupPath || '';
          } else {
            state.phase = 'unresolved';
            state.probeDiagnostics = outcome?.probeDiagnostics || '';
            state.report = outcome?.report || '';
          }
        })
        .catch((err) => {
          const msg = String(err?.stack || err?.message || err || 'auto_bisect_failed')
            .replace(/[A-Za-z]:\\Users\\[^\\\s'"]+/g, '<HOME>')
            .replace(/\/Users\/[^/\s'"]+/g, '<HOME>')
            .replace(/\/home\/[^/\s'"]+/g, '<HOME>')
            .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '<REDACTED_KEY>');
          state.phase = 'unresolved';
          state.probeDiagnostics = msg.slice(0, 1200);
        });
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/apply-selection') {
      const body = await readJsonBody(req);
      const disabledIds = Array.isArray(body.disabledIds) ? body.disabledIds.map(String) : [];
      const enabledIds = Array.isArray(body.enabledIds) ? body.enabledIds.map(String) : [];
      state.applyError = '';
      if (typeof onApplySelection === 'function') {
        try {
          const resApply = await onApplySelection({ disabledIds, enabledIds });
          if (resApply?.error) {
            state.applyError = String(resApply.error);
            state.selectionSaved = false;
            sendJson(200, state);
            return;
          }
          if (resApply) {
            if (Array.isArray(resApply.plugins)) state.plugins = resApply.plugins;
            if (typeof resApply.diffPreview === 'string') state.diffPreview = resApply.diffPreview;
            if (typeof resApply.backupPath === 'string') state.backupPath = resApply.backupPath;
            if (typeof resApply.preservedCount === 'number') state.preservedCount = resApply.preservedCount;
            if (typeof resApply.totalPlugins === 'number') state.totalPlugins = resApply.totalPlugins;
          }
        } catch (err) {
          state.applyError = err?.message ? String(err.message) : 'Failed to save selection';
          state.selectionSaved = false;
          sendJson(200, state);
          return;
        }
      } else {
        const disabledSet = new Set(disabledIds);
        state.plugins = (state.plugins || []).map((p) =>
          p.protected ? { ...p, disabled: false } : { ...p, disabled: disabledSet.has(p.id) },
        );
      }
      state.selectionSaved = true;
      sendJson(200, state);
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
  const openWindow = () =>
    openLocalUrl(url, {
      windowWidth: 600,
      windowHeight: 500,
      userDataDir: windowUserDataDir,
      onSpawnChild: (child) => {
        const pid = Number.isInteger(child?.pid) ? child.pid : 0;
        if (!pid) return;
        const startedAt = getProcessStartTimeMs(pid, { platform: process.platform });
        trackedAppWindows.push({ pid, startedAt: Number.isFinite(startedAt) ? startedAt : null });
      },
    });

  if (openBrowser) {
    openWindow();
  }

  return {
    url,
    token,
    port: addr.port,
    openWindow,
    isUiAlive: (maxStaleMs = 7000) => Date.now() - lastHeartbeatAt <= maxStaleMs,
    isSettled: () => actionSettled,
    getState: () => ({ ...state }),
    waitForAction: () => actionPromise,
    isClosing: () => Boolean(forceClosePromise),
    forceClose: () => {
      if (forceClosePromise) return forceClosePromise;
      state.phase = 'auto_closed';
      forceClosePromise = new Promise((resolve) => {
        // Give the page a short window to receive autoClosed via heartbeat and close
        // itself. Only after that grace period terminate our own Chromium --app child
        // (verified by PID start time) — never kill unrelated browser processes.
        const handshakeMs = 2600;
        const startedAt = Date.now();
        const timer = setInterval(() => {
          if (Date.now() - startedAt < handshakeMs) return;
          clearInterval(timer);
          closeTrackedAppWindows();
          resolveAction({ action: 'auto_closed', state: { ...state } });
          server.close(() => resolve());
        }, 200);
        if (typeof timer.unref === 'function') timer.unref();
      });
      return forceClosePromise;
    },
    close: () =>
      new Promise((resolve) => {
        resolveAction({ action: 'closed', state: { ...state } });
        server.close(() => resolve());
      }),
  };
}
