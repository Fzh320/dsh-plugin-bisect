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
  getGuardLauncherStatus,
  removeGuardLauncher,
} from './launcher.mjs';

export {
  DEFAULT_FATAL_PATTERNS,
  inspectProbeResult,
  normalizeSpawnInvocation,
  probeHealthUrl,
  runAutoProbeProcess,
} from './anomaly-detector.mjs';

export {
  openLocalUrl,
  renderRecoveryDialogHtml,
  startRecoveryUiServer,
} from './recovery-ui.mjs';
