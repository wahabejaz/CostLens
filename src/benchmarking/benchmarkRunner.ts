import * as fs from 'fs';
import * as path from 'path';
import {
  BenchmarkComparisonEntry,
  BenchmarkMetrics,
  BenchmarkRunSummary,
  CorrectnessStatus,
  CostFinding,
  OptimizationEditPreview,
  RuntimeEnvironment,
  SupportedLanguage,
} from '../core/findings';
import { prepareOptimizationCandidate } from '../core/optimizationEngine';
import { isJaxFinding } from '../integrations/jax/jaxEnvironment';
import { resolvePythonScriptsDir } from '../integrations/python/pythonStaticAnalyzer';
import { CppToolchainStatus, PythonToolchainStatus } from '../integrations/toolManager';
import {
  getCanonicalRelativePath,
  isPathInsideRoot,
  resolveSafePath,
} from '../security/pathValidator';
import { runProcess } from '../security/processRunner';
import { toPosixPath } from '../utils/platform';
import { runCppOptimizationBenchmark } from './cppBenchmarkRunner';
import { runJaxOptimizationBenchmark } from './jaxBenchmarkRunner';

export type BenchmarkTestMode = 'auto' | 'pytest' | 'unittest' | 'none';

export interface PythonBenchmarkOptions {
  rootPath: string;
  finding: CostFinding;
  sourceText?: string;
  toolchain: PythonToolchainStatus;
  entryFile?: string;
  entryArgs?: readonly string[];
  callExpression?: string;
  runs?: number;
  warmupRuns?: number;
  testMode?: BenchmarkTestMode;
  extensionPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PythonBenchmarkResult {
  findingId: string;
  candidateCode?: string;
  correctnessStatus: CorrectnessStatus;
  correctnessDetails: string;
  benchmark?: BenchmarkMetrics;
  environment: RuntimeEnvironment;
  entry: BenchmarkComparisonEntry;
  limitations: string[];
  durationMs: number;
  error?: string;
}

interface RawBenchmarkJson {
  error: string | null;
  correctnessStatus?: CorrectnessStatus;
  correctnessDetails?: string;
  benchmark?: {
    runs: number;
    warmupRuns: number;
    originalMedianMs: number;
    optimizedMedianMs: number;
    originalStdDevMs?: number;
    optimizedStdDevMs?: number;
    originalPeakMemoryBytes?: number;
    optimizedPeakMemoryBytes?: number;
    speedupFactor?: number | null;
    memoryDeltaBytes?: number;
    originalSamplesMs?: number[];
    optimizedSamplesMs?: number[];
  } | null;
  environment?: {
    os?: string;
    pythonVersion?: string;
    inputDescription?: string;
    runnerTool?: string;
    toolVersion?: string;
    limitations?: string[];
  };
}

export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeStdDev(values: readonly number[]): number {
  if (values.length < 2) {
    return 0;
  }
  const mean = values.reduce((acc, v) => acc + v, 0) / values.length;
  const variance =
    values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export function buildBenchmarkMetricsFromSamples(options: {
  runs: number;
  warmupRuns: number;
  originalSamplesMs: readonly number[];
  optimizedSamplesMs: readonly number[];
  originalPeakMemorySamplesBytes?: readonly number[];
  optimizedPeakMemorySamplesBytes?: readonly number[];
  environment: RuntimeEnvironment;
}): BenchmarkMetrics {
  const originalMedianMs = Number(computeMedian(options.originalSamplesMs).toFixed(4));
  const optimizedMedianMs = Number(computeMedian(options.optimizedSamplesMs).toFixed(4));
  const originalStdDevMs = Number(computeStdDev(options.originalSamplesMs).toFixed(4));
  const optimizedStdDevMs = Number(computeStdDev(options.optimizedSamplesMs).toFixed(4));

  const originalPeakMemoryBytes =
    options.originalPeakMemorySamplesBytes && options.originalPeakMemorySamplesBytes.length > 0
      ? Math.round(computeMedian(options.originalPeakMemorySamplesBytes))
      : undefined;
  const optimizedPeakMemoryBytes =
    options.optimizedPeakMemorySamplesBytes && options.optimizedPeakMemorySamplesBytes.length > 0
      ? Math.round(computeMedian(options.optimizedPeakMemorySamplesBytes))
      : undefined;

  const speedupFactor =
    optimizedMedianMs > 0
      ? Number((originalMedianMs / optimizedMedianMs).toFixed(4))
      : 1;
  const memoryDeltaBytes =
    originalPeakMemoryBytes !== undefined && optimizedPeakMemoryBytes !== undefined
      ? optimizedPeakMemoryBytes - originalPeakMemoryBytes
      : undefined;

  return {
    runs: options.runs,
    warmupRuns: options.warmupRuns,
    originalMedianMs,
    optimizedMedianMs,
    originalStdDevMs,
    optimizedStdDevMs,
    originalPeakMemoryBytes,
    optimizedPeakMemoryBytes,
    speedupFactor,
    memoryDeltaBytes,
    originalSamplesMs: [...options.originalSamplesMs],
    optimizedSamplesMs: [...options.optimizedSamplesMs],
    environment: options.environment,
  };
}

export function isAdvisoryOnlyEditPreview(preview?: OptimizationEditPreview): boolean {
  if (!preview) {
    return true;
  }
  const stripCommentsAndBlank = (text: string): string =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('//'))
      .join('\n');
  return (
    stripCommentsAndBlank(preview.originalSnippet) ===
    stripCommentsAndBlank(preview.suggestedSnippet)
  );
}

export function summarizeBenchmarkEntries(
  entries: readonly BenchmarkComparisonEntry[]
): {
  passedCount: number;
  failedCount: number;
  inconclusiveCount: number;
  improvedCount: number;
  regressedCount: number;
} {
  return {
    passedCount: entries.filter((e) => e.correctnessStatus === 'passed').length,
    failedCount: entries.filter((e) => e.correctnessStatus === 'failed').length,
    inconclusiveCount: entries.filter((e) => e.correctnessStatus === 'inconclusive').length,
    improvedCount: entries.filter(
      (e) =>
        e.correctnessStatus === 'passed' &&
        typeof e.benchmark?.speedupFactor === 'number' &&
        Number.isFinite(e.benchmark.speedupFactor) &&
        e.benchmark.speedupFactor > 1.05
    ).length,
    regressedCount: entries.filter(
      (e) =>
        e.correctnessStatus === 'passed' &&
        typeof e.benchmark?.speedupFactor === 'number' &&
        Number.isFinite(e.benchmark.speedupFactor) &&
        e.benchmark.speedupFactor < 0.95
    ).length,
  };
}

function buildFallbackEnvironment(
  toolchain: PythonToolchainStatus,
  inputDescription: string,
  limitations: string[]
): RuntimeEnvironment {
  return {
    os: `${process.platform} (${process.arch})`,
    runtimeOrCompilerVersion: toolchain.python
      ? `Python ${toolchain.python.version}`
      : 'Python unavailable',
    inputDescription,
    profilerTool: 'costlens-benchmark-runner',
    toolVersion: '1.0',
    limitations,
  };
}

/**
 * Verifies correctness and executes controlled before/after benchmarks for an
 * optimization candidate in an isolated Python child process without mutating
 * any user source files on disk.
 */
export async function runPythonOptimizationBenchmark(
  options: PythonBenchmarkOptions
): Promise<PythonBenchmarkResult> {
  const startedAt = Date.now();
  const rootPath = path.resolve(options.rootPath);
  const { finding } = options;
  const runs = Math.max(1, options.runs ?? 7);
  const warmupRuns = Math.max(0, options.warmupRuns ?? 2);
  const timeoutMs = options.timeoutMs ?? 30000;
  const testMode = options.testMode ?? 'auto';

  const makeFailure = (
    status: CorrectnessStatus,
    details: string,
    limitations: string[],
    error?: string
  ): PythonBenchmarkResult => {
    const env = buildFallbackEnvironment(
      options.toolchain,
      options.callExpression ?? options.entryFile ?? finding.functionName ?? finding.relativePath,
      limitations
    );
    const opt = finding.optimization!;
    const entry: BenchmarkComparisonEntry = {
      findingId: finding.id,
      filePath: finding.filePath,
      relativePath: finding.relativePath,
      functionName: finding.functionName,
      ruleId: opt?.ruleId ?? 'unknown',
      optimizationTitle: opt?.title ?? finding.title,
      category: opt?.category ?? 'structure',
      evidenceSource: opt?.evidenceSource ?? 'static-estimate',
      correctnessStatus: status,
      correctnessDetails: details,
      notes: error,
    };
    return {
      findingId: finding.id,
      correctnessStatus: status,
      correctnessDetails: details,
      environment: env,
      entry,
      limitations,
      durationMs: Date.now() - startedAt,
      error,
    };
  };

  if (!finding.optimization) {
    return makeFailure(
      'inconclusive',
      'No optimization suggestion is attached to this finding.',
      ['Optimization suggestion missing.'],
      'Finding has no optimization suggestion.'
    );
  }

  if (isAdvisoryOnlyEditPreview(finding.optimization.editPreview)) {
    return makeFailure(
      'inconclusive',
      'Optimization preview is advisory/comment-only (no executable code change); benchmarking skipped to avoid measuring unchanged code.',
      ['Guidance/comment-only rules require manual refactoring before benchmarking.']
    );
  }

  if (finding.language !== 'python') {
    return makeFailure(
      'inconclusive',
      `Phase 5 benchmarking currently supports Python findings; ${finding.language} benchmarking arrives in Phase 6.`,
      ['Only Python benchmarking is implemented in Phase 5.']
    );
  }

  if (!options.toolchain.python) {
    return makeFailure(
      'inconclusive',
      'No Python 3 interpreter was found to execute correctness checks and benchmarks.',
      ['Python 3 interpreter not detected.'],
      'Python 3 interpreter not found.'
    );
  }

  let targetSafe: string;
  try {
    targetSafe = await resolveSafePath(rootPath, finding.filePath);
    if (!isPathInsideRoot(rootPath, targetSafe)) {
      throw new Error('Target outside root');
    }
  } catch {
    return makeFailure(
      'inconclusive',
      `Target file '${finding.relativePath}' is outside the workspace root.`,
      ['Path containment check prevented execution outside workspace root.'],
      'Target file outside workspace root.'
    );
  }

  let entrySafe: string | undefined;
  if (options.entryFile && options.entryFile.trim().length > 0) {
    try {
      const resolvedEntry = await resolveSafePath(rootPath, options.entryFile);
      if (!isPathInsideRoot(rootPath, resolvedEntry)) {
        throw new Error('Entrypoint outside root');
      }
      entrySafe = resolvedEntry;
    } catch {
      return makeFailure(
        'inconclusive',
        `Entrypoint '${options.entryFile}' is outside the workspace root.`,
        ['Path containment check prevented execution outside workspace root.'],
        'Entrypoint outside workspace root.'
      );
    }
  }

  let sourceText = options.sourceText;
  if (sourceText === undefined) {
    try {
      sourceText = await fs.promises.readFile(targetSafe, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return makeFailure(
        'inconclusive',
        `Unable to read target source file: ${msg}`,
        ['Target source file could not be read.'],
        msg
      );
    }
  }

  const prepared = prepareOptimizationCandidate(finding, sourceText, rootPath);
  if (!prepared.ok || !prepared.candidateCode) {
    return makeFailure(
      'inconclusive',
      prepared.reason ?? 'Could not prepare non-mutating optimization candidate.',
      ['Candidate preparation failed; source code may have changed or requires manual refactoring.'],
      prepared.reason
    );
  }

  const scriptsDir = resolvePythonScriptsDir(options.extensionPath);
  const runnerScript = path.join(scriptsDir, 'benchmark_runner.py');
  if (!fs.existsSync(runnerScript)) {
    return makeFailure(
      'inconclusive',
      `CostLens benchmark runner script missing at ${runnerScript}.`,
      ['Missing python/benchmark_runner.py.'],
      'Missing benchmark_runner.py.'
    );
  }

  const payload = JSON.stringify({
    rootPath,
    targetFile: targetSafe,
    candidateCode: prepared.candidateCode,
    functionName: finding.functionName,
    entryFile: entrySafe,
    entryArgs: options.entryArgs ? [...options.entryArgs] : [],
    callExpression: options.callExpression,
    runs,
    warmupRuns,
    testMode,
    testTimeoutSec: Math.max(5, Math.floor(timeoutMs / 1000)),
  });

  const python = options.toolchain.python;
  const proc = await runProcess(
    python.command,
    [...python.prefixArgs, '-B', runnerScript],
    {
      cwd: rootPath,
      stdinData: payload,
      timeoutMs: Math.max(timeoutMs, 15000),
      signal: options.signal,
    }
  );

  if (proc.cancelled) {
    return makeFailure(
      'inconclusive',
      'Benchmarking cancelled by user.',
      ['Benchmark run was cancelled.'],
      'Cancelled'
    );
  }

  if (proc.timedOut) {
    return makeFailure(
      'inconclusive',
      `Benchmark subprocess timed out after ${timeoutMs} ms.`,
      [`Execution exceeded timeout (${timeoutMs} ms).`],
      'Timed out'
    );
  }

  const rawText = proc.stdout.trim();
  if (!rawText) {
    const errDetail = proc.stderr.trim() || `Exit code ${proc.exitCode}`;
    return makeFailure(
      'inconclusive',
      `Benchmark runner produced no JSON output: ${errDetail}`,
      [errDetail],
      errDetail
    );
  }

  let parsed: RawBenchmarkJson;
  try {
    const lines = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0);
    parsed = JSON.parse(lines[lines.length - 1]) as RawBenchmarkJson;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeFailure(
      'inconclusive',
      `Failed to parse benchmark runner output: ${msg}`,
      ['Invalid JSON emitted by benchmark runner.'],
      msg
    );
  }

  if (parsed.error) {
    return makeFailure(
      'inconclusive',
      parsed.error,
      [parsed.error],
      parsed.error
    );
  }

  const rawEnv = parsed.environment ?? {};
  const limitations = Array.isArray(rawEnv.limitations)
    ? rawEnv.limitations
    : ['Benchmark run completed with standard Python runner limitations.'];

  const environment: RuntimeEnvironment = {
    os: rawEnv.os ?? `${process.platform} (${process.arch})`,
    runtimeOrCompilerVersion: rawEnv.pythonVersion
      ? `Python ${rawEnv.pythonVersion}`
      : `Python ${python.version}`,
    inputDescription:
      rawEnv.inputDescription ??
      (entrySafe ? toPosixPath(getCanonicalRelativePath(rootPath, entrySafe)) : finding.functionName ?? 'N/A'),
    profilerTool: rawEnv.runnerTool ?? 'costlens-benchmark-runner',
    toolVersion: rawEnv.toolVersion ?? '1.0',
    limitations,
  };

  const correctnessStatus: CorrectnessStatus = parsed.correctnessStatus ?? 'inconclusive';
  const correctnessDetails =
    parsed.correctnessDetails ?? 'No correctness details reported.';

  const rawSpeedup = parsed.benchmark?.speedupFactor;
  const validSpeedup =
    correctnessStatus === 'passed' &&
    typeof rawSpeedup === 'number' &&
    Number.isFinite(rawSpeedup)
      ? rawSpeedup
      : undefined;

  const benchmark: BenchmarkMetrics | undefined =
    parsed.benchmark && correctnessStatus !== 'failed'
      ? {
          runs: parsed.benchmark.runs,
          warmupRuns: parsed.benchmark.warmupRuns,
          originalMedianMs: parsed.benchmark.originalMedianMs,
          optimizedMedianMs: parsed.benchmark.optimizedMedianMs,
          originalStdDevMs: parsed.benchmark.originalStdDevMs,
          optimizedStdDevMs: parsed.benchmark.optimizedStdDevMs,
          originalPeakMemoryBytes: parsed.benchmark.originalPeakMemoryBytes,
          optimizedPeakMemoryBytes: parsed.benchmark.optimizedPeakMemoryBytes,
          speedupFactor: validSpeedup,
          memoryDeltaBytes: parsed.benchmark.memoryDeltaBytes,
          originalSamplesMs: parsed.benchmark.originalSamplesMs,
          optimizedSamplesMs: parsed.benchmark.optimizedSamplesMs,
          environment,
        }
      : undefined;

  const opt = finding.optimization;
  const entry: BenchmarkComparisonEntry = {
    findingId: finding.id,
    filePath: finding.filePath,
    relativePath: finding.relativePath,
    functionName: finding.functionName,
    ruleId: opt.ruleId,
    optimizationTitle: opt.title,
    category: opt.category,
    evidenceSource: opt.evidenceSource,
    correctnessStatus,
    correctnessDetails,
    benchmark,
  };

  return {
    findingId: finding.id,
    candidateCode: prepared.candidateCode,
    correctnessStatus,
    correctnessDetails,
    benchmark,
    environment,
    entry,
    limitations,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Benchmarks multiple optimizable findings sequentially to avoid CPU contention
 * and aggregates them into a BenchmarkRunSummary + updated CostFinding array.
 */
export async function benchmarkOptimizationBatch(options: {
  rootPath: string;
  findings: readonly CostFinding[];
  targetFindingIds?: readonly string[];
  toolchain?: PythonToolchainStatus;
  cppToolchain?: CppToolchainStatus;
  compileFlags?: readonly string[];
  entryFile?: string;
  entryArgs?: readonly string[];
  callExpression?: string;
  runs?: number;
  warmupRuns?: number;
  testMode?: BenchmarkTestMode;
  extensionPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number, finding: CostFinding) => void;
}): Promise<{
  summary: BenchmarkRunSummary;
  updatedFindings: CostFinding[];
}> {
  const startedAt = Date.now();
  const targetSet = options.targetFindingIds
    ? new Set(options.targetFindingIds)
    : undefined;

  const targets = options.findings.filter(
    (f) =>
      Boolean(f.optimization) &&
      (f.language === 'python' || f.language === 'cpp') &&
      (!targetSet || targetSet.has(f.id))
  );

  const resultsById = new Map<string, PythonBenchmarkResult>();
  const entries: BenchmarkComparisonEntry[] = [];
  const allLimitations = new Set<string>();
  const fallbackPyToolchain: PythonToolchainStatus = options.toolchain ?? {
    python: null,
    radon: { available: false },
    scalene: { available: false },
    limitations: [],
  };
  let lastEnv: RuntimeEnvironment = buildFallbackEnvironment(
    fallbackPyToolchain,
    options.entryFile
      ? toPosixPath(getCanonicalRelativePath(options.rootPath, options.entryFile))
      : 'function-level',
    []
  );

  for (let i = 0; i < targets.length; i++) {
    if (options.signal?.aborted) {
      break;
    }
    const target = targets[i];
    options.onProgress?.(i, targets.length, target);
    const entryExt = options.entryFile ? path.extname(options.entryFile).toLowerCase() : '';
    const entryLanguage: SupportedLanguage | undefined =
      entryExt === '.py' || entryExt === '.pyw'
        ? 'python'
        : entryExt
          ? 'cpp'
          : undefined;
    const matchedEntryFile =
      options.entryFile && entryLanguage === target.language ? options.entryFile : undefined;
    const matchedEntryArgs = matchedEntryFile ? options.entryArgs : undefined;

    const res =
      target.language === 'cpp'
        ? await runCppOptimizationBenchmark({
            rootPath: options.rootPath,
            finding: target,
            toolchain:
              options.cppToolchain ?? {
                compiler: null,
                clangAst: { available: false },
                clangTidy: { available: false },
                callgrind: { available: false },
                googleBenchmark: { available: false },
                limitations: ['No C++ compiler toolchain provided for C++ benchmarking.'],
              },
            entryFile: matchedEntryFile,
            entryArgs: matchedEntryArgs,
            compileFlags: options.compileFlags,
            runs: options.runs,
            warmupRuns: options.warmupRuns,
            timeoutMs: options.timeoutMs,
            signal: options.signal,
          })
        : isJaxFinding(target)
          ? await runJaxOptimizationBenchmark({
              rootPath: options.rootPath,
              finding: target,
              toolchain: fallbackPyToolchain,
              runs: options.runs,
              warmupRuns: options.warmupRuns,
              extensionPath: options.extensionPath,
              timeoutMs: options.timeoutMs,
              signal: options.signal,
            })
          : await runPythonOptimizationBenchmark({
            rootPath: options.rootPath,
            finding: target,
            toolchain: fallbackPyToolchain,
            entryFile: matchedEntryFile,
            entryArgs: matchedEntryArgs,
            callExpression: options.callExpression,
            runs: options.runs,
            warmupRuns: options.warmupRuns,
            testMode: options.testMode,
            extensionPath: options.extensionPath,
            timeoutMs: options.timeoutMs,
            signal: options.signal,
          });
    resultsById.set(target.id, res);
    entries.push(res.entry);
    lastEnv = res.environment;
    for (const lim of res.limitations) {
      allLimitations.add(lim);
    }
  }

  const updatedFindings = options.findings.map((f) => {
    const res = resultsById.get(f.id);
    if (!res || !f.optimization) {
      return f;
    }
    return {
      ...f,
      optimization: {
        ...f.optimization,
        correctnessStatus: res.correctnessStatus,
        correctnessDetails: res.correctnessDetails,
        benchmark: res.benchmark,
        candidateCode: res.candidateCode ?? f.optimization.candidateCode,
      },
    };
  });

  const {
    passedCount,
    failedCount,
    inconclusiveCount,
    improvedCount,
    regressedCount,
  } = summarizeBenchmarkEntries(entries);

  const summary: BenchmarkRunSummary = {
    benchmarkedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    entryRelativePath: options.entryFile
      ? toPosixPath(getCanonicalRelativePath(options.rootPath, options.entryFile))
      : undefined,
    runs: Math.max(1, options.runs ?? 7),
    warmupRuns: Math.max(0, options.warmupRuns ?? 2),
    totalEvaluated: entries.length,
    passedCount,
    failedCount,
    inconclusiveCount,
    improvedCount,
    regressedCount,
    entries,
    environment: lastEnv,
    limitations: Array.from(allLimitations),
  };

  return { summary, updatedFindings };
}
