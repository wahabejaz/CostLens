import { SourceRange } from './findings';

export interface PythonTokenMask {
  /** Same length as input; strings and comments are replaced with spaces, preserving newlines. */
  codeOnly: string;
}

/**
 * Masks Python string literals (single, double, triple-quoted, raw/f-strings) and
 * `#` comments with spaces while preserving character offsets and newlines so
 * structural/identifier analysis never alters literals or comments.
 */
export function maskPythonStringsAndComments(source: string): PythonTokenMask {
  const out = source.split('');
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
        out[i] = ' ';
        i++;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      // Mask optional Python string prefix (r, u, b, f, rf, fr, rb, br) when not part of an identifier
      let prefixLen = 0;
      if (i >= 2 && /^(?:rf|fr|rb|br)$/i.test(source.slice(i - 2, i))) {
        const beforePrefix = i >= 3 ? source[i - 3] : '';
        if (!beforePrefix || !/[A-Za-z0-9_]/.test(beforePrefix)) {
          prefixLen = 2;
        }
      } else if (i >= 1 && /^[rubf]$/i.test(source[i - 1])) {
        const beforePrefix = i >= 2 ? source[i - 2] : '';
        if (!beforePrefix || !/[A-Za-z0-9_]/.test(beforePrefix)) {
          prefixLen = 1;
        }
      }
      for (let p = 1; p <= prefixLen; p++) {
        out[i - p] = ' ';
      }

      const triple = source.slice(i, i + 3) === ch.repeat(3);
      const quote = triple ? ch.repeat(3) : ch;
      const qLen = quote.length;
      for (let k = 0; k < qLen; k++) {
        out[i + k] = ' ';
      }
      i += qLen;
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          if (source[i] !== '\n' && source[i] !== '\r') {
            out[i] = ' ';
          }
          if (source[i + 1] !== '\n' && source[i + 1] !== '\r') {
            out[i + 1] = ' ';
          }
          i += 2;
          continue;
        }
        if (source.slice(i, i + qLen) === quote) {
          for (let k = 0; k < qLen; k++) {
            out[i + k] = ' ';
          }
          i += qLen;
          break;
        }
        if (source[i] !== '\n' && source[i] !== '\r') {
          out[i] = ' ';
        }
        i++;
      }
      continue;
    }

    i++;
  }

  return { codeOnly: out.join('') };
}

function countBracketDelta(maskedLine: string): number {
  let delta = 0;
  for (const ch of maskedLine) {
    if (ch === '(' || ch === '[' || ch === '{') {
      delta++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      delta--;
    }
  }
  return delta;
}

export interface LoopBlockLocation {
  startLine: number;
  endLine: number;
  hasElseClause: boolean;
}

/**
 * Finds the enclosing Python `for` / `async for` / `while` block using masked
 * strings/comments and bracket-continuation tracking, and detects trailing `else:` clauses.
 */
export function findEnclosingLoopBlock(
  sourceText: string,
  targetLine1Based: number
): LoopBlockLocation | undefined {
  const lines = sourceText.split(/\r?\n/);
  const maskedLines = maskPythonStringsAndComments(sourceText).codeOnly.split(/\r?\n/);
  const idx = Math.min(targetLine1Based - 1, lines.length - 1);
  if (idx < 0) {
    return undefined;
  }

  const targetIndent = (/^(\s*)/.exec(lines[idx])?.[1] ?? '').length;
  let loopStartIdx = -1;
  for (let i = idx - 1; i >= 0; i--) {
    const trimmed = maskedLines[i]?.trim() ?? '';
    if (!trimmed) {
      continue;
    }
    const indent = (/^(\s*)/.exec(lines[i])?.[1] ?? '').length;
    if (indent < targetIndent && /^(?:async\s+for|for|while)\b/.test(trimmed)) {
      loopStartIdx = i;
      break;
    }
    if (indent < targetIndent && /^(?:async\s+def|def|class)\b/.test(trimmed)) {
      break;
    }
  }

  if (loopStartIdx === -1) {
    return undefined;
  }

  const headerIndent = (/^(\s*)/.exec(lines[loopStartIdx])?.[1] ?? '').length;
  let bracketDepth = countBracketDelta(maskedLines[loopStartIdx] ?? '');
  let endIdx = loopStartIdx;
  let hasElseClause = false;

  for (let i = loopStartIdx + 1; i < lines.length; i++) {
    const maskedLine = maskedLines[i] ?? '';
    const trimmedCode = maskedLine.trim();
    const rawTrimmed = lines[i].trim();

    if (bracketDepth > 0) {
      bracketDepth += countBracketDelta(maskedLine);
      endIdx = i;
      continue;
    }

    if (!rawTrimmed || !trimmedCode) {
      // Blank or comment-only line; keep scanning to see if body continues
      continue;
    }

    const indent = (/^(\s*)/.exec(lines[i])?.[1] ?? '').length;
    if (indent <= headerIndent) {
      if (indent === headerIndent && /^else\s*:/.test(trimmedCode)) {
        hasElseClause = true;
      }
      break;
    }
    bracketDepth += countBracketDelta(maskedLine);
    endIdx = i;
  }

  return {
    startLine: loopStartIdx + 1,
    endLine: endIdx + 1,
    hasElseClause,
  };
}

/**
 * Extracts loop header target variable names (e.g. `i` from `for i in ...` or
 * `k, v` from `for k, v in ...`).
 */
export function extractLoopTargetVars(maskedSnippet: string): Set<string> {
  const vars = new Set<string>();
  const lines = maskedSnippet.split(/\r?\n/);
  for (const line of lines) {
    const forMatch = /^\s*(?:async\s+)?for\s+(.+?)\s+in\s+/.exec(line);
    if (forMatch) {
      const idMatches = forMatch[1].matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g);
      for (const m of idMatches) {
        vars.add(m[1]);
      }
    }
  }
  return vars;
}

const MUTATING_METHODS = new Set([
  'append',
  'extend',
  'insert',
  'pop',
  'remove',
  'clear',
  'sort',
  'reverse',
  'update',
  'add',
  'discard',
  'setdefault',
]);

/**
 * Collects variable names assigned, augmented, deleted, or mutated via common
 * in-place container methods within masked Python code.
 */
export function collectAssignedOrMutatedVars(maskedSnippet: string): Set<string> {
  const mutated = new Set<string>();
  const lines = maskedSnippet.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    // Target of `for <target> in ...`
    const forMatch = /^(?:async\s+)?for\s+(.+?)\s+in\s+/.exec(trimmed);
    if (forMatch) {
      for (const m of forMatch[1].matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
        mutated.add(m[1]);
      }
    }

    // Augmented assignment: `x += ...` or `x[i] += ...`
    const augMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[[^\]]*\])?\s*[+\-*/%&|^@<>]{1,2}=/.exec(trimmed);
    if (augMatch) {
      mutated.add(augMatch[1]);
    }

    // Plain assignment (excluding `==`): `a = ...` or `a, b = ...` or `a[i] = ...`
    const assignMatch = /^([A-Za-z_][A-Za-z0-9_,\s()\[\]]*?)\s*=(?!=)/.exec(trimmed);
    if (assignMatch) {
      const lhs = assignMatch[1];
      // Extract root identifiers (ignore subscript index variables inside [...])
      const noSubscripts = lhs.replace(/\[[^\]]*\]/g, '');
      for (const m of noSubscripts.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
        mutated.add(m[1]);
      }
    }

    // `del x` or `del x[i]`
    const delMatch = /^del\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    if (delMatch) {
      mutated.add(delMatch[1]);
    }

    // In-place mutating method calls: `x.append(...)`
    for (const callMatch of trimmed.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      if (MUTATING_METHODS.has(callMatch[2])) {
        mutated.add(callMatch[1]);
      }
    }
  }

  return mutated;
}

const PYTHON_KEYWORDS_AND_BUILTINS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
  'sorted',
  'sum',
  'min',
  'max',
  'any',
  'all',
  'set',
  'frozenset',
  'len',
  're',
  'compile',
  'key',
  'reverse',
]);

/**
 * Collects referenced free variable names inside a Python expression, ignoring
 * attribute names (`.attr`), keyword argument names (`reverse=`), strings, and builtins.
 */
export function extractReferencedIdentifiers(expr: string): Set<string> {
  const masked = maskPythonStringsAndComments(expr).codeOnly;
  const refs = new Set<string>();
  const rx = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(masked)) !== null) {
    const name = match[1];
    const prevChar = match.index > 0 ? masked[match.index - 1] : '';
    if (prevChar === '.') {
      continue;
    }
    const after = masked.slice(match.index + name.length);
    if (/^\s*=(?!=)/.test(after)) {
      // Keyword argument name like `reverse=True`
      continue;
    }
    if (!PYTHON_KEYWORDS_AND_BUILTINS.has(name)) {
      refs.add(name);
    }
  }
  return refs;
}

/**
 * Replaces exact occurrences of `expr` in code tokens only (never inside strings or comments).
 */
export function replaceExpressionInCodeOnly(
  snippet: string,
  expr: string,
  replacement: string
): string {
  const masked = maskPythonStringsAndComments(snippet).codeOnly;
  const maskedExpr = maskPythonStringsAndComments(expr).codeOnly;
  if (!expr) {
    return snippet;
  }
  const positions: number[] = [];
  let searchFrom = 0;
  while (searchFrom < masked.length) {
    const idx = masked.indexOf(maskedExpr, searchFrom);
    if (idx === -1) {
      break;
    }
    if (snippet.slice(idx, idx + expr.length) === expr) {
      const before = idx > 0 ? masked[idx - 1] : '';
      const after = idx + expr.length < masked.length ? masked[idx + expr.length] : '';
      if (!/[A-Za-z0-9_.]/.test(before) && !/[A-Za-z0-9_(]/.test(after)) {
        positions.push(idx);
      } else if (expr.endsWith(')') && !/[A-Za-z0-9_.]/.test(before)) {
        positions.push(idx);
      }
    }
    searchFrom = idx + expr.length;
  }

  if (positions.length === 0) {
    return snippet;
  }

  let out = '';
  let cursor = 0;
  for (const pos of positions) {
    out += snippet.slice(cursor, pos) + replacement;
    cursor = pos + expr.length;
  }
  out += snippet.slice(cursor);
  return out;
}

/**
 * Rewrites `x in container` / `x not in container` in non-header, non-subscript,
 * non-attribute code tokens only (preserving strings, comments, and `for ... in ...:`).
 */
export function rewriteMembershipInCodeOnly(
  loopSnippet: string,
  containerName: string,
  setName: string,
  eol: string
): { rewritten: string; replacements: number } {
  const lines = loopSnippet.split(/\r?\n/);
  const maskedLines = maskPythonStringsAndComments(loopSnippet).codeOnly.split(/\r?\n/);
  const rx = new RegExp(`\\b(not\\s+in|in)\\s+${containerName}\\b`, 'g');
  let replacements = 0;

  const updated = lines.map((rawLine, idx) => {
    const maskedLine = maskedLines[idx] ?? '';
    if (idx === 0 || /^\s*(?:async\s+)?for\b/.test(maskedLine)) {
      return rawLine;
    }

    const edits: Array<{ start: number; end: number; text: string }> = [];
    let m: RegExpExecArray | null;
    rx.lastIndex = 0;
    while ((m = rx.exec(maskedLine)) !== null) {
      const endPos = m.index + m[0].length;
      const afterSlice = maskedLine.slice(endPos).trimStart();
      // Do not rewrite `container[...]` or `container.method(...)` or `container(...)`
      if (
        afterSlice.startsWith('[') ||
        afterSlice.startsWith('.') ||
        afterSlice.startsWith('(')
      ) {
        continue;
      }
      edits.push({
        start: m.index,
        end: endPos,
        text: `${m[1]} ${setName}`,
      });
    }

    if (edits.length === 0) {
      return rawLine;
    }
    replacements += edits.length;

    let result = '';
    let cursor = 0;
    for (const ed of edits) {
      result += rawLine.slice(cursor, ed.start) + ed.text;
      cursor = ed.end;
    }
    result += rawLine.slice(cursor);
    return result;
  });

  return { rewritten: updated.join(eol), replacements };
}

export interface LoopHoistSafetyResult {
  safe: boolean;
  reason?: string;
}

/**
 * Verifies whether hoisting `expr` out of `loopSnippet` preserves program behavior.
 */
export function analyzeLoopHoistSafety(
  loopSnippet: string,
  expr: string,
  hasElseClause: boolean
): LoopHoistSafetyResult {
  if (hasElseClause) {
    return { safe: false, reason: 'Loop has an `else:` clause; skipping automatic hoist.' };
  }
  const maskedLoop = maskPythonStringsAndComments(loopSnippet).codeOnly;
  const loopLines = maskedLoop.split(/\r?\n/);
  const bodyOnly = loopLines.slice(1).join('\n');
  const mutatedInLoop = collectAssignedOrMutatedVars(maskedLoop);
  const loopTargets = extractLoopTargetVars(maskedLoop);
  const refs = extractReferencedIdentifiers(expr);

  for (const ref of refs) {
    if (loopTargets.has(ref) || mutatedInLoop.has(ref)) {
      return {
        safe: false,
        reason: `Expression references '${ref}' which varies or is mutated inside the loop.`,
      };
    }
  }

  // If hoisting `sorted(...)`, ensure the assigned variable is not mutated in the loop (aliasing hazard)
  if (expr.startsWith('sorted(')) {
    for (const line of bodyOnly.split(/\r?\n/)) {
      const assignIdx = line.indexOf(expr);
      if (assignIdx !== -1) {
        const before = line.slice(0, assignIdx);
        const targetMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*$/.exec(before);
        if (targetMatch) {
          const assignedVar = targetMatch[1];
          const restOfBody = bodyOnly.replace(line, '');
          const restMutated = collectAssignedOrMutatedVars(restOfBody);
          if (restMutated.has(assignedVar)) {
            return {
              safe: false,
              reason: `Sorted result '${assignedVar}' is mutated in the loop; hoisting would alias one list across iterations.`,
            };
          }
        }
      }
    }
  }

  return { safe: true };
}

export interface SwapSortSafetyResult {
  safe: boolean;
  arrayName?: string;
  descending?: boolean;
  reason?: string;
}

/**
 * Validates that a nested swap-sort snippet is a pure full-list adjacent bubble/insertion
 * swap sort with no custom keys, sub-range bounds, secondary mutations, or side effects.
 */
export function analyzeSwapSortSafety(snippet: string): SwapSortSafetyResult {
  const masked = maskPythonStringsAndComments(snippet).codeOnly;
  const lines = masked
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 4 || lines.length > 7) {
    return {
      safe: false,
      reason: 'Nested swap loop contains extra statements or structure beyond a pure adjacent swap sort.',
    };
  }

  const swapLine = lines.find((l) =>
    /^([A-Za-z_][A-Za-z0-9_]*)\s*\[([^\]]+)\]\s*,\s*\1\s*\[([^\]]+)\]\s*=\s*\1\s*\[\3\]\s*,\s*\1\s*\[\2\]$/.test(
      l
    )
  );
  if (!swapLine) {
    return {
      safe: false,
      reason: 'Could not verify pure single-array adjacent swap pattern.',
    };
  }

  const swapMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\[/.exec(swapLine)!;
  const arrayName = swapMatch[1];

  // Check loop headers: must start at 0 (not partial sub-range)
  const forHeaders = lines.filter((l) => /^(?:async\s+)?for\b/.test(l));
  if (forHeaders.length !== 2) {
    return { safe: false, reason: 'Expected exactly 2 nested `for` loops for swap-sort replacement.' };
  }
  for (const hdr of forHeaders) {
    const rangeMatch = /\brange\s*\(([^)]+)\)/.exec(hdr);
    if (!rangeMatch) {
      return { safe: false, reason: 'Non-range loop bounds cannot be safely converted to `.sort()`.' };
    }
    const args = rangeMatch[1].split(',').map((a) => a.trim());
    if (args.length >= 2 && args[0] !== '0') {
      return {
        safe: false,
        reason: `Loop starts at non-zero index (${args[0]}); replacing with \`${arrayName}.sort()\` would sort elements outside the subrange.`,
      };
    }
  }

  // Must have a single `if` comparing arr[idx] > arr[idx2] (or <) without subscripts/calls
  const ifLines = lines.filter((l) => /^if\b/.test(l));
  if (ifLines.length !== 1) {
    return { safe: false, reason: 'Expected a single comparison `if` statement.' };
  }
  const cmpRx = new RegExp(
    `^if\\s+${arrayName}\\s*\\[[^\\]]+\\]\\s*([<>])\\s*${arrayName}\\s*\\[[^\\]]+\\]\\s*:$`
  );
  const cmpMatch = cmpRx.exec(ifLines[0]);
  if (!cmpMatch) {
    return {
      safe: false,
      reason: 'Comparison uses custom key, attribute, or nested subscript; verify manual `.sort(key=...)`.',
    };
  }

  // Reject any unexpected extra lines (e.g., swap counters, secondary swaps, print/break/else)
  const accounted = new Set([forHeaders[0], forHeaders[1], ifLines[0], swapLine]);
  if (lines.some((l) => !accounted.has(l))) {
    return {
      safe: false,
      reason: 'Loop contains additional statements (e.g., swap counters, flags, or side effects) that `.sort()` would omit.',
    };
  }

  return {
    safe: true,
    arrayName,
    descending: cmpMatch[1] === '<',
  };
}

/**
 * Checks whether a string variable accumulated with `+=` inside a loop is also
 * read, sliced, returned, or passed inside the loop body (in which case `''.join` changes semantics).
 */
export function isStringVarSafeForJoin(
  loopSnippet: string,
  varName: string,
  hasElseClause: boolean
): { safe: boolean; reason?: string } {
  if (hasElseClause) {
    return { safe: false, reason: 'Loop has an `else:` clause; skipping automatic join rewrite.' };
  }
  const maskedLines = maskPythonStringsAndComments(loopSnippet).codeOnly.split(/\r?\n/);
  const augLineRx = new RegExp(`^\\s*${varName}\\s*\\+=`);
  const idRx = new RegExp(`\\b${varName}\\b`);

  for (let i = 0; i < maskedLines.length; i++) {
    const line = maskedLines[i];
    if (i === 0) {
      if (idRx.test(line)) {
        return { safe: false, reason: `Loop header references '${varName}'.` };
      }
      continue;
    }
    if (/^\s*return\b/.test(line)) {
      return {
        safe: false,
        reason: `Loop contains early \`return\` before final \`"".join(...)\` would execute.`,
      };
    }
    if (augLineRx.test(line)) {
      const rhs = line.replace(augLineRx, '');
      if (idRx.test(rhs)) {
        return { safe: false, reason: `'${varName}' is referenced on RHS of \`+=\`.` };
      }
      continue;
    }
    if (idRx.test(line)) {
      return {
        safe: false,
        reason: `'${varName}' is read or aliased inside the loop before completion.`,
      };
    }
  }
  return { safe: true };
}

/**
 * Returns the 0-based line index where a module-level import should be inserted,
 * or `undefined` if `importStmt` is already present.
 */
export function findPythonImportInsertLine(
  lines: readonly string[],
  importStmt: string
): number | undefined {
  const escaped = importStmt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (lines.some((l) => new RegExp(`^\\s*${escaped}\\b`).test(l))) {
    return undefined;
  }

  let insertIdx = 0;
  while (insertIdx < lines.length && lines[insertIdx].startsWith('#')) {
    insertIdx++;
  }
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
  while (
    insertIdx < lines.length &&
    /^\s*from\s+__future__\s+import\b/.test(lines[insertIdx])
  ) {
    insertIdx++;
  }
  return insertIdx;
}

export interface LineDiffHunk {
  /** 1-based inclusive start line in original lines (or insertion line if deleteCount === 0) */
  startLine: number;
  /** Number of lines replaced/deleted from original (0 for pure insertion) */
  deleteCount: number;
  /** Replacement lines */
  replacementLines: string[];
}

/**
 * Computes minimal line-level hunks between `originalText` and `editedText`
 * (using common prefix/suffix trimming + Myers-free LCS on bounded slices)
 * so custom candidate edits apply targeted WorkspaceEdits instead of full-file replacement.
 */
export function computeMinimalLineDiffHunks(
  originalText: string,
  editedText: string
): LineDiffHunk[] {
  const origLines = originalText.split(/\r?\n/);
  const editLines = editedText.split(/\r?\n/);

  let prefix = 0;
  while (
    prefix < origLines.length &&
    prefix < editLines.length &&
    origLines[prefix] === editLines[prefix]
  ) {
    prefix++;
  }

  let origEnd = origLines.length - 1;
  let editEnd = editLines.length - 1;
  while (
    origEnd >= prefix &&
    editEnd >= prefix &&
    origLines[origEnd] === editLines[editEnd]
  ) {
    origEnd--;
    editEnd--;
  }

  if (prefix > origEnd && prefix > editEnd) {
    return [];
  }

  const origMid = origLines.slice(prefix, origEnd + 1);
  const editMid = editLines.slice(prefix, editEnd + 1);

  // If middle slice is huge, emit a single bounded hunk covering only the changed middle region
  if (origMid.length * editMid.length > 250000) {
    return [
      {
        startLine: prefix + 1,
        deleteCount: origMid.length,
        replacementLines: editMid,
      },
    ];
  }

  // Standard DP LCS over middle lines to split unrelated top/bottom edits (e.g. import + function body)
  const m = origMid.length;
  const n = editMid.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (origMid[i] === editMid[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const hunks: LineDiffHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && origMid[i] === editMid[j]) {
      i++;
      j++;
      continue;
    }
    const hunkOrigStart = i;
    const hunkEditStart = j;
    while (i < m || j < n) {
      if (i < m && j < n && origMid[i] === editMid[j]) {
        break;
      }
      if (i < m && (j >= n || dp[i + 1][j] >= dp[i][j + 1])) {
        i++;
      } else {
        j++;
      }
    }
    hunks.push({
      startLine: prefix + hunkOrigStart + 1,
      deleteCount: i - hunkOrigStart,
      replacementLines: editMid.slice(hunkEditStart, j),
    });
  }

  return hunks;
}

export function isCommentOnlyPreview(
  originalSnippet: string,
  suggestedSnippet: string
): boolean {
  const strip = (text: string) =>
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'))
      .join('\n');
  return strip(originalSnippet) === strip(suggestedSnippet);
}

export function buildLineRange(startLine: number, endLine: number, endColumn = 1): SourceRange {
  return {
    start: { line: startLine, column: 1 },
    end: { line: endLine, column: endColumn },
  };
}
