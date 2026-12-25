import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTimestampedBackup,
  detectDshProfile,
  discoverBundlePlugins,
  findLatestBackup,
  restoreLatestBackup,
} from './guard-cli.mjs';
import {
  createGuardLauncher,
  getGuardLauncherStatus,
  removeGuardLauncher,
} from './launcher.mjs';
import { isSelfBisectPlugin, mergeProfilePlugins, parseCordisPatch } from './patch-parser.mjs';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI_PATH = path.resolve(__dirname, '..', 'bin', 'dsh-plugin-bisect.mjs');

export const name = 'dsh-plugin-bisect';

/**
 * Creates safe, opt-in action handlers for the DSH plugin layer.
 * Nothing touches the filesystem or shortcuts automatically on load.
 */
export function createPluginActions(config = {}) {
  const target = detectDshProfile({
    dshHome: config.dshHome,
    profile: config.profile,
  });
  const baseLauncherOptions = {
    platform: config.platform || process.platform,
    outDir: config.outDir,
    dshHome: target.dshHome,
    profile: target.profile,
    launchCmd: config.launchCmd || 'dsh',
    cliPath: config.cliPath || DEFAULT_CLI_PATH,
    useDirectCli: config.useDirectCli !== false,
    useUi: config.useUi !== false,
    lang: config.lang || 'zh',
  };

  return {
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

      return {
        dshHome: target.dshHome,
        profile: target.profile,
        patchPath: target.patchPath,
        pluginCount: activeCount,
        bundlePluginCount: bundlePlugins.length,
        latestBackup: latestBackup ? latestBackup.name : null,
        launcher,
      };
    },

    installLauncher(overrides = {}) {
      return createGuardLauncher({ ...baseLauncherOptions, ...overrides });
    },

    removeLauncher(overrides = {}) {
      return removeGuardLauncher({ ...baseLauncherOptions, ...overrides });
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
}

/**
 * Cordis / DSH plugin entry point.
 * Registers non-destructive opt-in guard actions without modifying DSH core
 * or creating shortcuts automatically.
 */
export function apply(ctx, config = {}) {
  const actions = createPluginActions(config);
  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide('dshPluginBisect', actions);
  }
  return actions;
}
