export {
  getPluginRole,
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
  AUTOSTART_MARKER,
  LAUNCHER_MARKER,
  buildAutoStartSpec,
  buildGuardLauncherSpec,
  createGuardLauncher,
  detectAutoStartDir,
  detectDesktopDir,
  detectDshLaunchCandidates,
  disableAutoStart,
  enableAutoStart,
  getAutoStartStatus,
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
  APP_ICON_SVG,
  buildAppIconPngBuffer,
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
  ackFirstRunNotice,
  appendWatchdogLog,
  getGuardConfigPath,
  getWatchdogLogPath,
  getWatchdogStatus,
  initializeFirstRunDefaults,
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
  terminatePidCleanly,
  writeGuardConfig,
} from './watchdog.mjs';

export {
  buildUiPluginList,
  runCrashRecoveryCycle,
  runDoctor,
  runGuardMode,
} from './guard-cli.mjs';

export {
  apply,
  createPluginActions,
  inject,
  name,
} from './plugin.mjs';

