export {
  isProtectedCorePlugin,
  isSelfBisectPlugin,
  mergeProfilePlugins,
  parseCordisPatch,
  setDisabledPluginsInYaml,
  summarizePatchDiff,
} from './patch-parser.mjs';

export {
  answerBad,
  answerGood,
  answerSkip,
  buildIssueReport,
  createBisectSession,
  extractErrorHints,
  maxStepsFor,
  redactReportText,
  runPreflight,
  undoStep,
} from './bisect-engine.mjs';

export {
  LAUNCHER_MARKER,
  buildGuardLauncherSpec,
  createGuardLauncher,
  detectDesktopDir,
  detectDshLaunchCandidates,
  getGuardLauncherStatus,
  removeGuardLauncher,
} from './launcher.mjs';

export {
  DEFAULT_FATAL_PATTERNS,
  inspectProbeResult,
  normalizeSpawnInvocation,
  probeHealthUrl,
  runAutoProbeProcess,
  snapshotHostCrashLogs,
} from './anomaly-detector.mjs';

export {
  buildAppWindowSpec,
  openLocalUrl,
  renderRecoveryDialogHtml,
  startRecoveryUiServer,
} from './recovery-ui.mjs';

export {
  renderSetupDialogHtml,
  startSetupUiServer,
} from './setup-ui.mjs';

export {
  appendWatchdogLog,
  getGuardConfigPath,
  getWatchdogLogPath,
  getWatchdogStatus,
  isPidAlive,
  listHostCrashLogFiles,
  normalizeLangPreference,
  readGuardConfig,
  recordWatchdogError,
  resolveCrashLogDirs,
  resolveUserLanguage,
  runWatchdogLoop,
  setGuardEnabled,
  spawnWatchdogSidecar,
  writeGuardConfig,
} from './watchdog.mjs';

export {
  buildUiPluginList,
  runDoctor,
  runGuardMode,
} from './guard-cli.mjs';

export {
  apply,
  createPluginActions,
  inject,
  name,
} from './plugin.mjs';

