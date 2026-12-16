import * as path from 'path';
import { ConfidenceLevel, SourceRange } from '../../core/findings';
import { isPathInsideRoot } from '../../security/pathValidator';
import { runProcess } from '../../security/processRunner';
import { PythonToolchainStatus } from '../toolManager';
import { resolvePythonScriptsDir } from '../python/pythonStaticAnalyzer';

export interface RawJaxCandidate {
  functionName: string;
  range: SourceRange;
  targetRange: SourceRange;
  transformationKind: 'elementwise-vmap' | 'reduction-vmap';
  helperName: string;
  title: string;
  explanation: string;
  rationale: string;
  suggestedImprovement: string;
  expectedComplexityDelta: string;
  timeComplexity?: string;
  spaceComplexity?: string;
  confidence: ConfidenceLevel;
  confidenceReason: string;
  requiredImport: string;
  inputDescription: string;
  assumptions: string[];
  behaviorPreservationNotes: string[];
  edgeCaseWarnings: string[];
  originalSnippet: string;
  suggestedSnippet: string;
}

export interface RawJaxUnsuitable {
  functionName: string;
  line: number;
  reasons: string[];
}

export interface RawJaxFileResult {
  filePath: string;
  error: string | null;
  candidates: RawJaxCandidate[];
  unsuitable: RawJaxUnsuitable[];
}

export interface JaxStaticAnalysisRawResult {
  results: RawJaxFileResult[];
  limitations: string[];
}

export async function runJaxStaticAnalyzer(options: {
  rootPath: string;
  filePaths: readonly string[];
  toolchain: PythonToolchainStatus;
  extensionPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  runProcessFn?: typeof runProcess;
}): Promise<JaxStaticAnalysisRawResult> {
  const python = options.toolchain.python;
  if (!python) {
    throw new Error('Python interpreter is not available for JAX static analysis.');
  }
  if (options.signal?.aborted) {
    throw new Error('JAX static analysis was cancelled.');
  }

  const safeFiles = options.filePaths.filter((fp) => isPathInsideRoot(options.rootPath, fp));
  if (safeFiles.length === 0) {
    return { results: [], limitations: [...options.toolchain.limitations] };
  }

  const scriptsDir = resolvePythonScriptsDir(options.extensionPath);
  const scriptPath = path.join(scriptsDir, 'jax_analyzer.py');
  const timeoutMs = options.timeoutMs ?? 30000;
  const runProcessFn = options.runProcessFn ?? runProcess;

  const res = await runProcessFn(
    python.command,
    [...python.prefixArgs, '-B', scriptPath],
    {
      timeoutMs,
      stdinData: JSON.stringify({ files: safeFiles }),
      maxOutputBytes: 16 * 1024 * 1024,
      signal: options.signal,
    }
  );

  if (res.timedOut) {
    throw new Error(`JAX suitability analyzer timed out after ${timeoutMs} ms.`);
  }
  if (res.cancelled) {
    throw new Error('JAX static analysis was cancelled.');
  }
  if (res.exitCode !== 0 && !res.stdout.trim()) {
    throw new Error(
      `JAX suitability analyzer failed (exit ${res.exitCode}): ${res.stderr.trim() || 'no output'}`
    );
  }

  let payload: {
    error?: string | null;
    results?: RawJaxFileResult[];
    limitations?: string[];
  };
  try {
    payload = JSON.parse(res.stdout) as typeof payload;
  } catch (err) {
    throw new Error(
      `Failed to parse JSON output from jax_analyzer.py: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (payload.error) {
    throw new Error(`JAX suitability analyzer reported error: ${payload.error}`);
  }

  return {
    results: payload.results ?? [],
    limitations: [...(payload.limitations ?? []), ...options.toolchain.limitations],
  };
}
