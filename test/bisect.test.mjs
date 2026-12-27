import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';
import {
  CRASH_OBSERVATION_WINDOW_MS,
  HOST_HEALTHY_STABLE_MS,
  LAUNCHER_MARKER,
  ackFirstRunNotice,
  answerBad,
  answerGood,
  answerSkip,
  buildAppWindowSpec,
  buildAutoStartSpec,
  buildGuardLauncherSpec,
  buildIssueReport,
  buildUiPluginList,
  closeNativeErrorShell,
  completeFirstRunConsent,
  createBisectSession,
  createGuardLauncher,
  detectDshLaunchCandidates,
  disableAutoStart,
  enableAutoStart,
  extractErrorHints,
  getAutoStartStatus,
  getHostHeartbeatPath,
  getPluginRole,
  getWatchdogLogPath,
  getWatchdogStatus,
  initializeFirstRunDefaults,
  inspectProbeResult,
  isHostHealthy,
  maxStepsFor,
  mergeProfilePlugins,
  normalizeLangPreference,
  normalizeSpawnInvocation,
  openLocalUrl,
  parseCordisPatch,
  probeHealthUrl,
  readGuardConfig,
  recordWatchdogError,
  redactReportText,
  registerWatchdogDaemon,
  releaseWatchdogDaemon,
  removeGuardLauncher,
  renderRecoveryDialogHtml,
  renderSetupDialogHtml,
  resolveUserLanguage,
  runAutoProbeProcess,
  runCleanup,
  runCrashRecoveryCycle,
  runPreflight,
  runWatchdogLoop,
  setDisabledPluginsInYaml,
  setGuardEnabled,
  spawnWatchdogDaemon,
  spawnWatchdogSidecar,
  startHostHeartbeat,
  startRecoveryUiServer,
  startSetupUiServer,
  summarizePatchDiff,
  terminatePidCleanly,
  undoStep,
  writeGuardConfig,
  writeHostHeartbeat,
} from '../src/index.mjs';
import { apply as applyBisectPlugin, name as pluginName } from '../src/plugin.mjs';
import {
  createIsolatedDshHome,
  detectDshProfile,
  discoverBundlePlugins,
  findLatestBackup,
  openSetupUi,
  readRecentHostCrashLog,
  resolveCrashLogDirs,
  restoreLatestBackup,
  runAutoBisect,
  runDoctor,
  runGuardMode,
} from '../src/guard-cli.mjs';

const execFileAsync = promisify(execFile);

const SAMPLE_PATCH = `# User preferences comment must stay intact
- id: web-theme
  theme: dark
  locale: zh-CN

- insert:
    - id: core-web
      name: '@deepseek-ai/dsh-web-app'
    - id: plugin-a
      name: 'dsh-plugin-a'
    - id: plugin-b
      name: 'dsh-plugin-b' # keep inline note
    - id: broken-widget
      name: '@local/broken-widget'
    - id: plugin-d
      name: 'dsh-plugin-d'
      disabled: false
    - id: already-off
      name: 'dsh-already-off'
      disabled: true
`;

test('parseCordisPatch handles comments, overrides, quoted names, disabled flags, and CRLF', () => {
  const crlf = SAMPLE_PATCH.replace(/\n/g, '\r\n');
  const parsed = parseCordisPatch(crlf);

  assert.equal(parsed.eol, '\r\n');
  assert.equal(parsed.isSanitizedEmpty, false);
  assert.equal(parsed.entries.length, 7);

  const core = parsed.entries.find((e) => e.id === 'core-web');
  assert.equal(core?.protected, true);
  assert.equal(core?.section, 'insert');

  const pluginB = parsed.entries.find((e) => e.id === 'plugin-b');
  assert.equal(pluginB?.name, 'dsh-plugin-b');

  const alreadyOff = parsed.entries.find((e) => e.id === 'already-off');
  assert.equal(alreadyOff?.disabled, true);

  const override = parsed.entries.find((e) => e.id === 'web-theme');
  assert.equal(override?.section, 'override');

  const empty = parseCordisPatch('[]\n');
  assert.equal(empty.isSanitizedEmpty, true);
});

test('setDisabledPluginsInYaml disables only target plugin while preserving comments and settings', () => {
  const next = setDisabledPluginsInYaml(SAMPLE_PATCH, ['broken-widget']);
  assert.match(next, /# User preferences comment must stay intact/);
  assert.match(next, /theme: dark/);
  assert.match(next, /locale: zh-CN/);
  assert.match(next, /# keep inline note/);

  const diff = summarizePatchDiff(SAMPLE_PATCH, next);
  assert.deepEqual(diff, [
    {
      id: 'broken-widget',
      name: '@local/broken-widget',
      change: 'disabled',
      disabled: true,
    },
  ]);

  const reEnabled = setDisabledPluginsInYaml(next, [], { enableIds: ['broken-widget'] });
  assert.deepEqual(summarizePatchDiff(next, reEnabled), [
    {
      id: 'broken-widget',
      name: '@local/broken-widget',
      change: 'enabled',
      disabled: false,
    },
  ]);
});

test('runPreflight catches duplicate IDs, missing name, and ERR_MODULE_NOT_FOUND log hints', () => {
  const yaml = `- insert:
    - id: dup-a
      name: 'pkg-a'
    - id: dup-a
      name: 'pkg-a-v2'
    - id: no-name-entry
    - id: stale-mod
      name: '@local/stale-mod'
`;
  const log = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@local/stale-mod' imported from boot";
  const result = runPreflight(yaml, log);

  assert.ok(result.issues.some((i) => i.code === 'duplicate_id' && i.pluginId === 'dup-a'));
  assert.ok(result.issues.some((i) => i.code === 'missing_name' && i.pluginId === 'no-name-entry'));
  assert.deepEqual(result.directSuspectIds, ['stale-mod']);
});

test('createBisectSession converges in at most log2(16)=4 steps and supports undo/skip', () => {
  const plugins = Array.from({ length: 16 }, (_, idx) => ({
    id: `p-${idx + 1}`,
    name: `plugin-${idx + 1}`,
    disabled: false,
    protected: false,
  }));
  const culpritId = 'p-11';
  assert.equal(maxStepsFor(16), 4);

  let session = createBisectSession(plugins);
  assert.equal(session.status, 'running');
  assert.equal(session.maxSteps, 4);

  // Exercise wrong turn + undo on step 1
  const wrongTurn = answerBad(session);
  const undone = undoStep(wrongTurn);
  assert.equal(undone.stepNumber, 1);
  assert.deepEqual(undone.enabledIds, session.enabledIds);

  // Exercise skip/rotate
  const skipped = answerSkip(session);
  assert.equal(skipped.candidates.length, 16);
  session = undoStep(skipped);

  while (session.status === 'running') {
    const culpritInEnabled = session.enabledIds.includes(culpritId);
    session = culpritInEnabled ? answerBad(session) : answerGood(session);
  }

  assert.equal(session.outcome, 'found');
  assert.equal(session.culprit?.id, culpritId);
  assert.ok(session.history.length <= 4);

  // Edge cases: 0 and 1 candidate
  assert.equal(createBisectSession([]).outcome, 'no_candidates');
  const single = createBisectSession([plugins[0]]);
  assert.equal(single.outcome, 'found');
  assert.equal(single.culprit?.id, 'p-1');
});

test('redactReportText & buildIssueReport strip home paths and API keys in zh and en', () => {
  const dirty =
    'Failed loading /Users/alice/dsh/mod.js and C:\\Users\\bob\\app.js with sk-1234567890abcdef and ghp_abcdefghijklmno and Bearer eyJhbGciOiJIUzI1NiJ9.abc';
  const clean = redactReportText(dirty);
  assert.ok(!clean.includes('alice'));
  assert.ok(!clean.includes('bob'));
  assert.ok(!clean.includes('sk-1234567890abcdef'));
  assert.ok(!clean.includes('ghp_abcdefghijklmno'));
  assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'));

  const zhReport = buildIssueReport({
    culprit: { id: 'broken-widget', name: '@local/broken-widget' },
    totalPlugins: 8,
    preservedCount: 7,
    history: [{}, {}, {}],
    errorLog: dirty,
    lang: 'zh',
  });
  assert.match(zhReport, /定位插件/);
  assert.match(zhReport, /broken-widget/);
  assert.ok(!zhReport.includes('alice'));

  const enReport = buildIssueReport({
    culprit: { id: 'broken-widget', name: '@local/broken-widget' },
    totalPlugins: 8,
    preservedCount: 7,
    history: [{}, {}, {}],
    errorLog: dirty,
    lang: 'en',
  });
  assert.match(enReport, /Isolated plugin/);
  assert.ok(!enReport.includes('sk-1234567890abcdef'));
});

test('runAutoBisect isolates single broken plugin without modifying original YAML', async () => {
  const res = await runAutoBisect({
    yaml: SAMPLE_PATCH,
    runner: async ({ yaml }) => {
      const parsed = parseCordisPatch(yaml);
      const isBrokenActive = parsed.activePlugins.some((p) => p.id === 'broken-widget');
      return { ok: !isBrokenActive, output: isBrokenActive ? 'Boom' : 'OK' };
    },
  });

  assert.equal(res.outcome, 'found');
  assert.equal(res.culprit?.id, 'broken-widget');
  assert.equal(res.diff.length, 1);
  assert.equal(res.diff[0].id, 'broken-widget');
  assert.match(res.patchedYaml, /# User preferences comment must stay intact/);
});

test('end-to-end --guard catches crashing fake DSH, rescues .bak-*, disables only culprit, and --restore recovers original', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-e2e-'));
  const profileDir = path.join(tmpHome, 'profiles', 'web');
  fs.mkdirSync(profileDir, { recursive: true });

  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  fs.writeFileSync(patchPath, SAMPLE_PATCH, 'utf8');

  const fakeDsh = path.join(tmpHome, 'fake-dsh.mjs');
  fs.writeFileSync(
    fakeDsh,
    `import fs from 'node:fs';
import path from 'node:path';
const home = process.env.DSH_HOME;
const patch = fs.readFileSync(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
const lines = patch.split(/\\r?\\n/);
let inBroken = false;
let brokenDisabled = false;
for (const line of lines) {
  if (/id:\\s*broken-widget/.test(line)) { inBroken = true; continue; }
  if (inBroken && /^\\s*-\\s+/.test(line)) break;
  if (inBroken && /disabled:\\s*true/.test(line)) brokenDisabled = true;
}
if (!brokenDisabled) {
  console.error("Failed to load plugin '@local/broken-widget'");
  process.exit(1);
}
process.exit(0);
`,
    'utf8',
  );

  try {
    // 1. Run --guard on crashing profile
    const logs = [];
    const res = await runGuardMode({
      cmdArgs: [process.execPath, fakeDsh],
      dshHome: tmpHome,
      profile: 'web',
      lang: 'en',
      nonInteractiveChoice: '1',
      autoRelaunch: true,
      io: {
        write: (line) => logs.push(line),
        prompt: async () => '1',
        close: () => {},
      },
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.action, 'disabled_and_relaunched');
    assert.equal(res.culprit, 'broken-widget');
    assert.ok(findLatestBackup(profileDir));

    const fixedYaml = fs.readFileSync(patchPath, 'utf8');
    assert.match(fixedYaml, /# User preferences comment must stay intact/);
    const diff = summarizePatchDiff(SAMPLE_PATCH, fixedYaml);
    assert.deepEqual(diff, [
      { id: 'broken-widget', name: '@local/broken-widget', change: 'disabled', disabled: true },
    ]);

    // 2. Subsequent normal launch via --guard exits silently with code 0
    const silentLogs = [];
    const cleanRun = await runGuardMode({
      cmdArgs: [process.execPath, fakeDsh],
      dshHome: tmpHome,
      profile: 'web',
      io: {
        write: (line) => silentLogs.push(line),
        prompt: async () => '1',
        close: () => {},
      },
    });
    assert.equal(cleanRun.exitCode, 0);
    assert.equal(cleanRun.action, 'none');
    assert.equal(silentLogs.length, 0);

    // 3. Rescue from sanitized `[]` + `.bak-*`
    fs.writeFileSync(patchPath, '[]\n', 'utf8');
    const rescued = await runGuardMode({
      cmdArgs: [process.execPath, fakeDsh],
      dshHome: tmpHome,
      profile: 'web',
      fromBak: true,
      lang: 'zh',
      nonInteractiveChoice: '1',
      autoRelaunch: false,
      io: {
        write: () => {},
        prompt: async () => '1',
        close: () => {},
      },
    });
    assert.equal(rescued.culprit, 'broken-widget');
    const rescuedYaml = fs.readFileSync(patchPath, 'utf8');
    assert.match(rescuedYaml, /theme: dark/);

    // 4. --restore via real CLI binary restores backup byte-identically
    const binPath = path.resolve(process.cwd(), 'bin', 'dsh-plugin-bisect.mjs');
    const backupFile = findLatestBackup(profileDir);
    const expectedBackup = fs.readFileSync(backupFile.fullPath, 'utf8');
    await execFileAsync(process.execPath, [binPath, '--restore', '--dsh-home', tmpHome, '--profile', 'web']);
    assert.equal(fs.readFileSync(patchPath, 'utf8'), expectedBackup);

    // Also confirm restoreLatestBackup helper returns metadata
    const restoreMeta = restoreLatestBackup(profileDir);
    assert.equal(restoreMeta.restored, true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('buildGuardLauncherSpec generates valid win32, darwin, and linux standalone launchers', () => {
  const win = buildGuardLauncherSpec({
    platform: 'win32',
    outDir: 'C:\\Users\\Alice Smith\\Desktop',
    dshHome: 'C:\\Users\\Alice Smith\\.dsh',
    profile: 'web',
    launchCmd: 'dsh web',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    cliPath: 'C:\\tools\\dsh-plugin-bisect\\bin\\dsh-plugin-bisect.mjs',
    lang: 'zh',
  });
  assert.equal(win.fileName, 'DSH Guard.cmd');
  assert.ok(win.contents.includes(LAUNCHER_MARKER));
  assert.ok(win.contents.includes('\r\n'));
  assert.ok(win.contents.includes('--guard'));
  assert.ok(win.contents.includes('--ui'));

  const mac = buildGuardLauncherSpec({
    platform: 'darwin',
    outDir: '/Users/alice/Desktop',
    dshHome: '/Users/alice/.dsh',
    profile: 'web',
    launchCmd: 'dsh web',
    nodeBin: '/usr/local/bin/node',
    cliPath: '/opt/dsh bisect/cli.mjs',
    useUi: false,
    lang: 'en',
  });
  assert.equal(mac.fileName, 'DSH Guard.command');
  assert.equal(mac.executable, true);
  assert.ok(mac.contents.startsWith('#!/bin/sh\n'));
  assert.ok(mac.contents.includes("'/opt/dsh bisect/cli.mjs'"));
  assert.ok(!mac.contents.includes("'--ui'"));

  const linux = buildGuardLauncherSpec({
    platform: 'linux',
    outDir: '/home/alice/Desktop',
    dshHome: '/home/alice/.dsh',
    profile: 'web',
    launchCmd: 'dsh web',
    lang: 'zh',
  });
  assert.equal(linux.fileName, 'dsh-guard.desktop');
  assert.ok(linux.contents.includes('[Desktop Entry]'));
  assert.ok(linux.contents.includes('Terminal=true'));
  assert.ok(linux.contents.includes(LAUNCHER_MARKER));
});

test('createGuardLauncher, removeGuardLauncher, CLI flags, and plugin entry stay strictly opt-in', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-launcher-test-'));
  const tmpHome = path.join(tmpDir, 'dsh-home');
  const outDir = path.join(tmpDir, 'desktop');
  fs.mkdirSync(path.join(tmpHome, 'profiles', 'web'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, 'profiles', 'web', 'cordis.patch.yml'), SAMPLE_PATCH, 'utf8');

  try {
    // 1. Plugin apply() must NOT auto-create any shortcut on load
    assert.equal(pluginName, 'dsh-plugin-bisect');
    let providedName = '';
    const actions = applyBisectPlugin(
      {
        provide(k) {
          providedName = k;
        },
      },
      { dshHome: tmpHome, profile: 'web', outDir },
    );
    assert.equal(providedName, 'dshPluginBisect');
    assert.equal(actions.getStatus().launcher.exists, false);

    // 2. Explicit opt-in creation works and marks file safely
    const created = actions.installLauncher({ launchCmd: 'dsh web' });
    assert.equal(created.created, true);
    assert.equal(fs.existsSync(created.filePath), true);
    assert.equal(actions.getStatus().launcher.managedByBisect, true);

    // 3. Refuse to overwrite or delete an unrelated file without our marker
    fs.writeFileSync(created.filePath, '# custom user script\n', 'utf8');
    const refusedOverwrite = createGuardLauncher({ dshHome: tmpHome, profile: 'web', outDir });
    assert.equal(refusedOverwrite.created, false);
    assert.equal(refusedOverwrite.reason, 'unmanaged_file_exists');

    const refusedRemove = removeGuardLauncher({ dshHome: tmpHome, profile: 'web', outDir });
    assert.equal(refusedRemove.removed, false);
    assert.equal(refusedRemove.reason, 'unmanaged_file');

    // 4. Clean up unrelated file, then exercise real CLI --install-launcher / --remove-launcher
    fs.unlinkSync(created.filePath);
    const binPath = path.resolve(process.cwd(), 'bin', 'dsh-plugin-bisect.mjs');
    const { stdout: installOut } = await execFileAsync(process.execPath, [
      binPath,
      '--install-launcher',
      '--dsh-home',
      tmpHome,
      '--out-dir',
      outDir,
      '--launch-cmd',
      'dsh web',
      '--json',
    ]);
    const installJson = JSON.parse(installOut);
    assert.equal(installJson.created, true);
    assert.equal(fs.existsSync(installJson.filePath), true);

    const { stdout: removeOut } = await execFileAsync(process.execPath, [
      binPath,
      '--remove-launcher',
      '--dsh-home',
      tmpHome,
      '--out-dir',
      outDir,
      '--json',
    ]);
    const removeJson = JSON.parse(removeOut);
    assert.equal(removeJson.removed, true);
    assert.equal(fs.existsSync(installJson.filePath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inspectProbeResult catches soft exit-0 log errors, timeouts, and failed health probes autonomously', () => {
  assert.equal(inspectProbeResult({ code: 0, stdout: 'DSH ready' }).ok, true);

  const exitFail = inspectProbeResult({ code: 1 });
  assert.equal(exitFail.ok, false);
  assert.ok(exitFail.reasons.some((r) => r.kind === 'exit_code'));

  const softLogFail = inspectProbeResult({
    code: 0,
    stderr: 'TypeError: Cannot read properties of undefined (reading "panel")\nChunkLoadError: Loading chunk 4 failed',
  });
  assert.equal(softLogFail.ok, false);
  assert.ok(softLogFail.reasons.some((r) => r.kind === 'runtime_error'));
  assert.ok(softLogFail.reasons.some((r) => r.kind === 'renderer_error'));

  const timeoutFail = inspectProbeResult({ code: 0, timedOut: true });
  assert.equal(timeoutFail.ok, false);
  assert.ok(timeoutFail.reasons.some((r) => r.kind === 'timeout'));

  const healthFail = inspectProbeResult({ code: 0, healthChecked: true, healthOk: false, healthStatus: 500 });
  assert.equal(healthFail.ok, false);
  assert.ok(healthFail.reasons.some((r) => r.kind === 'health_check'));
});

test('runAutoProbeProcess isolates silent exit-0 soft crash and verifies HTTP health probe autonomously', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-soft-e2e-'));
  const softFake = path.join(tmpHome, 'soft-dsh.mjs');
  fs.writeFileSync(
    softFake,
    `import fs from 'node:fs';
import path from 'node:path';
const patch = fs.readFileSync(path.join(process.env.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
const lines = patch.split(/\\r?\\n/);
let inBroken = false;
let disabled = false;
for (const l of lines) {
  if (/id:\\s*broken-widget/.test(l)) { inBroken = true; continue; }
  if (inBroken && /^\\s*-\\s+/.test(l)) break;
  if (inBroken && /disabled:\\s*true/.test(l)) disabled = true;
}
if (!disabled) {
  console.error('TypeError: Cannot read properties of undefined (reading "render")');
}
process.exit(0);
`,
    'utf8',
  );

  // Spin up ephemeral local HTTP health endpoint
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><div id="root">ready</div></html>');
    } else if (req.url === '/empty') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('   ');
    } else {
      res.writeHead(500);
      res.end('Error');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const profileDir = path.join(tmpHome, 'profiles', 'web');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), SAMPLE_PATCH, 'utf8');

    // Autonomous soft-crash guard run (process ALWAYS exits 0, yet culprit is caught via log signature!)
    const guardRes = await runGuardMode({
      cmdArgs: [process.execPath, softFake],
      dshHome: tmpHome,
      profile: 'web',
      nonInteractiveChoice: '1',
      autoRelaunch: false,
      launchRunner: async () => ({
        code: 0,
        stderr: 'TypeError: Cannot read properties of undefined (reading "render")',
      }),
      io: { write: () => {}, prompt: async () => '1', close: () => {} },
    });
    assert.equal(guardRes.culprit, 'broken-widget');

    // Health URL probe distinguishes healthy vs empty vs 500
    assert.equal((await probeHealthUrl(`http://127.0.0.1:${port}/ok`)).ok, true);
    assert.equal((await probeHealthUrl(`http://127.0.0.1:${port}/empty`)).ok, false);
    assert.equal((await probeHealthUrl(`http://127.0.0.1:${port}/bad`)).ok, false);

    // Timeout enforcement catches hung process
    const hang = await runAutoProbeProcess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      timeoutMs: 180,
    });
    assert.equal(hang.ok, false);
    assert.equal(hang.timedOut, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('startRecoveryUiServer enforces CSRF token, serves CSP-protected dialog, isolates culprit, redacts report, and closes cleanly', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ui-e2e-'));
  const profileDir = path.join(tmpHome, 'profiles', 'web');
  fs.mkdirSync(profileDir, { recursive: true });
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  fs.writeFileSync(patchPath, SAMPLE_PATCH, 'utf8');

  const dirtyError =
    "Failed at /Users/alice/secret/app.js with sk-1234567890abcdef calling '@local/broken-widget'";

  const ui = await startRecoveryUiServer({
    lang: 'zh',
    sourceLabel: 'cordis.patch.yml',
    usedBackup: false,
    errorExcerpt: dirtyError,
    openBrowser: false,
    onAutoBisect: async ({ onStep }) => {
      const result = await runAutoBisect({
        yaml: SAMPLE_PATCH,
        runner: async ({ yaml }) => {
          const parsed = parseCordisPatch(yaml);
          const brokenActive = parsed.activePlugins.some((p) => p.id === 'broken-widget');
          return {
            ok: !brokenActive,
            reasons: brokenActive ? [{ kind: 'runtime_error' }] : [],
          };
        },
        onStep,
      });
      const backupPath = path.join(profileDir, 'cordis.patch.yml.bak-test');
      fs.copyFileSync(patchPath, backupPath);
      fs.writeFileSync(patchPath, result.patchedYaml, 'utf8');
      return {
        culprit: result.culprit.id,
        preservedCount: result.preservedCount,
        totalPlugins: result.totalPlugins,
        diffPreview: "    - id: broken-widget\n+     disabled: true",
        report: buildIssueReport({
          culprit: result.culprit,
          totalPlugins: result.totalPlugins,
          preservedCount: result.preservedCount,
          history: result.history,
          errorLog: dirtyError,
          lang: 'zh',
        }),
        backupPath,
      };
    },
    onRestore: async () => restoreLatestBackup(profileDir),
  });

  try {
    // 1. HTML loads with strict CSP and zero external asset dependencies
    const pageRes = await fetch(ui.url);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('content-type') || '', /text\/html/);
    assert.match(pageRes.headers.get('content-security-policy') || '', /default-src 'none'/);
    const html = await pageRes.text();
    assert.match(html, /应用无法启动或已意外停止/);
    assert.match(html, /复制诊断报告/);
    assert.match(html, /btnRestore/);

    // 2. Rejects POST without CSRF token
    const unauthRes = await fetch(`${ui.url}api/auto-bisect`, { method: 'POST' });
    assert.equal(unauthRes.status, 403);

    // 3. Valid token triggers autonomous bisect and isolates broken-widget
    const startRes = await fetch(`${ui.url}api/auto-bisect`, {
      method: 'POST',
      headers: { 'X-Bisect-Token': ui.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(startRes.status, 200);

    let state = null;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      const stateRes = await fetch(`${ui.url}api/state`, {
        headers: { 'X-Bisect-Token': ui.token },
      });
      state = await stateRes.json();
      if (state.phase === 'resolved') break;
    }

    assert.equal(state?.phase, 'resolved');
    assert.equal(state?.culprit, 'broken-widget');
    assert.ok(fs.existsSync(state?.backupPath));
    assert.match(fs.readFileSync(patchPath, 'utf8'), /# User preferences comment must stay intact/);
    assert.ok(!state.report.includes('alice'));
    assert.ok(!state.report.includes('sk-1234567890abcdef'));

    // 4. Closing dialog resolves waitForAction cleanly
    const closeRes = await fetch(`${ui.url}api/close`, {
      method: 'POST',
      headers: { 'X-Bisect-Token': ui.token },
    });
    assert.equal(closeRes.status, 200);
    const action = await ui.waitForAction();
    assert.equal(action.action, 'cancelled');
  } finally {
    await ui.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.3.1 fixes: /plugin entry, Windows .cmd quoting, bundle discovery, and profile override append', async () => {
  // 1. cordis.patch.yml uses root package specifier so DSH 0.2.2-rc.1 loads dsh.client / client.js
  const cordisYaml = fs.readFileSync(path.resolve(process.cwd(), 'cordis.patch.yml'), 'utf8');
  const pkgJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(pkgJson.version, '0.5.2-2');
  assert.match(cordisYaml, /name:\s*'dsh-plugin-bisect'/);
  assert.doesNotMatch(cordisYaml, /name:\s*'dsh-plugin-bisect\/plugin'/);
  assert.equal(pkgJson.exports['./plugin'], './src/plugin.mjs');

  // 2. Windows .cmd/.bat quoting uses cmd.exe /d /s /c with verbatim arguments
  const winCmd = normalizeSpawnInvocation(
    'C:\\Program Files\\DSH\\dsh web.cmd',
    ['--profile', 'my web'],
    { platform: 'win32', comSpec: 'C:\\Windows\\System32\\cmd.exe' },
  );
  assert.equal(winCmd.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winCmd.shell, false);
  assert.equal(winCmd.windowsVerbatimArguments, true);
  assert.deepEqual(winCmd.args, [
    '/d',
    '/s',
    '/c',
    '""C:\\Program Files\\DSH\\dsh web.cmd" --profile "my web""',
  ]);

  const winExe = normalizeSpawnInvocation('C:\\node\\node.exe', ['script.mjs'], {
    platform: 'win32',
  });
  assert.equal(winExe.command, 'C:\\node\\node.exe');
  assert.equal(winExe.windowsVerbatimArguments, false);

  const posix = normalizeSpawnInvocation('dsh', ['web'], { platform: 'darwin' });
  assert.equal(posix.command, 'dsh');
  assert.equal(posix.shell, false);

  // 3. Bundle plugin discovery finds node_modules & bundles/* (skips self, respects overrides)
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bundle-v031-'));
  const profileDir = path.join(tmpHome, 'profiles', 'web');
  const badBundleDir = path.join(profileDir, 'node_modules', '@community', 'bundle-boom');
  const goodBundleDir = path.join(profileDir, 'bundles', 'good-extra');
  const selfBundleDir = path.join(profileDir, 'node_modules', 'dsh-plugin-bisect');
  fs.mkdirSync(badBundleDir, { recursive: true });
  fs.mkdirSync(goodBundleDir, { recursive: true });
  fs.mkdirSync(selfBundleDir, { recursive: true });

  try {
    fs.writeFileSync(
      path.join(profileDir, 'package.json'),
      JSON.stringify({ dependencies: { '@community/bundle-boom': '1.0.0' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(badBundleDir, 'package.json'),
      JSON.stringify({
        name: '@community/bundle-boom',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(badBundleDir, 'cordis.patch.yml'),
      `- insert:\n    - id: bundle-boom\n      name: '@community/bundle-boom'\n`,
      'utf8',
    );

    fs.writeFileSync(
      path.join(goodBundleDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-good-extra',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(goodBundleDir, 'cordis.patch.yml'),
      `- insert:\n    - id: good-extra\n      name: 'dsh-good-extra'\n`,
      'utf8',
    );

    fs.writeFileSync(
      path.join(selfBundleDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-plugin-bisect',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(selfBundleDir, 'cordis.patch.yml'),
      `- insert:\n    - id: dsh-plugin-bisect\n      name: 'dsh-plugin-bisect/plugin'\n`,
      'utf8',
    );

    const bundles = discoverBundlePlugins({ dshHome: tmpHome, profileDir });
    const bundleIds = bundles.map((b) => b.id).sort();
    assert.deepEqual(bundleIds, ['bundle-boom', 'good-extra']);

    // 4. Auto-bisect isolates bundle-only culprit and appends profile override cleanly
    const profileYaml = `# Keep comment\n- id: web-theme\n  theme: dark\n`;
    const res = await runAutoBisect({
      yaml: profileYaml,
      bundlePlugins: bundles,
      runner: async ({ yaml }) => {
        const parsed = parseCordisPatch(yaml);
        const disabledOverride = parsed.entries.some(
          (e) => e.id === 'bundle-boom' && e.disabled === true,
        );
        return { ok: disabledOverride };
      },
    });
    assert.equal(res.outcome, 'found');
    assert.equal(res.culprit?.id, 'bundle-boom');
    assert.match(res.patchedYaml, /# Keep comment/);
    assert.match(res.patchedYaml, /- id: bundle-boom\n  disabled: true/);
    assert.deepEqual(res.diff, [
      { id: 'bundle-boom', name: 'bundle-boom', change: 'disabled', disabled: true },
    ]);

    // Empty `[]` patch also turns cleanly into a single override entry
    const fromEmpty = setDisabledPluginsInYaml('[]\n', ['bundle-boom']);
    assert.equal(fromEmpty, '- id: bundle-boom\n  disabled: true\n');

    // Profile override with disabled: true masks the discovered bundle plugin
    const merged = mergeProfilePlugins(parseCordisPatch(res.patchedYaml).entries, bundles);
    const boomEntry = merged.find((p) => p.id === 'bundle-boom');
    assert.equal(boomEntry?.disabled, true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.3.2 desktop host crash log triggers autonomous failure and 1-step fast-path isolation', async () => {
  const realLog =
    'dsh desktop host exited with 1: demo-crash-plugin: intentional crash for dsh-plugin-bisect demo\n' +
    '诊断报告：\n' +
    'E:\\dsh-clean\\electron-userdata\\logs\\crash-2026-12-25T20-09-28-286Z-host.log';

  // Even if outer wrapper exited 0, the desktop host crash line is caught autonomously
  const verdict = inspectProbeResult({ code: 0, stderr: realLog });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.reasons.some((r) => r.kind === 'desktop_host_exit'));

  // Zero exit code must NOT trigger desktop_host_exit false positive
  const okVerdict = inspectProbeResult({ code: 0, stdout: 'dsh desktop host exited with 0' });
  assert.equal(okVerdict.ok, true);

  // Error hint parser extracts exact culprit ID
  const hints = extractErrorHints(realLog);
  assert.deepEqual(hints, [{ packageName: 'demo-crash-plugin', reason: 'desktop_host_exit' }]);

  // runAutoBisect fast-paths directly to disabling only demo-crash-plugin in 1 step
  const yaml = `- insert:\n    - id: core-web\n      name: '@deepseek-ai/dsh-web-app'\n    - id: healthy-a\n      name: 'dsh-healthy-a'\n    - id: healthy-b\n      name: 'dsh-healthy-b'\n    - id: demo-crash-plugin\n      name: 'demo-crash-plugin'\n`;
  let probeCalls = 0;
  const res = await runAutoBisect({
    yaml,
    errorLog: realLog,
    runner: async ({ yaml: candidateYaml }) => {
      probeCalls += 1;
      const parsed = parseCordisPatch(candidateYaml);
      const stillActive = parsed.activePlugins.some((p) => p.id === 'demo-crash-plugin');
      return { ok: !stillActive };
    },
  });
  assert.equal(probeCalls, 1);
  assert.equal(res.outcome, 'found');
  assert.equal(res.culprit?.id, 'demo-crash-plugin');
  assert.equal(res.preservedCount, 3);
  assert.equal(res.history[0]?.verdict, 'fast_path');
});

test('v0.3.3 fixes: initial tee captures exit-0 crash, crash-host.log fallback, node_modules symlink, and fast-path onStep', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v033-e2e-'));
  const profileDir = path.join(tmpHome, 'profiles', 'web');
  const nmPkgDir = path.join(profileDir, 'node_modules', 'demo-pkg');
  const logsDir = path.join(tmpHome, 'electron-userdata', 'logs');
  fs.mkdirSync(nmPkgDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(nmPkgDir, 'index.js'), 'export const ok = true;\n', 'utf8');

  const yaml = `- insert:\n    - id: core-web\n      name: '@deepseek-ai/dsh-web-app'\n    - id: healthy-a\n      name: 'dsh-healthy-a'\n    - id: demo-crash-plugin\n      name: 'demo-crash-plugin'\n`;
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), yaml, 'utf8');

  // Fake DSH that logs a desktop host error and exits 0 (caught only via live tee capture!)
  const fakeDsh = path.join(tmpHome, 'soft-host-dsh.mjs');
  fs.writeFileSync(
    fakeDsh,
    `import fs from 'node:fs';
import path from 'node:path';
const patch = fs.readFileSync(path.join(process.env.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
const disabled = /id:\\s*demo-crash-plugin[\\s\\S]*?disabled:\\s*true/.test(patch);
if (!disabled) {
  console.error('dsh desktop host exited with 1: demo-crash-plugin: boom');
}
process.exit(0);
`,
    'utf8',
  );

  try {
    // 1. createIsolatedDshHome links node_modules instead of copying
    const isolated = createIsolatedDshHome({ sourceDshHome: tmpHome, profile: 'web', yaml });
    try {
      const isoNm = path.join(isolated.tempHome, 'profiles', 'web', 'node_modules');
      assert.equal(fs.lstatSync(isoNm).isSymbolicLink(), true);
    } finally {
      isolated.cleanup();
    }

    // 2. Real executeProcess tee capture catches initial soft exit-0 crash AND triggers 1-step fast-path with onStep
    const guardOut = [];
    const guardRes = await runGuardMode({
      cmdArgs: [process.execPath, fakeDsh],
      dshHome: tmpHome,
      profile: 'web',
      json: true,
      nonInteractiveChoice: '1',
      autoRelaunch: false,
      io: {
        write: (line) => guardOut.push(line),
        prompt: async () => '1',
        close: () => {},
      },
    });
    assert.equal(guardRes.culprit, 'demo-crash-plugin');
    const jsonPayload = JSON.parse(guardOut[0]);
    assert.equal(jsonPayload.culprit, 'demo-crash-plugin');
    assert.match(jsonPayload.report, /二分步数\*\*：1 步/);

    // 3. runAutoBisect invokes onStep on 1-step fast-path
    const stepsSeen = [];
    await runAutoBisect({
      yaml,
      errorLog: 'dsh desktop host exited with 1: demo-crash-plugin: boom',
      runner: async () => ({ ok: true }),
      onStep: (s) => stepsSeen.push(s),
    });
    assert.equal(stepsSeen.length, 1);
    assert.equal(stepsSeen[0].fastPath, true);
    assert.equal(stepsSeen[0].ok, true);

    // 4. readRecentHostCrashLog locates crash-*-host.log fallback
    const crashPath = path.join(logsDir, 'crash-2026-12-25T20-09-28-host.log');
    fs.writeFileSync(
      crashPath,
      'dsh desktop host exited with 1: demo-crash-plugin: file log crash\n',
      'utf8',
    );
    const recent = readRecentHostCrashLog({ dshHome: tmpHome, sinceMs: Date.now() - 5000 });
    assert.ok(recent);
    assert.match(recent.contents, /demo-crash-plugin/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.3.6 fixes: exe-adjacent electron-userdata log discovery, hung dialog fast-abort, and --doctor CLI', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v036-e2e-'));
  const appDir = path.join(tmpRoot, 'dsh-clean');
  const dshHome = path.join(tmpRoot, 'dot-dsh');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const exeLogsDir = path.join(appDir, 'electron-userdata', 'logs');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(exeLogsDir, { recursive: true });

  const yaml = `- insert:\n    - id: core-web\n      name: '@deepseek-ai/dsh-web-app'\n    - id: healthy-a\n      name: 'dsh-healthy-a'\n    - id: demo-crash-plugin\n      name: 'demo-crash-plugin'\n`;
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), yaml, 'utf8');

  const fakeExe = path.join(appDir, 'fake-electron-dsh.mjs');
  fs.writeFileSync(
    fakeExe,
    `import fs from 'node:fs';
import path from 'node:path';
const userDataDir = process.env.DSH_ELECTRON_USERDATA || path.join(process.env.DSH_HOME, 'electron-userdata');
const logsDir = path.join(userDataDir, 'logs');
fs.mkdirSync(logsDir, { recursive: true });
fs.writeFileSync(
  path.join(logsDir, 'crash-2026-12-25T20-10-00-host.log'),
  'dsh desktop host exited with 1: demo-crash-plugin: simulated Electron dialog hang\\n',
  'utf8',
);
// Hang as if blocked waiting for native dialog button click
setTimeout(() => {}, 10000);
`,
    'utf8',
  );

  try {
    // 1. resolveCrashLogDirs includes exe-adjacent electron-userdata/logs even when DSH_HOME is elsewhere
    const dirs = resolveCrashLogDirs({ dshHome, cmdArgs: [fakeExe] });
    assert.ok(dirs.includes(path.resolve(exeLogsDir)));

    const appCrashLog = path.join(exeLogsDir, 'crash-2026-12-25T20-09-28-host.log');
    fs.writeFileSync(
      appCrashLog,
      'dsh desktop host exited with 1: demo-crash-plugin: exe-dir log hit\n',
      'utf8',
    );
    const foundFromExe = readRecentHostCrashLog({
      dshHome,
      cmdArgs: [fakeExe],
      sinceMs: Date.now() - 5000,
    });
    assert.equal(foundFromExe?.filePath, appCrashLog);

    // 2. runAutoProbeProcess fast-aborts a hanging Electron modal as soon as crash-*-host.log appears (< 2s instead of 6s timeout)
    const probeHome = path.join(tmpRoot, 'probe-home');
    const probeLogsDir = path.join(probeHome, 'electron-userdata', 'logs');
    const started = Date.now();
    const probeRes = await runAutoProbeProcess({
      command: process.execPath,
      args: [fakeExe],
      env: { DSH_HOME: probeHome, DSH_ELECTRON_USERDATA: path.join(probeHome, 'electron-userdata') },
      crashLogDirs: [probeLogsDir],
      crashPollIntervalMs: 80,
      timeoutMs: 6000,
    });
    const elapsed = Date.now() - started;
    assert.equal(probeRes.ok, false);
    assert.equal(probeRes.timedOut, false);
    assert.ok(elapsed < 3000, `Expected fast abort < 3000ms, got ${elapsed}ms`);
    assert.ok(probeRes.reasons.some((r) => r.kind === 'desktop_host_exit'));

    // 3. runDoctor & real CLI --doctor --json work cleanly without modifying files
    const doc = runDoctor({ dshHome, profile: 'web', cmdArgs: [fakeExe], lang: 'zh' });
    assert.equal(doc.activePluginCount, 2);
    assert.equal(doc.protectedCount, 1);
    assert.deepEqual(doc.directSuspectIds, ['demo-crash-plugin']);

    const binPath = path.resolve(process.cwd(), 'bin', 'dsh-plugin-bisect.mjs');
    const { stdout } = await execFileAsync(process.execPath, [
      binPath,
      '--doctor',
      '--dsh-home',
      dshHome,
      '--profile',
      'web',
      '--json',
    ]);
    const parsedDoc = JSON.parse(stdout);
    assert.equal(parsedDoc.profile, 'web');
    assert.equal(parsedDoc.activePluginCount, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.0 setup UI: real disk guard launcher install/remove, candidate detection, CSRF protection, and plugin openSetupUi', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v040-setup-'));
  const appDir = path.join(tmpRoot, 'dsh-app');
  const dshHome = path.join(appDir, '.dsh');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const outDir = path.join(tmpRoot, 'desktop');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), SAMPLE_PATCH, 'utf8');
  fs.writeFileSync(path.join(appDir, 'DeepSeek Harness.exe'), 'mock-exe', 'utf8');

  // 1. Double-click setup helpers exist in package root
  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'DSH Guard Setup.cmd')), true);
  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'DSH Guard Setup.command')), true);

  // 2. Candidate detection finds executable next to dshHome
  const winCandidates = detectDshLaunchCandidates({ platform: 'win32', dshHome });
  assert.ok(
    winCandidates.some((c) => c.exists && c.cmd.endsWith('DeepSeek Harness.exe')),
  );

  const ui = await openSetupUi({
    dshHome,
    profile: 'web',
    outDir,
    launchCmd: path.join(appDir, 'DeepSeek Harness.exe'),
    platform: 'win32',
    lang: 'zh',
    openBrowser: false,
  });

  try {
    // 3. Setup page serves CSP-protected HTML
    const pageRes = await fetch(ui.url);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('content-security-policy') || '', /default-src 'none'/);
    const html = await pageRes.text();
    assert.match(html, /启动入口与守护配置/);

    // 4. Rejects missing CSRF token
    const badRes = await fetch(`${ui.url}api/install-launcher`, { method: 'POST' });
    assert.equal(badRes.status, 403);

    // 5. POST /api/install-launcher writes real marked DSH Guard.cmd to outDir
    const installRes = await fetch(`${ui.url}api/install-launcher`, {
      method: 'POST',
      headers: { 'X-Bisect-Token': ui.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'win32',
        outDir,
        launchCmd: 'E:\\dsh-clean\\DeepSeek Harness.exe',
        useUi: true,
      }),
    });
    assert.equal(installRes.status, 200);
    const installedState = await installRes.json();
    assert.equal(installedState.launcher.exists, true);
    assert.equal(installedState.launcher.managedByBisect, true);
    const launcherPath = path.join(outDir, 'DSH Guard.cmd');
    assert.equal(fs.existsSync(launcherPath), true);
    const launcherBody = fs.readFileSync(launcherPath, 'utf8');
    assert.ok(launcherBody.includes(LAUNCHER_MARKER));
    assert.ok(launcherBody.includes('DeepSeek Harness.exe'));

    // 6. POST /api/remove-launcher safely removes only the marked file
    const removeRes = await fetch(`${ui.url}api/remove-launcher`, {
      method: 'POST',
      headers: { 'X-Bisect-Token': ui.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'win32', outDir }),
    });
    assert.equal(removeRes.status, 200);
    const removedState = await removeRes.json();
    assert.equal(removedState.launcher.exists, false);
    assert.equal(fs.existsSync(launcherPath), false);

    // 7. Plugin apply() exposes openSetupUi and does not touch ctx.command (Cordis throws on un-injected service access)
    const actions = applyBisectPlugin(
      {
        provide() {},
        get command() {
          throw new Error('cannot get property "command" without inject');
        },
      },
      { dshHome, profile: 'web', outDir, platform: 'linux' },
    );
    const pluginUi = await actions.openSetupUi({ openBrowser: false });
    assert.match(pluginUi.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    await pluginUi.close();
  } finally {
    await ui.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.5.0 unified scheme: watchdog, DSH bottom-left sidebar.footer.action slot, HTTP routes, and checkbox apply-selection', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v050-watchdog-'));
  const dshHome = path.join(tmpRoot, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const logsDir = path.join(dshHome, 'electron-userdata', 'logs');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), SAMPLE_PATCH, 'utf8');

  try {
    // 1. Disabled by default; spawnWatchdogSidecar skips when Guard is OFF
    const initialStatus = getWatchdogStatus(dshHome);
    assert.equal(initialStatus.enabled, false);
    const skipSpawn = spawnWatchdogSidecar({ dshHome, profile: 'web', targetPid: 43210 });
    assert.equal(skipSpawn.spawned, false);
    assert.equal(skipSpawn.reason, 'disabled');

    // 2. Enabling Guard & toggling via plugin HTTP routes (/api/dsh-bisect.status & /api/dsh-bisect.toggle)
    const routes = new Map();
    const spawnCalls = [];
    const fakeSpawn = (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return { pid: process.pid, unref() {} };
    };
    applyBisectPlugin(
      {
        provide() {},
        connection: {
          fetch: {
            register(def) {
              routes.set(def.path, def);
              return () => routes.delete(def.path);
            },
          },
        },
      },
      { dshHome, profile: 'web', watchTargetPid: 98765, spawnFn: fakeSpawn },
    );

    assert.ok(routes.has('/api/dsh-bisect.status'));
    assert.ok(routes.has('/api/dsh-bisect.toggle'));
    assert.ok(routes.has('/api/dsh-bisect.consent'));
    assert.ok(routes.has('/api/dsh-bisect.ack-notice'));
    assert.ok(routes.has('/api/dsh-bisect.open-setup'));

    // First run is opt-in: Guard and Auto-Start stay off until the user consents
    const statusBefore = await routes.get('/api/dsh-bisect.status').fetch(new Request('http://127.0.0.1/api/dsh-bisect.status'));
    const statusBeforeJson = await statusBefore.json();
    assert.equal(statusBeforeJson.enabled, false);
    assert.equal(statusBeforeJson.autoStart, false);
    assert.equal(statusBeforeJson.consentPending, true);
    assert.equal(statusBeforeJson.running, false);
    assert.equal(spawnCalls.length, 0);

    // Explicit consent enables Guard (auto-start remains off unless chosen) and spawns watchdog once
    const consentRes = await routes.get('/api/dsh-bisect.consent').fetch(
      new Request('http://127.0.0.1/api/dsh-bisect.consent', {
        method: 'POST',
        body: JSON.stringify({ accepted: true, enableGuard: true, autoStart: false }),
      }),
    );
    const consentJson = await consentRes.json();
    assert.equal(consentJson.enabled, true);
    assert.equal(consentJson.autoStart, false);
    assert.equal(consentJson.consentPending, false);
    assert.equal(consentJson.running, true);
    assert.equal(spawnCalls.length, 2);
    assert.ok(spawnCalls[0].args.includes('--watch'));
    assert.ok(spawnCalls[1].args.includes('--watch-daemon'));

    const ackRes = await routes.get('/api/dsh-bisect.ack-notice').fetch(
      new Request('http://127.0.0.1/api/dsh-bisect.ack-notice', { method: 'POST' }),
    );
    assert.equal((await ackRes.json()).firstRunNoticePending, false);

    // Toggling Guard off persists disabled state, and re-enabling spawns & deduplicates cleanly
    await routes.get('/api/dsh-bisect.toggle').fetch(
      new Request('http://127.0.0.1/api/dsh-bisect.toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled: false }),
      }),
    );
    writeGuardConfig(dshHome, { watchPid: null });
    spawnCalls.length = 0;

    const toggledOn = await routes.get('/api/dsh-bisect.toggle').fetch(
      new Request('http://127.0.0.1/api/dsh-bisect.toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled: true }),
      }),
    );
    const onJson = await toggledOn.json();
    assert.equal(onJson.enabled, true);
    assert.equal(onJson.running, true);
    assert.equal(spawnCalls.length, 2);
    assert.equal(spawnCalls[0].cmd, process.execPath);
    assert.ok(spawnCalls[0].args.includes('--watch'));
    assert.ok(spawnCalls[0].args.includes('98765'));
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(spawnCalls[0].opts.windowsHide, true);
    assert.equal(spawnCalls[0].opts.env.ELECTRON_RUN_AS_NODE, '1');
    assert.ok(spawnCalls[1].args.includes('--watch-daemon'));
    assert.equal(spawnCalls[1].opts.detached, true);
    assert.equal(spawnCalls[1].opts.env.ELECTRON_RUN_AS_NODE, '1');

    // Deduplicates while same watchPid/targetPid is alive
    const dupSpawn = spawnWatchdogSidecar({
      dshHome,
      profile: 'web',
      targetPid: 98765,
      spawnFn: fakeSpawn,
      isOwnWatchdogFn: () => true,
    });
    assert.equal(dupSpawn.spawned, false);
    assert.equal(dupSpawn.reason, 'already_running');

    // 3. client.js mounts GuardFooterButton into DSH sidebar.footer.action list slot with required id
    const clientCode = fs.readFileSync(path.resolve(process.cwd(), 'client.js'), 'utf8');
    let loadedModule = null;
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(mod) {
            loadedModule = mod;
          },
        },
      },
    };
    vm.runInNewContext(clientCode, sandbox);
    assert.equal(loadedModule.id, 'dsh-plugin-bisect');
    const fakeReact = {
      createElement: () => null,
      useState: (init) => [init, () => {}],
      useEffect: () => {},
      useCallback: (fn) => fn,
    };
    const pluginDef = loadedModule.factory(() => fakeReact);
    assert.deepEqual([...pluginDef.inject], ['slots']);
    const registeredSlots = [];
    const dispose = pluginDef.apply({
      slots: {
        inject(_name, fn) {
          return fn();
        },
        register(meta, component) {
          registeredSlots.push({ meta, component });
          return () => {};
        },
      },
    });
    assert.equal(registeredSlots.length, 1);
    assert.equal(registeredSlots[0].meta.name, 'sidebar.footer.action');
    assert.equal(registeredSlots[0].meta.id, 'dsh-plugin-bisect-guard-switch');
    assert.equal(registeredSlots[0].meta.key, 'dsh-plugin-bisect/guard-switch');
    dispose();

    // 4. Watchdog loop exits cleanly when watched PID terminates without crash
    const cleanOutcome = await runWatchdogLoop({
      dshHome,
      profile: 'web',
      targetPid: 55555,
      pollIntervalMs: 10,
      cleanExitGraceMs: 10,
      maxIterations: 5,
      isAlive: () => false,
    });
    assert.equal(cleanOutcome.reason, 'clean_exit');

    // 5. Watchdog loop triggers onCrashDetected when new host crash log appears
    let triggeredCrash = null;
    const crashOutcome = await runWatchdogLoop({
      dshHome,
      profile: 'web',
      targetPid: 55555,
      pollIntervalMs: 15,
      cleanExitGraceMs: 10,
      maxIterations: 5,
      isAlive: () => true,
      sleep: async () => {
        const logPath = path.join(logsDir, 'crash-2026-12-25T21-00-00-host.log');
        fs.writeFileSync(logPath, 'dsh desktop host exited with 1: broken-plugin: crash\n', 'utf8');
      },
      onCrashDetected: async (crash) => {
        triggeredCrash = crash;
      },
    });
    assert.equal(crashOutcome.reason, 'host_crash_log');
    assert.equal(crashOutcome.crashLogPath.endsWith('host.log'), true);
    assert.equal(triggeredCrash.reason, 'host_crash_log');

    // 6. CLI --disable-guard and --enable-guard flags update persisted config cleanly
    const binPath = path.resolve(process.cwd(), 'bin', 'dsh-plugin-bisect.mjs');
    const disRes = await execFileAsync(process.execPath, [
      binPath,
      '--disable-guard',
      '--dsh-home',
      dshHome,
      '--profile',
      'web',
      '--json',
    ]);
    assert.equal(JSON.parse(disRes.stdout).enabled, false);
    assert.equal(readGuardConfig(dshHome).enabled, false);

    // 7. Recovery UI checkbox POST /api/apply-selection allows user to override disabled list
    let appliedPayload = null;
    const uiServer = await startRecoveryUiServer({
      lang: 'zh',
      openBrowser: false,
      onAutoBisect: async () => ({
        culprit: 'plugin-a',
        preservedCount: 2,
        totalPlugins: 3,
        plugins: [
          { id: 'core-web', name: '@deepseek-ai/dsh-web-app', protected: true, disabled: false },
          { id: 'plugin-a', name: 'dsh-plugin-a', protected: false, disabled: true },
          { id: 'plugin-b', name: 'dsh-plugin-b', protected: false, disabled: false },
        ],
        selectionSaved: false,
        diffPreview: '    - id: plugin-a\n+     disabled: true',
      }),
      onApplySelection: async (payload) => {
        appliedPayload = payload;
        return {
          plugins: [
            { id: 'core-web', name: '@deepseek-ai/dsh-web-app', protected: true, disabled: false },
            { id: 'plugin-a', name: 'dsh-plugin-a', protected: false, disabled: false },
            { id: 'plugin-b', name: 'dsh-plugin-b', protected: false, disabled: true },
          ],
          preservedCount: 2,
          totalPlugins: 3,
          diffPreview: '    - id: plugin-b\n+     disabled: true',
        };
      },
    });
    try {
      await fetch(`${uiServer.url}api/auto-bisect`, {
        method: 'POST',
        headers: { 'X-Bisect-Token': uiServer.token },
      });
      await new Promise((r) => setTimeout(r, 80));
      const applyRes = await fetch(`${uiServer.url}api/apply-selection`, {
        method: 'POST',
        headers: { 'X-Bisect-Token': uiServer.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          disabledIds: ['plugin-b'],
          enabledIds: ['core-web', 'plugin-a'],
        }),
      });
      assert.equal(applyRes.status, 200);
      const applyJson = await applyRes.json();
      assert.equal(applyJson.selectionSaved, true);
      assert.deepEqual(appliedPayload.disabledIds, ['plugin-b']);
      assert.equal(applyJson.plugins.find((p) => p.id === 'plugin-a').disabled, false);
      assert.equal(applyJson.plugins.find((p) => p.id === 'plugin-b').disabled, true);
    } finally {
      await uiServer.close();
    }

    setGuardEnabled(dshHome, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.1 runtime compatibility: inject connection, slot id, env profile priority, zombie cleanup, and crash log dirs', async () => {
  // 1. plugin.mjs exports inject = ['connection']
  const pluginModule = await import('../src/plugin.mjs');
  assert.equal(pluginModule.name, 'dsh-plugin-bisect');
  assert.deepEqual(pluginModule.inject, ['connection']);

  // 2. detectDshProfile respects DSH_PROFILE_DIR and DSH_PROFILE with top priority
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v051-profile-'));
  const dshHome = path.join(tmpRoot, 'dsh');
  const webDir = path.join(dshHome, 'profiles', 'web');
  const customDir = path.join(dshHome, 'profiles', 'clean-custom');
  const directDir = path.join(tmpRoot, 'isolated-profile');
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(customDir, { recursive: true });
  fs.mkdirSync(directDir, { recursive: true });

  const prevEnvDir = process.env.DSH_PROFILE_DIR;
  const prevEnvProfile = process.env.DSH_PROFILE;
  try {
    // 2a. Priority to DSH_PROFILE_DIR
    process.env.DSH_PROFILE_DIR = directDir;
    delete process.env.DSH_PROFILE;
    const directResult = detectDshProfile({ dshHome });
    assert.equal(directResult.profileDir, directDir);
    assert.equal(directResult.profile, 'isolated-profile');

    // 2b. Priority to DSH_PROFILE when DSH_PROFILE_DIR is unset
    delete process.env.DSH_PROFILE_DIR;
    process.env.DSH_PROFILE = 'clean-custom';
    const profileResult = detectDshProfile({ dshHome });
    assert.equal(profileResult.profile, 'clean-custom');
    assert.equal(profileResult.profileDir, customDir);

    // 2c. Fallback to web when no env vars set
    delete process.env.DSH_PROFILE;
    const fallbackResult = detectDshProfile({ dshHome });
    assert.equal(fallbackResult.profile, 'web');
  } finally {
    if (prevEnvDir !== undefined) process.env.DSH_PROFILE_DIR = prevEnvDir;
    else delete process.env.DSH_PROFILE_DIR;
    if (prevEnvProfile !== undefined) process.env.DSH_PROFILE = prevEnvProfile;
    else delete process.env.DSH_PROFILE;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 3. spawnWatchdogSidecar cleans up previous watcher on new host pid
  const tmpWatchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v051-zombie-'));
  const watchDshHome = path.join(tmpWatchRoot, 'home');
  fs.mkdirSync(watchDshHome, { recursive: true });
  try {
    let killedPids = [];
    const originalKill = process.kill;
    process.kill = (pid, signal) => {
      if (signal === 'SIGTERM') killedPids.push(pid);
      return true;
    };
    try {
      writeGuardConfig(watchDshHome, {
        enabled: true,
        watchPid: 12345,
        targetPid: 11111,
      });

      // Spawning with new targetPid (22222) should terminate old watchPid (12345)
      const spawned = spawnWatchdogSidecar({
        dshHome: watchDshHome,
        targetPid: 22222,
        spawnFn: () => ({ pid: 67890, unref() {} }),
        isOwnWatchdogFn: () => true,
      });
      assert.equal(spawned.spawned, true);
      assert.equal(spawned.watchPid, 67890);
      assert.ok(killedPids.includes(12345));
    } finally {
      process.kill = originalKill;
    }

    // 4. runWatchdogLoop handles targetPid = 0 cleanly without infinite hang
    const loopRes = await runWatchdogLoop({
      dshHome: watchDshHome,
      targetPid: 0,
      pollIntervalMs: 10,
      cleanExitGraceMs: 10,
      isAlive: () => false,
      maxIterations: 3,
    });
    assert.equal(loopRes.reason, 'clean_exit');

    // 5. resolveCrashLogDirs scans exeDir/electron-userdata/logs and exeDir/logs
    const dummyExe = path.join(tmpWatchRoot, 'bin', 'DeepSeek Harness.exe');
    fs.mkdirSync(path.dirname(dummyExe), { recursive: true });
    fs.writeFileSync(dummyExe, '', 'utf8');
    const logDirs = resolveCrashLogDirs({
      dshHome: watchDshHome,
      cmdArgs: [dummyExe],
    });
    assert.ok(logDirs.some((d) => d.includes(path.join('bin', 'electron-userdata', 'logs'))));
    assert.ok(logDirs.some((d) => d.includes(path.join('bin', 'logs'))));
    assert.ok(logDirs.some((d) => d.includes(path.join('home', 'electron-userdata', 'logs'))));
  } finally {
    fs.rmSync(tmpWatchRoot, { recursive: true, force: true });
  }
});

test('v0.4.1 extreme cases (3 layers): multi-culprit bisect, conflict prune, baseline_failed, UI error/manual fallback, ELECTRON_RUN_AS_NODE strip, and cmdArgs watch logs', async () => {
  const sampleYaml = [
    '- insert:',
    '    - id: core-web',
    "      name: '@deepseek-ai/dsh-web-app'",
    '    - id: p1',
    "      name: 'dsh-p1'",
    '    - id: p2',
    "      name: 'dsh-p2'",
    '    - id: p3',
    "      name: 'dsh-p3'",
    '    - id: p4',
    "      name: 'dsh-p4'",
    '    - id: p5',
    "      name: 'dsh-p5'",
    '    - id: p6',
    "      name: 'dsh-p6'",
    '',
  ].join('\n');

  // 1. Multi-culprit: BOTH p2 and p5 independently crash DSH
  const multiRes = await runAutoBisect({
    yaml: sampleYaml,
    runner: async ({ disabledIds }) => {
      const disabled = new Set(disabledIds);
      const ok = disabled.has('p2') && disabled.has('p5');
      return { ok };
    },
  });
  assert.equal(multiRes.outcome, 'found');
  assert.deepEqual([...multiRes.culpritIds].sort(), ['p2', 'p5']);
  assert.equal(multiRes.preservedCount, 5);

  // 2. Conflict pair: p1 + p4 together crash, each alone is OK -> pruning keeps minimal 1 disabled
  const conflictRes = await runAutoBisect({
    yaml: sampleYaml,
    runner: async ({ disabledIds }) => {
      const disabled = new Set(disabledIds);
      const bothActive = !disabled.has('p1') && !disabled.has('p4');
      return { ok: !bothActive };
    },
  });
  assert.equal(conflictRes.outcome, 'found');
  assert.equal(conflictRes.culpritIds.length, 1);
  assert.ok(conflictRes.culpritIds[0] === 'p1' || conflictRes.culpritIds[0] === 'p4');

  // 3. Layer 1 multi-suspect fast path with false positive pruning
  const fastMultiRes = await runAutoBisect({
    yaml: sampleYaml,
    errorLog: 'Failed to load dsh-p1\nCrash in dsh-p3',
    runner: async ({ disabledIds }) => {
      const disabled = new Set(disabledIds);
      return { ok: disabled.has('p3') };
    },
  });
  assert.equal(fastMultiRes.outcome, 'found');
  assert.deepEqual(fastMultiRes.culpritIds, ['p3']);

  // 4. Layer 3 baseline_failed: crashes even with ALL third-party plugins disabled
  const baseFailRes = await runAutoBisect({
    yaml: sampleYaml,
    runner: async () => ({ ok: false }),
  });
  assert.equal(baseFailRes.outcome, 'baseline_failed');
  assert.equal(baseFailRes.culprit, null);
  assert.deepEqual(baseFailRes.culpritIds, []);
  assert.equal(baseFailRes.patchedYaml, sampleYaml);

  // 5. Recovery UI handles baselineFailed, manual checklist when culprit=null, and applyError
  const uiBase = await startRecoveryUiServer({
    openBrowser: false,
    onAutoBisect: async () => ({ baselineFailed: true, culprit: null, report: 'non-plugin crash' }),
  });
  try {
    await fetch(`${uiBase.url}api/auto-bisect`, {
      method: 'POST',
      headers: { 'X-Bisect-Token': uiBase.token },
    });
    await new Promise((r) => setTimeout(r, 30));
    const st = await (await fetch(`${uiBase.url}api/state`, { headers: { 'X-Bisect-Token': uiBase.token } })).json();
    assert.equal(st.phase, 'baseline_failed');
  } finally {
    await uiBase.close();
  }

  const uiManual = await startRecoveryUiServer({
    openBrowser: false,
    onAutoBisect: async () => ({
      culprit: null,
      culprits: [],
      preservedCount: 2,
      totalPlugins: 2,
      plugins: [
        { id: 'p1', name: 'dsh-p1', protected: false, disabled: false },
        { id: 'p2', name: 'dsh-p2', protected: false, disabled: false },
      ],
    }),
    onApplySelection: async () => ({ error: 'EACCES: read-only file' }),
  });
  try {
    const html = await (await fetch(uiManual.url)).text();
    assert.match(html, /buildLiveDiff/);
    assert.match(html, /\.status-disabled \{ color: var\(--crimson\); \}/);

    await fetch(`${uiManual.url}api/auto-bisect`, {
      method: 'POST',
      headers: { 'X-Bisect-Token': uiManual.token },
    });
    await new Promise((r) => setTimeout(r, 30));
    const st1 = await (await fetch(`${uiManual.url}api/state`, { headers: { 'X-Bisect-Token': uiManual.token } })).json();
    assert.equal(st1.phase, 'resolved');
    assert.equal(st1.plugins.length, 2);

    const st2 = await (await fetch(`${uiManual.url}api/apply-selection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bisect-Token': uiManual.token },
      body: JSON.stringify({ disabledIds: ['p1'], enabledIds: ['p2'] }),
    })).json();
    assert.equal(st2.selectionSaved, false);
    assert.match(st2.applyError, /EACCES/);
  } finally {
    await uiManual.close();
  }

  // 6. runAutoProbeProcess strips inherited ELECTRON_RUN_AS_NODE=1
  const prevElectronEnv = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  try {
    const probeRes = await runAutoProbeProcess({
      command: process.execPath,
      args: ['-e', 'console.log("HAS=" + String(process.env.ELECTRON_RUN_AS_NODE));'],
      timeoutMs: 5000,
    });
    assert.equal(probeRes.ok, true);
    assert.match(probeRes.output, /HAS=undefined/);
  } finally {
    if (prevElectronEnv === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = prevElectronEnv;
  }

  // 7. client.js supports degraded warning state & plugin.mjs surfaces spawn errors
  const clientCode = fs.readFileSync(path.resolve(process.cwd(), 'client.js'), 'utf8');
  assert.match(clientCode, /守护: 异常/);
  assert.match(clientCode, /status\.running/);

  // 8. runWatchdogLoop forwards cmdArgs to detect exe-adjacent crash logs
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v041-extreme-'));
  try {
    const homeDir = path.join(tmpRoot, 'home');
    const exeDir = path.join(tmpRoot, 'app');
    const exePath = path.join(exeDir, 'DeepSeek Harness.exe');
    const exeLogDir = path.join(exeDir, 'electron-userdata', 'logs');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(exeLogDir, { recursive: true });
    fs.writeFileSync(exePath, '', 'utf8');
    setGuardEnabled(homeDir, true, { profile: 'web' });

    const crashPromise = runWatchdogLoop({
      dshHome: homeDir,
      profile: 'web',
      cmdArgs: [exePath],
      targetPid: process.pid,
      pollIntervalMs: 20,
      maxIterations: 15,
    });
    setTimeout(() => {
      fs.writeFileSync(path.join(exeLogDir, 'crash-test-host.log'), 'boom in dsh-p2', 'utf8');
    }, 35);
    const crashOutcome = await crashPromise;
    assert.equal(crashOutcome.crashed, true);
    assert.equal(crashOutcome.reason, 'host_crash_log');
    assert.ok(crashOutcome.crashLogPath.includes(path.join('app', 'electron-userdata', 'logs')));

    // 9. CLI --help includes --setup / --install-launcher / --remove-launcher / --watch
    const helpText = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [path.resolve(process.cwd(), 'bin', 'dsh-plugin-bisect.mjs'), '--help'],
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    });
    assert.match(helpText, /--setup/);
    assert.match(helpText, /--install-launcher/);
    assert.match(helpText, /--remove-launcher/);
    assert.match(helpText, /--watch/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.4 fixes: root-path client entry, strict Cordis proxy, watchdog lastError/log, client.js closure/states, dark mode, and plugin filter bar', async () => {
  // 1. Package root entry exports apply/inject/name for DSH 0.2.2-rc.1 exactPackageSpecifier()
  const idx = await import('../src/index.mjs');
  assert.equal(typeof idx.apply, 'function');
  assert.equal(idx.name, 'dsh-plugin-bisect');
  assert.deepEqual(idx.inject, ['connection']);

  // 2. client.js includes complete onToggle deps, unreachable/busy UX, PID tooltip, and visibility pause
  const clientCode = fs.readFileSync(path.resolve(process.cwd(), 'client.js'), 'utf8');
  assert.match(clientCode, /\[refresh,\s*consentSaving,\s*status\.busy,\s*status\.consentPending,\s*status\.enabled,\s*status\.loading,\s*status\.running,\s*status\.unreachable\]/);
  assert.match(clientCode, /守护: 失联/);
  assert.match(clientCode, /处理中…/);
  assert.match(clientCode, /visibilitychange/);

  // 3. client.js degraded click sends enabled: true (retry, never mistakenly disabling)
  const sentPayloads = [];
  let loadedModule = null;
  let hookStates = [];
  let hookIdx = 0;
  let registeredComp = null;
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => {
      const i = hookIdx++;
      if (!(i in hookStates)) hookStates[i] = typeof init === 'function' ? init() : init;
      const setState = (val) => {
        hookStates[i] = typeof val === 'function' ? val(hookStates[i]) : val;
      };
      return [hookStates[i], setState];
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (def) => {
          loadedModule = def.factory((mod) => {
            if (mod === 'react') return mockReact;
            throw new Error('Unexpected require: ' + mod);
          });
        },
      },
    },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    fetch: async (url, opts) => {
      sentPayloads.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
      return {
        ok: true,
        status: 200,
        json: async () => ({ enabled: true, running: true, watchPid: 4242, lastError: '' }),
      };
    },
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(clientCode, sandbox);
  loadedModule.apply({
    slots: {
      inject: (_name, fn) => fn(),
      register: (_spec, Comp) => {
        registeredComp = Comp;
        return () => {};
      },
    },
  });
  hookStates = [
    { enabled: true, running: false, watchPid: null, lastError: 'spawn EACCES', unreachable: false, loading: false, busy: false },
  ];
  hookIdx = 0;
  const degradedControls = registeredComp();
  const degradedBtn = degradedControls.children[0];
  assert.match(degradedBtn.props.title, /spawn EACCES/);
  assert.equal(degradedBtn.children[1].children[0], '守护: 异常');
  await degradedBtn.props.onClick();
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].url, '/api/dsh-bisect.toggle');
  assert.deepEqual(sentPayloads[0].body, { enabled: true });

  // 4. Watchdog records lastError + log file on spawn failure, surfaces in doctor, clears on success/disable
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v044-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh');
    fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
    setGuardEnabled(dshHome, true, { profile: 'web' });
    // Simulate a user who already completed first-run consent in v0.4.9
    writeGuardConfig(dshHome, {
      firstRunInitialized: true,
      consentVersion: 1,
      consentPending: false,
      consentAcknowledgedAt: new Date().toISOString(),
    });

    const actions = applyBisectPlugin(
      {
        provide() {},
        get command() {
          throw new Error('cannot get property "command" without inject');
        },
      },
      {
        dshHome,
        profile: 'web',
        spawnFn: () => {
          throw new Error('EACCES mock spawn denied');
        },
      },
    );
    const afterApplyErr = getWatchdogStatus(dshHome);
    assert.match(afterApplyErr.lastError, /EACCES mock spawn denied/);
    assert.ok(afterApplyErr.lastErrorAt);
    assert.ok(fs.existsSync(getWatchdogLogPath(dshHome)));
    assert.match(fs.readFileSync(getWatchdogLogPath(dshHome), 'utf8'), /EACCES mock spawn denied/);

    const doc = runDoctor({ dshHome, profile: 'web', lang: 'zh' });
    assert.equal(doc.watchdog.enabled, true);
    assert.match(doc.watchdog.lastError, /EACCES mock spawn denied/);

    const toggleErrRes = actions.toggleGuard(true);
    assert.match(toggleErrRes.spawnError, /EACCES mock spawn denied/);
    assert.match(toggleErrRes.lastError, /EACCES mock spawn denied/);

    recordWatchdogError(dshHome, 'manual test error');
    assert.equal(getWatchdogStatus(dshHome).lastError, 'manual test error');

    spawnWatchdogSidecar({
      dshHome,
      profile: 'web',
      targetPid: process.pid,
      spawnFn: () => ({ pid: process.pid, unref() {}, on() {} }),
    });
    assert.equal(getWatchdogStatus(dshHome).lastError, '');

    setGuardEnabled(dshHome, false, { profile: 'web' });
    assert.equal(getWatchdogStatus(dshHome).lastError, '');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 5. Recovery & Setup dialogs include dark-mode CSS and minimal filter bar
  const recoveryHtml = renderRecoveryDialogHtml({
    token: 'tok',
    lang: 'zh',
    initialState: { phase: 'resolved', culprit: 'p1', culprits: ['p1'], plugins: [{ id: 'p1', name: 'p1', disabled: true, protected: false }] },
  });
  assert.match(recoveryHtml, /prefers-color-scheme:\s*dark/);
  assert.match(recoveryHtml, /id="pluginFilterInput"/);
  assert.match(recoveryHtml, /id="btnFilterFaulty"/);
  assert.doesNotMatch(recoveryHtml, /btnResetRecommended/);

  const setupHtml = renderSetupDialogHtml({
    token: 'tok',
    lang: 'zh',
    initialState: { version: '0.4.4', launcher: { exists: false } },
  });
  assert.match(setupHtml, /prefers-color-scheme:\s*dark/);
  assert.match(setupHtml, /0\.4\.4/);
});

test('v0.4.5 fixes: strict finalVerify & partial outcome, probeDiagnostics, shared isolated root, and standalone --app window', async () => {
  // 1. P1 fix: maxCulprits truncation while startup still fails returns outcome 'partial' (NOT 'found') and leaves YAML untouched
  const manyPlugins = Array.from({ length: 10 }, (_, idx) => [
    `    - id: bad-${idx + 1}`,
    `      name: 'dsh-bad-${idx + 1}'`,
  ]).flat();
  const manyYaml = ['- insert:', "    - id: core-web", "      name: '@deepseek-ai/dsh-web-app'", ...manyPlugins, ''].join('\n');

  const partialRes = await runAutoBisect({
    yaml: manyYaml,
    runner: async ({ disabledIds }) => {
      const disabled = new Set(disabledIds);
      // Startup only succeeds if ALL 10 bad plugins are disabled (> maxCulprits = 8)
      const ok = Array.from({ length: 10 }, (_, i) => `bad-${i + 1}`).every((id) => disabled.has(id));
      return {
        ok,
        code: ok ? 0 : 1,
        command: 'C:\\Users\\alice\\dsh.exe --profile web',
        reasons: ok ? [] : [{ kind: 'exit_code', detail: 'exit 1' }],
        output: ok ? 'ready' : 'Error with sk-secret1234567890 at C:\\Users\\alice\\mod.js',
      };
    },
  });
  assert.equal(partialRes.outcome, 'partial');
  assert.equal(partialRes.culprit, null);
  assert.deepEqual(partialRes.culpritIds, []);
  assert.equal(partialRes.patchedYaml, manyYaml);
  assert.ok(partialRes.partialCulpritIds.length === 8);
  assert.ok(partialRes.probeDiagnostics.length > 0);
  assert.ok(!partialRes.probeDiagnostics.includes('alice'));
  assert.ok(!partialRes.probeDiagnostics.includes('sk-secret1234567890'));

  // 2. P1 fix: if finalVerify fails after multi-culprit retest/prune, downgrade to 'partial'
  const pairYaml = [
    '- insert:',
    "    - id: core-web",
    "      name: '@deepseek-ai/dsh-web-app'",
    '    - id: p1',
    "      name: 'dsh-p1'",
    '    - id: p2',
    "      name: 'dsh-p2'",
    '    - id: p3',
    "      name: 'dsh-p3'",
    '',
  ].join('\n');
  let sawFinalVerifyFail = false;
  const flakyVerifyRes = await runAutoBisect({
    yaml: pairYaml,
    runner: async ({ disabledIds, finalVerify }) => {
      const disabled = new Set(disabledIds);
      if (finalVerify) {
        sawFinalVerifyFail = true;
        return { ok: false, code: 2, reasons: [{ kind: 'exit_code' }], output: 'flaky final verify boom' };
      }
      return { ok: disabled.has('p1') && disabled.has('p3') };
    },
  });
  assert.equal(sawFinalVerifyFail, true);
  assert.equal(flakyVerifyRes.outcome, 'partial');
  assert.equal(flakyVerifyRes.patchedYaml, pairYaml);
  assert.match(flakyVerifyRes.probeDiagnostics, /flaky final verify boom/);

  // 3. P1 fix: when finalVerify passes, outcome is 'found'
  const verifiedFoundRes = await runAutoBisect({
    yaml: pairYaml,
    runner: async ({ disabledIds }) => {
      const disabled = new Set(disabledIds);
      return { ok: disabled.has('p1') && disabled.has('p3') };
    },
  });
  assert.equal(verifiedFoundRes.outcome, 'found');
  assert.deepEqual([...verifiedFoundRes.culpritIds].sort(), ['p1', 'p3']);

  // 4. Recovery UI renders partial screen & probeDiagnostics on both partial and baseline_failed phases
  const partialHtml = renderRecoveryDialogHtml({
    token: 'tok',
    lang: 'zh',
    initialState: {
      phase: 'partial',
      partialCulprits: ['p1', 'p2'],
      probeDiagnostics: 'exit=1\nstderr: mock crash',
      plugins: [
        { id: 'p1', name: 'dsh-p1', protected: false, disabled: true },
        { id: 'p2', name: 'dsh-p2', protected: false, disabled: false },
      ],
    },
  });
  assert.match(partialHtml, /仅定位到部分嫌疑/);
  assert.match(partialHtml, /mock crash/);

  const baseFailedHtml = renderRecoveryDialogHtml({
    token: 'tok',
    lang: 'zh',
    initialState: {
      phase: 'baseline_failed',
      probeDiagnostics: 'exit=127\ncommand: dsh.exe',
    },
  });
  assert.match(baseFailedHtml, /exit=127/);

  const uiPartial = await startRecoveryUiServer({
    openBrowser: false,
    onAutoBisect: async () => ({
      partial: true,
      partialCulprits: ['p1'],
      probeDiagnostics: 'exit=1\ndetail',
      plugins: [{ id: 'p1', name: 'dsh-p1', protected: false, disabled: false }],
    }),
  });
  try {
    await fetch(`${uiPartial.url}api/auto-bisect`, {
      method: 'POST',
      headers: { 'X-Bisect-Token': uiPartial.token },
    });
    await new Promise((r) => setTimeout(r, 40));
    const st = await (await fetch(`${uiPartial.url}api/state`, { headers: { 'X-Bisect-Token': uiPartial.token } })).json();
    assert.equal(st.phase, 'partial');
    assert.match(st.probeDiagnostics, /exit=1/);
  } finally {
    await uiPartial.close();
  }

  // 5. createIsolatedDshHome shares safe root entries while skipping stateful/sensitive dirs & files
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v045-iso-'));
  try {
    fs.mkdirSync(path.join(tmpHome, 'profiles', 'web'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, 'bundles', 'demo-bundle'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, 'electron-userdata', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'settings.json'), '{"ok":true}', 'utf8');
    fs.writeFileSync(path.join(tmpHome, 'bundles', 'demo-bundle', 'index.js'), 'export default {};', 'utf8');
    fs.writeFileSync(path.join(tmpHome, 'bisect-guard.json'), '{"enabled":true}', 'utf8');
    fs.writeFileSync(path.join(tmpHome, 'bisect-watchdog.log'), 'log', 'utf8');
    fs.writeFileSync(path.join(tmpHome, 'cordis.patch.yml.bak-123'), 'bak', 'utf8');

    const isolated = createIsolatedDshHome({ sourceDshHome: tmpHome, profile: 'web', yaml: pairYaml });
    try {
      assert.equal(fs.existsSync(path.join(isolated.tempHome, 'bundles', 'demo-bundle', 'index.js')), true);
      assert.equal(fs.existsSync(path.join(isolated.tempHome, 'settings.json')), true);
      assert.equal(fs.existsSync(path.join(isolated.tempHome, 'electron-userdata')), false);
      assert.equal(fs.existsSync(path.join(isolated.tempHome, 'logs')), false);
      assert.equal(fs.existsSync(path.join(isolated.tempHome, 'bisect-guard.json')), false);
      assert.equal(fs.existsSync(path.join(isolated.tempHome, 'bisect-watchdog.log')), false);
      assert.equal(fs.existsSync(path.join(isolated.tempHome, 'cordis.patch.yml.bak-123')), false);
    } finally {
      isolated.cleanup();
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 6. buildAppWindowSpec builds standalone --app window specs for win32/darwin/linux and rejects missing/non-loopback
  const winSpec = buildAppWindowSpec('http://127.0.0.1:41234/', {
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    tempDir: 'C:\\Temp',
    existsSync: (p) => p.includes('msedge.exe'),
  });
  assert.equal(winSpec?.browser, 'edge');
  assert.ok(winSpec?.args.includes('--app=http://127.0.0.1:41234/'));
  assert.ok(winSpec?.args.includes('--new-window'));

  const macSpec = buildAppWindowSpec('http://127.0.0.1:41234/', {
    platform: 'darwin',
    existsSync: (p) => p.includes('Google Chrome'),
  });
  assert.equal(macSpec?.browser, 'chrome');
  assert.ok(macSpec?.args.includes('--app=http://127.0.0.1:41234/'));

  const linuxSpec = buildAppWindowSpec('http://127.0.0.1:41234/', {
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    existsSync: (p) => p === '/usr/bin/chromium',
  });
  assert.equal(linuxSpec?.browser, 'chromium');
  assert.ok(linuxSpec?.args.includes('--app=http://127.0.0.1:41234/'));

  assert.equal(
    buildAppWindowSpec('http://127.0.0.1:41234/', { platform: 'linux', existsSync: () => false }),
    null,
  );
  assert.equal(
    buildAppWindowSpec('https://example.com/', { platform: 'darwin', existsSync: () => true }),
    null,
  );
});

test('v0.4.5 re-audit fixes: non-truncated report diagnostics, stale crash-log isolation, async app-window fallback, no premature prune, dark-mode setup, and CLI diagnostics', async () => {
  // 1. buildIssueReport keeps probeDiagnostics even when errorLog exceeds 500 chars
  const longError = 'E'.repeat(1500);
  const fullReport = buildIssueReport({
    culprit: null,
    totalPlugins: 15,
    preservedCount: 15,
    history: [{ step: 1 }],
    errorLog: longError,
    probeDiagnostics: 'cmd: dsh.exe\nexit_code: 1\noutput:\nport 3000 in use at C:\\Users\\alice\\app',
    lang: 'zh',
  });
  assert.match(fullReport, /探针诊断摘要/);
  assert.match(fullReport, /port 3000 in use/);
  assert.ok(!fullReport.includes('alice'));
  assert.match(fullReport, /未改动原配置/);

  // 2. runAutoProbeProcess ignores pre-existing crash-*-host.log written right before probe start
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v045-reaudit-'));
  try {
    const logsDir = path.join(tmpRoot, 'electron-userdata', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const oldLog = path.join(logsDir, 'crash-2026-12-26T00-00-00-host.log');
    fs.writeFileSync(oldLog, 'dsh desktop host exited with 1: old-plugin: stale crash\n', 'utf8');

    const cleanProbe = await runAutoProbeProcess({
      command: process.execPath,
      args: ['-e', 'console.log("healthy probe");'],
      crashLogDirs: [logsDir],
      timeoutMs: 5000,
    });
    assert.equal(cleanProbe.ok, true);

    // A NEW crash log written during the probe MUST still fail it
    const newCrashProbe = await runAutoProbeProcess({
      command: process.execPath,
      args: [
        '-e',
        `const fs=require('fs'),p=require('path');fs.writeFileSync(p.join(${JSON.stringify(logsDir)},'crash-2026-12-26T00-00-01-host.log'),'dsh desktop host exited with 1: new-bad: boom\\n');setTimeout(()=>{},4000);`,
      ],
      crashLogDirs: [logsDir],
      crashPollIntervalMs: 60,
      timeoutMs: 5000,
    });
    assert.equal(newCrashProbe.ok, false);
    assert.ok(newCrashProbe.reasons.some((r) => r.kind === 'desktop_host_exit'));

    // 3. createIsolatedDshHome skips lock/cache/cookie artifacts and survives broken symlinks
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'web');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(dshHome, 'SingletonLock'), 'lock', 'utf8');
    fs.writeFileSync(path.join(dshHome, 'Cookies'), 'cookies', 'utf8');
    fs.writeFileSync(path.join(profileDir, 'lockfile'), 'lock', 'utf8');
    fs.symlinkSync(path.join(tmpRoot, 'does-not-exist'), path.join(dshHome, 'broken-link'));
    const iso = createIsolatedDshHome({ sourceDshHome: dshHome, profile: 'web', yaml: '- insert:\n' });
    try {
      assert.equal(fs.existsSync(path.join(iso.tempHome, 'SingletonLock')), false);
      assert.equal(fs.existsSync(path.join(iso.tempHome, 'Cookies')), false);
      assert.equal(fs.existsSync(path.join(iso.tempHome, 'broken-link')), false);
      assert.equal(fs.existsSync(path.join(iso.tempHome, 'profiles', 'web', 'lockfile')), false);
    } finally {
      iso.cleanup();
    }

    // 4. openLocalUrl catches async error on appChild and falls back to default browser without throwing
    const spawnedCalls = [];
    const okLaunch = openLocalUrl('http://127.0.0.1:45678/', {
      platform: 'linux',
      appWindowSpec: { browser: 'chromium', command: '/bad/chromium', args: ['--app=http://127.0.0.1:45678/'] },
      spawnFn: (cmd, args) => {
        spawnedCalls.push({ cmd, args });
        const listeners = new Map();
        return {
          on(ev, fn) {
            listeners.set(ev, fn);
            if (ev === 'error' && cmd === '/bad/chromium') {
              queueMicrotask(() => fn(new Error('ENOENT')));
            }
          },
          unref() {},
        };
      },
    });
    assert.equal(okLaunch, true);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(spawnedCalls.length, 2);
    assert.equal(spawnedCalls[0].cmd, '/bad/chromium');
    assert.equal(spawnedCalls[1].cmd, 'xdg-open');

    // 5. Partial multi-culprit exit checks full set FIRST without running wasted pruneCheck probes
    const manyPlugins = Array.from({ length: 10 }, (_, idx) => [
      `    - id: bad-${idx + 1}`,
      `      name: 'dsh-bad-${idx + 1}'`,
    ]).flat();
    const manyYaml = ['- insert:', "    - id: core-web", "      name: '@deepseek-ai/dsh-web-app'", ...manyPlugins, ''].join('\n');
    let pruneCalls = 0;
    const partialNoPrune = await runAutoBisect({
      yaml: manyYaml,
      runner: async ({ disabledIds, pruneCheck }) => {
        if (pruneCheck) pruneCalls += 1;
        const ok = Array.from({ length: 10 }, (_, i) => `bad-${i + 1}`).every((id) => disabledIds.includes(id));
        return { ok, code: ok ? 0 : 1, reasons: ok ? [] : [{ kind: 'exit_code', detail: 'exit 1' }] };
      },
    });
    assert.equal(partialNoPrune.outcome, 'partial');
    assert.equal(pruneCalls, 0);
    assert.equal(partialNoPrune.partialCulpritIds.length, 8);
    assert.match(partialNoPrune.probeDiagnostics, /summary: exit_code: exit 1/);

    // 6. Recovery UI renders visible diagnostics heading (not just title attribute) and setup UI fixes dark-mode color + window copy
    const recHtml = renderRecoveryDialogHtml({
      token: 'tok',
      lang: 'zh',
      initialState: { phase: 'baseline_failed', probeDiagnostics: 'cmd: dsh\nexit_code: 1' },
    });
    assert.match(recHtml, /class="diag-section"/);
    assert.match(recHtml, /class="diag-label"/);
    assert.match(recHtml, /探针诊断摘要/);

    const setupHtml = renderSetupDialogHtml({
      token: 'tok',
      lang: 'zh',
      initialState: { version: '0.4.5', launcher: { exists: false } },
    });
    assert.doesNotMatch(setupHtml, /color:#475569/);
    assert.doesNotMatch(setupHtml, /浏览器标签页/);
    assert.match(setupHtml, /你可以关闭此窗口/);

    // 7. Non-UI CLI runGuardMode outputs baseline_failed probeDiagnostics instead of dropping it
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), manyYaml, 'utf8');
    const lines = [];
    const cliBaseFail = await runGuardMode({
      cmdArgs: [process.execPath, '-e', 'process.exit(1)'],
      dshHome,
      profile: 'web',
      nonInteractiveChoice: '1',
      lang: 'zh',
      launchRunner: async () => ({ code: 1, stderr: 'boot boom' }),
      probeRunner: async () => ({ ok: false, code: 42, command: 'mock-dsh', summary: 'exit_code: 42', output: 'real probe stderr' }),
      io: { write: (l) => lines.push(l), prompt: async () => '1', close: () => {} },
    });
    assert.equal(cliBaseFail.action, 'baseline_failed');
    assert.match(lines.join('\n'), /探针诊断摘要/);
    assert.match(lines.join('\n'), /real probe stderr/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.5 real-crash fixes: multi-line host log hints, app.asar binary discovery, symlink/lock isolation resilience, UI exception diagnostics, and clean watch args', async () => {
  // 1. Real @deepseek-ai/dsh-desktop crash log with preceding [llm-deepseek-api-key] stdout and demo-crash-plugin on next line
  const realCrashLog = [
    'time: 2026-12-26T14:11:14.395Z',
    'source: host',
    'phase: running',
    'app: @deepseek-ai/dsh-desktop 0.2.2-rc.1',
    '--- error ---',
    'Error: dsh desktop host exited with 1: [llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)',
    'demo-crash-plugin: intentional crash for dsh-plugin-bisect demo',
    '    at ChildProcess.<anonymous> (file:///E:/deepseek/resources/app.asar/lib/main.js:10039:64)',
  ].join('\n');
  const hints = extractErrorHints(realCrashLog);
  assert.ok(hints.some((h) => h.packageName === 'demo-crash-plugin' && h.reason === 'desktop_host_exit'));

  // 2. detectDshLaunchCandidates discovers binary from file:///.../resources/app.asar in logText & execPath
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v045-realcrash-'));
  try {
    const appDir = path.join(tmpRoot, 'deepseek-desktop');
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const profilePluginsDir = path.join(tmpRoot, 'shared-plugins');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(profilePluginsDir, { recursive: true });

    const binName =
      process.platform === 'win32'
        ? 'DeepSeek Harness.exe'
        : process.platform === 'darwin'
          ? 'DeepSeek Harness'
          : 'deepseek-harness';
    const fakeBin = path.join(appDir, binName);
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    fs.writeFileSync(path.join(profilePluginsDir, 'demo.js'), 'export default {};', 'utf8');

    const logUriPrefix = appDir.startsWith('/') ? `file://${appDir}` : `file:///${appDir.replace(/\\/g, '/')}`;
    const detected = detectDshLaunchCandidates({
      platform: process.platform,
      dshHome,
      cwd: tmpRoot,
      execPath: '/nonexistent/node',
      logText: `at ChildProcess.<anonymous> (${logUriPrefix}/resources/app.asar/lib/main.js:10039:64)`,
    });
    assert.ok(
      detected.some((c) => c.exists && path.resolve(c.cmd) === path.resolve(fakeBin)),
      `Expected ${fakeBin} in detected candidates: ${JSON.stringify(detected)}`,
    );

    // 3. createIsolatedDshHome handles non-node_modules directory symlinks and broken symlinks inside profiles/web without throwing
    fs.symlinkSync(profilePluginsDir, path.join(profileDir, 'custom-dir-link'), 'dir');
    fs.symlinkSync(path.join(tmpRoot, 'missing-target'), path.join(profileDir, 'broken-profile-link'));
    fs.writeFileSync(path.join(profileDir, 'lockfile'), 'locked', 'utf8');
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml.bak-1'), 'bak', 'utf8');

    const isolated = createIsolatedDshHome({
      sourceDshHome: dshHome,
      profile: 'web',
      yaml: '- insert:\n    - id: core-web\n      name: "@deepseek-ai/dsh-web-app"\n',
    });
    try {
      assert.equal(
        fs.existsSync(path.join(isolated.tempHome, 'profiles', 'web', 'custom-dir-link', 'demo.js')),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(isolated.tempHome, 'profiles', 'web', 'broken-profile-link')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(isolated.tempHome, 'profiles', 'web', 'lockfile')),
        false,
      );
    } finally {
      isolated.cleanup();
    }

    // 4. Recovery UI catches onAutoBisect exceptions, avoids empty unresolved diagnostics, and redacts sensitive paths/keys
    const errUi = await startRecoveryUiServer({
      lang: 'zh',
      openBrowser: false,
      onAutoBisect: async () => {
        throw new Error('EPERM copying C:\\Users\\alice\\AppData\\file with sk-secretkey123456');
      },
    });
    try {
      await fetch(`${errUi.url}api/auto-bisect`, {
        method: 'POST',
        headers: { 'X-Bisect-Token': errUi.token },
      });
      await new Promise((r) => setTimeout(r, 40));
      const st = await (
        await fetch(`${errUi.url}api/state`, { headers: { 'X-Bisect-Token': errUi.token } })
      ).json();
      assert.equal(st.phase, 'unresolved');
      assert.match(st.probeDiagnostics, /EPERM copying/);
      assert.ok(!st.probeDiagnostics.includes('alice'));
      assert.ok(!st.probeDiagnostics.includes('sk-secretkey123456'));
    } finally {
      await errUi.close();
    }

    // 5. plugin.mjs omits non-existent fallback 'dsh web' from --watch --launch-cmd args
    const prevLaunchEnv = process.env.DSH_LAUNCH_CMD;
    delete process.env.DSH_LAUNCH_CMD;
    const prevCwd = process.cwd();
    try {
      const spawnCalls = [];
      const actions = applyBisectPlugin(
        { provide() {} },
        {
          dshHome,
          profile: 'web',
          platform: 'linux',
          watchTargetPid: process.pid,
          spawnFn: (cmd, args) => {
            spawnCalls.push({ cmd, args });
            return { pid: process.pid, unref() {}, on() {} };
          },
        },
      );
      actions.toggleGuard(true);
      assert.equal(spawnCalls.length, 2);
      assert.ok(spawnCalls[0].args.includes('--watch'));
      assert.equal(spawnCalls[0].args.includes('--launch-cmd'), false);
      assert.ok(spawnCalls[1].args.includes('--watch-daemon'));
      assert.equal(spawnCalls[1].args.includes('--launch-cmd'), false);
    } finally {
      if (prevLaunchEnv !== undefined) process.env.DSH_LAUNCH_CMD = prevLaunchEnv;
      process.chdir(prevCwd);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.5 window polish: full-bleed app layout, SVG/PNG/ICO window icon, and tmpdir watchdog CWD', async () => {
  // 1. Recovery & Setup HTML have full-bleed layout (no outer ring, no duplicate inner titlebar) & embedded icons
  const recHtml = renderRecoveryDialogHtml({
    token: 'tok',
    lang: 'zh',
    initialState: { phase: 'prompt', errorExcerpt: 'crash log' },
  });
  assert.match(recHtml, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);
  assert.match(recHtml, /<link rel="icon" type="image\/png" sizes="32x32" href="data:image\/png;base64,/);
  assert.match(recHtml, /href="\/favicon\.ico"/);
  assert.doesNotMatch(recHtml, /<div class="titlebar">/);
  assert.match(recHtml, /min-height:\s*100vh/);

  const setupHtml = renderSetupDialogHtml({
    token: 'tok',
    lang: 'zh',
    initialState: { version: '0.4.8', launcher: { exists: false } },
  });
  assert.match(setupHtml, /<link rel="icon" type="image\/svg\+xml"/);
  assert.match(setupHtml, /<link rel="icon" type="image\/png"/);
  assert.doesNotMatch(setupHtml, /<div class="topbar">/);

  // 2. Both servers serve valid /favicon.svg, /favicon.png, /favicon.ico and allow img-src 'self' data: in CSP
  const recServer = await startRecoveryUiServer({ openBrowser: false, onAutoBisect: async () => ({}) });
  try {
    const pageRes = await fetch(recServer.url);
    assert.match(pageRes.headers.get('content-security-policy') || '', /img-src 'self' data:/);

    const svgRes = await fetch(`${recServer.url}favicon.svg`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get('content-type') || '', /image\/svg\+xml/);
    assert.match(await svgRes.text(), /<svg/);

    const pngRes = await fetch(`${recServer.url}favicon.png`);
    assert.equal(pngRes.status, 200);
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    assert.deepEqual([...pngBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    const icoRes = await fetch(`${recServer.url}favicon.ico`);
    assert.equal(icoRes.status, 200);
    const icoBuf = Buffer.from(await icoRes.arrayBuffer());
    assert.deepEqual([...icoBuf.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00]);
  } finally {
    await recServer.close();
  }

  // 3. Centered 600x500 --app window size + watchdog spawns in os.tmpdir() (never locks DSH install dir)
  const spec = buildAppWindowSpec('http://127.0.0.1:41234/', {
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    existsSync: (p) => p.includes('msedge.exe'),
  });
  assert.ok(spec?.args.includes('--window-size=600,500'));
  const positionedSpec = buildAppWindowSpec('http://127.0.0.1:41234/', {
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    existsSync: (p) => p.includes('msedge.exe'),
    x: 220,
    y: 140,
  });
  assert.ok(positionedSpec?.args.includes('--window-position=220,140'));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v045-polish-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh');
    fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
    setGuardEnabled(dshHome, true, { profile: 'web' });
    let capturedOpts = null;
    spawnWatchdogSidecar({
      dshHome,
      profile: 'web',
      targetPid: process.pid,
      spawnFn: (_cmd, _args, opts) => {
        capturedOpts = opts;
        return { pid: process.pid + 2000, unref() {}, on() {} };
      },
    });
    assert.equal(capturedOpts.cwd, os.tmpdir());
    assert.equal(capturedOpts.detached, true);
    assert.equal(capturedOpts.stdio, 'ignore');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.7 fixes: pre-disabled plugin preservation, theme-color 4:3 chrome, auto-close, auto-language detection, setup switcher, and client English mode', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v047-fixes-'));
  try {
    // 1. Pre-disabled plugin (e.g. alternate tool executor) stays disabled in UI checklist and after apply-selection
    const yamlWithPreDisabled = [
      '- insert:',
      '    - id: core-web',
      "      name: '@deepseek-ai/dsh-web-app'",
      '    - id: tool-executor-alt',
      "      name: '@deepseek-ai/dsh-tool-executor-alt'",
      '      disabled: true',
      '    - id: demo-crash-plugin',
      "      name: 'demo-crash-plugin'",
      '    - id: healthy-plugin',
      "      name: 'dsh-healthy'",
      '- id: override-disabled',
      '  disabled: false',
      '- id: override-disabled',
      '  disabled: true',
    ].join('\n');
    const uiPlugins = buildUiPluginList(yamlWithPreDisabled, [], new Set(['demo-crash-plugin']));
    const mapById = Object.fromEntries(uiPlugins.map((p) => [p.id, p]));
    assert.equal(mapById['tool-executor-alt'].disabled, true);
    assert.equal(mapById['tool-executor-alt'].originallyDisabled, true);
    assert.equal(mapById['override-disabled'].disabled, true);
    assert.equal(mapById['demo-crash-plugin'].disabled, true);
    assert.equal(mapById['demo-crash-plugin'].originallyDisabled, false);
    assert.equal(mapById['healthy-plugin'].disabled, false);

    // End-to-end check inside startRecoveryUiServer: applying checklist keeps tool-executor-alt disabled and auto-save on relaunch
    const dshHome = path.join(tmpRoot, 'dsh');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    fs.mkdirSync(profileDir, { recursive: true });
    const patchPath = path.join(profileDir, 'cordis.patch.yml');
    fs.writeFileSync(patchPath, yamlWithPreDisabled, 'utf8');

    const uiEndToEnd = await startRecoveryUiServer({
      dshHome,
      profile: 'desktop',
      openBrowser: false,
      lang: 'auto',
      errorExcerpt: 'locale: en-US\ndemo-crash-plugin: intentional crash',
      onAutoBisect: async () => ({
        culprit: 'demo-crash-plugin',
        culprits: ['demo-crash-plugin'],
        preservedCount: 3,
        totalPlugins: uiPlugins.length,
        plugins: uiPlugins,
        selectionSaved: false,
      }),
      onApplySelection: async ({ disabledIds, enabledIds }) => {
        const origDisabledIds = new Set(
          buildUiPluginList(yamlWithPreDisabled, [], new Set(), { preserveExistingDisabled: true })
            .filter((p) => p.originallyDisabled)
            .map((p) => p.id),
        );
        const updated = setDisabledPluginsInYaml(yamlWithPreDisabled, disabledIds, {
          enableIds: enabledIds,
          appendOverrides: true,
        });
        fs.writeFileSync(patchPath, updated, 'utf8');
        const nextPlugins = buildUiPluginList(updated, [], new Set(disabledIds), {
          preserveExistingDisabled: false,
          origDisabledIds,
        });
        return {
          plugins: nextPlugins,
          preservedCount: nextPlugins.filter((p) => p.protected || !p.disabled).length,
          totalPlugins: nextPlugins.length,
        };
      },
    });
    try {
      const autoHtml = await (await fetch(uiEndToEnd.url)).text();
      assert.match(autoHtml, /<html lang="en">/);
      await fetch(`${uiEndToEnd.url}api/auto-bisect`, {
        method: 'POST',
        headers: { 'X-Bisect-Token': uiEndToEnd.token },
      });
      await new Promise((r) => setTimeout(r, 30));
      const bisectedState = await (
        await fetch(`${uiEndToEnd.url}api/state`, { headers: { 'X-Bisect-Token': uiEndToEnd.token } })
      ).json();
      assert.equal(bisectedState.plugins.find((p) => p.id === 'tool-executor-alt')?.disabled, true);
      assert.equal(bisectedState.plugins.find((p) => p.id === 'tool-executor-alt')?.originallyDisabled, true);

      const disabledIds = bisectedState.plugins.filter((p) => !p.protected && p.disabled).map((p) => p.id);
      const enabledIds = bisectedState.plugins.filter((p) => p.protected || !p.disabled).map((p) => p.id);
      const appliedState = await (
        await fetch(`${uiEndToEnd.url}api/apply-selection`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Bisect-Token': uiEndToEnd.token },
          body: JSON.stringify({ disabledIds, enabledIds }),
        })
      ).json();
      assert.equal(appliedState.selectionSaved, true);
      const savedParsed = parseCordisPatch(fs.readFileSync(patchPath, 'utf8'));
      assert.equal(savedParsed.activePlugins.some((p) => p.id === 'tool-executor-alt'), false);
      assert.equal(savedParsed.activePlugins.some((p) => p.id === 'demo-crash-plugin'), false);
      assert.equal(savedParsed.activePlugins.some((p) => p.id === 'healthy-plugin'), true);
    } finally {
      await uiEndToEnd.close();
    }

    // 2. Theme-color meta tags, no 127.0.0.1 header clutter, and window.close() auto-close wiring
    const recHtml = renderRecoveryDialogHtml({ token: 'tok', lang: 'en', initialState: { phase: 'prompt' } });
    assert.match(recHtml, /<meta name="theme-color" content="#ffffff"/);
    assert.match(recHtml, /<meta name="theme-color" content="#0f172a"/);
    assert.doesNotMatch(recHtml, /127\.0\.0\.1/);
    assert.match(recHtml, /window\.close\(\)/);
    assert.match(recHtml, /tryCloseWindow\(\)/);

    const setupHtml = renderSetupDialogHtml({ token: 'tok', lang: 'en', initialState: { version: '0.4.7' } });
    assert.match(setupHtml, /<meta name="theme-color" content="#ffffff"/);
    assert.match(setupHtml, /data-lang="/);
    assert.match(setupHtml, /id:\s*'auto'/);
    assert.match(setupHtml, /id:\s*'zh'/);
    assert.match(setupHtml, /id:\s*'en'/);
    assert.doesNotMatch(setupHtml, /127\.0\.0\.1/);
    assert.match(setupHtml, /window\.close\(\)/);

    // 3. Language auto-detection & normalization
    assert.equal(normalizeLangPreference('en-US'), 'en');
    assert.equal(normalizeLangPreference('zh-CN'), 'zh');
    assert.equal(normalizeLangPreference('unknown'), 'auto');
    assert.equal(resolveUserLanguage({ explicitLang: 'auto', logText: 'locale: en-US\n', dshHome }), 'en');
    assert.equal(resolveUserLanguage({ explicitLang: 'auto', logText: 'locale: zh-CN\n', dshHome }), 'zh');
    assert.equal(resolveUserLanguage({ explicitLang: 'auto', acceptLanguage: 'en-US,en;q=0.9', dshHome }), 'en');

    // 4. Setup UI server language switcher persists preference to bisect-guard.json and updates state/HTML
    const setupSrv = await startSetupUiServer({
      dshHome,
      profile: 'desktop',
      openBrowser: false,
      lang: 'auto',
    });
    try {
      const switchEn = await (
        await fetch(`${setupSrv.url}api/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Bisect-Token': setupSrv.token },
          body: JSON.stringify({ langPreference: 'en' }),
        })
      ).json();
      assert.equal(switchEn.lang, 'en');
      assert.equal(switchEn.langPreference, 'en');
      assert.equal(readGuardConfig(dshHome).langPreference, 'en');
      assert.equal(resolveUserLanguage({ explicitLang: 'auto', logText: 'locale: zh-CN\n', dshHome }), 'en');

      const switchZh = await (
        await fetch(`${setupSrv.url}api/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Bisect-Token': setupSrv.token },
          body: JSON.stringify({ langPreference: 'zh' }),
        })
      ).json();
      assert.equal(switchZh.lang, 'zh');
      assert.equal(readGuardConfig(dshHome).langPreference, 'zh');
    } finally {
      await setupSrv.close();
    }

    // 5. client.js supports English labels dynamically via navigator.language and status.lang
    const clientCode = fs.readFileSync(path.resolve(process.cwd(), 'client.js'), 'utf8');
    let enLoaded = null;
    let enComp = null;
    let enStates = [];
    let enHookIdx = 0;
    const mockReact = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: (init) => {
        const i = enHookIdx++;
        if (!(i in enStates)) enStates[i] = typeof init === 'function' ? init() : init;
        return [enStates[i], (v) => { enStates[i] = typeof v === 'function' ? v(enStates[i]) : v; }];
      },
      useEffect: () => {},
      useCallback: (fn) => fn,
    };
    vm.runInNewContext(clientCode, {
      window: { __ModuleLoader__: { load: (def) => { enLoaded = def.factory((m) => (m === 'react' ? mockReact : {})); } } },
      navigator: { language: 'en-US' },
      document: { documentElement: { lang: 'en' }, visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ enabled: false, running: false }) }),
      setInterval,
      clearInterval,
    });
    enLoaded.apply({
      slots: {
        inject: (_n, fn) => fn(),
        register: (_s, Comp) => { enComp = Comp; return () => {}; },
      },
    });
    enStates = [{ enabled: false, running: false, watchPid: null, lastError: '', langPreference: 'auto', unreachable: false, loading: false, busy: false }];
    enHookIdx = 0;
    const btnOffEn = enComp().children[0];
    assert.equal(btnOffEn.children[1].children[0], 'Guard: Off');

    enStates = [{ enabled: true, running: true, watchPid: 123, lastError: '', lang: 'en', langPreference: 'en', unreachable: false, loading: false, busy: false }];
    enHookIdx = 0;
    const btnOnEn = enComp().children[0];
    assert.equal(btnOnEn.children[1].children[0], 'Guard: On');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.8 improvements: role/faulty badges, multi-size HiDPI icons, autostart settings, persistent recovery wake/auto-close, and first-use default-on', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v048-'));
  try {
    // 1. Plugin roles (core, builtin, third_party) & Recovery HTML Image 2 card + Image 3 culprit badges + centerWindow
    assert.equal(getPluginRole({ id: 'core-web', name: '@deepseek-ai/dsh-web-app', protected: true }), 'core');
    assert.equal(getPluginRole({ id: 'ui-settings', name: '@deepseek-ai/dsh-client-ui-settings', protected: false }), 'builtin');
    assert.equal(getPluginRole({ id: 'demo-crash-plugin', name: 'demo-crash-plugin', protected: false }), 'third_party');

    const yamlWithRoles = [
      '- insert:',
      '    - id: core-web',
      "      name: '@deepseek-ai/dsh-web-app'",
      '    - id: ui-settings',
      "      name: '@deepseek-ai/dsh-client-ui-settings'",
      '    - id: alt-disabled',
      "      name: 'alt-disabled'",
      '      disabled: true',
      '    - id: demo-crash-plugin',
      "      name: 'demo-crash-plugin'",
    ].join('\n');
    const roleList = buildUiPluginList(yamlWithRoles, [], new Set(['demo-crash-plugin']));
    const byId = Object.fromEntries(roleList.map((p) => [p.id, p]));
    assert.equal(byId['core-web'].pluginRole, 'core');
    assert.equal(byId['ui-settings'].pluginRole, 'builtin');
    assert.equal(byId['ui-settings'].isBuiltin, true);
    assert.equal(byId['demo-crash-plugin'].pluginRole, 'third_party');
    assert.equal(byId['demo-crash-plugin'].disabled, true);
    assert.equal(byId['demo-crash-plugin'].originallyDisabled, false);
    assert.equal(byId['alt-disabled'].originallyDisabled, true);

    const recZhHtml = renderRecoveryDialogHtml({ token: 'tok', lang: 'zh', initialState: { phase: 'done', culprit: 'demo-crash-plugin', plugins: roleList } });
    assert.match(recZhHtml, /\.card-header/);
    assert.match(recZhHtml, /function centerWindow\(\)/);
    assert.match(recZhHtml, /api\/heartbeat/);
    assert.match(recZhHtml, /⚠ 出错插件/);
    assert.match(recZhHtml, /🔒 核心保护 · 不可关闭/);
    assert.match(recZhHtml, /系统内置/);
    assert.match(recZhHtml, /原已禁用/);
    assert.match(recZhHtml, /is-culprit/);

    // 2. Multi-resolution ICO (16/24/32/48/64/128/256) & 128x128 HiDPI PNG served by recovery server
    const recServer = await startRecoveryUiServer({ openBrowser: false, onAutoBisect: async () => ({}) });
    try {
      const icoBuf = Buffer.from(await (await fetch(`${recServer.url}favicon.ico`)).arrayBuffer());
      assert.equal(icoBuf.readUInt16LE(0), 0);
      assert.equal(icoBuf.readUInt16LE(2), 1);
      assert.equal(icoBuf.readUInt16LE(4), 7);
      assert.equal(icoBuf.readUInt8(6), 16);
      assert.equal(icoBuf.readUInt8(22), 24);
      assert.equal(icoBuf.readUInt8(38), 32);
      assert.equal(icoBuf.readUInt8(54), 48);
      assert.equal(icoBuf.readUInt8(70), 64);
      assert.equal(icoBuf.readUInt8(86), 128);
      assert.equal(icoBuf.readUInt8(102), 0);

      const pngBuf = Buffer.from(await (await fetch(`${recServer.url}favicon.png`)).arrayBuffer());
      assert.equal(pngBuf.readUInt32BE(16), 128);
      assert.equal(pngBuf.readUInt32BE(20), 128);

      const hbRes = await fetch(`${recServer.url}api/heartbeat`, { method: 'POST', headers: { 'X-Bisect-Token': recServer.token } });
      assert.equal(hbRes.status, 200);
      assert.equal(recServer.isUiAlive(5000), true);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(recServer.isUiAlive(5), false);
    } finally {
      await recServer.close();
    }

    // 3. Auto-Start generation & removal on win32/darwin/linux in isolated temp autoStartDir
    const dshHome = path.join(tmpRoot, 'dsh');
    fs.mkdirSync(path.join(dshHome, 'profiles', 'desktop'), { recursive: true });
    for (const plat of ['win32', 'darwin', 'linux']) {
      const autoDir = path.join(tmpRoot, `autostart-${plat}`);
      const spec = buildAutoStartSpec({ platform: plat, autoStartDir: autoDir, dshHome, profile: 'desktop', cliPath: '/app/cli.mjs' });
      assert.match(spec.contents, /--watch-daemon/);
      const en = enableAutoStart({ platform: plat, autoStartDir: autoDir, dshHome, profile: 'desktop', cliPath: '/app/cli.mjs' });
      assert.equal(en.enabled, true);
      assert.equal(fs.existsSync(en.filePath), true);
      assert.equal(getAutoStartStatus({ platform: plat, autoStartDir: autoDir, dshHome, profile: 'desktop' }).exists, true);
      const dis = disableAutoStart({ platform: plat, autoStartDir: autoDir, dshHome, profile: 'desktop' });
      assert.equal(dis.removed, true);
      assert.equal(fs.existsSync(en.filePath), false);
    }

    // 4. First-run initialization is opt-in: Guard + Auto-Start stay off and consent is pending until explicitly agreed
    const setupAutoDir = path.join(tmpRoot, 'setup-autostart');
    const firstInit = initializeFirstRunDefaults(dshHome, {
      profile: 'desktop',
      autoStartDir: setupAutoDir,
      allowOsAutoStart: true,
    });
    assert.equal(firstInit.initialized, true);
    assert.equal(getWatchdogStatus(dshHome).enabled, false);
    assert.equal(getWatchdogStatus(dshHome).autoStart, false);
    assert.equal(getWatchdogStatus(dshHome).firstRunNoticePending, false);
    assert.equal(getWatchdogStatus(dshHome).consentPending, true);
    assert.equal(getAutoStartStatus({ autoStartDir: setupAutoDir, dshHome, profile: 'desktop' }).exists, false);

    const setupSrv = await startSetupUiServer({
      dshHome,
      profile: 'desktop',
      autoStartDir: setupAutoDir,
      openBrowser: false,
      version: '0.4.9',
    });
    try {
      // Gate 1 D2-2: saving from Setup UI while consent is pending must NOT record consent
      const pendingRes = await fetch(`${setupSrv.url}api/guard-settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Bisect-Token': setupSrv.token },
        body: JSON.stringify({ enabled: true, autoStart: true }),
      });
      assert.equal(pendingRes.status, 409);
      const pendingBody = await pendingRes.json();
      assert.equal(pendingBody.error, 'consent_required');
      assert.equal(getWatchdogStatus(dshHome).consentPending, true);
      assert.equal(getWatchdogStatus(dshHome).enabled, false);
      assert.equal(getWatchdogStatus(dshHome).autoStart, false);

      // After explicit consent, setup settings can be saved normally
      completeFirstRunConsent(dshHome, {
        accepted: true,
        enableGuard: false,
        autoStart: false,
        profile: 'desktop',
        autoStartDir: setupAutoDir,
        allowOsAutoStart: false,
      });
      const updOn = await (
        await fetch(`${setupSrv.url}api/guard-settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Bisect-Token': setupSrv.token },
          body: JSON.stringify({ enabled: false, autoStart: false }),
        })
      ).json();
      assert.equal(updOn.guardEnabled, false);
      assert.equal(updOn.autoStart, false);
      assert.equal(updOn.autoStartStatus.exists, false);
    } finally {
      await setupSrv.close();
    }

    // 5. client.js shows an explicit consent dialog (Guard default checked, Auto-Start default unchecked) instead of the old auto-on popover
    const clientCode = fs.readFileSync(path.resolve(process.cwd(), 'client.js'), 'utf8');
    assert.match(clientCode, /\/api\/dsh-bisect\.consent/);
    assert.match(clientCode, /开启防崩守护？/);
    assert.match(clientCode, /暂不开启/);
    assert.match(clientCode, /启用守护/);
    assert.match(clientCode, /useState\(true\)[\s\S]*useState\(false\)/);
    assert.doesNotMatch(clientCode, /已默认开启防崩与开机自启守护/);

    // 6. Persistent runWatchdogLoop (exitOnCrash: false) survives multiple crashes & adopts nextTargetPid
    const logsDir = path.join(dshHome, 'electron-userdata', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), yamlWithRoles, 'utf8');
    setGuardEnabled(dshHome, true, { profile: 'desktop' });
    const seenTargets = [];
    let tick = 0;
    const persistentOutcome = await runWatchdogLoop({
      dshHome,
      profile: 'desktop',
      targetPid: 1001,
      pollIntervalMs: 5,
      cleanExitGraceMs: 5,
      maxIterations: 8,
      exitOnCrash: false,
      isAlive: (pid) => pid === 1001 || pid === 2002,
      sleep: async () => {
        tick += 1;
        if (tick === 1) {
          fs.writeFileSync(path.join(logsDir, 'crash-1-host.log'), 'demo-crash-plugin: crash 1\n', 'utf8');
        } else if (tick === 3) {
          fs.writeFileSync(path.join(logsDir, 'crash-2-host.log'), 'demo-crash-plugin: crash 2\n', 'utf8');
        } else if (tick === 5) {
          setGuardEnabled(dshHome, false, { profile: 'desktop' });
        }
      },
      onCrashDetected: async (_crash, ctx) => {
        seenTargets.push(ctx.targetPid);
        return seenTargets.length === 1 ? { action: 'relaunch', nextTargetPid: 2002 } : { action: 'closed', nextTargetPid: 0 };
      },
    });
    assert.equal(persistentOutcome.reason, 'guard_disabled');
    assert.deepEqual(seenTargets, [1001, 2002]);

    // 7. runCrashRecoveryCycle suppresses native crash dialog, wakes killed UI, and auto-closes when Guard turns off
    setGuardEnabled(dshHome, true, { profile: 'desktop' });
    const terminatedPids = [];
    let openWindowCount = 0;
    let forceClosedCount = 0;
    let uiAliveChecks = 0;
    const cycleResult = await runCrashRecoveryCycle({
      target: detectDshProfile({ dshHome, profile: 'desktop' }),
      crash: { reason: 'host_crash_log', crashLogPath: path.join(logsDir, 'crash-2-host.log') },
      watchedPid: 3003,
      watchedStartedAt: 1234567890,
      isSameProcessFn: () => true,
      explicitLaunchCmd: 'node -e "process.exit(0)"',
      openBrowser: false,
      terminatePidFn: (pid) => { terminatedPids.push(pid); return true; },
      wakeIntervalMs: 15,
      uiStaleMs: 10,
      isAlive: (pid) => pid === 3003,
      startUiFn: async () => {
        let resolveWait;
        return {
          url: 'http://127.0.0.1:49999/',
          token: 'tok',
          openWindow: () => { openWindowCount += 1; },
          isUiAlive: () => {
            uiAliveChecks += 1;
            if (uiAliveChecks === 2) {
              setGuardEnabled(dshHome, false, { profile: 'desktop' });
            }
            return uiAliveChecks !== 1;
          },
          forceClose: async () => {
            forceClosedCount += 1;
            resolveWait({ action: 'auto_closed' });
          },
          waitForAction: () => new Promise((resolve) => { resolveWait = resolve; }),
          close: async () => {},
        };
      },
    });
    assert.deepEqual(terminatedPids, [3003]);
    assert.equal(cycleResult.suppressedNativeDialog, true);
    assert.ok(openWindowCount >= 1);
    assert.equal(forceClosedCount, 1);
    assert.equal(cycleResult.action, 'auto_closed');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.9: first-run consent is explicit, persistent, and clears legacy silent auto-start', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-consent-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const autoStartDir = path.join(tmpRoot, 'autostart');
    const cliPath = path.join(tmpRoot, 'bin', 'dsh-plugin-bisect.mjs');
    fs.mkdirSync(path.join(dshHome, 'profiles', 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(dshHome, 'profiles', 'desktop', 'user-note.txt'), 'keep me', 'utf8');

    // Legacy v0.4.8 state: silently enabled guard + OS auto-start without consent.
    writeGuardConfig(dshHome, {
      enabled: true,
      autoStart: true,
      firstRunInitialized: true,
      firstRunNoticePending: true,
      profile: 'desktop',
    });
    const legacyAuto = enableAutoStart({ autoStartDir, dshHome, profile: 'desktop', cliPath });
    assert.equal(legacyAuto.enabled, true);
    assert.equal(getAutoStartStatus({ autoStartDir, dshHome, profile: 'desktop' }).exists, true);

    const migrated = initializeFirstRunDefaults(dshHome, {
      profile: 'desktop',
      autoStartDir,
      cliPath,
      allowOsAutoStart: true,
    });
    assert.equal(migrated.initialized, true);
    assert.equal(migrated.migrated, true);
    assert.equal(migrated.needsConsent, true);
    const afterMigrate = getWatchdogStatus(dshHome);
    assert.equal(afterMigrate.enabled, false);
    assert.equal(afterMigrate.autoStart, false);
    assert.equal(afterMigrate.firstRunNoticePending, false);
    assert.equal(afterMigrate.consentPending, true);
    assert.equal(getAutoStartStatus({ autoStartDir, dshHome, profile: 'desktop' }).exists, false);

    // Declining is persisted and never prompts again for this consent version.
    const declined = completeFirstRunConsent(dshHome, {
      accepted: false,
      profile: 'desktop',
      autoStartDir,
      cliPath,
      allowOsAutoStart: true,
    });
    assert.equal(declined.enabled, false);
    assert.equal(declined.autoStart, false);
    assert.equal(declined.consentPending, false);
    assert.ok(declined.consentAcknowledgedAt);
    const secondInit = initializeFirstRunDefaults(dshHome, {
      profile: 'desktop',
      autoStartDir,
      cliPath,
      allowOsAutoStart: true,
    });
    assert.equal(secondInit.initialized, false);
    assert.ok(!secondInit.needsConsent);
    assert.equal(getAutoStartStatus({ autoStartDir, dshHome, profile: 'desktop' }).exists, false);

    // A second submission after the choice is resolved is an explicit no-op.
    const duplicate = completeFirstRunConsent(dshHome, {
      accepted: true,
      enableGuard: true,
      autoStart: true,
      profile: 'desktop',
      autoStartDir,
      cliPath,
      allowOsAutoStart: true,
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.outcome, 'already_resolved');
    assert.equal(duplicate.enabled, false);
    assert.equal(getAutoStartStatus({ autoStartDir, dshHome, profile: 'desktop' }).exists, false);

    // Accepting with explicit choices persists both guard and auto-start.
    writeGuardConfig(dshHome, { consentPending: true, consentAcknowledgedAt: null });
    const accepted = completeFirstRunConsent(dshHome, {
      accepted: true,
      enableGuard: true,
      autoStart: true,
      profile: 'desktop',
      autoStartDir,
      cliPath,
      allowOsAutoStart: true,
    });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.outcome, 'accepted');
    assert.equal(accepted.enabled, true);
    assert.equal(accepted.autoStart, true);
    assert.equal(accepted.consentPending, false);
    assert.equal(getAutoStartStatus({ autoStartDir, dshHome, profile: 'desktop' }).exists, true);
    assert.equal(fs.readFileSync(path.join(dshHome, 'profiles', 'desktop', 'user-note.txt'), 'utf8'), 'keep me');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.9: host heartbeat detects a healthy same-profile host and marks clean exit', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-hb-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh-home');
    writeHostHeartbeat(dshHome, { profile: 'desktop', hostPid: process.pid, startedAt: 1000, now: 5000 });
    assert.equal(isHostHealthy({ dshHome, profile: 'desktop', now: 6000, isAlive: () => true }), true);
    assert.equal(isHostHealthy({ dshHome, profile: 'web', now: 6000, isAlive: () => true }), false);
    assert.equal(isHostHealthy({ dshHome, profile: 'desktop', now: 20000, isAlive: () => true }), false);
    assert.equal(isHostHealthy({ dshHome, profile: 'desktop', now: 6000, isAlive: () => false }), false);

    let cleared = false;
    const hb = startHostHeartbeat({
      dshHome,
      profile: 'desktop',
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn: () => { cleared = true; },
    });
    assert.ok(fs.existsSync(getHostHeartbeatPath(dshHome, 'desktop')));
    hb.stop();
    assert.equal(cleared, true);
    assert.ok(isHostHealthy({ dshHome, profile: 'desktop', now: Date.now(), isAlive: () => true }) === false);
    const raw = JSON.parse(fs.readFileSync(getHostHeartbeatPath(dshHome, 'desktop'), 'utf8'));
    assert.equal(raw.hostPid, process.pid);
    assert.ok(raw.exitedAt);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.9: recovery window stays open until host heartbeat is healthy for stable period', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-healthy-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), 'plugins: []\n', 'utf8');
    setGuardEnabled(dshHome, true, { profile: 'desktop' });

    let resolveWait;
    let forceCloseCount = 0;
    let fakeNow = 1000;
    const result = await runCrashRecoveryCycle({
      target: detectDshProfile({ dshHome, profile: 'desktop' }),
      crash: { reason: 'host_crash_log' },
      watchedPid: 0,
      explicitLaunchCmd: '',
      openBrowser: false,
      wakeIntervalMs: 10,
      uiStaleMs: 100000,
      nowFn: () => { fakeNow += 1000; return fakeNow; },
      hostHealthyFn: ({ now }) => now >= 6000,
      isAlive: () => true,
      startUiFn: async () => ({
        url: 'http://127.0.0.1:1/',
        token: 'tok',
        openWindow: () => {},
        isUiAlive: () => true,
        forceClose: async () => {
          forceCloseCount += 1;
          resolveWait({ action: 'auto_closed' });
        },
        waitForAction: () => new Promise((resolve) => { resolveWait = resolve; }),
        close: async () => {},
      }),
    });
    assert.ok(HOST_HEALTHY_STABLE_MS >= 3000);
    assert.equal(forceCloseCount, 1);
    assert.equal(result.action, 'auto_closed');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.10: recovery window stays open when the watched host is already dead and native dialog was not suppressed', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-dead-watch-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), 'plugins: []\n', 'utf8');
    setGuardEnabled(dshHome, true, { profile: 'desktop' });

    let resolveWait;
    let forceCloseCount = 0;
    let firstForceCloseAt = 0;
    let fakeNow = 1000;
    const result = await runCrashRecoveryCycle({
      target: detectDshProfile({ dshHome, profile: 'desktop' }),
      crash: { reason: 'host_crash_log' },
      watchedPid: 3003,
      watchedStartedAt: 1234567890,
      isSameProcessFn: () => false,
      terminatePidFn: () => false,
      explicitLaunchCmd: 'node -e "process.exit(0)"',
      openBrowser: false,
      wakeIntervalMs: 10,
      uiStaleMs: 100000,
      nowFn: () => { fakeNow += 1000; return fakeNow; },
      hostHealthyFn: ({ now }) => now >= 8000,
      isAlive: () => false,
      startUiFn: async () => ({
        url: 'http://127.0.0.1:1/',
        token: 'tok',
        openWindow: () => {},
        isUiAlive: () => true,
        forceClose: async () => {
          forceCloseCount += 1;
          if (!firstForceCloseAt) firstForceCloseAt = fakeNow;
          resolveWait({ action: 'auto_closed' });
        },
        waitForAction: () => new Promise((resolve) => { resolveWait = resolve; }),
        close: async () => {},
      }),
    });
    assert.equal(result.action, 'auto_closed');
    assert.equal(forceCloseCount, 1);
    assert.ok(
      firstForceCloseAt >= 8000 + HOST_HEALTHY_STABLE_MS,
      `forceClose happened too early at ${firstForceCloseAt}`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.9: recovery window uses a unique user-data-dir and forceClose lets the page receive autoClosed', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-handshake-'));
  const tempDir = path.join(tmpRoot, 'temp');
  fs.mkdirSync(tempDir, { recursive: true });
  const spec = buildAppWindowSpec('http://127.0.0.1:43210/', {
    platform: 'win32',
    existsSync: () => true,
    env: { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86' },
    tempDir,
    userDataDir: 'C:\\tmp\\dsh-bisect-ui-window-123-abcd',
  });
  assert.ok(spec);
  assert.equal(spec.userDataDir, 'C:\\tmp\\dsh-bisect-ui-window-123-abcd');
  assert.ok(spec.args.includes('--user-data-dir=C:\\tmp\\dsh-bisect-ui-window-123-abcd'));
  assert.ok(spec.args.includes('--app=http://127.0.0.1:43210/'));

  const spawned = [];
  let childRef = null;
  const opened = openLocalUrl('http://127.0.0.1:43210/', {
    spawnFn: (cmd, args) => {
      spawned.push({ cmd, args });
      childRef = { pid: 4242, on() {}, unref() {} };
      return childRef;
    },
    platform: 'win32',
    appWindowSpec: spec,
    onSpawnChild: (child) => { assert.equal(child.pid, 4242); },
  });
  assert.equal(opened, true);
  assert.equal(spawned[0].cmd, spec.command);

  const ui = await startRecoveryUiServer({ openBrowser: false, onAutoBisect: async () => ({}) });
  try {
    const closing = ui.forceClose();
    const hb = await (await fetch(`${ui.url}api/heartbeat`, {
      method: 'POST',
      headers: { 'X-Bisect-Token': ui.token },
    })).json();
    assert.equal(hb.ok, true);
    assert.equal(hb.autoClosed, true);
    const action = await ui.waitForAction();
    assert.equal(action.action, 'auto_closed');
    await closing;
  } finally {
    await ui.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.9: cleanup stops only verified own processes and preserves user files', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-cleanup-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    const tempDir = path.join(tmpRoot, 'temp');
    const autoStartDir = path.join(tmpRoot, 'autostart');
    const outDir = path.join(tmpRoot, 'desktop');
    const cliPath = path.join(tmpRoot, 'bin', 'dsh-plugin-bisect.mjs');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), 'plugins: []\n', 'utf8');
    fs.writeFileSync(path.join(profileDir, 'user-notes.md'), 'do not delete', 'utf8');
    fs.mkdirSync(path.join(tempDir, 'dsh-bisect-old-isolated-home'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'dsh-bisect-old-isolated-home', 'lock.json'), '{}', 'utf8');
    fs.mkdirSync(path.join(tempDir, 'user-own-folder'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'user-own-folder', 'keep.txt'), 'keep', 'utf8');

    writeGuardConfig(dshHome, {
      enabled: true,
      autoStart: true,
      profile: 'desktop',
      watchPid: 5001,
      watchStartedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    });
    enableAutoStart({ platform: 'win32', autoStartDir, dshHome, profile: 'desktop', cliPath });
    createGuardLauncher({ platform: 'win32', dshHome, profile: 'desktop', outDir, cliPath });
    writeHostHeartbeat(dshHome, { profile: 'desktop', hostPid: process.pid, startedAt: 1, now: Date.now() });
    fs.writeFileSync(getWatchdogLogPath(dshHome), 'log\n', 'utf8');

    const watchdogCmd = `node ${cliPath} --watch --dsh-home ${dshHome} --profile desktop`;
    const recoveryCmd =
      'msedge.exe --app=http://127.0.0.1:5555/ --new-window --user-data-dir=C:/tmp/dsh-bisect-ui-window-1-abcd';
    const unrelatedCmd = 'msedge.exe --app=http://127.0.0.1:5555/ --user-data-dir=C:/tmp/normal-profile';
    const processRows = [
      { ProcessId: 5001, CommandLine: watchdogCmd },
      { ProcessId: 5002, CommandLine: 'node something-else.js --watch' },
      { ProcessId: 6001, CommandLine: recoveryCmd },
      { ProcessId: 6002, CommandLine: unrelatedCmd },
    ];
    const killed = [];
    const spawnSyncFn = (cmd, args) => {
      const joined = Array.isArray(args) ? args.join(' ') : '';
      if (joined.includes('Get-CimInstance Win32_Process | Select-Object')) {
        return { stdout: JSON.stringify(processRows), status: 0 };
      }
      if (joined.includes('Get-Process -Id 5001')) {
        return { stdout: '2026-01-01T00:00:00.000Z', status: 0 };
      }
      if (joined.includes('ProcessId = 5001') && joined.includes('.CommandLine')) {
        return { stdout: watchdogCmd, status: 0 };
      }
      if (joined.includes('ProcessId = 6001') && joined.includes('.CommandLine')) {
        return { stdout: recoveryCmd, status: 0 };
      }
      return { stdout: '', status: 0 };
    };

    const res = runCleanup({
      dshHome,
      profile: 'desktop',
      platform: 'win32',
      autoStartDir,
      outDir,
      cliPath,
      tempDir,
      killFn: (pid) => { killed.push(pid); return true; },
      spawnSyncFn,
    });

    assert.deepEqual(res.stoppedWatchdogs.map((x) => x.pid), [5001]);
    assert.ok(res.skippedWatchdogs.some((x) => x.reason === 'unverified_command') === false);
    assert.deepEqual(res.closedRecoveryWindows.map((x) => x.pid), [6001]);
    assert.ok(!killed.includes(5002));
    assert.ok(!killed.includes(6002));
    assert.ok(res.removedFiles.some((x) => x.path === getHostHeartbeatPath(dshHome, 'desktop') && x.removed));
    assert.ok(res.removedFiles.some((x) => x.path === getWatchdogLogPath(dshHome) && x.removed));
    assert.equal(res.guardConfigRemoved, true);
    assert.ok(!fs.existsSync(getHostHeartbeatPath(dshHome, 'desktop')));
    assert.equal(fs.existsSync(getAutoStartStatus({ platform: 'win32', autoStartDir, dshHome, profile: 'desktop' }).filePath), false);
    assert.ok(!fs.existsSync(path.join(tempDir, 'dsh-bisect-old-isolated-home')));
    assert.equal(fs.readFileSync(path.join(tempDir, 'user-own-folder', 'keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(profileDir, 'user-notes.md'), 'utf8'), 'do not delete');
    assert.ok(fs.existsSync(path.join(profileDir, 'cordis.patch.yml')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});



test('v0.5.2-1: isolated probe cleanup unlinks junctions without deleting real data', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-safe-clean-'));
  try {
    const sourceHome = path.join(tmpRoot, 'source-home');
    const sourcePlugins = path.join(sourceHome, 'plugins', 'victim-plugin');
    const sourceProfileModules = path.join(
      sourceHome,
      'profiles',
      'desktop',
      'node_modules',
      'victim-pkg',
    );
    fs.mkdirSync(sourcePlugins, { recursive: true });
    fs.mkdirSync(sourceProfileModules, { recursive: true });
    fs.writeFileSync(path.join(sourcePlugins, 'keep.js'), 'do not delete', 'utf8');
    fs.writeFileSync(path.join(sourceProfileModules, 'index.js'), 'do not delete either', 'utf8');
    fs.writeFileSync(
      path.join(sourceHome, 'profiles', 'desktop', 'cordis.patch.yml'),
      'plugins: []\n',
      'utf8',
    );

    const iso = createIsolatedDshHome({
      sourceDshHome: sourceHome,
      profile: 'desktop',
      yaml: '- id: demo\n',
    });
    const rootLink = path.join(iso.tempHome, 'plugins');
    const profileLink = path.join(iso.tempHome, 'profiles', 'desktop', 'node_modules');
    assert.ok(fs.lstatSync(rootLink).isSymbolicLink());
    assert.ok(fs.lstatSync(profileLink).isSymbolicLink());
    assert.equal(iso.cleanup(), true);
    assert.equal(fs.existsSync(iso.tempHome), false);
    assert.equal(fs.readFileSync(path.join(sourcePlugins, 'keep.js'), 'utf8'), 'do not delete');
    assert.equal(
      fs.readFileSync(path.join(sourceProfileModules, 'index.js'), 'utf8'),
      'do not delete either',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.11: X-close of recovery window never auto-applies draft or loops relaunch', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-userclose-'));
  try {
    let applyCalls = 0;
    const server = await startRecoveryUiServer({
      lang: 'zh',
      dshHome: tmpRoot,
      openBrowser: false,
      previewMode: true,
      onApplySelection: async () => { applyCalls += 1; return { plugins: [] }; },
    });
    try {
      const actionPromise = server.waitForAction();
      const res = await fetch(new URL('/api/user-close', server.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Bisect-Token': server.token },
        body: JSON.stringify({ disabledIds: ['demo-crash-plugin'], enabledIds: [] }),
      });
      assert.equal(res.status, 200);
      const action = await actionPromise;
      assert.equal(action.action, 'cancelled');
      assert.equal(applyCalls, 0);
    } finally {
      await server.close();
    }

    applyCalls = 0;
    const server2 = await startRecoveryUiServer({
      lang: 'zh',
      dshHome: tmpRoot,
      openBrowser: false,
      previewMode: true,
      onApplySelection: async () => { applyCalls += 1; return { plugins: [] }; },
    });
    try {
      const applyRes = await fetch(new URL('/api/apply-selection', server2.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Bisect-Token': server2.token },
        body: JSON.stringify({ disabledIds: ['demo-crash-plugin'], enabledIds: [] }),
      });
      assert.equal(applyRes.status, 200);
      assert.equal(applyCalls, 1);
      const actionPromise = server2.waitForAction();
      const res = await fetch(new URL('/api/user-close', server2.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: server2.token }),
      });
      assert.equal(res.status, 200);
      const action = await actionPromise;
      assert.equal(action.action, 'relaunch');
      assert.equal(applyCalls, 1);
    } finally {
      await server2.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.11: wake monitor throttles recovery window reopening', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-wake-throttle-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), 'plugins: []\n', 'utf8');
    setGuardEnabled(dshHome, true, { profile: 'desktop' });
    let resolveWait;
    let openWindowCount = 0;
    let aliveChecks = 0;
    let fakeNow = 1000;
    const result = await runCrashRecoveryCycle({
      target: detectDshProfile({ dshHome, profile: 'desktop' }),
      crash: { reason: 'host_crash_log' },
      watchedPid: 0,
      explicitLaunchCmd: '',
      openBrowser: false,
      wakeIntervalMs: 2,
      uiStaleMs: 1,
      nowFn: () => { fakeNow += 1000; return fakeNow; },
      hostHealthyFn: () => false,
      isAlive: () => true,
      startUiFn: async () => ({
        url: 'http://127.0.0.1:1/',
        token: 'tok',
        openWindow: () => { openWindowCount += 1; },
        isUiAlive: () => {
          aliveChecks += 1;
          if (aliveChecks >= 7) setGuardEnabled(dshHome, false, { profile: 'desktop' });
          return false;
        },
        forceClose: async () => resolveWait({ action: 'auto_closed' }),
        waitForAction: () => new Promise((resolve) => { resolveWait = resolve; }),
        close: async () => {},
      }),
    });
    assert.equal(result.action, 'auto_closed');
    assert.ok(openWindowCount >= 1);
    assert.ok(openWindowCount <= 2, 'wake monitor should not reopen on every tick');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.4.11: native DSH error shell is closed only after command-line and identity verification', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bisect-shell-'));
  try {
    const dshHome = path.join(tmpRoot, 'dsh-home');
    const logDir = path.join(dshHome, 'electron-userdata', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const crashLogPath = path.join(logDir, 'crash-2026-12-26T17-40-12-533Z-host.log');
    fs.writeFileSync(crashLogPath, 'shell pid: 4444\n', 'utf8');
    const target = detectDshProfile({ dshHome, profile: 'desktop' });
    const killed = [];
    const base = {
      crashLogText: 'shell pid: 4444\n',
      crashLogPath,
      target,
      watchedPid: 3333,
      terminatePidFn: (pid, opts) => { killed.push([pid, opts]); return true; },
      isSameProcessFn: () => true,
      isAlive: () => true,
      getStartTimeFn: () => 123456,
    };
    assert.equal(closeNativeErrorShell({ ...base, queryCommandLineFn: () => 'DeepSeek Harness.exe --user-data-dir=' + path.join(dshHome, 'electron-userdata') }), true);
    assert.deepEqual(killed, [[4444, { tree: false }]]);

    killed.length = 0;
    assert.equal(closeNativeErrorShell({ ...base, queryCommandLineFn: () => 'DeepSeek Harness.exe --user-data-dir=C:/other/profile' }), false);
    assert.equal(closeNativeErrorShell({ ...base, queryCommandLineFn: () => 'node dsh-plugin-bisect --watch --dsh-home=' + dshHome }), false);
    assert.equal(closeNativeErrorShell({ ...base, getStartTimeFn: () => NaN }), false);
    assert.equal(closeNativeErrorShell({ ...base, isSameProcessFn: () => false, queryCommandLineFn: () => 'DeepSeek Harness.exe --user-data-dir=' + path.join(dshHome, 'electron-userdata') }), false);
    assert.equal(killed.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.5.2: resident daemon dedupe/registration and late crash-log observation window', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v052-'));
  const dshHome = path.join(tmpRoot, 'home');
  fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
  try {
    assert.equal(CRASH_OBSERVATION_WINDOW_MS, 10000);
    setGuardEnabled(dshHome, true, { profile: 'web' });
    const calls = [];
    const fakeSpawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { pid: process.pid, unref() {}, on() {} };
    };
    const spawned = spawnWatchdogDaemon({
      dshHome,
      profile: 'web',
      spawnFn: fakeSpawn,
      isOwnWatchdogFn: () => true,
    });
    assert.equal(spawned.spawned, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes('--watch-daemon'));
    assert.ok(calls[0].args.includes('--dsh-home'));
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.env.ELECTRON_RUN_AS_NODE, '1');

    const duplicate = spawnWatchdogDaemon({
      dshHome,
      profile: 'web',
      spawnFn: fakeSpawn,
      isOwnWatchdogFn: () => true,
    });
    assert.equal(duplicate.spawned, false);
    assert.equal(duplicate.reason, 'already_running');
    assert.equal(calls.length, 1);

    const conflict = registerWatchdogDaemon(dshHome, {
      profile: 'web',
      pid: 123456,
      isOwnWatchdogFn: () => true,
    });
    assert.equal(conflict.registered, false);
    assert.equal(conflict.reason, 'already_running');

    releaseWatchdogDaemon(dshHome, process.pid);
    assert.equal(readGuardConfig(dshHome).daemonPid, null);

    // A crash log written a few seconds after the host exits is still detected
    // inside the observation window instead of being missed as clean_exit.
    const logsDir = path.join(dshHome, 'electron-userdata', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const lateLog = path.join(logsDir, 'crash-late-host.log');
    setGuardEnabled(dshHome, true, { profile: 'web' });
    let sleepCount = 0;
    const crash = await runWatchdogLoop({
      dshHome,
      profile: 'web',
      targetPid: 88888,
      pollIntervalMs: 5,
      cleanExitGraceMs: 30,
      maxIterations: 4,
      exitOnCrash: true,
      isAlive: () => false,
      sleep: async () => {
        sleepCount += 1;
        if (!fs.existsSync(lateLog)) {
          fs.writeFileSync(lateLog, 'demo-crash-plugin: delayed crash log\n', 'utf8');
        }
      },
    });
    assert.ok(sleepCount >= 1);
    assert.equal(crash.crashLogPath, lateLog);
  } finally {
    setGuardEnabled(dshHome, false, { profile: 'web' });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
