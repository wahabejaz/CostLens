import * as fs from 'fs';
import * as path from 'path';
import {
  ConfidenceLevel,
  FindingCategory,
  FindingSeverity,
  SourceRange,
} from '../../core/findings';
import { isPathInsideRoot, resolveSafePath } from '../../security/pathValidator';
import { runProcess } from '../../security/processRunner';
import { CppToolchainStatus } from '../toolManager';
import {
  normalizeComparePath,
  parseCompileCommandsJson,
  resolveMsvcEnv,
} from './cppBuildHelper';

export interface RawCppFunctionInfo {
  name: string;
  qualifiedName: string;
  range: SourceRange;
  loopCount: number;
  maxLoopDepth: number;
  conditionalCount: number;
  callCount: number;
  isRecursive: boolean;
  cyclomaticComplexity: number;
  estimatedTimeComplexity: string;
  estimatedSpaceComplexity: string;
  confidence: ConfidenceLevel;
  confidenceReason: string;
}

export interface RawCppFinding {
  language: 'cpp';
  filePath: string;
  functionName?: string;
  range: SourceRange;
  category: FindingCategory;
  severity: FindingSeverity;
  sourceTool: string;
  title: string;
  explanation: string;
  rationale: string;
  suggestedImprovement: string;
  staticMetrics: {
    isEstimate: true;
    timeComplexity?: string;
    spaceComplexity?: string;
    estimatedOperations?: string;
    loopNestingDepth?: number;
    cyclomaticComplexity?: number;
    confidence: ConfidenceLevel;
    confidenceReason: string;
  };
}

export interface RawCppFileResult {
  filePath: string;
  headerFlavor?: 'cpp' | 'c-like';
  classesCount: number;
  functions: RawCppFunctionInfo[];
  findings: RawCppFinding[];
  error?: string;
}

export interface CppStaticAnalysisRawResult {
  fileResults: RawCppFileResult[];
  limitations: string[];
}

/**
 * Distinguishes C++ headers from C-only `.h` headers by scanning for C++ syntax and STL includes.
 */
export function classifyCppHeaderFlavor(content: string): 'cpp' | 'c-like' {
  const cppSignals = [
    /\bnamespace\s+[A-Za-z_]/,
    /\bclass\s+[A-Za-z_]/,
    /\btemplate\s*</,
    /\bstd::/,
    /\bnullptr\b/,
    /\bconstexpr\b/,
    /\b(?:public|private|protected)\s*:/,
    /#\s*include\s*<(?:vector|string|iostream|map|unordered_map|set|unordered_set|algorithm|memory|array|span|optional|variant)>/,
  ];
  return cppSignals.some((rx) => rx.test(content)) ? 'cpp' : 'c-like';
}

/**
 * Masks comments and string/character literals with spaces while preserving newlines
 * so line numbers and brace positions remain exact.
 */
function stripCommentsAndStringsPreservingLines(source: string): string {
  const chars = source.split('');
  const n = chars.length;
  let i = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let quote: '"' | "'" | null = null;

  while (i < n) {
    const ch = chars[i];
    const next = i + 1 < n ? chars[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
      } else if (ch !== '\r') {
        chars[i] = ' ';
      }
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        inBlockComment = false;
        i += 2;
        continue;
      }
      if (ch !== '\n' && ch !== '\r') {
        chars[i] = ' ';
      }
      i++;
      continue;
    }

    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        if (chars[i + 1] !== '\n' && chars[i + 1] !== '\r') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
        }
        i += 2;
        continue;
      }
      if (ch === quote) {
        chars[i] = ' ';
        quote = null;
        i++;
        continue;
      }
      if (ch !== '\n' && ch !== '\r') {
        chars[i] = ' ';
      }
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      inLineComment = true;
      i += 2;
      continue;
    }

    if (ch === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      inBlockComment = true;
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      chars[i] = ' ';
      i++;
      continue;
    }

    i++;
  }

  return chars.join('');
}

interface ParsedBraceFn {
  name: string;
  qualifiedName: string;
  signatureText: string;
  startLine: number;
  endLine: number;
  bodyStartIdx: number;
  bodyEndIdx: number;
}

const CONTROL_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'else',
  'do',
  'return',
  'sizeof',
  'alignof',
  'decltype',
  'static_assert',
  'namespace',
]);

function computeLineNumber(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

function extractFunctionsFromMaskedSource(
  rawSource: string,
  maskedSource: string
): { functions: ParsedBraceFn[]; classesCount: number } {
  const functions: ParsedBraceFn[] = [];
  const classMatches = maskedSource.match(/\b(?:class|struct)\s+[A-Za-z_][A-Za-z0-9_]*\b/g);
  const classesCount = classMatches ? classMatches.length : 0;

  // Match function signatures ending with `{`, including trailing return types (`auto f(...) -> int`)
  const sigRegex =
    /(?:^|[\n;{}])\s*(?:template\s*<[^>{};]*>\s*)?(?:[\w:*&<>,\s]+?\s+)?([A-Za-z_~][A-Za-z0-9_]*(?:::[A-Za-z_~][A-Za-z0-9_]*)?)\s*\(([^()]*)\)\s*(?:const\s*)?(?:noexcept(?:\s*\([^)]*\))?\s*)?(?:override\s*)?(?:final\s*)?(?:->\s*[^{\n;]+)?\{/gm;

  let match: RegExpExecArray | null;
  while ((match = sigRegex.exec(maskedSource)) !== null) {
    const qualifiedName = match[1];
    const simpleName = qualifiedName.includes('::')
      ? qualifiedName.split('::').pop()!
      : qualifiedName;
    if (CONTROL_KEYWORDS.has(simpleName)) {
      continue;
    }

    const openBraceIdx = sigRegex.lastIndex - 1;
    let depth = 0;
    let closeBraceIdx = -1;
    for (let i = openBraceIdx; i < maskedSource.length; i++) {
      if (maskedSource[i] === '{') {
        depth++;
      } else if (maskedSource[i] === '}') {
        depth--;
        if (depth === 0) {
          closeBraceIdx = i;
          break;
        }
      }
    }

    if (closeBraceIdx === -1) {
      continue;
    }

    // Avoid matching nested lambdas inside already-extracted function bodies
    const alreadyInsideFn = functions.some(
      (f) => openBraceIdx > f.bodyStartIdx && closeBraceIdx < f.bodyEndIdx
    );
    if (alreadyInsideFn) {
      continue;
    }

    let sigStart = match.index;
    while (sigStart < openBraceIdx && /[\s;{}]/.test(maskedSource[sigStart])) {
      sigStart++;
    }
    const startLine = computeLineNumber(rawSource, sigStart);
    const endLine = computeLineNumber(rawSource, closeBraceIdx);
    const signatureText = rawSource.slice(sigStart, openBraceIdx).trim();

    functions.push({
      name: simpleName,
      qualifiedName,
      signatureText,
      startLine,
      endLine,
      bodyStartIdx: openBraceIdx,
      bodyEndIdx: closeBraceIdx,
    });
  }

  return { functions, classesCount };
}

function extractFunctionParametersText(signatureText: string, qualifiedName: string): string {
  const escapedQualified = qualifiedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(`(?:^|[^A-Za-z0-9_~:])${escapedQualified}\\s*\\(`);
  const match = headerRe.exec(signatureText);
  if (!match) {
    return '';
  }
  const openParenIdx = signatureText.indexOf('(', match.index);
  if (openParenIdx === -1) {
    return '';
  }

  let depth = 0;
  for (let i = openParenIdx; i < signatureText.length; i++) {
    const ch = signatureText[i];
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return signatureText.slice(openParenIdx + 1, i);
      }
    }
  }
  return '';
}

function splitTopLevelCppParams(paramsText: string): string[] {
  const masked = stripCommentsAndStringsPreservingLines(paramsText);
  const params: string[] = [];
  let angleDepth = 0;
  let parenDepth = 0;
  let start = 0;

  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '<') {
      angleDepth++;
    } else if (ch === '>' && angleDepth > 0) {
      angleDepth--;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
    } else if (ch === ',' && angleDepth === 0 && parenDepth === 0) {
      params.push(masked.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = masked.slice(start).trim();
  if (tail) {
    params.push(tail);
  }
  return params;
}

function hasTopLevelRefOrPointer(paramDecl: string): boolean {
  let angleDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < paramDecl.length; i++) {
    const ch = paramDecl[i];
    if (ch === '<') {
      angleDepth++;
    } else if (ch === '>' && angleDepth > 0) {
      angleDepth--;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
    } else if (ch === '=' && angleDepth === 0 && parenDepth === 0) {
      break;
    } else if ((ch === '&' || ch === '*') && angleDepth === 0 && parenDepth === 0) {
      return true;
    }
  }
  return false;
}

function stripDefaultValue(paramDecl: string): string {
  let angleDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < paramDecl.length; i++) {
    const ch = paramDecl[i];
    if (ch === '<') {
      angleDepth++;
    } else if (ch === '>' && angleDepth > 0) {
      angleDepth--;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
    } else if (ch === '=' && angleDepth === 0 && parenDepth === 0) {
      return paramDecl.slice(0, i).trim();
    }
  }
  return paramDecl.trim();
}

const LINEAR_STL_ALGO_REGEX =
  /(?:^|[^.\w>])(std::(?:find_if_not|find_if|find|count_if|count|search))\s*\(/g;

function estimateComplexityFromCppStats(opts: {
  maxLoopDepth: number;
  linearStlEffectiveDepth?: number;
  isRecursive: boolean;
  recursiveCallsCount: number;
  hasLogarithmicStep: boolean;
  hasSortCall: boolean;
}): { time: string; space: string; confidence: ConfidenceLevel; reason: string } {
  const stlDepth = opts.linearStlEffectiveDepth ?? 0;
  const effectiveDepth = Math.max(opts.maxLoopDepth, stlDepth);

  if (opts.isRecursive && opts.recursiveCallsCount >= 2) {
    return {
      time: 'O(2^n)',
      space: 'O(n)',
      confidence: 'medium',
      reason: 'Multiple recursive calls per invocation suggest exponential branching unless memoized.',
    };
  }
  if (effectiveDepth >= 3) {
    const stlEscalated = stlDepth >= 3 && opts.maxLoopDepth < effectiveDepth;
    return {
      time: `O(n^${effectiveDepth})`,
      space: 'O(1)',
      confidence: 'medium',
      reason: stlEscalated
        ? `Nested loops (depth ${opts.maxLoopDepth}) combined with an inner linear STL scan yield estimated O(n^${effectiveDepth}) scaling.`
        : `Static loop nesting depth ${effectiveDepth} detected; actual bound depends on runtime container sizes.`,
    };
  }
  if (effectiveDepth === 2) {
    const stlEscalated = stlDepth === 2 && opts.maxLoopDepth === 1;
    return {
      time: 'O(n^2)',
      space: 'O(1)',
      confidence: 'medium',
      reason: stlEscalated
        ? 'Linear STL scan (std::find/std::count/std::search) inside a loop yields quadratic scaling.'
        : 'Two nested loops detected; quadratic scaling assumed when bounds depend on input size.',
    };
  }
  if (opts.hasSortCall || (opts.isRecursive && opts.hasLogarithmicStep)) {
    return {
      time: 'O(n log n)',
      space: opts.isRecursive ? 'O(log n)' : 'O(1)',
      confidence: 'medium',
      reason: 'Sorting (`std::sort`) or halving recursion detected.',
    };
  }
  if (opts.maxLoopDepth === 1 && opts.hasLogarithmicStep) {
    return {
      time: 'O(log n)',
      space: 'O(1)',
      confidence: 'medium',
      reason: 'Loop updates index multiplicatively/divisively (binary-search style).',
    };
  }
  if (effectiveDepth === 1 || opts.isRecursive) {
    return {
      time: 'O(n)',
      space: opts.isRecursive ? 'O(n)' : 'O(1)',
      confidence: 'medium',
      reason:
        stlDepth === 1 && opts.maxLoopDepth === 0
          ? 'Linear STL scan (std::find/std::count/std::search) scales linearly with range length.'
          : 'Single loop or linear recursion detected.',
    };
  }
  return {
    time: 'O(1)',
    space: 'O(1)',
    confidence: 'high',
    reason: 'No loops or recursion detected in function body.',
  };
}

function makeLineRange(line: number, text: string): SourceRange {
  return {
    start: { line, column: 1 },
    end: { line, column: Math.max(2, text.length + 1) },
  };
}

function findMatchingLinesInRange(
  rawLines: string[],
  startLine: number,
  endLine: number
): Array<{ lineNum: number; text: string }> {
  const out: Array<{ lineNum: number; text: string }> = [];
  for (let l = startLine; l <= Math.min(endLine, rawLines.length); l++) {
    out.push({ lineNum: l, text: rawLines[l - 1] ?? '' });
  }
  return out;
}

/**
 * Deterministic C++ structural analyzer that extracts functions, complexity estimates,
 * and performance anti-patterns without requiring Clang/clang-tidy binaries.
 */
export function analyzeCppSourceStructurally(
  filePath: string,
  rawSource: string
): RawCppFileResult {
  const masked = stripCommentsAndStringsPreservingLines(rawSource);
  const rawLines = rawSource.split(/\r?\n/);
  const maskedLines = masked.split(/\r?\n/);
  const ext = path.extname(filePath).toLowerCase();
  const headerFlavor = ext === '.h' ? classifyCppHeaderFlavor(rawSource) : undefined;

  const { functions: parsedFns, classesCount } = extractFunctionsFromMaskedSource(
    rawSource,
    masked
  );

  const functions: RawCppFunctionInfo[] = [];
  const findings: RawCppFinding[] = [];

  for (const fn of parsedFns) {
    const bodyRaw = rawSource.slice(fn.bodyStartIdx, fn.bodyEndIdx + 1);
    const bodyMasked = masked.slice(fn.bodyStartIdx, fn.bodyEndIdx + 1);

    // Track brace-based loop depth and enclosing loop depth per line
    let loopCount = 0;
    let maxLoopDepth = 0;
    let maxLinearStlLoopDepth = 0;
    let hasTopLevelLinearStl = false;
    const braceLoopStack: boolean[] = [];
    let pendingLoopBrace = false;

    const fnLinesMasked = findMatchingLinesInRange(maskedLines, fn.startLine, fn.endLine);
    const fnLinesRaw = findMatchingLinesInRange(rawLines, fn.startLine, fn.endLine);
    const lineLoopDepths: number[] = new Array(fnLinesMasked.length).fill(0);

    let firstNestedLoopLine: number | undefined;

    for (let idx = 0; idx < fnLinesMasked.length; idx++) {
      const { lineNum, text } = fnLinesMasked[idx];
      const loopHeaderMatch = /\b(?:for|while)\s*\(/.exec(text) || /\bdo\s*\{/.exec(text);
      const hasLoopHeader = loopHeaderMatch !== null;
      if (hasLoopHeader) {
        loopCount++;
        pendingLoopBrace = true;
      }

      let openingBraces = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '{') {
          openingBraces++;
          const isLoop = pendingLoopBrace;
          braceLoopStack.push(isLoop);
          pendingLoopBrace = false;
          const activeLoops = braceLoopStack.filter(Boolean).length;
          if (activeLoops > maxLoopDepth) {
            maxLoopDepth = activeLoops;
          }
          if (activeLoops >= 2 && firstNestedLoopLine === undefined) {
            firstNestedLoopLine = lineNum;
          }
        } else if (ch === '}') {
          braceLoopStack.pop();
        }
      }

      let singleStmtDepth = 0;
      if (pendingLoopBrace) {
        if (hasLoopHeader && loopHeaderMatch) {
          // Only treat as single-statement loop if there is non-header statement text ending in `;` after the closing `)`
          const parenStart = text.indexOf('(', loopHeaderMatch.index);
          let afterHeader = '';
          if (parenStart !== -1) {
            let pDepth = 0;
            let closeIdx = -1;
            for (let p = parenStart; p < text.length; p++) {
              if (text[p] === '(') {
                pDepth++;
              } else if (text[p] === ')') {
                pDepth--;
                if (pDepth === 0) {
                  closeIdx = p;
                  break;
                }
              }
            }
            if (closeIdx !== -1) {
              afterHeader = text.slice(closeIdx + 1).trim();
            }
          }
          if (afterHeader.includes(';')) {
            singleStmtDepth = braceLoopStack.filter(Boolean).length + 1;
            if (singleStmtDepth > maxLoopDepth) {
              maxLoopDepth = singleStmtDepth;
            }
            if (singleStmtDepth >= 2 && firstNestedLoopLine === undefined) {
              firstNestedLoopLine = lineNum;
            }
            pendingLoopBrace = false;
          }
        } else if (openingBraces === 0 && text.trim().length > 0) {
          // Single-statement braceless loop whose body starts on a subsequent line
          singleStmtDepth = braceLoopStack.filter(Boolean).length + 1;
          if (singleStmtDepth > maxLoopDepth) {
            maxLoopDepth = singleStmtDepth;
          }
          if (singleStmtDepth >= 2 && firstNestedLoopLine === undefined) {
            firstNestedLoopLine = lineNum;
          }
          if (text.includes(';')) {
            pendingLoopBrace = false;
          }
        }
      }

      const activeLoopsHere = Math.max(braceLoopStack.filter(Boolean).length, singleStmtDepth);
      lineLoopDepths[idx] = activeLoopsHere;

      LINEAR_STL_ALGO_REGEX.lastIndex = 0;
      if (LINEAR_STL_ALGO_REGEX.test(text)) {
        if (activeLoopsHere > 0) {
          if (activeLoopsHere > maxLinearStlLoopDepth) {
            maxLinearStlLoopDepth = activeLoopsHere;
          }
        } else {
          hasTopLevelLinearStl = true;
        }
      }
    }

    const linearStlEffectiveDepth =
      maxLinearStlLoopDepth > 0
        ? maxLinearStlLoopDepth + 1
        : hasTopLevelLinearStl
          ? 1
          : 0;

    const condMatches = bodyMasked.match(/\b(?:if|switch|case|catch)\b|\?\s*[^:]+:|&&|\|\|/g);
    const conditionalCount = condMatches ? condMatches.length : 0;
    const cyclomaticComplexity = 1 + loopCount + conditionalCount;

    const callMatches = bodyMasked.match(/\b[A-Za-z_][A-Za-z0-9_]*\s*\(/g) ?? [];
    const callCount = callMatches.filter((m) => {
      const id = m.replace(/\s*\($/, '');
      return !CONTROL_KEYWORDS.has(id);
    }).length;

    const escapedName = fn.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const selfCallMatches = bodyMasked.match(new RegExp(`\\b${escapedName}\\s*\\(`, 'g'));
    const recursiveCallsCount = selfCallMatches ? selfCallMatches.length : 0;
    const isRecursive = recursiveCallsCount > 0;
    const hasLogarithmicStep =
      /(?:\*=|\/=|>>=|<<=|\+\s*high|\-\s*low)\b/.test(bodyMasked) ||
      /\bmid\s*=\s*/.test(bodyMasked);
    const hasSortCall = /\bstd::sort\s*\(|\bsort\s*\(/.test(bodyMasked);

    const complexity = estimateComplexityFromCppStats({
      maxLoopDepth,
      linearStlEffectiveDepth,
      isRecursive,
      recursiveCallsCount,
      hasLogarithmicStep,
      hasSortCall,
    });

    const fnRange: SourceRange = {
      start: { line: fn.startLine, column: 1 },
      end: { line: fn.endLine, column: Math.max(2, (rawLines[fn.endLine - 1]?.length ?? 0) + 1) },
    };

    functions.push({
      name: fn.name,
      qualifiedName: fn.qualifiedName,
      range: fnRange,
      loopCount,
      maxLoopDepth,
      conditionalCount,
      callCount,
      isRecursive,
      cyclomaticComplexity,
      estimatedTimeComplexity: complexity.time,
      estimatedSpaceComplexity: complexity.space,
      confidence: complexity.confidence,
      confidenceReason: complexity.reason,
    });

    // 1. Pass-by-value of large STL containers / std::string (inspect parameters only)
    const heavyParamRegex =
      /\b((?:const\s+)?(?:std::)?(?:vector|string|map|unordered_map|set|unordered_set|deque|list)(?:\s*<(?:[^<>]|<[^<>]*>)*>)?)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
    const paramsText = extractFunctionParametersText(fn.signatureText, fn.qualifiedName);
    for (const rawParam of splitTopLevelCppParams(paramsText)) {
      if (hasTopLevelRefOrPointer(rawParam)) {
        continue;
      }
      const paramWithoutDefault = stripDefaultValue(rawParam);
      const pMatch = heavyParamRegex.exec(paramWithoutDefault);
      if (pMatch) {
        const fullBeforeVar = pMatch[1];
        findings.push({
          language: 'cpp',
          filePath,
          functionName: fn.qualifiedName,
          range: makeLineRange(fn.startLine, rawLines[fn.startLine - 1] ?? ''),
          category: 'memory-allocation',
          severity: 'medium',
          sourceTool: 'cpp-structural',
          title: `Pass-by-value of \`${fullBeforeVar.trim()}\` parameter \`${pMatch[2]}\``,
          explanation: `Parameter \`${pMatch[2]}\` in \`${fn.qualifiedName}\` copies a \`${fullBeforeVar.trim()}\` on every call.`,
          rationale:
            'Copying STL containers or strings allocates heap memory and duplicates elements unnecessarily when read-only access suffices.',
          suggestedImprovement: `Pass \`${pMatch[2]}\` by \`const ${fullBeforeVar.replace(/^const\s+/, '').trim()}&\` unless ownership transfer (\`std::move\`) is required.`,
          staticMetrics: {
            isEstimate: true,
            timeComplexity: complexity.time,
            spaceComplexity: 'O(n) copy per call',
            cyclomaticComplexity,
            confidence: 'high',
            confidenceReason: 'Detected non-reference STL container/string parameter in function signature.',
          },
        });
      }
    }

    // 2. Unmemoized branching recursion
    const hasMemoCache =
      /\b(?:unordered_map|map|memo|cache|dp)\b/.test(bodyMasked) && isRecursive;
    if (isRecursive && recursiveCallsCount >= 2 && !hasSortCall && !hasMemoCache && !/\bmid\b/.test(bodyMasked)) {
      findings.push({
        language: 'cpp',
        filePath,
        functionName: fn.qualifiedName,
        range: makeLineRange(fn.startLine, rawLines[fn.startLine - 1] ?? ''),
        category: 'recursion',
        severity: 'critical',
        sourceTool: 'cpp-structural',
        title: `Unmemoized branching recursion in \`${fn.qualifiedName}\``,
        explanation: `Function \`${fn.qualifiedName}\` makes ${recursiveCallsCount} recursive self-calls without visible memoization.`,
        rationale:
          'Overlapping recursive subproblems lead to exponential O(2^n) call trees.',
        suggestedImprovement:
          'Convert to iterative bottom-up dynamic programming or memoize results in a `std::vector` / `std::unordered_map`.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(2^n)',
          spaceComplexity: 'O(n)',
          cyclomaticComplexity,
          confidence: 'medium',
          confidenceReason: 'Multiple recursive self-calls detected without local memoization structure.',
        },
      });
    }

    // 3. Quadratic swap sort detection vs general nested loop
    const hasSwapInNested =
      maxLoopDepth >= 2 &&
      (/\bstd::swap\s*\(/.test(bodyMasked) || /\bswap\s*\(/.test(bodyMasked)) &&
      /\[[^\]]+\]\s*[><]=?\s*\[[^\]]+\]|arr\[j\]/.test(bodyRaw);

    if (hasSwapInNested) {
      findings.push({
        language: 'cpp',
        filePath,
        functionName: fn.qualifiedName,
        range: makeLineRange(firstNestedLoopLine ?? fn.startLine, rawLines[(firstNestedLoopLine ?? fn.startLine) - 1] ?? ''),
        category: 'inefficient-algorithm',
        severity: 'high',
        sourceTool: 'cpp-structural',
        title: `Quadratic swap-based sorting loop in \`${fn.qualifiedName}\``,
        explanation: `Nested loop with adjacent swap comparisons detected in \`${fn.qualifiedName}\`.`,
        rationale: 'Bubble/selection-style nested swap loops scale at O(n^2) vs O(n log n) for `std::sort`.',
        suggestedImprovement: 'Replace the nested swap loop with `std::sort(arr.begin(), arr.end())`.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(n^2)',
          spaceComplexity: 'O(1)',
          loopNestingDepth: maxLoopDepth,
          cyclomaticComplexity,
          confidence: 'medium',
          confidenceReason: 'Nested loop containing element comparisons and swap detected.',
        },
      });
    } else if (maxLoopDepth >= 2) {
      findings.push({
        language: 'cpp',
        filePath,
        functionName: fn.qualifiedName,
        range: makeLineRange(firstNestedLoopLine ?? fn.startLine, rawLines[(firstNestedLoopLine ?? fn.startLine) - 1] ?? ''),
        category: 'nested-loop',
        severity: maxLoopDepth >= 3 ? 'critical' : 'high',
        sourceTool: 'cpp-structural',
        title: `Nested loop (depth ${maxLoopDepth}) in \`${fn.qualifiedName}\``,
        explanation: `Loop nesting depth ${maxLoopDepth} detected in \`${fn.qualifiedName}\`, yielding estimated ${complexity.time} complexity.`,
        rationale: 'Nested iteration over large collections scales multiplicatively with input size.',
        suggestedImprovement:
          'Consider pre-indexing into `std::unordered_map`/`std::unordered_set`, sorting + two pointers, or flattening traversal.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: complexity.time,
          spaceComplexity: complexity.space,
          loopNestingDepth: maxLoopDepth,
          cyclomaticComplexity,
          confidence: 'medium',
          confidenceReason: `Static loop nesting depth ${maxLoopDepth} detected.`,
        },
      });
    }

    // 4. Line-level loop anti-patterns (range-for copy, vector push_back without reserve, linear STL in loop, std::endl, string +=)
    const hasReserveInFn = /\.reserve\s*\(/.test(bodyMasked);

    for (let idx = 0; idx < fnLinesMasked.length; idx++) {
      const { lineNum, text: mLine } = fnLinesMasked[idx];
      const rLine = fnLinesRaw[idx]?.text ?? '';
      const loopDepthHere = lineLoopDepths[idx] ?? 0;
      const insideLoop = loopDepthHere > 0;

      // Range-for copying: `for (auto x : c)` or `for (std::string s : c)` without `&`
      const rangeForMatch =
        /\bfor\s*\(\s*(?:const\s+)?([A-Za-z_][A-Za-z0-9_:<>]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^)]+)\)/.exec(
          mLine
        );
      if (rangeForMatch && !/\bfor\s*\([^:]*&[^:]*:/.test(mLine)) {
        const typeToken = rangeForMatch[1];
        const primitiveTypes = new Set([
          'int',
          'long',
          'short',
          'char',
          'bool',
          'float',
          'double',
          'size_t',
          'uint8_t',
          'uint16_t',
          'uint32_t',
          'uint64_t',
          'int32_t',
          'int64_t',
        ]);
        if (!primitiveTypes.has(typeToken)) {
          findings.push({
            language: 'cpp',
            filePath,
            functionName: fn.qualifiedName,
            range: makeLineRange(lineNum, rLine),
            category: 'memory-allocation',
            severity: 'medium',
            sourceTool: 'cpp-structural',
            title: `Range-based for loop copies elements (\`${typeToken} ${rangeForMatch[2]}\`)`,
            explanation: `Loop variable \`${rangeForMatch[2]}\` is bound by value, copying each element on every iteration.`,
            rationale: 'Implicit element copies trigger heap allocations for strings/containers and hurt cache bandwidth.',
            suggestedImprovement: `Use \`const auto& ${rangeForMatch[2]}\` (or \`auto&\` if mutating in place).`,
            staticMetrics: {
              isEstimate: true,
              timeComplexity: complexity.time,
              loopNestingDepth: Math.max(1, maxLoopDepth),
              cyclomaticComplexity,
              confidence: 'high',
              confidenceReason: 'Range-based for header binds non-primitive type without `&`.',
            },
          });
        }
      }

      if (insideLoop) {
        const pushMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\.(?:push_back|emplace_back)\s*\(/.exec(mLine);
        if (pushMatch && !hasReserveInFn) {
          findings.push({
            language: 'cpp',
            filePath,
            functionName: fn.qualifiedName,
            range: makeLineRange(lineNum, rLine),
            category: 'memory-allocation',
            severity: 'medium',
            sourceTool: 'cpp-structural',
            title: `Vector \`${pushMatch[1]}\` grows inside loop without \`.reserve()\``,
            explanation: `Repeated \`push_back\`/\`emplace_back\` on \`${pushMatch[1]}\` inside a loop can trigger geometric heap reallocations and copies.`,
            rationale: 'Calling `.reserve(expected_size)` once before the loop avoids repeated buffer reallocations.',
            suggestedImprovement: `Pre-allocate capacity with \`${pushMatch[1]}.reserve(n);\` before the loop when upper bound is known.`,
            staticMetrics: {
              isEstimate: true,
              timeComplexity: complexity.time,
              loopNestingDepth: Math.max(1, maxLoopDepth),
              cyclomaticComplexity,
              confidence: 'medium',
              confidenceReason: 'push_back/emplace_back inside loop without a matching .reserve() call in function.',
            },
          });
        }

        LINEAR_STL_ALGO_REGEX.lastIndex = 0;
        const stlMatch = LINEAR_STL_ALGO_REGEX.exec(mLine);
        if (stlMatch) {
          const algoName = stlMatch[1];
          const isSearch = algoName === 'std::search';
          const effectiveScanComplexity = `O(n^${loopDepthHere + 1})`;
          findings.push({
            language: 'cpp',
            filePath,
            functionName: fn.qualifiedName,
            range: makeLineRange(lineNum, rLine),
            category: 'inefficient-lookup',
            severity: 'high',
            sourceTool: 'cpp-structural',
            title:
              algoName === 'std::find'
                ? 'Linear `std::find` membership check inside loop'
                : `Linear \`${algoName}\` scan inside loop`,
            explanation: `Calling \`${algoName}\` inside a depth-${loopDepthHere} loop performs repeated linear scans (${effectiveScanComplexity}).`,
            rationale: isSearch
              ? 'Repeated subsequence scanning scales multiplicatively; pre-indexing or pattern preprocessing avoids quadratic scans.'
              : 'Pre-indexing target values into `std::unordered_set` or `std::unordered_map` reduces per-lookup cost to O(1) average.',
            suggestedImprovement: isSearch
              ? 'Hoist invariant searches, use Boyer-Moore/KMP preprocessing, or index candidates outside the loop.'
              : 'Build a `std::unordered_set` / `std::unordered_map` before the loop and query `.count()` / `.contains()`.',
            staticMetrics: {
              isEstimate: true,
              timeComplexity: effectiveScanComplexity,
              loopNestingDepth: Math.max(1, maxLoopDepth),
              cyclomaticComplexity,
              confidence: 'high',
              confidenceReason: `${algoName} call located inside an enclosing loop body (depth ${loopDepthHere}).`,
            },
          });
        }

        if (/\bstd::endl\b/.test(rLine)) {
          findings.push({
            language: 'cpp',
            filePath,
            functionName: fn.qualifiedName,
            range: makeLineRange(lineNum, rLine),
            category: 'io-or-blocking',
            severity: 'medium',
            sourceTool: 'cpp-structural',
            title: `\`std::endl\` inside loop forces repeated stream flushes`,
            explanation: `Using \`std::endl\` flushes the output stream on every loop iteration.`,
            rationale: 'Frequent synchronous flushes degrade I/O throughput substantially compared to buffered `\'\\n\'`.',
            suggestedImprovement: `Replace \`std::endl\` with \`'\\n'\` inside loops.`,
            staticMetrics: {
              isEstimate: true,
              timeComplexity: complexity.time,
              loopNestingDepth: Math.max(1, maxLoopDepth),
              cyclomaticComplexity,
              confidence: 'high',
              confidenceReason: 'std::endl token detected inside loop body.',
            },
          });
        }

        const strCatMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\+=\s*/.exec(mLine);
        if (strCatMatch && /\bstd::string\b/.test(bodyRaw) && !hasReserveInFn) {
          findings.push({
            language: 'cpp',
            filePath,
            functionName: fn.qualifiedName,
            range: makeLineRange(lineNum, rLine),
            category: 'memory-allocation',
            severity: 'medium',
            sourceTool: 'cpp-structural',
            title: `Repeated string \`+=\` in loop without \`.reserve()\``,
            explanation: `Appending to \`${strCatMatch[1]}\` inside a loop without pre-reserving capacity may cause repeated heap reallocations.`,
            rationale: 'Pre-sizing the destination `std::string` with `.reserve()` prevents intermediate buffer growth.',
            suggestedImprovement: `Call \`${strCatMatch[1]}.reserve(...)\` before the loop when total output length can be estimated.`,
            staticMetrics: {
              isEstimate: true,
              timeComplexity: complexity.time,
              loopNestingDepth: Math.max(1, maxLoopDepth),
              cyclomaticComplexity,
              confidence: 'low',
              confidenceReason: 'Detected += inside loop alongside std::string in function body.',
            },
          });
        }
      }
    }
  }

  return {
    filePath,
    headerFlavor,
    classesCount,
    functions,
    findings,
  };
}

interface ClangAstNode {
  kind?: string;
  name?: string;
  loc?: { file?: string; line?: number; col?: number };
  range?: {
    begin?: { file?: string; line?: number; col?: number };
    end?: { file?: string; line?: number; col?: number };
  };
  inner?: ClangAstNode[];
}

/**
 * Parses Clang `-Xclang -ast-dump=json` output for functions defined in `targetFilePath`.
 */
export function parseClangAstJson(
  astRoot: ClangAstNode,
  targetFilePath: string
): { functions: RawCppFunctionInfo[]; classesCount: number } {
  const targetResolved = path.resolve(targetFilePath).toLowerCase();
  const functions: RawCppFunctionInfo[] = [];
  let classesCount = 0;

  const inspectBody = (
    node: ClangAstNode,
    fnName: string,
    loopDepth: number,
    stats: {
      loopCount: number;
      maxLoopDepth: number;
      conditionalCount: number;
      callCount: number;
      recursiveCalls: number;
    }
  ) => {
    const kind = node.kind ?? '';
    const isLoop =
      kind === 'ForStmt' ||
      kind === 'CXXForRangeStmt' ||
      kind === 'WhileStmt' ||
      kind === 'DoStmt';

    let nextDepth = loopDepth;
    if (isLoop) {
      stats.loopCount++;
      nextDepth = loopDepth + 1;
      if (nextDepth > stats.maxLoopDepth) {
        stats.maxLoopDepth = nextDepth;
      }
    } else if (
      kind === 'IfStmt' ||
      kind === 'SwitchStmt' ||
      kind === 'CaseStmt' ||
      kind === 'ConditionalOperator'
    ) {
      stats.conditionalCount++;
    } else if (kind === 'CallExpr' || kind === 'CXXMemberCallExpr') {
      stats.callCount++;
      const refName = node.inner?.[0]?.inner?.[0]?.name ?? node.inner?.[0]?.name;
      if (refName === fnName) {
        stats.recursiveCalls++;
      }
    }

    for (const child of node.inner ?? []) {
      inspectBody(child, fnName, nextDepth, stats);
    }
  };

  const walkTop = (node: ClangAstNode, currentFile?: string, scopePrefix = '') => {
    const nodeFile = node.loc?.file ?? node.range?.begin?.file ?? currentFile;
    const kind = node.kind ?? '';

    if (kind === 'CXXRecordDecl' && nodeFile && path.resolve(nodeFile).toLowerCase() === targetResolved) {
      if (node.inner && node.inner.length > 0) {
        classesCount++;
      }
      const nextScope = node.name ? (scopePrefix ? `${scopePrefix}::${node.name}` : node.name) : scopePrefix;
      for (const child of node.inner ?? []) {
        walkTop(child, nodeFile, nextScope);
      }
      return;
    }

    if (
      (kind === 'FunctionDecl' || kind === 'CXXMethodDecl') &&
      node.name &&
      nodeFile &&
      path.resolve(nodeFile).toLowerCase() === targetResolved
    ) {
      const hasBody = (node.inner ?? []).some((c) => c.kind === 'CompoundStmt');
      if (hasBody) {
        const stats = {
          loopCount: 0,
          maxLoopDepth: 0,
          conditionalCount: 0,
          callCount: 0,
          recursiveCalls: 0,
        };
        inspectBody(node, node.name, 0, stats);
        const startLine = node.range?.begin?.line ?? node.loc?.line ?? 1;
        const endLine = node.range?.end?.line ?? startLine;
        const complexity = estimateComplexityFromCppStats({
          maxLoopDepth: stats.maxLoopDepth,
          isRecursive: stats.recursiveCalls > 0,
          recursiveCallsCount: stats.recursiveCalls,
          hasLogarithmicStep: false,
          hasSortCall: false,
        });
        const qname = scopePrefix ? `${scopePrefix}::${node.name}` : node.name;
        functions.push({
          name: node.name,
          qualifiedName: qname,
          range: {
            start: { line: startLine, column: node.range?.begin?.col ?? 1 },
            end: { line: endLine, column: node.range?.end?.col ?? 1 },
          },
          loopCount: stats.loopCount,
          maxLoopDepth: stats.maxLoopDepth,
          conditionalCount: stats.conditionalCount,
          callCount: stats.callCount,
          isRecursive: stats.recursiveCalls > 0,
          cyclomaticComplexity: 1 + stats.loopCount + stats.conditionalCount,
          estimatedTimeComplexity: complexity.time,
          estimatedSpaceComplexity: complexity.space,
          confidence: complexity.confidence,
          confidenceReason: `Clang JSON AST traversal: ${complexity.reason}`,
        });
      }
      return;
    }

    for (const child of node.inner ?? []) {
      walkTop(child, nodeFile, scopePrefix);
    }
  };

  walkTop(astRoot);
  return { functions, classesCount };
}

function mapClangTidyCheckCategory(checkName: string): {
  category: FindingCategory;
  severity: FindingSeverity;
} {
  if (checkName.includes('for-range-copy') || checkName.includes('unnecessary-value-param') || checkName.includes('inefficient-string') || checkName.includes('inefficient-vector')) {
    return { category: 'memory-allocation', severity: 'medium' };
  }
  if (checkName.includes('avoid-endl')) {
    return { category: 'io-or-blocking', severity: 'medium' };
  }
  if (checkName.includes('inefficient-algorithm')) {
    return { category: 'inefficient-algorithm', severity: 'high' };
  }
  return { category: 'other', severity: 'low' };
}

/**
 * Parses `clang-tidy` stdout/stderr diagnostics into RawCppFindings scoped to `rootPath`.
 */
export function parseClangTidyOutput(
  output: string,
  rootPath: string
): RawCppFinding[] {
  const findings: RawCppFinding[] = [];
  const lineRegex = /^(.+?):(\d+):(\d+):\s+(warning|error):\s+(.+?)\s+\[([^\]]+)\]\s*$/;

  for (const rawLine of output.split(/\r?\n/)) {
    const m = lineRegex.exec(rawLine.trim());
    if (!m) {
      continue;
    }
    const rawFile = m[1];
    const lineNum = Number(m[2]);
    const colNum = Number(m[3]);
    const level = m[4];
    const message = m[5];
    const checkName = m[6];

    const resolved = path.isAbsolute(rawFile)
      ? path.resolve(rawFile)
      : path.resolve(rootPath, rawFile);
    if (!isPathInsideRoot(rootPath, resolved)) {
      continue;
    }

    const mapped = mapClangTidyCheckCategory(checkName);
    findings.push({
      language: 'cpp',
      filePath: resolved,
      range: {
        start: { line: lineNum, column: colNum },
        end: { line: lineNum, column: colNum + 1 },
      },
      category: mapped.category,
      severity: level === 'error' ? 'high' : mapped.severity,
      sourceTool: 'clang-tidy',
      title: `clang-tidy (${checkName}): ${message}`,
      explanation: message,
      rationale: `Reported by clang-tidy check \`${checkName}\`.`,
      suggestedImprovement: `Address \`${checkName}\` diagnostic: ${message}`,
      staticMetrics: {
        isEstimate: true,
        confidence: 'high',
        confidenceReason: `Static diagnostic emitted by clang-tidy (${checkName}).`,
      },
    });
  }

  return findings;
}

/**
 * Executes C++ static analysis across workspace C++ files:
 * runs Clang JSON AST & clang-tidy when installed and merges with CostLens's
 * built-in deterministic C++ structural analyzer.
 */
export async function runCppStaticAnalyzers(options: {
  rootPath: string;
  filePaths: readonly string[];
  toolchain: CppToolchainStatus;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CppStaticAnalysisRawResult> {
  const timeoutMs = options.timeoutMs ?? 30000;
  const rootPath = path.resolve(options.rootPath);
  const limitations = [...options.toolchain.limitations];

  if (options.signal?.aborted) {
    throw new Error('C++ static analysis was cancelled.');
  }

  const safeFiles: string[] = [];
  for (const fp of options.filePaths) {
    try {
      const safe = await resolveSafePath(rootPath, fp);
      if (isPathInsideRoot(rootPath, safe)) {
        safeFiles.push(safe);
      }
    } catch {
      // Skip paths outside root
    }
  }

  const compileCommands = options.toolchain.compileCommandsPath
    ? await parseCompileCommandsJson(options.toolchain.compileCommandsPath, rootPath)
    : [];
  const ccByFile = new Map(
    compileCommands.map((cc) => [normalizeComparePath(cc.filePath), cc])
  );
  const msvcEnv =
    options.toolchain.compiler?.kind === 'cl'
      ? resolveMsvcEnv(options.toolchain.compiler.command)
      : undefined;

  const fileResults: RawCppFileResult[] = [];
  let cLikeHeaders = 0;

  for (const filePath of safeFiles) {
    if (options.signal?.aborted) {
      throw new Error('C++ static analysis was cancelled.');
    }
    let sourceText: string;
    try {
      sourceText = await fs.promises.readFile(filePath, 'utf8');
    } catch (err) {
      fileResults.push({
        filePath,
        classesCount: 0,
        functions: [],
        findings: [],
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const structural = analyzeCppSourceStructurally(filePath, sourceText);
    if (structural.headerFlavor === 'c-like') {
      cLikeHeaders++;
    }

    const isHeader = ['.h', '.hpp', '.hh', '.hxx', '.h++'].includes(
      path.extname(filePath).toLowerCase()
    );
    const ccEntry = ccByFile.get(normalizeComparePath(filePath));
    const astFlags =
      ccEntry && ccEntry.flags.length > 0
        ? ccEntry.flags.filter((f) => !f.startsWith('/'))
        : ['-std=c++17', '-I', path.dirname(filePath), '-I', rootPath];
    if (!astFlags.some((f) => f.startsWith('-std='))) {
      astFlags.unshift('-std=c++17');
    }

    // Optional Clang AST dump for translation units when clang is available
    if (options.toolchain.clangAst.available && options.toolchain.clangAst.command && !isHeader) {
      try {
        const clangRes = await runProcess(
          options.toolchain.clangAst.command,
          ['-Xclang', '-ast-dump=json', '-fsyntax-only', ...astFlags, filePath],
          { cwd: rootPath, env: msvcEnv, timeoutMs: Math.min(timeoutMs, 15000), signal: options.signal }
        );
        if (options.signal?.aborted) {
          throw new Error('C++ static analysis was cancelled.');
        }
        if (clangRes.exitCode === 0 && clangRes.stdout.trim()) {
          const parsedAst = JSON.parse(clangRes.stdout) as ClangAstNode;
          const clangParsed = parseClangAstJson(parsedAst, filePath);
          if (clangParsed.functions.length > 0) {
            // Enrich structural functions with Clang AST spans & counts where matched
            const structuralByName = new Map(
              structural.functions.map((f) => [f.qualifiedName, f])
            );
            for (const cf of clangParsed.functions) {
              if (!structuralByName.has(cf.qualifiedName)) {
                structural.functions.push(cf);
              }
            }
            structural.classesCount = Math.max(structural.classesCount, clangParsed.classesCount);
          }
        }
      } catch {
        // Retain structural analysis when clang AST dump fails on incomplete headers
      }
    }

    // Optional clang-tidy diagnostics on non-header translation units
    if (options.toolchain.clangTidy.available && options.toolchain.clangTidy.command && !isHeader) {
      try {
        const tidyArgs = [
          filePath,
          '-checks=performance-*',
          ...(options.toolchain.compileCommandsPath
            ? ['-p', path.dirname(options.toolchain.compileCommandsPath)]
            : ['--', ...astFlags]),
        ];
        const tidyRes = await runProcess(
          options.toolchain.clangTidy.command,
          tidyArgs,
          { cwd: rootPath, env: msvcEnv, timeoutMs: Math.min(timeoutMs, 15000), signal: options.signal }
        );
        if (options.signal?.aborted) {
          throw new Error('C++ static analysis was cancelled.');
        }
        const tidyFindings = parseClangTidyOutput(
          `${tidyRes.stdout}\n${tidyRes.stderr}`,
          rootPath
        );
        for (const tf of tidyFindings) {
          const duplicate = structural.findings.some(
            (sf) =>
              path.resolve(sf.filePath) === path.resolve(tf.filePath) &&
              sf.range.start.line === tf.range.start.line &&
              sf.category === tf.category
          );
          if (!duplicate) {
            structural.findings.push(tf);
          }
        }
      } catch {
        // Keep structural findings if clang-tidy fails
      }
    }

    fileResults.push(structural);
  }

  if (cLikeHeaders > 0) {
    limitations.push(
      `${cLikeHeaders} .h header file(s) lacked explicit C++ syntax (classes/templates/std::) and were classified as C-compatible headers.`
    );
  }

  return {
    fileResults,
    limitations: Array.from(new Set(limitations)),
  };
}
