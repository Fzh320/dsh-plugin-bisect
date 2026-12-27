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
  CRASH_OBSERVATION_WINDOW_MS,
  HOST_HEALTHY_STABLE_MS,
  ackFirstRunNotice,
  appendWatchdogLog,
  completeFirstRunConsent,
  getGuardConfigPath,
  getHostHeartbeatPath,
  getWatchdogLogPath,
  getWatchdogStatus,
  initializeFirstRunDefaults,
  isHostHealthy,
  isPidAlive,
  markHostExited,
  listHostCrashLogFiles,
  normalizeLangPreference,
  readGuardConfig,
  readHostHeartbeat,
  recordWatchdogError,
  registerWatchdogDaemon,
  releaseWatchdogDaemon,
  resolveCrashLogDirs,
  resolveUserLanguage,
  runWatchdogLoop,
  setGuardEnabled,
  spawnWatchdogDaemon,
  spawnWatchdogSidecar,
  startHostHeartbeat,
  terminatePidCleanly,
  writeGuardConfig,
  writeHostHeartbeat,
} from './watchdog.mjs';

export { runCleanup } from './cleanup.mjs';

export {
  buildUiPluginList,
  closeNativeErrorShell,
  parseShellPidFromCrashLog,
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

