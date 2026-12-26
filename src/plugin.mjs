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
  getGuardLauncherStatus,
  removeGuardLauncher,
} from './launcher.mjs';
import { isSelfBisectPlugin, mergeProfilePlugins, parseCordisPatch } from './patch-parser.mjs';
import {
  getWatchdogStatus,
  readGuardConfig,
  recordWatchdogError,
  setGuardEnabled,
  spawnWatchdogSidecar,
} from './watchdog.mjs';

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

  const actions = {
    getGuardState() {
      return getWatchdogStatus(target.dshHome);
    },

    toggleGuard(enabled) {
      const nextEnabled =
        typeof enabled === 'boolean' ? enabled : !readGuardConfig(target.dshHome).enabled;
      const saved = setGuardEnabled(target.dshHome, nextEnabled, { profile: target.profile });
      let spawnInfo = null;
      let spawnError = '';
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
      }
      const status = getWatchdogStatus(target.dshHome) || saved;
      return {
        ...status,
        ...(spawnInfo ? { spawned: Boolean(spawnInfo.spawned), spawnReason: spawnInfo.reason || '' } : {}),
        ...(spawnError ? { spawnError } : {}),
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
        return { spawned: false, reason: 'disabled' };
      }
      return spawnWatchdogSidecar({
        dshHome: target.dshHome,
        profile: target.profile,
        targetPid,
        lang: baseLauncherOptions.lang,
        cliPath: baseLauncherOptions.cliPath,
        launchCmd: watchdogLaunchCmd,
        spawnFn: config.spawnFn,
      });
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
        launchCmd: typeof baseLauncherOptions.launchCmd === 'string' ? baseLauncherOptions.launchCmd : '',
        lang: baseLauncherOptions.lang,
        platform: baseLauncherOptions.platform,
        openBrowser: overrides.openBrowser ?? true,
        ...overrides,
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
 * Registers HTTP routes for the bottom-left Guard toggle button, starts the detached
 * parallel watchdog if enabled, and exposes guard actions on the Cordis context.
 */
export function apply(ctx, config = {}) {
  const actions = createPluginActions(config);
  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide('dshPluginBisect', actions);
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

  // Mount HTTP endpoints used by client.js (`sidebar.footer.action` Guard switch)
  const routeDisposers = [];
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

  return actions;
}
