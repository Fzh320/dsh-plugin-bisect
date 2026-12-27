import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTimestampedBackup,
  detectDshProfile,
  discoverBundlePlugins,
  findLatestBackup,
  openSetupUi,
  restoreLatestBackup,
} from './guard-cli.mjs';
import {
  createGuardLauncher,
  detectDshLaunchCandidates,
  disableAutoStart,
  enableAutoStart,
  getAutoStartStatus,
  getGuardLauncherStatus,
  removeGuardLauncher,
} from './launcher.mjs';
import { isSelfBisectPlugin, mergeProfilePlugins, parseCordisPatch } from './patch-parser.mjs';
import {
  ackFirstRunNotice,
  completeFirstRunConsent,
  getWatchdogStatus,
  initializeFirstRunDefaults,
  readGuardConfig,
  recordWatchdogError,
  setGuardEnabled,
  spawnWatchdogDaemon,
  spawnWatchdogSidecar,
  startHostHeartbeat,
  writeGuardConfig,
} from './watchdog.mjs';
import { runCleanup } from './cleanup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI_PATH = path.resolve(__dirname, '..', 'bin', 'dsh-plugin-bisect.mjs');

export const name = 'dsh-plugin-bisect';
export const inject = ['connection'];

function jsonResponse(payload, status = 200) {
  return Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * Creates safe, opt-in action handlers for the DSH plugin layer.
 * When bottom-left Guard is enabled, launches the detached plain-Node session watchdog.
 */
export function createPluginActions(config = {}) {
  const target = detectDshProfile({
    dshHome: config.dshHome,
    profile: config.profile,
  });
  const detectedCandidates = detectDshLaunchCandidates({
    platform: config.platform || process.platform,
    dshHome: target.dshHome,
  });
  const detectedBinary = detectedCandidates.find((c) => c.exists)?.cmd || '';
  const resolvedLaunchCmd =
    config.launchCmd ||
    process.env.DSH_LAUNCH_CMD ||
    detectedCandidates[0]?.cmd ||
    'dsh';
  const watchdogLaunchCmd = config.launchCmd || process.env.DSH_LAUNCH_CMD || detectedBinary || '';

  const baseLauncherOptions = {
    platform: config.platform || process.platform,
    outDir: config.outDir,
    dshHome: target.dshHome,
    profile: target.profile,
    launchCmd: resolvedLaunchCmd,
    cliPath: config.cliPath || DEFAULT_CLI_PATH,
    useDirectCli: config.useDirectCli !== false,
    useUi: config.useUi !== false,
    lang: config.lang || 'auto',
  };
  const targetPid = Number.isInteger(config.watchTargetPid) ? config.watchTargetPid : process.pid;

  const spawnResidentDaemon = () => {
    try {
      const daemonInfo = spawnWatchdogDaemon({
        dshHome: target.dshHome,
        profile: target.profile,
        lang: baseLauncherOptions.lang,
        cliPath: baseLauncherOptions.cliPath,
        launchCmd: watchdogLaunchCmd,
        spawnFn: config.spawnFn,
      });
      return { daemonInfo, daemonError: '' };
    } catch (err) {
      const daemonError = err?.message ? String(err.message) : 'daemon_spawn_failed';
      recordWatchdogError(target.dshHome, daemonError);
      return { daemonInfo: null, daemonError };
    }
  };

  const actions = {
    getGuardState() {
      return getWatchdogStatus(target.dshHome);
    },

    ackNotice() {
      ackFirstRunNotice(target.dshHome);
      return getWatchdogStatus(target.dshHome);
    },

    completeConsent(choice = {}) {
      const accepted = Boolean(choice.accepted);
      const enableGuard = accepted && choice.enableGuard !== false;
      const autoStart = accepted && Boolean(choice.autoStart);
      const allowOsWrite = Boolean(config.autoStartDir) || !process.env.NODE_TEST_CONTEXT;
      const outcome = completeFirstRunConsent(target.dshHome, {
        accepted,
        enableGuard,
        autoStart,
        profile: target.profile,
        lang: baseLauncherOptions.lang,
        autoStartDir: config.autoStartDir || '',
        cliPath: baseLauncherOptions.cliPath,
        allowOsAutoStart: allowOsWrite,
      });
      if (!outcome || outcome.ok === false) {
        const status = getWatchdogStatus(target.dshHome);
        return {
          ...status,
          ok: false,
          error:
            outcome?.outcome === 'already_resolved'
              ? 'consent_already_resolved'
              : 'invalid_consent_request',
          outcome: outcome?.outcome || 'invalid_request',
          accepted: Boolean(status.consentAcknowledgedAt),
          enableGuard: Boolean(status.enabled),
          autoStart: Boolean(status.autoStart),
          spawned: false,
        };
      }
      let spawnInfo = null;
      let spawnError = '';
      let daemonInfo = null;
      let daemonError = '';
      if (enableGuard && outcome.outcome === 'accepted') {
        try {
          spawnInfo = spawnWatchdogSidecar({
            dshHome: target.dshHome,
            profile: target.profile,
            targetPid,
            lang: baseLauncherOptions.lang,
            cliPath: baseLauncherOptions.cliPath,
            launchCmd: watchdogLaunchCmd,
            spawnFn: config.spawnFn,
          });
        } catch (err) {
          spawnError = err?.message ? String(err.message) : 'spawn_failed';
          recordWatchdogError(target.dshHome, spawnError);
        }
        ({ daemonInfo, daemonError } = spawnResidentDaemon());
      }
      const combinedSpawnError = [spawnError, daemonError].filter(Boolean).join('; ');
      return {
        ...getWatchdogStatus(target.dshHome),
        accepted,
        enableGuard,
        autoStart,
        ...(spawnInfo ? { spawned: Boolean(spawnInfo.spawned), spawnReason: spawnInfo.reason || '' } : {}),
        ...(daemonInfo
          ? { daemonSpawned: Boolean(daemonInfo.spawned), daemonSpawnReason: daemonInfo.reason || '' }
          : {}),
        ...(combinedSpawnError ? { spawnError: combinedSpawnError } : {}),
      };
    },

    cleanup() {
      return runCleanup({
        dshHome: target.dshHome,
        profile: target.profile,
        platform: baseLauncherOptions.platform,
        autoStartDir: config.autoStartDir || '',
        outDir: typeof baseLauncherOptions.outDir === 'string' ? baseLauncherOptions.outDir : '',
        cliPath: baseLauncherOptions.cliPath,
      });
    },

    setAutoStart(enabled) {
      const nextAuto = Boolean(enabled);
      const allowOsWrite = Boolean(config.autoStartDir) || !process.env.NODE_TEST_CONTEXT;
      if (allowOsWrite) {
        if (nextAuto) {
          enableAutoStart({
            platform: baseLauncherOptions.platform,
            ...(config.autoStartDir ? { autoStartDir: config.autoStartDir } : {}),
            dshHome: target.dshHome,
            profile: target.profile,
            cliPath: baseLauncherOptions.cliPath,
            lang: baseLauncherOptions.lang,
          });
        } else {
          disableAutoStart({
            platform: baseLauncherOptions.platform,
            ...(config.autoStartDir ? { autoStartDir: config.autoStartDir } : {}),
            dshHome: target.dshHome,
            profile: target.profile,
            cliPath: baseLauncherOptions.cliPath,
          });
        }
      }
      writeGuardConfig(target.dshHome, { autoStart: nextAuto });
      return getWatchdogStatus(target.dshHome);
    },

    ensureFirstRunInitialized() {
      if (config.autoEnableOnFirstRun === false) {
        return { initialized: false, cfg: readGuardConfig(target.dshHome), autoStartResult: null };
      }
      const allowOsAutoStart = Boolean(config.autoStartDir) || !process.env.NODE_TEST_CONTEXT;
      return initializeFirstRunDefaults(target.dshHome, {
        profile: target.profile,
        lang: baseLauncherOptions.lang,
        autoStartDir: config.autoStartDir || '',
        cliPath: baseLauncherOptions.cliPath,
        allowOsAutoStart,
      });
    },

    toggleGuard(enabled) {
      const nextEnabled =
        typeof enabled === 'boolean' ? enabled : !readGuardConfig(target.dshHome).enabled;
      const saved = setGuardEnabled(target.dshHome, nextEnabled, { profile: target.profile });
      let spawnInfo = null;
      let spawnError = '';
      let daemonInfo = null;
      let daemonError = '';
      if (nextEnabled) {
        try {
          spawnInfo = spawnWatchdogSidecar({
            dshHome: target.dshHome,
            profile: target.profile,
            targetPid,
            lang: baseLauncherOptions.lang,
            cliPath: baseLauncherOptions.cliPath,
            launchCmd: watchdogLaunchCmd,
            spawnFn: config.spawnFn,
          });
        } catch (err) {
          spawnError = err?.message ? String(err.message) : 'spawn_failed';
          recordWatchdogError(target.dshHome, spawnError);
        }
        ({ daemonInfo, daemonError } = spawnResidentDaemon());
      }
      const status = getWatchdogStatus(target.dshHome) || saved;
      const combinedSpawnError = [spawnError, daemonError].filter(Boolean).join('; ');
      return {
        ...status,
        ...(spawnInfo ? { spawned: Boolean(spawnInfo.spawned), spawnReason: spawnInfo.reason || '' } : {}),
        ...(daemonInfo
          ? { daemonSpawned: Boolean(daemonInfo.spawned), daemonSpawnReason: daemonInfo.reason || '' }
          : {}),
        ...(combinedSpawnError ? { spawnError: combinedSpawnError } : {}),
      };
    },

    enableGuard() {
      return actions.toggleGuard(true);
    },

    disableGuard() {
      return actions.toggleGuard(false);
    },

    ensureWatchdogIfEnabled() {
      const cfg = readGuardConfig(target.dshHome);
      if (!cfg.enabled) {
        return { spawned: false, reason: 'disabled', daemonSpawned: false };
      }
      let sidecarInfo = null;
      let spawnError = '';
      try {
        sidecarInfo = spawnWatchdogSidecar({
          dshHome: target.dshHome,
          profile: target.profile,
          targetPid,
          lang: baseLauncherOptions.lang,
          cliPath: baseLauncherOptions.cliPath,
          launchCmd: watchdogLaunchCmd,
          spawnFn: config.spawnFn,
        });
      } catch (err) {
        spawnError = err?.message ? String(err.message) : 'spawn_failed';
        recordWatchdogError(target.dshHome, spawnError);
      }
      const { daemonInfo, daemonError } = spawnResidentDaemon();
      const combinedSpawnError = [spawnError, daemonError].filter(Boolean).join('; ');
      return {
        ...(sidecarInfo || { spawned: false, reason: spawnError ? 'spawn_failed' : 'disabled' }),
        ...(daemonInfo
          ? {
              daemonSpawned: Boolean(daemonInfo.spawned),
              daemonPid: daemonInfo.daemonPid || null,
              daemonSpawnReason: daemonInfo.reason || '',
            }
          : {}),
        ...(combinedSpawnError ? { spawnError: combinedSpawnError } : {}),
      };
    },

    getStatus() {
      const hasPatch = fs.existsSync(target.patchPath);
      const parsed = hasPatch
        ? parseCordisPatch(fs.readFileSync(target.patchPath, 'utf8'))
        : null;
      const bundlePlugins = discoverBundlePlugins({
        dshHome: target.dshHome,
        profileDir: target.profileDir,
      });
      const merged = mergeProfilePlugins(parsed ? parsed.entries : [], bundlePlugins);
      const activeCount = merged.filter((p) => !p.disabled && !isSelfBisectPlugin(p)).length;
      const latestBackup = findLatestBackup(target.profileDir);
      const launcher = getGuardLauncherStatus(baseLauncherOptions);
      const guard = getWatchdogStatus(target.dshHome);

      return {
        dshHome: target.dshHome,
        profile: target.profile,
        patchPath: target.patchPath,
        pluginCount: activeCount,
        bundlePluginCount: bundlePlugins.length,
        latestBackup: latestBackup ? latestBackup.name : null,
        launcher,
        guard,
      };
    },

    installLauncher(overrides = {}) {
      return createGuardLauncher({ ...baseLauncherOptions, ...overrides });
    },

    removeLauncher(overrides = {}) {
      return removeGuardLauncher({ ...baseLauncherOptions, ...overrides });
    },

    openSetupUi(overrides = {}) {
      return openSetupUi({
        dshHome: target.dshHome,
        profile: target.profile,
        outDir: baseLauncherOptions.outDir,
        autoStartDir: config.autoStartDir || '',
        launchCmd: typeof baseLauncherOptions.launchCmd === 'string' ? baseLauncherOptions.launchCmd : '',
        lang: baseLauncherOptions.lang,
        platform: baseLauncherOptions.platform,
        openBrowser: overrides.openBrowser ?? true,
        ...overrides,
      });
    },

    getAutoStartStatus() {
      return getAutoStartStatus({
        platform: baseLauncherOptions.platform,
        ...(config.autoStartDir ? { autoStartDir: config.autoStartDir } : {}),
        dshHome: target.dshHome,
        profile: target.profile,
        cliPath: baseLauncherOptions.cliPath,
        lang: baseLauncherOptions.lang,
      });
    },

    createBackup() {
      const backupPath = createTimestampedBackup(target.patchPath);
      return {
        backedUp: Boolean(backupPath),
        backupPath,
      };
    },

    restoreBackup() {
      return restoreLatestBackup(target.profileDir);
    },
  };

  return actions;
}

/**
 * Cordis / DSH plugin entry point.
 * Initializes first-run defaults (Guard + Auto-Start), registers HTTP routes
 * for the bottom-left Guard toggle button, starts the detached parallel watchdog,
 * and exposes guard actions on the Cordis context.
 */
export function apply(ctx, config = {}) {
  const actions = createPluginActions(config);
  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide('dshPluginBisect', actions);
  }

  try {
    actions.ensureFirstRunInitialized();
  } catch {
    // non-fatal
  }

  // Start session-bound parallel watchdog automatically if Guard switch is ON
  try {
    actions.ensureWatchdogIfEnabled();
  } catch (err) {
    // non-fatal if host environment forbids spawn, but record error for tooltip/--doctor
    recordWatchdogError(
      config.dshHome || detectDshProfile({ profile: config.profile }).dshHome,
      err?.message ? String(err.message) : 'watchdog_autostart_failed',
    );
  }

  // Write a lightweight host heartbeat so the watchdog can detect that DSH is
  // actually healthy again (same profile/DSH_HOME) and close the recovery window.
  let heartbeat = null;
  try {
    const targetInfo = detectDshProfile({ dshHome: config.dshHome, profile: config.profile });
    if (!process.env.NODE_TEST_CONTEXT) {
      heartbeat = startHostHeartbeat({
        dshHome: targetInfo.dshHome,
        profile: targetInfo.profile,
      });
    }
  } catch {
    heartbeat = null;
  }

  // Mount HTTP endpoints used by client.js (`sidebar.footer.action` Guard switch)
  const routeDisposers = [];
  if (heartbeat && ctx?.effect) {
    try {
      ctx.effect(() => () => {
        try { heartbeat.stop(); } catch {}
      });
    } catch {
      routeDisposers.push(() => {
        try { heartbeat.stop(); } catch {}
      });
    }
  } else if (heartbeat) {
    routeDisposers.push(() => {
      try { heartbeat.stop(); } catch {}
    });
  }
  const mountRoute = (routeDef) => {
    if (!ctx?.connection?.fetch || typeof ctx.connection.fetch.register !== 'function') return;
    const registerFn = () => ctx.connection.fetch.register(routeDef);
    if (typeof ctx.effect === 'function') {
      ctx.effect(registerFn);
    } else {
      const d = registerFn();
      if (typeof d === 'function') routeDisposers.push(d);
    }
  };

  mountRoute({
    path: '/api/dsh-bisect.status',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => jsonResponse(actions.getGuardState()),
  });

  mountRoute({
    path: '/api/dsh-bisect.toggle',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body = {};
      try {
        body = await request.json();
      } catch {
        body = {};
      }
      const next =
        typeof body?.enabled === 'boolean' ? actions.toggleGuard(body.enabled) : actions.toggleGuard();
      return jsonResponse(next);
    },
  });

  // Serialize first-run consent transitions so simultaneous submissions cannot
  // both observe consentPending=true; later calls get the explicit 409 result.
  let consentQueue = Promise.resolve();
  mountRoute({
    path: '/api/dsh-bisect.consent',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse({ ok: false, error: 'invalid_body' }, 400);
      }
      for (const key of ['accepted', 'enableGuard', 'autoStart']) {
        if (Object.prototype.hasOwnProperty.call(body, key) && typeof body[key] !== 'boolean') {
          return jsonResponse({ ok: false, error: 'invalid_body' }, 400);
        }
      }
      let result;
      try {
        result = await (consentQueue = consentQueue
          .catch(() => {})
          .then(() => actions.completeConsent(body)));
      } catch (err) {
        return jsonResponse(
          { ok: false, error: 'consent_failed', message: err?.message ? String(err.message) : 'consent failed' },
          500,
        );
      }
      if (result?.ok === false) {
        return jsonResponse(result, result.error === 'consent_already_resolved' ? 409 : 400);
      }
      return jsonResponse(result);
    },
  });

  mountRoute({
    path: '/api/dsh-bisect.ack-notice',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async () => jsonResponse(actions.ackNotice()),
  });

  let activeSetupUi = null;
  mountRoute({
    path: '/api/dsh-bisect.open-setup',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async () => {
      actions.ackNotice();
      if (activeSetupUi) {
        try { activeSetupUi.focus?.(); } catch {}
        return jsonResponse({ ok: true, url: activeSetupUi.url });
      }
      activeSetupUi = await actions.openSetupUi({ openBrowser: config.openBrowser ?? true });
      activeSetupUi.waitForClose().finally(() => {
        activeSetupUi = null;
      });
      return jsonResponse({ ok: true, url: activeSetupUi.url });
    },
  });

  return actions;
}
