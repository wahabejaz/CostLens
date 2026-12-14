import * as fs from 'fs';
import * as path from 'path';
import { ConfidenceLevel, FindingCategory, FindingSeverity, HalsteadMetrics, SourceRange } from '../../core/findings';
import { isPathInsideRoot } from '../../security/pathValidator';
import { runProcess } from '../../security/processRunner';
import { PythonCommandSpec, PythonToolchainStatus } from '../toolManager';

export interface RawAstFunctionInfo {
  name: string;
  qualifiedName: string;
  range: SourceRange;
  isAsync: boolean;
  paramCount: number;
  loopCount: number;
  maxLoopDepth: number;
  conditionalCount: number;
  callCount: number;
  isRecursive: boolean;
  estimatedTimeComplexity: string;
  estimatedSpaceComplexity: string;
  confidence: ConfidenceLevel;
  confidenceReason: string;
}

export interface RawAstFinding {
  language: 'python';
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
    confidence: ConfidenceLevel;
    confidenceReason: string;
  };
}

export interface RawAstFileResult {
  filePath: string;
  error: string | null;
  classes: Array<{ name: string; range: SourceRange }>;
  functions: RawAstFunctionInfo[];
  topLevelLoopCount?: number;
  findings: RawAstFinding[];
}

export interface RawRadonFunctionMetric {
  name: string;
  qualifiedName: string;
  lineno: number;
  endline: number;
  complexity: number;
  rank: string;
}

export interface RawRadonFileResult {
  filePath: string;
  error: string | null;
  functions: RawRadonFunctionMetric[];
  halstead: HalsteadMetrics | null;
}

export interface PythonStaticAnalysisRawResult {
  astResults: RawAstFileResult[];
  radonResults: RawRadonFileResult[];
  parseErrors: Array<{ filePath: string; error: string }>;
  limitations: string[];
}

/**
 * Resolves the `python/` scripts folder whether running from compiled `dist/`,
 * `out-test/`, or source root.
 */
export function resolvePythonScriptsDir(extensionPath?: string): string {
  if (extensionPath) {
    const candidate = path.join(extensionPath, 'python');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  let current = __dirname;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(current, 'python');
    if (fs.existsSync(path.join(candidate, 'ast_analyzer.py'))) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  throw new Error('Unable to locate CostLens Python analyzer scripts directory.');
}

async function runPythonJsonScript<T>(
  python: PythonCommandSpec,
  scriptPath: string,
  payload: unknown,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  const res = await runProcess(python.command, [...python.prefixArgs, scriptPath], {
    timeoutMs,
    stdinData: JSON.stringify(payload),
    maxOutputBytes: 16 * 1024 * 1024,
    signal,
  });

  if (res.timedOut) {
    throw new Error(`Python analyzer timed out after ${timeoutMs} ms (${path.basename(scriptPath)}).`);
  }
  if (res.cancelled) {
    throw new Error('Python static analysis was cancelled.');
  }
  if (res.exitCode !== 0 && !res.stdout.trim()) {
    throw new Error(
      `Python analyzer failed (exit ${res.exitCode}): ${res.stderr.trim() || 'no output'}`
    );
  }

  try {
    return JSON.parse(res.stdout) as T;
  } catch (err) {
    throw new Error(
      `Failed to parse JSON output from ${path.basename(scriptPath)}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

export async function runPythonStaticAnalyzers(options: {
  rootPath: string;
  filePaths: readonly string[];
  toolchain: PythonToolchainStatus;
  extensionPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<PythonStaticAnalysisRawResult> {
  const python = options.toolchain.python;
  if (!python) {
    throw new Error('Python interpreter is not available.');
  }
  if (options.signal?.aborted) {
    throw new Error('Python static analysis was cancelled.');
  }

  const safeFiles = options.filePaths.filter((fp) => isPathInsideRoot(options.rootPath, fp));
  if (safeFiles.length === 0) {
    return {
      astResults: [],
      radonResults: [],
      parseErrors: [],
      limitations: [...options.toolchain.limitations],
    };
  }

  const scriptsDir = resolvePythonScriptsDir(options.extensionPath);
  const timeoutMs = options.timeoutMs ?? 30000;
  const limitations = [...options.toolchain.limitations];

  const astScript = path.join(scriptsDir, 'ast_analyzer.py');
  const astPayload = await runPythonJsonScript<{ error: string | null; results: RawAstFileResult[] }>(
    python,
    astScript,
    { files: safeFiles },
    timeoutMs,
    options.signal
  );

  if (astPayload.error) {
    throw new Error(`AST analyzer reported error: ${astPayload.error}`);
  }

  const parseErrors: Array<{ filePath: string; error: string }> = [];
  for (const fileRes of astPayload.results) {
    if (fileRes.error) {
      parseErrors.push({ filePath: fileRes.filePath, error: fileRes.error });
    }
  }

  let radonResults: RawRadonFileResult[] = [];
  if (options.toolchain.radon.available) {
    if (options.signal?.aborted) {
      throw new Error('Python static analysis was cancelled.');
    }
    const radonScript = path.join(scriptsDir, 'radon_adapter.py');
    const radonPython = options.toolchain.radon.python ?? python;
    const radonPayload = await runPythonJsonScript<{
      available: boolean;
      error: string | null;
      results: RawRadonFileResult[];
    }>(radonPython, radonScript, { files: safeFiles }, timeoutMs, options.signal);

    if (!radonPayload.available) {
      limitations.push(radonPayload.error ?? 'Radon unavailable during execution.');
    } else if (radonPayload.error) {
      limitations.push(`Radon error: ${radonPayload.error}`);
    } else {
      radonResults = radonPayload.results;
    }
  }

  return {
    astResults: astPayload.results,
    radonResults,
    parseErrors,
    limitations,
  };
}
