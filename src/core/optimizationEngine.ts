import * as fs from 'fs';
import * as path from 'path';
import { isPathInsideRoot } from '../security/pathValidator';
import {
  ConfidenceLevel,
  CostFinding,
  EvidenceSource,
  FindingSeverity,
  OptimizationCategory,
  OptimizationEditPreview,
  OptimizationSuggestion,
  SourceRange,
  SupportedLanguage,
} from './findings';

export interface OptimizationEngineOptions {
  rootPath?: string;
  sourceByFile?: ReadonlyMap<string, string>;
}

interface RuleContext {
  finding: CostFinding;
  sourceText?: string;
  evidenceSource: EvidenceSource;
  priorityScore: number;
  confidence: ConfidenceLevel;
}

interface OptimizationRule {
  ruleId: string;
  languages: readonly SupportedLanguage[];
  matches: (finding: CostFinding) => boolean;
  build: (ctx: RuleContext) => OptimizationSuggestion;
}

const SEVERITY_BASE_SCORE: Record<FindingSeverity, number> = {
  critical: 50,
  high: 40,
  medium: 25,
  low: 12,
};

const CONFIDENCE_BONUS: Record<ConfidenceLevel, number> = {
  high: 8,
  medium: 4,
  low: 0,
};

function computeEvidenceAndPriority(finding: CostFinding): {
  evidenceSource: EvidenceSource;
  priorityScore: number;
  confidence: ConfidenceLevel;
} {
  const isConfirmed =
    finding.runtimeMetrics?.confirmedBottleneck === true ||
    finding.correlation?.status === 'confirmed' ||
    finding.correlation?.status === 'runtime-only';

  const evidenceSource: EvidenceSource = isConfirmed ? 'profiler-confirmed' : 'static-estimate';
  const base = SEVERITY_BASE_SCORE[finding.severity];
  const staticConf = finding.staticMetrics?.confidence ?? (isConfirmed ? 'high' : 'medium');

  let score = base;
  if (isConfirmed) {
    const cpuBoost = Math.min(
      15,
      Math.round((finding.runtimeMetrics?.cpuPercent ?? 15) * 0.15)
    );
    score += 35 + cpuBoost;
  } else if (finding.correlation?.status === 'low-runtime-impact') {
    score -= 10;
  } else {
    score += CONFIDENCE_BONUS[staticConf];
  }

  return {
    evidenceSource,
    priorityScore: Math.max(1, Math.min(100, score)),
    confidence: isConfirmed ? 'high' : staticConf,
  };
}

function getLinesAndEol(sourceText: string): { lines: string[]; eol: string } {
  const eol = sourceText.includes('\r\n') ? '\r\n' : '\n';
  return { lines: sourceText.split(/\r?\n/), eol };
}

function getLineSlice(
  sourceText: string,
  startLine: number,
  endLine: number
): { snippet: string; range: SourceRange; indent: string } | undefined {
  const { lines, eol } = getLinesAndEol(sourceText);
  if (startLine < 1 || endLine < startLine || startLine > lines.length) {
    return undefined;
  }
  const clampedEnd = Math.min(endLine, lines.length);
  const selected = lines.slice(startLine - 1, clampedEnd);
  const indentMatch = /^(\s*)/.exec(selected[0] ?? '');
  return {
    snippet: selected.join(eol),
    indent: indentMatch ? indentMatch[1] : '',
    range: {
      start: { line: startLine, column: 1 },
      end: { line: clampedEnd, column: (lines[clampedEnd - 1]?.length ?? 0) + 1 },
    },
  };
}

function findEnclosingLoopStartLine(lines: string[], targetLine1Based: number): number | undefined {
  const idx = Math.min(targetLine1Based - 1, lines.length - 1);
  if (idx < 0) {
    return undefined;
  }
  const targetIndent = (/^(\s*)/.exec(lines[idx])?.[1] ?? '').length;
  for (let i = idx - 1; i >= 0; i--) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const indent = (/^(\s*)/.exec(line)?.[1] ?? '').length;
    if (indent < targetIndent && /^(?:async\s+for|for|while)\b/.test(trimmed)) {
      return i + 1;
    }
    if (indent < targetIndent && /^(?:async\s+def|def|class)\b/.test(trimmed)) {
      break;
    }
  }
  return undefined;
}

function findBlockEndLine(lines: string[], startLine1Based: number): number {
  const startIdx = startLine1Based - 1;
  const headerIndent = (/^(\s*)/.exec(lines[startIdx] ?? '')?.[1] ?? '').length;
  let endIdx = startIdx;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const indent = (/^(\s*)/.exec(line)?.[1] ?? '').length;
    if (indent <= headerIndent) {
      break;
    }
    endIdx = i;
  }
  return endIdx + 1;
}

function makeEditPreview(
  ctx: RuleContext,
  targetRange: SourceRange,
  originalSnippet: string,
  suggestedSnippet: string,
  isSafeAutoApply: boolean,
  requiredImport?: string
): OptimizationEditPreview {
  return {
    filePath: ctx.finding.filePath,
    targetRange,
    originalSnippet,
    suggestedSnippet,
    isSafeAutoApply,
    ...(requiredImport ? { requiredImport } : {}),
  };
}

function extractBalancedCall(text: string, prefixPattern: RegExp): string | undefined {
  const match = prefixPattern.exec(text);
  if (!match || match.index === undefined) {
    return undefined;
  }
  const openIdx = text.indexOf('(', match.index);
  if (openIdx === -1) {
    return undefined;
  }
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return text.slice(match.index, i + 1);
      }
    }
  }
  return undefined;
}

function replaceAggregateListCompWithGenExpr(snippet: string): string | undefined {
  const aggMatch = /\b(sum|any|all|min|max)\s*\(\s*\[/.exec(snippet);
  if (!aggMatch || aggMatch.index === undefined) {
    return undefined;
  }
  const openBracketIdx = snippet.indexOf('[', aggMatch.index);
  if (openBracketIdx === -1) {
    return undefined;
  }
  let bracketDepth = 0;
  let quote: string | null = null;
  let escaped = false;
  let closeBracketIdx = -1;
  for (let i = openBracketIdx; i < snippet.length; i++) {
    const ch = snippet[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
    } else if (ch === ']') {
      bracketDepth--;
      if (bracketDepth === 0) {
        closeBracketIdx = i;
        break;
      }
    }
  }
  if (closeBracketIdx === -1) {
    return undefined;
  }
  const afterBracket = snippet.slice(closeBracketIdx + 1);
  if (!/^\s*\)/.test(afterBracket)) {
    return undefined;
  }
  const inner = snippet.slice(openBracketIdx + 1, closeBracketIdx);
  return snippet.slice(0, openBracketIdx) + inner + snippet.slice(closeBracketIdx + 1);
}

function buildGeneratorExprPreview(ctx: RuleContext): OptimizationEditPreview | undefined {
  const { finding, sourceText } = ctx;
  if (!sourceText) {
    return makeEditPreview(
      ctx,
      finding.range,
      'sum([expr for item in items])',
      'sum(expr for item in items)',
      false
    );
  }

  const slice = getLineSlice(sourceText, finding.range.start.line, finding.range.end.line);
  if (!slice) {
    return undefined;
  }

  const replacement = replaceAggregateListCompWithGenExpr(slice.snippet);
  if (!replacement || replacement === slice.snippet) {
    return makeEditPreview(
      ctx,
      slice.range,
      slice.snippet,
      `${slice.indent}# Replace list comprehension [...] with generator expression (...) inside aggregate`,
      false
    );
  }

  return makeEditPreview(ctx, slice.range, slice.snippet, replacement, true);
}

function buildMemoizationPreview(ctx: RuleContext): OptimizationEditPreview | undefined {
  const { finding, sourceText } = ctx;
  if (!sourceText) {
    return makeEditPreview(
      ctx,
      finding.range,
      `def ${finding.functionName ?? 'fn'}(...):`,
      `@functools.lru_cache(maxsize=None)\ndef ${finding.functionName ?? 'fn'}(...):`,
      false
    );
  }

  const defLine = getLineSlice(sourceText, finding.range.start.line, finding.range.start.line);
  if (!defLine) {
    return undefined;
  }

  const hasLruImport =
    /\bfrom\s+functools\s+import\b[^\n]*\b(lru_cache|cache)\b/.test(sourceText);
  const hasFunctoolsImport = /^\s*import\s+functools\b/m.test(sourceText);
  const decorator = hasLruImport
    ? `${defLine.indent}@lru_cache(maxsize=None)`
    : `${defLine.indent}@functools.lru_cache(maxsize=None)`;
  const eol = sourceText.includes('\r\n') ? '\r\n' : '\n';
  const requiredImport =
    hasLruImport || hasFunctoolsImport ? undefined : 'import functools';

  return makeEditPreview(
    ctx,
    defLine.range,
    defLine.snippet,
    `${decorator}${eol}${defLine.snippet}`,
    true,
    requiredImport
  );
}

function buildSetLookupPreview(ctx: RuleContext): OptimizationEditPreview | undefined {
  const { finding, sourceText } = ctx;
  const fallback = makeEditPreview(
    ctx,
    finding.range,
    'for item in items:\n    if item in target_list:',
    'target_set = set(target_list)\nfor item in items:\n    if item in target_set:',
    false
  );
  if (!sourceText) {
    return fallback;
  }

  const { lines, eol } = getLinesAndEol(sourceText);
  const targetLine = lines[finding.range.start.line - 1] ?? '';
  const inMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\s+(not\s+in|in)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
    targetLine
  );
  const methodMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\.(index|count|remove)\s*\(/.exec(targetLine);
  const loopStart = findEnclosingLoopStartLine(lines, finding.range.start.line);
  if (methodMatch && !inMatch) {
    const lineSlice = getLineSlice(sourceText, finding.range.start.line, finding.range.end.line);
    if (lineSlice) {
      const targetVar = methodMatch[1];
      const methodName = methodMatch[2];
      const hint =
        methodName === 'count'
          ? `Pre-build ${targetVar}_counts = collections.Counter(${targetVar}) before the loop`
          : methodName === 'index'
            ? `Pre-index ${targetVar}_index = {v: i for i, v in enumerate(${targetVar})} before the loop (for first occurrence, iterate reversed or use setdefault)`
            : `Consider building a set/dict of kept elements instead of repeated ${targetVar}.remove(...) inside the loop`;
      return makeEditPreview(
        ctx,
        lineSlice.range,
        lineSlice.snippet,
        `${lineSlice.indent}# ${hint}${eol}${lineSlice.snippet}`,
        false
      );
    }
  }

  if (!inMatch || !loopStart) {
    const lineSlice = getLineSlice(sourceText, finding.range.start.line, finding.range.end.line);
    if (!lineSlice) {
      return fallback;
    }
    const container = inMatch?.[3] ?? 'container';
    return makeEditPreview(
      ctx,
      lineSlice.range,
      lineSlice.snippet,
      `${lineSlice.indent}# Pre-build ${container}_set = set(${container}) before the loop${eol}${lineSlice.snippet}`,
      false
    );
  }

  const loopEnd = findBlockEndLine(lines, loopStart);
  const loopSlice = getLineSlice(sourceText, loopStart, loopEnd);
  if (!loopSlice) {
    return fallback;
  }

  const containerName = inMatch[3];
  const setName = `${containerName}_set`;
  const loopLines = loopSlice.snippet.split(/\r?\n/);
  // Keep `for` / `async for` headers intact so iteration order/duplicates are preserved; rewrite only lookup expressions
  const updatedLines = loopLines.map((line, idx) =>
    idx === 0 || /^\s*(?:async\s+)?for\b/.test(line)
      ? line
      : line.replace(
          new RegExp(`\\b(not\\s+in|in)\\s+${containerName}\\b`, 'g'),
          `$1 ${setName}`
        )
  );
  const updatedBody = updatedLines.join(eol);
  return makeEditPreview(
    ctx,
    loopSlice.range,
    loopSlice.snippet,
    `${loopSlice.indent}${setName} = set(${containerName})${eol}${updatedBody}`,
    false
  );
}

function splitTrailingComment(exprWithComment: string): { expr: string; comment: string } {
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < exprWithComment.length; i++) {
    const ch = exprWithComment[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return {
        expr: exprWithComment.slice(0, i).trim(),
        comment: `  ${exprWithComment.slice(i).trim()}`,
      };
    }
  }
  return { expr: exprWithComment.trim(), comment: '' };
}

function buildStringJoinPreview(ctx: RuleContext): OptimizationEditPreview | undefined {
  const { finding, sourceText } = ctx;
  const fallback = makeEditPreview(
    ctx,
    finding.range,
    'out = ""\nfor part in items:\n    out += part',
    'parts = []\nfor part in items:\n    parts.append(part)\nout = "".join(parts)',
    false
  );
  if (!sourceText) {
    return fallback;
  }

  const { lines, eol } = getLinesAndEol(sourceText);
  const targetLine = lines[finding.range.start.line - 1] ?? '';
  const augMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\+=\s*(.+)$/.exec(targetLine);
  const loopStart = findEnclosingLoopStartLine(lines, finding.range.start.line);
  if (!augMatch || !loopStart) {
    return fallback;
  }

  const varName = augMatch[1];
  const loopEnd = findBlockEndLine(lines, loopStart);
  let blockStart = loopStart;
  const prevLine = lines[loopStart - 2] ?? '';
  const hasEmptyInit = new RegExp(`^\\s*${varName}\\s*=\\s*(['"])\\1\\s*$`).test(prevLine);
  if (hasEmptyInit) {
    blockStart = loopStart - 1;
  }

  const slice = getLineSlice(sourceText, blockStart, loopEnd);
  if (!slice) {
    return fallback;
  }

  const partsVar = `${varName}_parts`;
  const augLineRegex = new RegExp(`^(\\s*)${varName}\\s*\\+=\\s*(.+)$`);
  const replacedLines = slice.snippet.split(/\r?\n/).map((line) => {
    if (hasEmptyInit && new RegExp(`^\\s*${varName}\\s*=\\s*(['"])\\1\\s*$`).test(line)) {
      const ind = /^(\s*)/.exec(line)?.[1] ?? '';
      return `${ind}${partsVar} = []`;
    }
    const lineAug = augLineRegex.exec(line);
    if (lineAug) {
      const ind = lineAug[1];
      const { expr, comment } = splitTrailingComment(lineAug[2]);
      return `${ind}${partsVar}.append(${expr})${comment}`;
    }
    return line;
  });

  const prefix = hasEmptyInit ? '' : `${slice.indent}${partsVar} = [${varName}]${eol}`;
  const suggested = `${prefix}${replacedLines.join(eol)}${eol}${slice.indent}${varName} = "".join(${partsVar})`;
  return makeEditPreview(ctx, slice.range, slice.snippet, suggested, false);
}

function buildLoopHoistPreview(ctx: RuleContext): OptimizationEditPreview | undefined {
  const { finding, sourceText } = ctx;
  const fallback = makeEditPreview(
    ctx,
    finding.range,
    'for item in items:\n    val = invariant_call(data)',
    'cached_val = invariant_call(data)\nfor item in items:\n    val = cached_val',
    false
  );
  if (!sourceText) {
    return fallback;
  }

  const { lines, eol } = getLinesAndEol(sourceText);
  const loopStart = findEnclosingLoopStartLine(lines, finding.range.start.line);
  if (!loopStart) {
    return fallback;
  }
  const loopEnd = findBlockEndLine(lines, loopStart);
  const loopSlice = getLineSlice(sourceText, loopStart, loopEnd);
  if (!loopSlice) {
    return fallback;
  }

  const callSlice = getLineSlice(sourceText, finding.range.start.line, finding.range.end.line);
  const callLine = callSlice?.snippet.trim() ?? '';
  let expr = 'invariant_expr';
  const compiledExpr = extractBalancedCall(callLine, /\bre\.compile\s*\(/);
  const sortedExpr = extractBalancedCall(callLine, /\bsorted\s*\(/);
  const aggExpr = extractBalancedCall(
    callLine,
    /\b(?:sum|min|max|any|all|set|frozenset)\s*\(/
  );
  if (compiledExpr) {
    expr = compiledExpr;
  } else if (sortedExpr) {
    expr = sortedExpr;
  } else if (aggExpr) {
    expr = aggExpr;
  }

  const hoistedVar = expr.startsWith('re.compile') ? '_compiled_pattern' : '_hoisted_value';
  const replacedLoop =
    expr !== 'invariant_expr'
      ? loopSlice.snippet.split(expr).join(hoistedVar)
      : loopSlice.snippet;

  return makeEditPreview(
    ctx,
    loopSlice.range,
    loopSlice.snippet,
    `${loopSlice.indent}${hoistedVar} = ${expr}${eol}${replacedLoop}`,
    false
  );
}

function buildBuiltinSortPreview(ctx: RuleContext): OptimizationEditPreview | undefined {
  const { finding, sourceText } = ctx;
  const fallback = makeEditPreview(
    ctx,
    finding.range,
    'for i in range(n):\n    for j in range(0, n - i - 1):\n        if arr[j] > arr[j + 1]:\n            arr[j], arr[j + 1] = arr[j + 1], arr[j]',
    'arr.sort()',
    false
  );
  if (!sourceText) {
    return fallback;
  }
  const slice = getLineSlice(sourceText, finding.range.start.line, finding.range.end.line);
  if (!slice) {
    return fallback;
  }
  const arrMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*[A-Za-z_][A-Za-z0-9_]*\s*\]/.exec(
    slice.snippet
  );
  const arrName = arrMatch?.[1] ?? 'arr';
  const isDescending = new RegExp(
    `\\b${arrName}\\s*\\[[^\\]]+\\]\\s*<\\s*${arrName}\\s*\\[[^\\]]+\\]`
  ).test(slice.snippet);
  const sortCall = isDescending ? `${arrName}.sort(reverse=True)` : `${arrName}.sort()`;
  return makeEditPreview(
    ctx,
    slice.range,
    slice.snippet,
    `${slice.indent}${sortCall}`,
    false
  );
}

function buildGenericBlockPreview(
  ctx: RuleContext,
  commentHint: string,
  fallbackSnippets?: { original: string; suggested: string }
): OptimizationEditPreview | undefined {
  const { finding, sourceText } = ctx;
  if (!sourceText) {
    return makeEditPreview(
      ctx,
      finding.range,
      fallbackSnippets?.original ?? `# ${finding.functionName ?? 'target'} (lines ${finding.range.start.line}-${finding.range.end.line})`,
      fallbackSnippets?.suggested ?? `# CostLens Suggestion: ${commentHint}`,
      false
    );
  }
  const slice = getLineSlice(
    sourceText,
    finding.range.start.line,
    Math.min(finding.range.end.line, finding.range.start.line + 6)
  );
  if (!slice) {
    return makeEditPreview(
      ctx,
      finding.range,
      fallbackSnippets?.original ?? `# ${finding.functionName ?? 'target'}`,
      fallbackSnippets?.suggested ?? `# CostLens Suggestion: ${commentHint}`,
      false
    );
  }
  const eol = sourceText.includes('\r\n') ? '\r\n' : '\n';
  return makeEditPreview(
    ctx,
    slice.range,
    slice.snippet,
    `${slice.indent}# CostLens Suggestion: ${commentHint}${eol}${slice.snippet}`,
    false
  );
}

function makeSuggestion(
  ctx: RuleContext,
  spec: {
    ruleId: string;
    title: string;
    category: OptimizationCategory;
    rationale: string;
    expectedComplexityDelta?: string;
    assumptions: string[];
    behaviorPreservationNotes: string[];
    edgeCaseWarnings: string[];
    editPreview?: OptimizationEditPreview;
  }
): OptimizationSuggestion {
  const evidenceLabel =
    ctx.evidenceSource === 'profiler-confirmed'
      ? 'Backed by profiler-confirmed runtime data'
      : 'Backed by static analysis estimate only';

  return {
    ruleId: spec.ruleId,
    title: spec.title,
    strategyTitle: spec.title,
    category: spec.category,
    rationale: spec.rationale,
    explanation: `${spec.rationale} (${evidenceLabel}).`,
    expectedComplexityDelta: spec.expectedComplexityDelta,
    priorityScore: ctx.priorityScore,
    confidence: ctx.confidence,
    evidenceSource: ctx.evidenceSource,
    assumptions: spec.assumptions,
    behaviorPreservationNotes: spec.behaviorPreservationNotes,
    edgeCaseWarnings: spec.edgeCaseWarnings,
    editPreview: spec.editPreview,
    correctnessStatus: 'unverified',
    correctnessDetails:
      'Not yet executed against tests; inspect the diff preview and behavior notes before applying.',
  };
}

const OPTIMIZATION_RULES: readonly OptimizationRule[] = [
  {
    ruleId: 'py-opt-genexpr-aggregate',
    languages: ['python'],
    matches: (f) =>
      f.category === 'memory-allocation' &&
      f.title.includes('Unnecessary list allocation inside'),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-genexpr-aggregate',
        title: 'Convert list comprehension inside aggregate to generator expression',
        category: 'memory',
        rationale:
          'Streaming elements lazily into sum/any/all/min/max avoids allocating an O(n) intermediate list.',
        expectedComplexityDelta: 'Space: O(n) -> O(1) auxiliary',
        assumptions: ['Inner comprehension does not require eager full-list materialization.'],
        behaviorPreservationNotes: [
          'Preserves exact aggregate return values for sum, any, all, min, and max.',
          'For any()/all(), short-circuiting skips evaluating remaining elements once the result is known.',
        ],
        edgeCaseWarnings: [
          'Do not apply if later iterations produce side effects or exceptions relied upon before short-circuiting.',
        ],
        editPreview: buildGeneratorExprPreview(ctx),
      }),
  },
  {
    ruleId: 'py-opt-unmemoized-recursion',
    languages: ['python'],
    matches: (f) =>
      f.category === 'recursion' &&
      f.title.includes('Unmemoized branching recursion'),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-unmemoized-recursion',
        title: 'Memoize overlapping recursive subproblems with @functools.lru_cache',
        category: 'algorithmic',
        rationale:
          'Caching recursive return values eliminates exponential re-evaluation of identical subproblems.',
        expectedComplexityDelta: 'Time: O(2^n) -> O(n) for overlapping subproblems',
        assumptions: [
          'Function is pure/deterministic with respect to its arguments.',
          'Arguments are hashable.',
        ],
        behaviorPreservationNotes: [
          'Preserves exact return values for pure recursive functions.',
          'Avoids rewriting function body control flow.',
        ],
        edgeCaseWarnings: [
          'Raises TypeError if arguments are unhashable (e.g. list or dict).',
          'Using maxsize=None retains cached entries for process lifetime; set a bounded maxsize if inputs are unbounded.',
          'Not valid if callers depend on side effects executing on repeated calls.',
        ],
        editPreview: buildMemoizationPreview(ctx),
      }),
  },
  {
    ruleId: 'py-opt-set-lookup',
    languages: ['python'],
    matches: (f) =>
      f.category === 'inefficient-lookup' &&
      (f.title.includes('membership') || f.title.includes('Linear container method')),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-set-lookup',
        title: 'Pre-index lookup collection into a set/dict before loop',
        category: 'data-structure',
        rationale:
          'Replacing repeated O(n) linear scans inside a loop with O(1) average hash-table lookups reduces quadratic total lookup cost.',
        expectedComplexityDelta: 'Lookup: O(n) -> O(1) average; Total: O(m * n) -> O(m + n)',
        assumptions: [
          'Lookup target elements are hashable.',
          'Target container is not mutated inside the loop.',
        ],
        behaviorPreservationNotes: [
          'Preserves boolean membership outcomes (`in` / `not in`) for hashable elements.',
        ],
        edgeCaseWarnings: [
          'Fails with TypeError if elements are unhashable (e.g. nested lists or dicts).',
          'Converting to a set allocates O(n) memory and drops ordering/duplicate counts (use dict/Counter for index or count tracking).',
          'Unsafe if the original list is modified inside the loop body.',
        ],
        editPreview: buildSetLookupPreview(ctx),
      }),
  },
  {
    ruleId: 'py-opt-deque-queue',
    languages: ['python'],
    matches: (f) =>
      f.category === 'inefficient-lookup' && f.title.includes('Front-of-list'),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-deque-queue',
        title: 'Replace front-of-list .insert(0)/.pop(0) with collections.deque',
        category: 'data-structure',
        rationale:
          'Python list operations at index 0 shift O(n) elements; deque provides O(1) appendleft/popleft.',
        expectedComplexityDelta: 'Per operation: O(n) -> O(1); Loop: O(n^2) -> O(n)',
        assumptions: ['Random O(1) middle indexing is not required on the queue container.'],
        behaviorPreservationNotes: [
          'Preserves FIFO/LIFO queue ordering with identical elements.',
        ],
        edgeCaseWarnings: [
          'deque slicing (`q[a:b]`) is unsupported and middle indexing (`q[i]`) is O(n).',
          'Callers checking `isinstance(x, list)` would observe `collections.deque` instead.',
        ],
        editPreview: buildGenericBlockPreview(
          ctx,
          'Use `from collections import deque` and `.popleft()` / `.appendleft()`'
        ),
      }),
  },
  {
    ruleId: 'py-opt-string-join',
    languages: ['python'],
    matches: (f) =>
      f.category === 'memory-allocation' &&
      f.title.includes('Repeated string concatenation'),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-string-join',
        title: 'Accumulate string fragments in a list and join once with "".join(...)',
        category: 'memory',
        rationale:
          'Strings are immutable; accumulating parts in a list and joining once avoids repeated reallocation and copying.',
        expectedComplexityDelta: 'Worst-case copying: O(n^2) -> O(n)',
        assumptions: ['The accumulated string is only consumed after the loop completes.'],
        behaviorPreservationNotes: [
          'Produces the exact same final string value as repeated `+=`.',
        ],
        edgeCaseWarnings: [
          'Not equivalent if the string variable is read, sliced, or aliased inside the loop before completion.',
        ],
        editPreview: buildStringJoinPreview(ctx),
      }),
  },
  {
    ruleId: 'py-opt-repeated-call-cache',
    languages: ['python'],
    matches: (f) =>
      f.category === 'repeated-computation' && f.title.startsWith('Repeated call '),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-repeated-call-cache',
        title: 'Reuse result of repeated identical function call in a local variable',
        category: 'algorithmic',
        rationale:
          'Calling the same pure function multiple times with an unchanged argument repeats work unnecessarily.',
        expectedComplexityDelta: 'Eliminates redundant repeated calls within the function',
        assumptions: [
          'The callee is deterministic/pure.',
          'The argument is not mutated between call sites.',
        ],
        behaviorPreservationNotes: [
          'Preserves output when the function returns the same value and has no required side effects.',
        ],
        edgeCaseWarnings: [
          'Unsafe if the callee mutates state, performs I/O, reads time/randomness, or if the argument is mutated between calls.',
        ],
        editPreview: buildGenericBlockPreview(
          ctx,
          'Bind the first call result to a local variable and reuse it here if the callee is pure',
          {
            original: 'first = compute(x)\nsecond = compute(x)',
            suggested: 'cached = compute(x)\nfirst = cached\nsecond = cached',
          }
        ),
      }),
  },
  {
    ruleId: 'py-opt-loop-hoist',
    languages: ['python'],
    matches: (f) =>
      (f.category === 'repeated-computation' && !f.title.startsWith('Repeated call ')) ||
      (f.category === 'inefficient-algorithm' && f.title.includes('Repeated `sorted()`')),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-loop-hoist',
        title: 'Hoist loop-invariant computation outside the loop',
        category: 'loop-hoisting',
        rationale:
          'Computing invariant expressions (regex compilation, sorting, or pure aggregates) once before the loop avoids O(k) redundant work.',
        expectedComplexityDelta: 'Eliminates repeated O(m) / O(m log m) work per iteration',
        assumptions: [
          'Inputs to the hoisted expression are not mutated inside the loop.',
          'The expression has no per-iteration side effects.',
        ],
        behaviorPreservationNotes: [
          'Preserves result values when the expression is pure and inputs remain constant across iterations.',
        ],
        edgeCaseWarnings: [
          'Verify aliased references do not mutate the underlying collection during iteration.',
          'If the loop runs 0 times, hoisting eagerly evaluates the expression once before checking the loop condition.',
        ],
        editPreview: buildLoopHoistPreview(ctx),
      }),
  },
  {
    ruleId: 'py-opt-builtin-sort',
    languages: ['python'],
    matches: (f) =>
      f.category === 'inefficient-algorithm' && f.title.includes('Quadratic swap-based sorting'),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-builtin-sort',
        title: "Replace manual quadratic swap sort with Python's built-in Timsort (.sort() / sorted())",
        category: 'algorithmic',
        rationale:
          "Python's C-implemented Timsort runs in O(n log n) worst-case time and adapts to partially sorted runs.",
        expectedComplexityDelta: 'Time: O(n^2) -> O(n log n)',
        assumptions: ['Elements support standard `<` ordering comparisons.'],
        behaviorPreservationNotes: [
          'Timsort is stable and produces the same sorted order as standard ascending swap sorts.',
        ],
        edgeCaseWarnings: [
          'Use `arr.sort()` to preserve in-place mutation of `arr`, or `sorted(arr)` if callers expect a new list.',
          'Verify custom comparison direction if the original loop sorted descending or used a custom key.',
        ],
        editPreview: buildBuiltinSortPreview(ctx),
      }),
  },
  {
    ruleId: 'py-opt-deepcopy-avoidance',
    languages: ['python'],
    matches: (f) =>
      f.category === 'memory-allocation' && f.title.includes('Deep copy'),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-deepcopy-avoidance',
        title: 'Avoid copy.deepcopy() inside loop; use shallow copy or immutable structures',
        category: 'memory',
        rationale:
          'Deep-copying recursively duplicates entire object graphs every iteration; copying only mutated top-level containers cuts allocation overhead.',
        expectedComplexityDelta: 'Per iteration: O(graph_size) -> O(1) / O(k) for shallow copy',
        assumptions: ['Nested sub-objects do not require independent mutation per iteration.'],
        behaviorPreservationNotes: [
          'Preserves output only when nested elements are read-only or explicitly cloned on write.',
        ],
        edgeCaseWarnings: [
          'Replacing `deepcopy` with `.copy()` shares nested mutable objects (lists/dicts); mutating nested objects will affect all iterations.',
        ],
        editPreview: buildGenericBlockPreview(
          ctx,
          'Replace `copy.deepcopy(obj)` with shallow `.copy()` or copy only the mutated sub-field'
        ),
      }),
  },
  {
    ruleId: 'py-opt-nested-loop-index',
    languages: ['python'],
    matches: (f) => f.category === 'nested-loop',
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-nested-loop-index',
        title: 'Index inner collection or vectorize nested loop',
        category: 'algorithmic',
        rationale:
          'Restructuring nested scans around a hash index (`dict`/`set`), prefix sum, or vectorized operation avoids O(n^k) scaling.',
        expectedComplexityDelta: 'Potential O(n^2) -> O(n) depending on join/aggregation semantics',
        assumptions: ['Inner loop performs matching, grouping, or aggregable arithmetic rather than irreducible pair output.'],
        behaviorPreservationNotes: [
          'Output equivalence depends on whether every `(i, j)` pair is strictly required in output.',
        ],
        edgeCaseWarnings: [
          'If the algorithm genuinely outputs all O(n^2) pairs (e.g. dense matrix), asymptotic time cannot drop below output size; focus on memory locality or C/NumPy vectorization.',
        ],
        editPreview: buildGenericBlockPreview(
          ctx,
          'Consider pre-indexing inner data in a dict/set or batching arithmetic'
        ),
      }),
  },
  {
    ruleId: 'py-opt-divide-conquer-slicing',
    languages: ['python'],
    matches: (f) =>
      f.category === 'recursion' && f.title.includes('with list slicing'),
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-divide-conquer-slicing',
        title: 'Pass `(low, high)` index bounds instead of slicing sublists recursively',
        category: 'memory',
        rationale:
          'Passing index boundaries eliminates O(n log n) temporary slice copies across recursion levels.',
        expectedComplexityDelta: 'Slice allocations: O(n log n) -> O(1) index views',
        assumptions: ['Recursive helper can accept `(arr, low, high)` bounds.'],
        behaviorPreservationNotes: [
          'Preserves divide-and-conquer output while reducing temporary list allocations.',
        ],
        edgeCaseWarnings: [
          'Off-by-one boundary errors (`mid` inclusive vs exclusive) must be verified with unit tests.',
        ],
        editPreview: buildGenericBlockPreview(
          ctx,
          'Refactor slice arguments `arr[:mid]` / `arr[mid:]` into index bounds `(low, mid)` / `(mid, high)`'
        ),
      }),
  },
  {
    ruleId: 'py-opt-reduce-cyclomatic',
    languages: ['python'],
    matches: (f) => f.category === 'high-complexity',
    build: (ctx) =>
      makeSuggestion(ctx, {
        ruleId: 'py-opt-reduce-cyclomatic',
        title: 'Simplify control flow with guard clauses, dispatch tables, or helper extraction',
        category: 'structure',
        rationale:
          'Splitting dense branching into early returns or dict-based dispatch improves readability, branch predictability, and maintainability.',
        expectedComplexityDelta: 'Control-flow branching reduction (maintainability metric)',
        assumptions: ['Branches have independent preconditions or map cleanly by key/type.'],
        behaviorPreservationNotes: [
          'Early-return guard clauses and extracted helpers preserve behavior when branch evaluation order is maintained.',
        ],
        edgeCaseWarnings: [
          'Check for overlapping conditions where earlier `if` branches must still take precedence over later `elif` branches.',
          'High cyclomatic complexity alone does not imply high runtime cost.',
        ],
        editPreview: buildGenericBlockPreview(
          ctx,
          'Extract cohesive branch blocks into helpers or use early-exit guard clauses',
          {
            original:
              'if cond_a:\n    if cond_b:\n        if cond_c:\n            return process(data)',
            suggested:
              'if not cond_a:\n    return None\nif not cond_b:\n    return None\nif not cond_c:\n    return None\nreturn process(data)',
          }
        ),
      }),
  },
  {
    ruleId: 'py-opt-runtime-hotspot',
    languages: ['python'],
    matches: (f) =>
      f.correlation?.status === 'runtime-only' ||
      f.runtimeMetrics?.confirmedBottleneck === true,
    build: (ctx) => {
      const calls = ctx.finding.runtimeMetrics?.callCount;
      const isHighCallFreq = calls !== undefined && calls >= 100;
      return makeSuggestion(ctx, {
        ruleId: 'py-opt-runtime-hotspot',
        title: isHighCallFreq
          ? `Reduce high invocation count (${calls.toLocaleString()} calls) or cache pure results`
          : 'Optimize profiler-confirmed runtime hotspot (batching, caching, or I/O reduction)',
        category: ctx.finding.category === 'memory-allocation' ? 'memory' : 'algorithmic',
        rationale: isHighCallFreq
          ? `Measured ${calls.toLocaleString()} calls at runtime; batching work or memoizing repeated inputs directly lowers total call overhead.`
          : 'Profiler confirmed significant execution time or allocation in this function without a single-loop static trigger.',
        expectedComplexityDelta: 'Targeted reduction in call overhead or per-call work (verify via Phase 5 benchmark)',
        assumptions: [
          'Caller frequency or repeated arguments allow batching or caching.',
        ],
        behaviorPreservationNotes: [
          'Preserves program output when caching is restricted to pure functions or batching maintains ordering.',
        ],
        edgeCaseWarnings: [
          'Do not cache functions performing I/O, reading mutable global state, or relying on side effects.',
        ],
        editPreview: buildGenericBlockPreview(
          ctx,
          'Inspect hot callers / lines; batch operations or memoize repeated pure calls'
        ),
      });
    },
  },
];

function readSourceSafely(
  filePath: string,
  options: OptimizationEngineOptions | undefined,
  cache: Map<string, string | null>
): string | undefined {
  const resolved = path.resolve(filePath);
  if (options?.sourceByFile) {
    const provided = options.sourceByFile.get(filePath) ?? options.sourceByFile.get(resolved);
    if (provided !== undefined) {
      return provided;
    }
  }

  if (cache.has(resolved)) {
    return cache.get(resolved) ?? undefined;
  }

  if (options?.rootPath && !isPathInsideRoot(options.rootPath, resolved)) {
    cache.set(resolved, null);
    return undefined;
  }

  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      const text = fs.readFileSync(resolved, 'utf8');
      cache.set(resolved, text);
      return text;
    }
  } catch {
    // Ignore unreadable paths (e.g. synthetic test paths)
  }
  cache.set(resolved, null);
  return undefined;
}

/**
 * Generates deterministic, evidence-labeled optimization suggestions for
 * CostFindings without mutating input findings or fabricating runtime speedups.
 */
export function generateOptimizationSuggestions(
  findings: readonly CostFinding[],
  options?: OptimizationEngineOptions
): CostFinding[] {
  const fileCache = new Map<string, string | null>();

  return findings.map((finding) => {
    const { evidenceSource, priorityScore, confidence } = computeEvidenceAndPriority(finding);
    const matchingRule = OPTIMIZATION_RULES.find(
      (rule) => rule.languages.includes(finding.language) && rule.matches(finding)
    );

    if (!matchingRule) {
      return {
        ...finding,
        optimization: undefined,
      };
    }

    const sourceText = readSourceSafely(finding.filePath, options, fileCache);
    const optimization = matchingRule.build({
      finding,
      sourceText,
      evidenceSource,
      priorityScore,
      confidence,
    });

    return {
      ...finding,
      optimization,
    };
  });
}

export interface CandidateApplicationResult {
  applied: boolean;
  candidateCode: string;
  reason?: string;
}

export interface PreparedCandidate {
  ok: boolean;
  candidateCode?: string;
  editPreview?: OptimizationEditPreview;
  reason?: string;
}

/**
 * Pure, non-mutating candidate code generator with path-containment and
 * source-slice verification. Never modifies user files on disk.
 */
export function prepareOptimizationCandidate(
  finding: CostFinding,
  sourceText: string,
  rootPath?: string
): PreparedCandidate {
  if (rootPath && !isPathInsideRoot(rootPath, finding.filePath)) {
    return {
      ok: false,
      reason: `Refusing to optimize file outside project root: ${finding.relativePath}`,
    };
  }

  const editPreview = finding.optimization?.editPreview;
  if (!editPreview) {
    return {
      ok: false,
      reason: `No concrete edit preview is available for finding "${finding.title}".`,
    };
  }

  const result = applyEditPreviewToSource(sourceText, editPreview);
  if (!result.applied) {
    return {
      ok: false,
      reason: result.reason,
    };
  }

  return {
    ok: true,
    candidateCode: result.candidateCode,
    editPreview,
  };
}

function insertImportIntoLines(lines: string[], importStmt: string): string[] {
  const escaped = importStmt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (lines.some((l) => new RegExp(`^\\s*${escaped}\\b`).test(l))) {
    return lines;
  }

  let insertIdx = 0;
  // Skip shebang / encoding comment
  while (insertIdx < lines.length && lines[insertIdx].startsWith('#')) {
    insertIdx++;
  }
  // Skip module docstring if present at top
  const firstTrimmed = lines[insertIdx]?.trim() ?? '';
  if (firstTrimmed.startsWith('"""') || firstTrimmed.startsWith("'''")) {
    const quote = firstTrimmed.slice(0, 3);
    if (firstTrimmed.length >= 6 && firstTrimmed.endsWith(quote)) {
      insertIdx++;
    } else {
      insertIdx++;
      while (insertIdx < lines.length && !lines[insertIdx].includes(quote)) {
        insertIdx++;
      }
      if (insertIdx < lines.length) {
        insertIdx++;
      }
    }
  }
  // Keep `from __future__ import ...` at top of module
  while (
    insertIdx < lines.length &&
    /^\s*from\s+__future__\s+import\b/.test(lines[insertIdx])
  ) {
    insertIdx++;
  }

  const next = lines.slice();
  next.splice(insertIdx, 0, importStmt);
  return next;
}

/**
 * Generates candidate file contents by applying an OptimizationEditPreview
 * to `sourceText` in memory without modifying any user file on disk.
 */
export function applyEditPreviewToSource(
  sourceText: string,
  preview: OptimizationEditPreview
): CandidateApplicationResult {
  const { lines, eol } = getLinesAndEol(sourceText);
  const startLine = preview.targetRange.start.line;
  const endLine = preview.targetRange.end.line;

  if (startLine < 1 || endLine < startLine || endLine > lines.length) {
    return {
      applied: false,
      candidateCode: sourceText,
      reason: `Target range lines ${startLine}-${endLine} are out of bounds for file (${lines.length} lines).`,
    };
  }

  const currentSlice = lines.slice(startLine - 1, endLine).join('\n');
  const expectedSlice = preview.originalSnippet.replace(/\r\n/g, '\n');
  if (currentSlice !== expectedSlice) {
    return {
      applied: false,
      candidateCode: sourceText,
      reason:
        'Source code in the target range has changed since CostLens analyzed this file. Re-run Analyze Code before applying.',
    };
  }

  const replacementLines = preview.suggestedSnippet.split(/\r?\n/);
  let updatedLines = [
    ...lines.slice(0, startLine - 1),
    ...replacementLines,
    ...lines.slice(endLine),
  ];

  if (preview.requiredImport) {
    updatedLines = insertImportIntoLines(updatedLines, preview.requiredImport);
  }

  return {
    applied: true,
    candidateCode: updatedLines.join(eol),
  };
}

/**
 * Orders findings that carry optimization suggestions with profiler-confirmed
 * runtime bottlenecks first, followed by priorityScore descending and severity.
 */
export function rankOptimizationFindings(findings: readonly CostFinding[]): CostFinding[] {
  return findings
    .filter((f): f is CostFinding & { optimization: OptimizationSuggestion } => Boolean(f.optimization))
    .slice()
    .sort((a, b) => {
      const aConfirmed = a.optimization.evidenceSource === 'profiler-confirmed' ? 0 : 1;
      const bConfirmed = b.optimization.evidenceSource === 'profiler-confirmed' ? 0 : 1;
      if (aConfirmed !== bConfirmed) {
        return aConfirmed - bConfirmed;
      }
      if (b.optimization.priorityScore !== a.optimization.priorityScore) {
        return b.optimization.priorityScore - a.optimization.priorityScore;
      }
      const sevDiff = SEVERITY_BASE_SCORE[b.severity] - SEVERITY_BASE_SCORE[a.severity];
      if (sevDiff !== 0) {
        return sevDiff;
      }
      const fileDiff = a.relativePath.localeCompare(b.relativePath);
      if (fileDiff !== 0) {
        return fileDiff;
      }
      return a.range.start.line - b.range.start.line;
    });
}
