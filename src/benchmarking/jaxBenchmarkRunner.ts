import * as fs from 'fs';
import * as path from 'path';
import {
  BenchmarkComparisonEntry,
  BenchmarkMetrics,
  CostFinding,
  CorrectnessStatus,
  RuntimeEnvironment,
} from '../core/findings';
import { prepareOptimizationCandidate } from '../core/optimizationEngine';
import { JAX_OPTIMIZATION_RULE_ID, getJaxInstallCommand } from '../integrations/jax/jaxEnvironment';
import { resolvePythonScriptsDir } from '../integrations/python/pythonStaticAnalyzer';
import { PythonToolchainStatus } from '../integrations/toolManager';
import { isPathInsideRoot, resolveSafePath } from '../security/pathValidator';
import { runProcess } from '../security/processRunner';
import { buildBenchmarkMetricsFromSamples, isAdvisoryOnlyEditPreview } from './benchmarkRunner';
import type { PythonBenchmarkResult } from './benchmarkRunner';

export interface JaxBenchmarkOptions {
  rootPath: string;
  finding: CostFinding;
  sourceText?: string;
  toolchain: PythonToolchainStatus;
  runs?: number;
  warmupRuns?: number;
  seed?: number;
  verifySizes?: readonly number[];
  benchmarkSize?: number;
  tolerance?: { rtol?: number; atol?: number };
  extensionPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface RawJaxVerificationCase {
  case?: string;
  passed?: boolean;
  maxAbsDiff?: number | null;
  detail?: string;
  originalShape?: number[];
  candidateShape?: number[];
}

interface RawJaxVerification {
  cases?: RawJaxVerificationCase[];
  tolerance?: { rtol?: number; atol?: number };
  x64Enabled?: boolean;
}

interface RawJaxEnvironment {
  os?: string;
  pythonVersion?: string;
  inputDescription?: string;
  runnerTool?: string;
  toolVersion?: string;
  limitations?: string[];
  jaxVersion?: string;
  jaxlibVersion?: string;
  x64Enabled?: boolean;
  devices?: string[];
}

interface RawJaxBenchmark {
  runs?: number;
  warmupRuns?: number;
  originalSamplesMs?: number[];
  optimizedSamplesMs?: number[];
  firstOptimizedCallMs?: number;
  estimatedJitCompileMs?: number;
  syncStrategy?: string;
  benchmarkSize?: number;
  tolerance?: { rtol?: number; atol?: number };
  verificationCases?: RawJaxVerificationCase[];
}

interface RawJaxResult {
  error?: string | null;
  missingDependency?: string;
  correctnessStatus?: CorrectnessStatus;
  correctnessDetails?: string;
  verification?: RawJaxVerification;
  benchmark?: RawJaxBenchmark | null;
  environment?: RawJaxEnvironment;
  limitations?: string[];
}

function buildJaxFallbackEnvironment(
  toolchain: PythonToolchainStatus,
  inputDescription: string,
  limitations: string[]
): RuntimeEnvironment {
  const pythonPart = toolchain.python ? `Python ${toolchain.python.version}` : 'Python unavailable';
  const jax = toolchain.jax;
  const runtimeParts = [pythonPart];
  if (jax?.available && jax.version) {
    runtimeParts.push(`JAX ${jax.version}`);
  }
  return {
    os: `${process.platform} (${process.arch})`,
    runtimeOrCompilerVersion: runtimeParts.join('; '),
    inputDescription,
    profilerTool: 'costlens-jax-runner',
    toolVersion: '1.0',
    limitations,
  };
}

function isValidSampleArray(values: unknown): values is number[] {
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    values.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
  );
}

/**
 * Verifies functional equivalence and benchmarks a JAX optimization candidate in
 * an isolated Python child process. The original module is read from disk and
 * the candidate module is executed in-memory only; no workspace file is mutated.
 */
export async function runJaxOptimizationBenchmark(
  options: JaxBenchmarkOptions
): Promise<PythonBenchmarkResult> {
  const startedAt = Date.now();
  const rootPath = path.resolve(options.rootPath);
  const { finding } = options;
  const runs = Math.max(1, options.runs ?? 7);
  const warmupRuns = Math.max(0, options.warmupRuns ?? 2);
  const timeoutMs = Math.max(options.timeoutMs ?? 60000, 60000);
  const opt = finding.optimization;

  const makeFailure = (
    status: CorrectnessStatus,
    details: string,
    limitations: string[],
    error?: string
  ): PythonBenchmarkResult => {
    const env = buildJaxFallbackEnvironment(
      options.toolchain,
      `JAX ${finding.jaxTransform?.transformationKind ?? 'numerical acceleration'} for ${finding.functionName ?? finding.relativePath}`,
      limitations
    );
    const entry: BenchmarkComparisonEntry = {
      findingId: finding.id,
      filePath: finding.filePath,
      relativePath: finding.relativePath,
      functionName: finding.functionName,
      ruleId: opt?.ruleId ?? JAX_OPTIMIZATION_RULE_ID,
      optimizationTitle: opt?.title ?? finding.title,
      category: opt?.category ?? 'numerical-acceleration',
      evidenceSource: opt?.evidenceSource ?? 'static-estimate',
      correctnessStatus: status,
      correctnessDetails: details,
      notes: error,
      ...(opt?.jax ? { jax: opt.jax } : {}),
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

  if (!finding.jaxTransform) {
    return makeFailure(
      'inconclusive',
      'Finding does not carry JAX transformation metadata required for verification.',
      ['JAX transformation metadata missing on finding.'],
      'Missing jaxTransform metadata.'
    );
  }

  if (isAdvisoryOnlyEditPreview(finding.optimization.editPreview)) {
    return makeFailure(
      'inconclusive',
      'JAX optimization preview is advisory/comment-only (no executable code change); verification and benchmarking skipped.',
      ['Guidance/comment-only suggestions require manual refactoring before benchmarking.']
    );
  }

  if (finding.language !== 'python') {
    return makeFailure(
      'inconclusive',
      `JAX verification supports Python findings only; received ${finding.language}.`,
      ['Only Python findings are supported by the JAX runner.']
    );
  }

  if (!options.toolchain.python) {
    return makeFailure(
      'inconclusive',
      'No Python 3 interpreter was found to execute JAX verification and benchmarking.',
      ['Python 3 interpreter not detected.'],
      'Python 3 interpreter not found.'
    );
  }

  if (options.toolchain.jax && !options.toolchain.jax.available) {
    const installHint = getJaxInstallCommand(options.toolchain);
    const reason =
      options.toolchain.jax.reason ??
      `JAX was not found in ${options.toolchain.python.displayPath}.`;
    const details = `JAX verification and benchmarking require the optional JAX package. ${reason} Install it with: ${installHint}`;
    return makeFailure(
      'inconclusive',
      details,
      [
        details,
        'Static JAX previews remain available without JAX; no benchmark was performed.',
      ],
      installHint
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
      prepared.reason ?? 'Could not prepare non-mutating JAX optimization candidate.',
      ['Candidate preparation failed; source code may have changed or requires manual refactoring.'],
      prepared.reason
    );
  }

  const scriptsDir = resolvePythonScriptsDir(options.extensionPath);
  const runnerScript = path.join(scriptsDir, 'jax_runner.py');
  if (!fs.existsSync(runnerScript)) {
    return makeFailure(
      'inconclusive',
      `CostLens JAX runner script missing at ${runnerScript}.`,
      ['Missing python/jax_runner.py.'],
      'Missing jax_runner.py.'
    );
  }

  const payload = JSON.stringify({
    rootPath,
    targetFile: targetSafe,
    candidateCode: prepared.candidateCode,
    functionName: finding.functionName,
    runs,
    warmupRuns,
    seed: options.seed,
    verifySizes: options.verifySizes ? [...options.verifySizes] : undefined,
    benchmarkSize: options.benchmarkSize,
    tolerance: options.tolerance,
  });

  const python = options.toolchain.python;
  const proc = await runProcess(
    python.command,
    [...python.prefixArgs, '-B', runnerScript],
    {
      cwd: rootPath,
      stdinData: payload,
      timeoutMs,
      signal: options.signal,
    }
  );

  if (proc.cancelled) {
    return makeFailure(
      'inconclusive',
      'JAX verification/benchmarking cancelled by user.',
      ['Benchmark run was cancelled.'],
      'Cancelled'
    );
  }

  if (proc.timedOut) {
    return makeFailure(
      'inconclusive',
      `JAX verification/benchmark subprocess timed out after ${timeoutMs} ms.`,
      [`Execution exceeded timeout (${timeoutMs} ms).`],
      'Timed out'
    );
  }

  const rawText = proc.stdout.trim();
  if (!rawText) {
    const errDetail = proc.stderr.trim() || `Exit code ${proc.exitCode}`;
    return makeFailure(
      'inconclusive',
      `JAX runner produced no JSON output: ${errDetail}`,
      [errDetail],
      errDetail
    );
  }

  let parsed: RawJaxResult;
  try {
    const lines = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0);
    parsed = JSON.parse(lines[lines.length - 1]) as RawJaxResult;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeFailure(
      'inconclusive',
      `Failed to parse JAX runner output: ${msg}`,
      ['Invalid JSON emitted by JAX runner.'],
      msg
    );
  }

  if (parsed.error) {
    const rawEnvLimitations = Array.isArray(parsed.environment?.limitations)
      ? parsed.environment!.limitations!
      : Array.isArray(parsed.limitations) && parsed.limitations.length > 0
        ? parsed.limitations
        : [parsed.error];
    const baseDetails = parsed.correctnessDetails ?? parsed.error;
    const installHint = getJaxInstallCommand(options.toolchain);
    const details =
      parsed.missingDependency === 'jax'
        ? `${baseDetails}${/[.]$/.test(baseDetails) ? '' : '.'} Install command: ${installHint}`
        : baseDetails;
    return makeFailure(
      'inconclusive',
      details,
      rawEnvLimitations,
      parsed.missingDependency === 'jax' ? installHint : parsed.error
    );
  }

  const rawEnv = parsed.environment ?? {};
  const limitations =
    Array.isArray(rawEnv.limitations) && rawEnv.limitations.length > 0
      ? rawEnv.limitations
      : Array.isArray(parsed.limitations) && parsed.limitations.length > 0
        ? parsed.limitations
        : ['JAX verification/benchmark completed with standard JAX runner limitations.'];

  const jaxEnvParts = [rawEnv.pythonVersion ? `Python ${rawEnv.pythonVersion}` : `Python ${python.version}`];
  if (rawEnv.jaxVersion) {
    jaxEnvParts.push(`JAX ${rawEnv.jaxVersion}`);
  }
  if (rawEnv.jaxlibVersion) {
    jaxEnvParts.push(`jaxlib ${rawEnv.jaxlibVersion}`);
  }
  const environment: RuntimeEnvironment = {
    os: rawEnv.os ?? `${process.platform} (${process.arch})`,
    runtimeOrCompilerVersion: jaxEnvParts.join('; '),
    inputDescription:
      rawEnv.inputDescription ??
      finding.jaxTransform.inputDescription ??
      finding.functionName ??
      'N/A',
    profilerTool: rawEnv.runnerTool ?? 'costlens-jax-runner',
    toolVersion: rawEnv.toolVersion ?? '1.0',
    limitations,
  };

  const correctnessStatus: CorrectnessStatus = parsed.correctnessStatus ?? 'inconclusive';
  const correctnessDetails = parsed.correctnessDetails ?? 'No correctness details reported.';

  if (correctnessStatus !== 'passed') {
    const entry: BenchmarkComparisonEntry = {
      findingId: finding.id,
      filePath: finding.filePath,
      relativePath: finding.relativePath,
      functionName: finding.functionName,
      ruleId: opt!.ruleId,
      optimizationTitle: opt!.title,
      category: opt!.category,
      evidenceSource: opt!.evidenceSource,
      correctnessStatus,
      correctnessDetails,
      ...(opt!.jax ? { jax: opt!.jax } : {}),
    };
    return {
      findingId: finding.id,
      candidateCode: prepared.candidateCode,
      correctnessStatus,
      correctnessDetails,
      benchmark: undefined,
      environment,
      entry,
      limitations,
      durationMs: Date.now() - startedAt,
    };
  }

  const rawBench = parsed.benchmark;
  if (
    !rawBench ||
    !isValidSampleArray(rawBench.originalSamplesMs) ||
    !isValidSampleArray(rawBench.optimizedSamplesMs) ||
    typeof rawBench.runs !== 'number' ||
    typeof rawBench.warmupRuns !== 'number'
  ) {
    return makeFailure(
      'inconclusive',
      'JAX runner reported passed verification but returned invalid or missing benchmark samples.',
      [...limitations, 'Benchmark sample arrays were missing/invalid; no speedup was recorded.'],
      'Invalid JAX benchmark output.'
    );
  }

  const verificationCases =
    rawBench.verificationCases ??
    parsed.verification?.cases ??
    [];
  const tolerance = rawBench.tolerance ?? parsed.verification?.tolerance;

  const metrics: BenchmarkMetrics = buildBenchmarkMetricsFromSamples({
    runs: rawBench.runs,
    warmupRuns: rawBench.warmupRuns,
    originalSamplesMs: rawBench.originalSamplesMs,
    optimizedSamplesMs: rawBench.optimizedSamplesMs,
    environment,
  });

  metrics.jax = {
    transformationKind: finding.jaxTransform.transformationKind,
    jitCompileTimeMs:
      typeof rawBench.estimatedJitCompileMs === 'number' && Number.isFinite(rawBench.estimatedJitCompileMs)
        ? rawBench.estimatedJitCompileMs
        : undefined,
    firstOptimizedCallMs:
      typeof rawBench.firstOptimizedCallMs === 'number' && Number.isFinite(rawBench.firstOptimizedCallMs)
        ? rawBench.firstOptimizedCallMs
        : undefined,
    syncStrategy: rawBench.syncStrategy,
    verificationCases: verificationCases.length > 0 ? verificationCases.length : undefined,
    toleranceRtol: tolerance?.rtol,
    toleranceAtol: tolerance?.atol,
    benchmarkSize: rawBench.benchmarkSize,
    jaxVersion: rawEnv.jaxVersion,
    jaxlibVersion: rawEnv.jaxlibVersion,
    x64Enabled: rawEnv.x64Enabled ?? parsed.verification?.x64Enabled,
    devices: Array.isArray(rawEnv.devices) ? rawEnv.devices : undefined,
  };

  const entry: BenchmarkComparisonEntry = {
    findingId: finding.id,
    filePath: finding.filePath,
    relativePath: finding.relativePath,
    functionName: finding.functionName,
    ruleId: opt!.ruleId,
    optimizationTitle: opt!.title,
    category: opt!.category,
    evidenceSource: opt!.evidenceSource,
    correctnessStatus,
    correctnessDetails,
    benchmark: metrics,
    ...(opt!.jax ? { jax: opt!.jax } : {}),
  };

  return {
    findingId: finding.id,
    candidateCode: prepared.candidateCode,
    correctnessStatus,
    correctnessDetails,
    benchmark: metrics,
    environment,
    entry,
    limitations,
    durationMs: Date.now() - startedAt,
  };
}
