const CORE_PROTECTED_PATTERNS = [
  /^@deepseek-ai\/dsh-base$/i,
  /^@deepseek-ai\/dsh-web-app$/i,
  /^@deepseek-ai\/dsh-app-boot$/i,
  /^@deepseek-ai\/dsh-plugin-manager$/i,
  /^dsh-base$/i,
  /^dsh-web-app$/i,
  /^core-/i,
];

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (value[i - 1] !== '\\') inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

export function isProtectedCorePlugin(plugin) {
  const id = String(plugin?.id || '');
  const name = String(plugin?.name || '');
  return CORE_PROTECTED_PATTERNS.some((re) => re.test(id) || re.test(name));
}

export function getPluginRole(plugin) {
  if (isProtectedCorePlugin(plugin)) {
    return 'core';
  }
  const id = String(plugin?.id || '');
  const name = String(plugin?.name || '');
  const bundlePkg = String(plugin?.bundlePackage || '');
  if (
    /^@deepseek-ai\//i.test(name) ||
    /^@deepseek-ai\//i.test(bundlePkg) ||
    /^(ui-settings|tool-executor|dsh-|llm-deepseek)/i.test(id)
  ) {
    return 'builtin';
  }
  return 'third_party';
}

/**
 * Lightweight, zero-dependency parser for DSH `cordis.patch.yml`.
 * Preserves line numbers and raw text so we can disable specific entries
 * without stripping comments, unrelated settings, or healthy plugins.
 */
export function parseCordisPatch(rawYaml) {
  const eol = rawYaml.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawYaml.split(/\r?\n/);
  const entries = [];
  let inInsertBlock = false;
  let insertIndent = -1;
  let current = null;

  const commitCurrent = (endLine) => {
    if (!current) return;
    current.endLine = endLine;
    if (!current.id && current.name) {
      current.id = current.name;
    }
    if (current.id) {
      current.protected = isProtectedCorePlugin(current);
      entries.push(current);
    }
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const indent = line.match(/^\s*/)[0].length;

    if (/^-\s+insert\s*:/.test(trimmed)) {
      commitCurrent(i - 1);
      inInsertBlock = true;
      insertIndent = indent;
      continue;
    }

    // Leaving `- insert:` block when a top-level item at same or lower indent appears
    if (inInsertBlock && indent <= insertIndent && trimmed.startsWith('- ')) {
      commitCurrent(i - 1);
      inInsertBlock = false;
      insertIndent = -1;
    }

    // Start of a plugin entry (`- id: ...` or `- name: ...`)
    const itemMatch = /^-\s+(id|name|disabled)\s*:\s*(.*)$/.exec(trimmed);
    if (itemMatch) {
      commitCurrent(i - 1);
      current = {
        id: '',
        name: '',
        disabled: false,
        disabledLine: -1,
        section: inInsertBlock ? 'insert' : 'override',
        startLine: i,
        endLine: i,
        indent,
        propIndent: indent + 2,
        protected: false,
      };
      const key = itemMatch[1];
      const val = stripQuotes(stripInlineComment(itemMatch[2]));
      if (key === 'id') current.id = val;
      if (key === 'name') current.name = val;
      if (key === 'disabled') {
        current.disabled = val.toLowerCase() === 'true';
        current.disabledLine = i;
      }
      continue;
    }

    if (current && indent > current.indent) {
      const propMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
      if (propMatch) {
        const key = propMatch[1];
        const val = stripQuotes(stripInlineComment(propMatch[2]));
        if (key === 'id') {
          current.id = val;
          current.propIndent = indent;
        } else if (key === 'name') {
          current.name = val;
          current.propIndent = indent;
        } else if (key === 'disabled') {
          current.disabled = val.toLowerCase() === 'true';
          current.disabledLine = i;
          current.propIndent = indent;
        }
      }
    }
  }

  commitCurrent(lines.length - 1);

  return {
    eol,
    lines,
    entries,
    activePlugins: entries.filter((entry) => !entry.disabled),
    isSanitizedEmpty: entries.length === 0 && rawYaml.trim() === '[]',
  };
}

function formatYamlScalar(value) {
  const s = String(value ?? '');
  if (/^[A-Za-z0-9._-]+$/.test(s)) {
    return s;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

export function isSelfBisectPlugin(plugin) {
  const id = String(plugin?.id || '');
  const name = String(plugin?.name || '');
  return (
    id === 'dsh-plugin-bisect' ||
    name === 'dsh-plugin-bisect' ||
    name === 'dsh-plugin-bisect/plugin'
  );
}

/**
 * Merges profile `cordis.patch.yml` entries with discovered bundle plugin entries.
 * Profile entries always win so an explicit `disabled: true` override masks the bundle.
 */
export function mergeProfilePlugins(profileEntries = [], bundleEntries = []) {
  const seenIds = new Set();
  const seenNames = new Set();
  const merged = [];

  for (const entry of profileEntries) {
    if (entry.id) seenIds.add(entry.id);
    if (entry.name) seenNames.add(entry.name);
    merged.push(entry);
  }

  for (const entry of bundleEntries) {
    if (entry.id && seenIds.has(entry.id)) continue;
    if (entry.name && seenNames.has(entry.name)) continue;
    if (entry.id) seenIds.add(entry.id);
    if (entry.name) seenNames.add(entry.name);
    merged.push({
      ...entry,
      protected: isProtectedCorePlugin(entry),
    });
  }

  return merged;
}

/**
 * Produces a patched copy of `rawYaml` where ONLY the given plugin IDs
 * are marked `disabled: true`. Comments, formatting, and all other plugins
 * or profile overrides remain untouched.
 * If a disabled ID comes from a discovered bundle plugin and is not yet present
 * in `rawYaml`, a top-level profile override entry is appended cleanly.
 */
export function setDisabledPluginsInYaml(
  rawYaml,
  disableIds,
  { enableIds = [], appendOverrides = true } = {},
) {
  const disableSet = new Set(disableIds);
  const enableSet = new Set(enableIds);
  const parsed = parseCordisPatch(rawYaml);
  const lines = [...parsed.lines];
  const matchedDisableIds = new Set();

  // Mutate bottom-up so inserted lines never shift earlier indices
  const ordered = [...parsed.entries].sort((a, b) => b.startLine - a.startLine);

  for (const entry of ordered) {
    const shouldDisable = disableSet.has(entry.id);
    const shouldEnable = enableSet.has(entry.id);
    if (!shouldDisable && !shouldEnable) continue;

    if (shouldDisable) matchedDisableIds.add(entry.id);
    const targetValue = shouldDisable ? 'true' : 'false';

    if (entry.disabledLine >= 0) {
      lines[entry.disabledLine] = lines[entry.disabledLine].replace(
        /(disabled\s*:\s*)(true|false)/i,
        `$1${targetValue}`,
      );
      continue;
    }

    if (shouldDisable) {
      const pad = ' '.repeat(Math.max(entry.propIndent, entry.indent + 2));
      const insertAt = entry.endLine + 1;
      lines.splice(insertAt, 0, `${pad}disabled: true`);
    }
  }

  const unmatchedDisableIds = appendOverrides
    ? [...disableSet].filter((id) => !matchedDisableIds.has(id))
    : [];

  if (unmatchedDisableIds.length > 0) {
    const overrideBlocks = unmatchedDisableIds.map(
      (id) => `- id: ${formatYamlScalar(id)}${parsed.eol}  disabled: true`,
    );

    if (parsed.isSanitizedEmpty || rawYaml.trim() === '') {
      return `${overrideBlocks.join(parsed.eol)}${parsed.eol}`;
    }

    // Preserve a clean trailing newline separation before appended profile overrides
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    const baseText = lines.join(parsed.eol);
    return `${baseText}${parsed.eol}${parsed.eol}${overrideBlocks.join(parsed.eol)}${parsed.eol}`;
  }

  return lines.join(parsed.eol);
}

/**
 * Builds a minimal unified-style line summary comparing two YAML texts.
 */
export function summarizePatchDiff(beforeYaml, afterYaml) {
  const before = parseCordisPatch(beforeYaml);
  const after = parseCordisPatch(afterYaml);
  const beforeMap = new Map(before.entries.map((e) => [e.id, e]));
  const changes = [];

  for (const entry of after.entries) {
    const prev = beforeMap.get(entry.id);
    if (!prev) {
      changes.push({
        id: entry.id,
        name: entry.name || entry.id,
        change: entry.disabled ? 'disabled' : 'restored',
        disabled: entry.disabled,
      });
    } else if (prev.disabled !== entry.disabled) {
      changes.push({
        id: entry.id,
        name: entry.name || entry.id,
        change: entry.disabled ? 'disabled' : 'enabled',
        disabled: entry.disabled,
      });
    }
  }
  return changes;
}
