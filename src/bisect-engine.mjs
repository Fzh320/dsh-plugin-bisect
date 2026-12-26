import { parseCordisPatch } from './patch-parser.mjs';

export function maxStepsFor(count) {
  if (count <= 1) return count;
  return Math.ceil(Math.log2(count));
}

/**
 * Extracts offending package/module names from typical DSH startup error logs
 * (e.g. ERR_MODULE_NOT_FOUND, failed web boot entries, Cannot find package).
 */
export function extractErrorHints(errorLog = '') {
  const hints = [];
  const seen = new Set();
  const add = (pkg, reason) => {
    const clean = String(pkg || '').trim().replace(/^['"]|['"]$/g, '');
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    hints.push({ packageName: clean, reason });
  };

  const patterns = [
    { re: /Cannot find (?:package|module)\s+['"]([^'"]+)['"]/gi, reason: 'missing_module' },
    { re: /ERR_MODULE_NOT_FOUND[^\n]*?['"]([^'"]+)['"]/gi, reason: 'missing_module' },
    { re: /web boot:\s*\d+\s*entr(?:y|ies)\s+did not activate[^\n]*?([@a-zA-Z0-9._/-]+)/gi, reason: 'did_not_activate' },
    { re: /Failed to load plugin\s+['"]?([@a-zA-Z0-9._/-]+)['"]?/gi, reason: 'load_failure' },
    { re: /dsh desktop host exited with\s+(?!0\b)\d+\s*:\s*([@a-zA-Z0-9._/-]+)\s*:/gi, reason: 'desktop_host_exit' },
  ];

  for (const { re, reason } of patterns) {
    let m;
    while ((m = re.exec(errorLog)) !== null) {
      add(m[1], reason);
    }
  }

  // Real DSH host crash logs may include an earlier plugin log line right after
  // `dsh desktop host exited with <code>:` and put `<culprit-plugin>: <message>` on
  // the immediately following lines before the stack trace.
  const hostExitMatch = /dsh desktop host exited with\s+(?!0\b)\d+\s*:([\s\S]{0,1200})/i.exec(
    String(errorLog || ''),
  );
  if (hostExitMatch) {
    const ignoredPrefixes = new Set([
      'error',
      'typeerror',
      'referenceerror',
      'syntaxerror',
      'rangeerror',
      'urierror',
      'evalerror',
      'aggregateerror',
      'time',
      'source',
      'phase',
      'app',
      'platform',
      'electron',
      'node',
      'locale',
      'shell',
      'hostrunid',
      'file',
      'http',
      'https',
      'at',
    ]);
    for (const line of hostExitMatch[1].split(/\r?\n/).slice(0, 8)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('at ') || trimmed.startsWith('---')) break;
      const culpritLine = /^([@a-zA-Z0-9._/-]{2,})\s*:\s+(.+)$/.exec(trimmed);
      if (culpritLine) {
        const candidate = culpritLine[1];
        if (!ignoredPrefixes.has(candidate.toLowerCase())) {
          add(candidate, 'desktop_host_exit');
        }
      }
    }
  }

  return hints;
}

/**
 * Fast static preflight check before running any restart/bisect cycle.
 */
export function runPreflight(rawYaml, errorLog = '', { extraPlugins = [] } = {}) {
  const parsed = parseCordisPatch(rawYaml);
  const allEntries = extraPlugins.length > 0 ? [...parsed.entries, ...extraPlugins] : parsed.entries;
  const activeEntries = allEntries.filter((e) => !e.disabled);
  const issues = [];
  const seenIds = new Map();

  for (const entry of allEntries) {
    if (seenIds.has(entry.id)) {
      issues.push({
        severity: 'warning',
        code: 'duplicate_id',
        pluginId: entry.id,
        messageZh: `检测到重复插件条目：${entry.id}（后者可能覆盖前者配置）`,
        messageEn: `Duplicate plugin entry detected: ${entry.id}`,
      });
    } else {
      seenIds.set(entry.id, entry);
    }

    if (entry.section === 'insert' && !entry.name && !entry.disabled) {
      issues.push({
        severity: 'warning',
        code: 'missing_name',
        pluginId: entry.id,
        messageZh: `条目 ${entry.id} 缺少 name 包名字段，可能导致加载失败`,
        messageEn: `Entry ${entry.id} is missing its package name field`,
      });
    }
  }

  const hints = extractErrorHints(errorLog);
  for (const hint of hints) {
    const matched = activeEntries.find(
      (p) => p.name === hint.packageName || p.id === hint.packageName,
    );
    issues.push({
      severity: 'error',
      code: hint.reason,
      pluginId: matched ? matched.id : hint.packageName,
      matchedInPatch: Boolean(matched),
      messageZh: matched
        ? `启动日志直接点名了 ${matched.id}（${hint.reason === 'missing_module' ? '模块缺失' : hint.reason === 'desktop_host_exit' ? '桌面宿主异常退出' : '加载/激活失败'}）`
        : `启动日志提示缺失或异常模块：${hint.packageName}`,
      messageEn: matched
        ? `Boot log directly points to ${matched.id} (${hint.reason})`
        : `Boot log mentions missing/failing module: ${hint.packageName}`,
    });
  }

  return {
    parsed,
    issues,
    directSuspectIds: issues
      .filter((i) => i.severity === 'error' && i.matchedInPatch)
      .map((i) => i.pluginId),
  };
}

/**
 * Pure binary-search bisect state machine.
 * Keeps full undo snapshots so any mistaken answer can be reversed cleanly.
 */
export function createBisectSession(plugins) {
  const candidates = plugins.filter((p) => !p.disabled && !p.protected);
  const protectedIds = plugins.filter((p) => p.protected).map((p) => p.id);

  if (candidates.length === 0) {
    return {
      status: 'done',
      outcome: 'no_candidates',
      candidates: [],
      enabledIds: [],
      disabledIds: [],
      eliminatedIds: [],
      protectedIds,
      culprit: null,
      stepNumber: 0,
      maxSteps: 0,
      history: [],
      undoStack: [],
    };
  }

  if (candidates.length === 1) {
    return {
      status: 'done',
      outcome: 'found',
      candidates: [...candidates],
      enabledIds: [candidates[0].id],
      disabledIds: [],
      eliminatedIds: [],
      protectedIds,
      culprit: candidates[0],
      stepNumber: 0,
      maxSteps: 1,
      history: [],
      undoStack: [],
    };
  }

  const split = splitCandidates(candidates);
  return {
    status: 'running',
    outcome: null,
    candidates: [...candidates],
    enabledIds: split.enabled.map((p) => p.id),
    disabledIds: split.disabled.map((p) => p.id),
    eliminatedIds: [],
    protectedIds,
    culprit: null,
    stepNumber: 1,
    maxSteps: maxStepsFor(candidates.length),
    history: [],
    undoStack: [],
  };
}

function splitCandidates(list) {
  const mid = Math.ceil(list.length / 2);
  return {
    enabled: list.slice(0, mid),
    disabled: list.slice(mid),
  };
}

function snapshotSession(session) {
  return {
    status: session.status,
    outcome: session.outcome,
    candidates: [...session.candidates],
    enabledIds: [...session.enabledIds],
    disabledIds: [...session.disabledIds],
    eliminatedIds: [...session.eliminatedIds],
    protectedIds: [...session.protectedIds],
    culprit: session.culprit,
    stepNumber: session.stepNumber,
    maxSteps: session.maxSteps,
    history: [...session.history],
  };
}

function finalizeOrContinue(base, nextCandidates, nextEliminated, historyEntry, undoStack) {
  const history = [...base.history, historyEntry];

  if (nextCandidates.length === 0) {
    return {
      ...base,
      status: 'done',
      outcome: 'inconclusive',
      reason: 'no_consistent_single_culprit',
      candidates: [],
      enabledIds: [],
      disabledIds: [],
      eliminatedIds: nextEliminated,
      culprit: null,
      history,
      undoStack,
    };
  }

  if (nextCandidates.length === 1) {
    return {
      ...base,
      status: 'done',
      outcome: 'found',
      candidates: nextCandidates,
      enabledIds: [nextCandidates[0].id],
      disabledIds: [],
      eliminatedIds: nextEliminated,
      culprit: nextCandidates[0],
      history,
      undoStack,
    };
  }

  const split = splitCandidates(nextCandidates);
  return {
    ...base,
    status: 'running',
    outcome: null,
    candidates: nextCandidates,
    enabledIds: split.enabled.map((p) => p.id),
    disabledIds: split.disabled.map((p) => p.id),
    eliminatedIds: nextEliminated,
    culprit: null,
    stepNumber: base.stepNumber + 1,
    history,
    undoStack,
  };
}

/**
 * Mark the current enabled half as still failing ("bad" / "还是坏").
 * The faulty plugin must lie inside the currently enabled half.
 */
export function answerBad(session) {
  if (session.status !== 'running') return session;
  const enabledSet = new Set(session.enabledIds);
  const nextCandidates = session.candidates.filter((p) => enabledSet.has(p.id));
  const nextEliminated = [...session.eliminatedIds, ...session.disabledIds];
  const entry = {
    step: session.stepNumber,
    verdict: 'bad',
    testedEnabledIds: [...session.enabledIds],
    testedDisabledIds: [...session.disabledIds],
    remainingCount: nextCandidates.length,
  };
  return finalizeOrContinue(
    session,
    nextCandidates,
    nextEliminated,
    entry,
    [...session.undoStack, snapshotSession(session)],
  );
}

/**
 * Mark the current enabled half as working ("good" / "正常").
 * The faulty plugin must lie inside the currently disabled half.
 */
export function answerGood(session) {
  if (session.status !== 'running') return session;
  const disabledSet = new Set(session.disabledIds);
  const nextCandidates = session.candidates.filter((p) => disabledSet.has(p.id));
  const nextEliminated = [...session.eliminatedIds, ...session.enabledIds];
  const entry = {
    step: session.stepNumber,
    verdict: 'good',
    testedEnabledIds: [...session.enabledIds],
    testedDisabledIds: [...session.disabledIds],
    remainingCount: nextCandidates.length,
  };
  return finalizeOrContinue(
    session,
    nextCandidates,
    nextEliminated,
    entry,
    [...session.undoStack, snapshotSession(session)],
  );
}

/**
 * Skip/rotate the current split when the verdict is inconclusive.
 */
export function answerSkip(session) {
  if (session.status !== 'running' || session.candidates.length <= 2) {
    return session;
  }
  const rotated = [...session.candidates.slice(1), session.candidates[0]];
  const split = splitCandidates(rotated);
  return {
    ...session,
    candidates: rotated,
    enabledIds: split.enabled.map((p) => p.id),
    disabledIds: split.disabled.map((p) => p.id),
    stepNumber: session.stepNumber + 1,
    history: [
      ...session.history,
      {
        step: session.stepNumber,
        verdict: 'skip',
        testedEnabledIds: [...session.enabledIds],
        testedDisabledIds: [...session.disabledIds],
        remainingCount: session.candidates.length,
      },
    ],
    undoStack: [...session.undoStack, snapshotSession(session)],
  };
}

export function undoStep(session) {
  if (!session.undoStack.length) return session;
  const previous = session.undoStack[session.undoStack.length - 1];
  return {
    ...previous,
    undoStack: session.undoStack.slice(0, -1),
  };
}

/**
 * Masks local user paths, tokens, and API keys before copying a report into a GitHub Issue.
 */
export function redactReportText(text) {
  return String(text || '')
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"]+/g, '<HOME>')
    .replace(/\/Users\/[^/\s'"]+/g, '<HOME>')
    .replace(/\/home\/[^/\s'"]+/g, '<HOME>')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '<REDACTED_KEY>')
    .replace(/\b(ghp_[A-Za-z0-9]{10,})\b/g, '<REDACTED_TOKEN>')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1<REDACTED_TOKEN>')
    .replace(/((?:api[_-]?key|token|secret)\s*[:=]\s*['"]?)[^\s'",}]+/gi, '$1<REDACTED>');
}

/**
 * Produces a concise, redacted Markdown issue report ready to paste on GitHub.
 */
export function buildIssueReport({
  culprit,
  totalPlugins,
  preservedCount,
  history = [],
  errorLog = '',
  probeDiagnostics = '',
  dshVersion = 'unknown',
  sourceLabel = 'cordis.patch.yml',
  lang = 'en',
}) {
  const safeError = redactReportText(String(errorLog || '').trim().slice(0, 500));
  const safeDiag = redactReportText(String(probeDiagnostics || '').trim().slice(-1200));
  const lines =
    lang === 'zh'
      ? [
          '### DSH 插件启动故障报告（由 dsh-plugin-bisect 生成）',
          '',
          `- **DSH 版本**：${dshVersion}`,
          `- **配置来源**：\`${redactReportText(sourceLabel)}\``,
          `- **定位插件**：\`${culprit?.id || '未确定'}\`${culprit?.name && culprit.name !== culprit.id ? `（${culprit.name}）` : ''}`,
          `- **排查结果**：${culprit ? `共 ${totalPlugins} 个插件，仅需禁用上述 1 个，已保留其余 ${preservedCount} 个插件与配置` : `共 ${totalPlugins} 个插件，未改动原配置`}`,
          `- **二分步数**：${history.length} 步`,
          ...(safeError ? ['', '**脱敏错误摘要**', '```text', safeError, '```'] : []),
          ...(safeDiag ? ['', '**探针诊断摘要**', '```text', safeDiag, '```'] : []),
          '',
          '（本地路径与密钥已自动脱敏）',
        ]
      : [
          '### DSH Plugin Startup Failure Report (via dsh-plugin-bisect)',
          '',
          `- **DSH version**: ${dshVersion}`,
          `- **Source**: \`${redactReportText(sourceLabel)}\``,
          `- **Isolated plugin**: \`${culprit?.id || 'unresolved'}\`${culprit?.name && culprit.name !== culprit.id ? ` (${culprit.name})` : ''}`,
          `- **Preserved**: ${culprit ? `${preservedCount} of ${totalPlugins} plugins and all profile settings kept intact` : `${totalPlugins} plugins checked; original profile untouched`}`,
          `- **Bisect steps**: ${history.length}`,
          ...(safeError ? ['', '**Redacted error excerpt**', '```text', safeError, '```'] : []),
          ...(safeDiag ? ['', '**Probe diagnostics**', '```text', safeDiag, '```'] : []),
          '',
          '_Local user paths and credentials were automatically redacted._',
        ];
  return lines.join('\n');
}
