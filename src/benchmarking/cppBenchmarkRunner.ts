import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  BenchmarkComparisonEntry,
  BenchmarkMetrics,
  CorrectnessStatus,
  CostFinding,
  RuntimeEnvironment,
} from '../core/findings';
import { prepareOptimizationCandidate } from '../core/optimizationEngine';
import {
  buildCppCompileArgs,
  normalizeComparePath,
  parseCompileCommandsJson,
  resolveCompanionCppSources,
  resolveMsvcEnv,
  stageCppWorkspaceCopy,
} from '../integrations/cpp/cppBuildHelper';
import { CppToolchainStatus } from '../integrations/toolManager';
import { isPathInsideRoot, resolveSafePath } from '../security/pathValidator';
import { runProcess } from '../security/processRunner';
import { toPosixPath } from '../utils/platform';
import { buildBenchmarkMetricsFromSamples, isAdvisoryOnlyEditPreview } from './benchmarkRunner';

export interface GoogleBenchmarkEntry {
  name: string;
  run_type?: string;
  aggregate_name?: string;
  real_time?: number;
  cpu_time?: number;
  time_unit?: string;
  iterations?: number;
  error_occurred?: boolean;
  error_message?: string;
}

export interface GoogleBenchmarkPayload {
  context?: {
    date?: string;
    host_name?: string;
    executable?: string;
    num_cpus?: number;
  };
  benchmarks?: GoogleBenchmarkEntry[];
}

function toMilliseconds(value: number, unit?: string): number {
  switch ((unit ?? 'ns').toLowerCase()) {
    case 's':
      return value * 1000;
    case 'ms':
      return value;
    case 'us':
      return value / 1000;
    case 'ns':
    default:
      return value / 1_000_000;
  }
}

export function verifyGoogleBenchmarkCorrectness(options: {
  originalJsonText: string;
  optimizedJsonText: string;
  benchmarkName?: string;
  externalTestsPassed?: boolean;
}): { status: CorrectnessStatus; details: string } {
  let origPayload: GoogleBenchmarkPayload;
  let candPayload: GoogleBenchmarkPayload;
  try {
    origPayload = JSON.parse(options.originalJsonText) as GoogleBenchmarkPayload;
    candPayload = JSON.parse(options.optimizedJsonText) as GoogleBenchmarkPayload;
  } catch (err) {
    return {
      status: 'failed',
      details: `Invalid Google Benchmark JSON output: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const filterFn = (e: GoogleBenchmarkEntry) =>
    !options.benchmarkName || e.name.includes(options.benchmarkName);
  const origEntries = (origPayload.benchmarks ?? []).filter(filterFn);
  const candEntries = (candPayload.benchmarks ?? []).filter(filterFn);

  if (candEntries.length === 0) {
    return {
      status: 'failed',
      details: 'Candidate Google Benchmark produced 0 benchmark entries.',
    };
  }

  const errored = candEntries.find((e) => e.error_occurred === true);
  if (errored) {
    return {
      status: 'failed',
      details: `Candidate Google Benchmark reported error_occurred on '${errored.name}': ${errored.error_message ?? 'unknown error'}`,
    };
  }

  const candNames = new Set(candEntries.map((e) => e.name));
  const missingFromCand = origEntries.filter((e) => !candNames.has(e.name));
  if (missingFromCand.length > 0) {
    return {
      status: 'failed',
      details: `Candidate Google Benchmark output is missing baseline benchmark(s): ${missingFromCand
        .map((e) => e.name)
        .slice(0, 3)
        .join(', ')}`,
    };
  }

  if (options.externalTestsPassed === true) {
    return {
      status: 'passed',
      details: 'Project C++ tests passed and Google Benchmark target executed with no error_occurred.',
    };
  }
  if (options.externalTestsPassed === false) {
    return {
      status: 'failed',
      details: 'Candidate failed project C++ tests despite Google Benchmark execution.',
    };
  }

  return {
    status: 'inconclusive',
    details:
      'Google Benchmark target executed cleanly (no error_occurred), but BENCHMARK_MAIN() alone does not verify return-value equivalence; add ctest or unit assertions to confirm correctness.',
  };
}

/**
 * Parses Google Benchmark `--benchmark_format=json` outputs for an original vs.
 * candidate benchmark target and computes `BenchmarkMetrics`.
 */
export function parseGoogleBenchmarkJson(options: {
  originalJsonText: string;
  optimizedJsonText: string;
  benchmarkName?: string;
  compilerFlags?: readonly string[];
  runs?: number;
  warmupRuns?: number;
}): BenchmarkMetrics {
  const origPayload = JSON.parse(options.originalJsonText) as GoogleBenchmarkPayload;
  const optPayload = JSON.parse(options.optimizedJsonText) as GoogleBenchmarkPayload;

  const pickEntries = (entries: readonly GoogleBenchmarkEntry[] = []) => {
    const filtered = options.benchmarkName
      ? entries.filter((e) => e.name.includes(options.benchmarkName!))
      : entries;
    const medianAgg = filtered.find((e) => e.aggregate_name === 'median');
    const stddevAgg = filtered.find((e) => e.aggregate_name === 'stddev');
    const iterations = filtered.filter((e) => !e.run_type || e.run_type === 'iteration');
    const samples = iterations
      .map((e) => toMilliseconds(e.real_time ?? e.cpu_time ?? 0, e.time_unit))
      .filter((v) => Number.isFinite(v) && v >= 0);

    const medianMs = medianAgg
      ? toMilliseconds(medianAgg.real_time ?? medianAgg.cpu_time ?? 0, medianAgg.time_unit)
      : undefined;
    const stdDevMs = stddevAgg
      ? toMilliseconds(stddevAgg.real_time ?? stddevAgg.cpu_time ?? 0, stddevAgg.time_unit)
      : undefined;
    return { samples, medianMs, stdDevMs };
  };

  const orig = pickEntries(origPayload.benchmarks);
  const opt = pickEntries(optPayload.benchmarks);

  const origSamples = orig.samples.length > 0 ? orig.samples : orig.medianMs !== undefined ? [orig.medianMs] : [0];
  const optSamples = opt.samples.length > 0 ? opt.samples : opt.medianMs !== undefined ? [opt.medianMs] : [0];

  const environment: RuntimeEnvironment = {
    os: `${os.platform()} ${os.release()}`,
    runtimeOrCompilerVersion: 'C++ (Google Benchmark)',
    compilerFlags: options.compilerFlags ? [...options.compilerFlags] : ['-O2'],
    inputDescription: options.benchmarkName ?? 'Google Benchmark suite',
    profilerTool: 'google-benchmark',
    toolVersion: 'json',
    limitations: [
      'Google Benchmark timings reflect the compiled benchmark harness and specified compiler optimization flags.',
    ],
  };

  const computed = buildBenchmarkMetricsFromSamples({
    runs: options.runs ?? Math.max(origSamples.length, 1),
    warmupRuns: options.warmupRuns ?? 0,
    originalSamplesMs: origSamples,
    optimizedSamplesMs: optSamples,
    environment,
  });

  if (orig.medianMs !== undefined && opt.medianMs !== undefined && opt.medianMs > 0) {
    return {
      ...computed,
      originalMedianMs: Number(orig.medianMs.toFixed(4)),
      optimizedMedianMs: Number(opt.medianMs.toFixed(4)),
      originalStdDevMs:
        orig.stdDevMs !== undefined ? Number(orig.stdDevMs.toFixed(4)) : computed.originalStdDevMs,
      optimizedStdDevMs:
        opt.stdDevMs !== undefined ? Number(opt.stdDevMs.toFixed(4)) : computed.optimizedStdDevMs,
      speedupFactor: Number((orig.medianMs / opt.medianMs).toFixed(4)),
    };
  }

  return computed;
}

export interface CppBenchmarkOptions {
  rootPath: string;
  finding: CostFinding;
  sourceText?: string;
  toolchain: CppToolchainStatus;
  entryFile?: string;
  entryArgs?: readonly string[];
  compileFlags?: readonly string[];
  testFile?: string;
  runs?: number;
  warmupRuns?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CppBenchmarkResult {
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

async function discoverStandaloneCppTestFile(
  rootPath: string,
  explicitTestFile?: string
): Promise<string | undefined> {
  if (explicitTestFile?.trim()) {
    const resolved = await resolveSafePath(rootPath, explicitTestFile);
    return fs.existsSync(resolved) ? resolved : undefined;
  }

  for (const sub of ['test', 'tests']) {
    const dir = path.join(rootPath, sub);
    if (!fs.existsSync(dir)) {
      continue;
    }
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile()) {
          continue;
        }
        const lower = ent.name.toLowerCase();
        if (
          (lower.startsWith('test_') || lower.endsWith('_test.cpp') || lower === 'tests.cpp') &&
          ['.cpp', '.cc', '.cxx'].includes(path.extname(lower))
        ) {
          return path.join(dir, ent.name);
        }
      }
    } catch {
      // Ignore unreadable test directory
    }
  }

  return undefined;
}

/**
 * Executes external C++ verification via standalone C++ test files or CMake/CTest
 * on both original and staged candidate sources so `verifyGoogleBenchmarkCorrectness()`
 * receives an authentic verification result.
 */
export async function runExternalCppVerification(options: {
  rootPath: string;
  candStageDir: string;
  targetSafe: string;
  stagedTarget: string;
  compiler: NonNullable<CppToolchainStatus['compiler']>;
  compilerEnv?: NodeJS.ProcessEnv;
  compileFlags: readonly string[];
  companionSources: readonly string[];
  toStagedPath: (absPath: string) => string;
  tmpDir: string;
  testFile?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ externalTestsPassed?: boolean; detail?: string }> {
  const {
    rootPath,
    candStageDir,
    targetSafe,
    stagedTarget,
    compiler,
    compilerEnv,
    compileFlags,
    companionSources,
    toStagedPath,
    tmpDir,
    testFile,
    timeoutMs,
    signal,
  } = options;

  const resolvedTestFile = await discoverStandaloneCppTestFile(rootPath, testFile);
  if (resolvedTestFile) {
    const exeSuffix = process.platform === 'win32' ? '.exe' : '';
    const testOrigExe = path.join(tmpDir, `test_orig${exeSuffix}`);
    const testCandExe = path.join(tmpDir, `test_cand${exeSuffix}`);
    const testOrigObj = path.join(tmpDir, '_obj_test_orig');
    const testCandObj = path.join(tmpDir, '_obj_test_cand');
    await fs.promises.mkdir(testOrigObj, { recursive: true });
    await fs.promises.mkdir(testCandObj, { recursive: true });

    const origSources = Array.from(
      new Set([resolvedTestFile, ...companionSources.filter((s) => path.resolve(s) !== path.resolve(resolvedTestFile))])
    );
    const candSources = origSources.map(toStagedPath);
    const candTestFile = toStagedPath(resolvedTestFile);

    const origComp = await runProcess(
      compiler.command,
      buildCppCompileArgs({
        compiler,
        compileFlags,
        sources: origSources,
        includeDirs: [path.dirname(resolvedTestFile), path.dirname(targetSafe), rootPath],
        outputExe: testOrigExe,
        objDir: testOrigObj,
      }),
      { cwd: rootPath, env: compilerEnv, timeoutMs, signal }
    );
    if (origComp.exitCode !== 0) {
      return {
        externalTestsPassed: undefined,
        detail: `Baseline C++ test '${path.basename(resolvedTestFile)}' failed to compile.`,
      };
    }

    const origRun = await runProcess(testOrigExe, [], { cwd: rootPath, timeoutMs, signal });
    if (origRun.exitCode !== 0) {
      return {
        externalTestsPassed: undefined,
        detail: `Baseline C++ test '${path.basename(resolvedTestFile)}' failed (exit ${origRun.exitCode}) before optimization.`,
      };
    }

    const candComp = await runProcess(
      compiler.command,
      buildCppCompileArgs({
        compiler,
        compileFlags,
        sources: candSources,
        includeDirs: [path.dirname(candTestFile), path.dirname(stagedTarget), candStageDir],
        outputExe: testCandExe,
        objDir: testCandObj,
      }),
      { cwd: candStageDir, env: compilerEnv, timeoutMs, signal }
    );
    if (candComp.exitCode !== 0) {
      return {
        externalTestsPassed: false,
        detail: `Candidate C++ test '${path.basename(resolvedTestFile)}' failed to compile: ${candComp.stderr.trim()}`,
      };
    }

    const candRun = await runProcess(testCandExe, [], { cwd: candStageDir, timeoutMs, signal });
    if (candRun.exitCode !== 0) {
      return {
        externalTestsPassed: false,
        detail: `Candidate failed C++ test '${path.basename(resolvedTestFile)}' (exit ${candRun.exitCode}).`,
      };
    }

    return {
      externalTestsPassed: true,
      detail: `C++ test '${path.basename(resolvedTestFile)}' passed on both baseline and candidate.`,
    };
  }

  const cmakeFile = path.join(rootPath, 'CMakeLists.txt');
  const existingCtest = path.join(rootPath, 'build', 'CTestTestfile.cmake');
  if (fs.existsSync(cmakeFile) && fs.existsSync(existingCtest)) {
    try {
      const ctestBuildDir = path.join(tmpDir, '_ctest_cand_build');
      const cfgRes = await runProcess(
        'cmake',
        ['-S', candStageDir, '-B', ctestBuildDir],
        { cwd: candStageDir, env: compilerEnv, timeoutMs, signal }
      );
      if (cfgRes.exitCode === 0) {
        const buildRes = await runProcess(
          'cmake',
          ['--build', ctestBuildDir],
          { cwd: candStageDir, env: compilerEnv, timeoutMs, signal }
        );
        if (buildRes.exitCode !== 0) {
          return {
            externalTestsPassed: false,
            detail: `CTest candidate build failed: ${buildRes.stderr.trim() || buildRes.stdout.trim()}`,
          };
        }
        const ctestRes = await runProcess(
          'ctest',
          ['--test-dir', ctestBuildDir, '--output-on-failure'],
          { cwd: candStageDir, timeoutMs, signal }
        );
        return {
          externalTestsPassed: ctestRes.exitCode === 0,
          detail:
            ctestRes.exitCode === 0
              ? 'CTest suite passed on staged candidate build.'
              : `CTest suite failed (exit ${ctestRes.exitCode}).`,
        };
      }
    } catch {
      // cmake/ctest unavailable on host
    }
  }

  return { externalTestsPassed: undefined };
}

/**
 * Stages a C++ optimization candidate in an isolated temporary directory without
 * mutating any user files on disk, compiles both original and candidate binaries
 * with identical compiler flags, checks stdout/exit-code equivalence, and runs
 * interleaved wall-clock timing.
 */
export async function runCppOptimizationBenchmark(
  options: CppBenchmarkOptions
): Promise<CppBenchmarkResult> {
  const startedAt = Date.now();
  const rootPath = path.resolve(options.rootPath);
  const { finding } = options;
  const runs = Math.max(1, options.runs ?? 5);
  const warmupRuns = Math.max(0, options.warmupRuns ?? 1);
  const timeoutMs = options.timeoutMs ?? 30000;
  const compileFlags = options.compileFlags?.length
    ? [...options.compileFlags]
    : ['-O2', '-std=c++17'];
  const args = options.entryArgs ? [...options.entryArgs] : [];

  const makeFailure = (
    status: CorrectnessStatus,
    details: string,
    limitations: string[],
    error?: string
  ): CppBenchmarkResult => {
    const environment: RuntimeEnvironment = {
      os: `${os.platform()} ${os.release()}`,
      runtimeOrCompilerVersion: options.toolchain.compiler
        ? `${options.toolchain.compiler.kind} ${options.toolchain.compiler.version}`
        : 'C++ compiler unavailable',
      compilerFlags: compileFlags,
      inputDescription: options.entryFile
        ? toPosixPath(path.relative(rootPath, options.entryFile))
        : finding.relativePath,
      profilerTool: 'costlens-cpp-benchmark',
      toolVersion: '1.0',
      limitations,
    };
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
      environment,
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
      ['Optimization suggestion missing.']
    );
  }

  if (isAdvisoryOnlyEditPreview(finding.optimization.editPreview)) {
    return makeFailure(
      'inconclusive',
      'Optimization preview is advisory/comment-only (no executable code change); benchmarking skipped to avoid measuring unchanged code.',
      ['Guidance/comment-only rules require manual refactoring before benchmarking.']
    );
  }

  let targetSafe: string;
  try {
    targetSafe = await resolveSafePath(rootPath, finding.filePath);
    if (!isPathInsideRoot(rootPath, targetSafe)) {
      throw new Error('Outside root');
    }
  } catch {
    return makeFailure(
      'inconclusive',
      `Target file '${finding.relativePath}' is outside the workspace root.`,
      ['Path containment prevented execution outside workspace root.']
    );
  }

  let sourceText = options.sourceText;
  if (sourceText === undefined) {
    sourceText = await fs.promises.readFile(targetSafe, 'utf8');
  }

  const prepared = prepareOptimizationCandidate(finding, sourceText, rootPath);
  if (!prepared.ok || !prepared.candidateCode) {
    return makeFailure(
      'inconclusive',
      prepared.reason ?? 'Candidate edit preview could not be materialized automatically.',
      ['Structural guidance requires manual edit before benchmarking.'],
      prepared.reason
    );
  }

  if (!options.toolchain.compiler) {
    return makeFailure(
      'inconclusive',
      'No C++ compiler (clang++, g++, or MSVC cl.exe) detected; cannot compile and benchmark C++ candidate.',
      options.toolchain.limitations,
      'C++ compiler unavailable.'
    );
  }

  const entrySafe = options.entryFile
    ? await resolveSafePath(rootPath, options.entryFile)
    : targetSafe;
  const entryText = await fs.promises.readFile(entrySafe, 'utf8');
  const isGoogleBenchmarkTarget =
    options.toolchain.googleBenchmark.available &&
    (/\bbenchmark\/benchmark\.h\b/.test(entryText) || /\bBENCHMARK\s*\(/.test(entryText));

  const compileCommands = options.toolchain.compileCommandsPath
    ? await parseCompileCommandsJson(options.toolchain.compileCommandsPath, rootPath)
    : [];
  const ccEntry = compileCommands.find(
    (cc) => normalizeComparePath(cc.filePath) === normalizeComparePath(entrySafe)
  );
  const effectiveFlags =
    ccEntry && ccEntry.flags.length > 0 ? ccEntry.flags : compileFlags;
  const companionSources = await resolveCompanionCppSources(
    rootPath,
    entrySafe,
    compileCommands
  );
  const origSources = [entrySafe, ...companionSources];
  const compilerEnv =
    options.toolchain.compiler.kind === 'cl'
      ? resolveMsvcEnv(options.toolchain.compiler.command)
      : undefined;

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-cpp-bench-'));
  try {
    const origObjDir = path.join(tmpDir, '_obj_orig');
    const candObjDir = path.join(tmpDir, '_obj_cand');
    const candStageDir = path.join(tmpDir, '_staged_src');
    await fs.promises.mkdir(origObjDir, { recursive: true });
    await fs.promises.mkdir(candObjDir, { recursive: true });
    await fs.promises.mkdir(candStageDir, { recursive: true });

    const { stagedTarget, toStagedPath } = await stageCppWorkspaceCopy(
      rootPath,
      candStageDir,
      targetSafe,
      prepared.candidateCode
    );
    const candSources = origSources.map(toStagedPath);
    const candEntry = toStagedPath(entrySafe);

    const exeSuffix = process.platform === 'win32' ? '.exe' : '';
    const origExe = path.join(tmpDir, `orig${exeSuffix}`);
    const candExe = path.join(tmpDir, `cand${exeSuffix}`);
    const gbenchIncludeDirs = isGoogleBenchmarkTarget
      ? options.toolchain.googleBenchmark.includeDirs ?? []
      : [];
    const gbenchLibraryDirs = isGoogleBenchmarkTarget
      ? options.toolchain.googleBenchmark.libraryDirs ?? []
      : [];
    const gbenchLibraries = isGoogleBenchmarkTarget
      ? options.toolchain.googleBenchmark.libraries ??
        (process.platform === 'win32' ? ['benchmark', 'shlwapi'] : ['benchmark', 'pthread'])
      : [];

    const origCompile = await runProcess(
      options.toolchain.compiler.command,
      buildCppCompileArgs({
        compiler: options.toolchain.compiler,
        compileFlags: effectiveFlags,
        sources: origSources,
        includeDirs: [path.dirname(entrySafe), rootPath, ...gbenchIncludeDirs],
        outputExe: origExe,
        objDir: origObjDir,
        libraryDirs: gbenchLibraryDirs,
        libraries: gbenchLibraries,
      }),
      { cwd: rootPath, env: compilerEnv, timeoutMs, signal: options.signal }
    );
    if (origCompile.exitCode !== 0) {
      return makeFailure(
        'inconclusive',
        `Original C++ target failed to compile: ${origCompile.stderr.trim() || origCompile.stdout.trim()}`,
        options.toolchain.limitations
      );
    }

    const candCompile = await runProcess(
      options.toolchain.compiler.command,
      buildCppCompileArgs({
        compiler: options.toolchain.compiler,
        compileFlags: effectiveFlags,
        sources: candSources,
        includeDirs: [path.dirname(stagedTarget), path.dirname(candEntry), candStageDir, ...gbenchIncludeDirs],
        outputExe: candExe,
        objDir: candObjDir,
        libraryDirs: gbenchLibraryDirs,
        libraries: gbenchLibraries,
      }),
      { cwd: candStageDir, env: compilerEnv, timeoutMs, signal: options.signal }
    );
    if (candCompile.exitCode !== 0) {
      return makeFailure(
        'failed',
        `Candidate C++ code failed to compile: ${candCompile.stderr.trim() || candCompile.stdout.trim()}`,
        options.toolchain.limitations
      );
    }

    // Real Google Benchmark execution path when target uses BENCHMARK(...) and libbenchmark is available
    if (isGoogleBenchmarkTarget) {
      const gbArgs = [
        '--benchmark_format=json',
        `--benchmark_repetitions=${runs}`,
        '--benchmark_report_aggregates_only=false',
        ...args,
      ];
      const origGb = await runProcess(origExe, gbArgs, {
        cwd: rootPath,
        timeoutMs,
        signal: options.signal,
      });
      const candGb = await runProcess(candExe, gbArgs, {
        cwd: candStageDir,
        timeoutMs,
        signal: options.signal,
      });
      if (origGb.exitCode !== 0) {
        return makeFailure(
          'inconclusive',
          `Baseline Google Benchmark exited with code ${origGb.exitCode}: ${origGb.stderr.trim()}`,
          options.toolchain.limitations
        );
      }
      if (candGb.exitCode !== 0) {
        return makeFailure(
          'failed',
          `Candidate Google Benchmark exited with code ${candGb.exitCode}: ${candGb.stderr.trim()}`,
          options.toolchain.limitations
        );
      }

      const extVerification = await runExternalCppVerification({
        rootPath,
        candStageDir,
        targetSafe,
        stagedTarget,
        compiler: options.toolchain.compiler,
        compilerEnv,
        compileFlags: effectiveFlags,
        companionSources,
        toStagedPath,
        tmpDir,
        testFile: options.testFile,
        timeoutMs,
        signal: options.signal,
      });

      const gbVerification = verifyGoogleBenchmarkCorrectness({
        originalJsonText: origGb.stdout,
        optimizedJsonText: candGb.stdout,
        externalTestsPassed: extVerification.externalTestsPassed,
      });

      const benchmark = parseGoogleBenchmarkJson({
        originalJsonText: origGb.stdout,
        optimizedJsonText: candGb.stdout,
        compilerFlags: effectiveFlags,
        runs,
        warmupRuns,
      });
      const opt = finding.optimization;
      const correctnessDetails = [
        `Compiled with ${effectiveFlags.join(' ')}.`,
        extVerification.detail,
        gbVerification.details,
      ]
        .filter(Boolean)
        .join(' ');
      const gbSpeedup =
        gbVerification.status === 'passed' ? benchmark.speedupFactor : undefined;
      const gatedBenchmark: BenchmarkMetrics | undefined =
        gbVerification.status === 'failed'
          ? undefined
          : { ...benchmark, speedupFactor: gbSpeedup };
      const entry: BenchmarkComparisonEntry = {
        findingId: finding.id,
        filePath: finding.filePath,
        relativePath: finding.relativePath,
        functionName: finding.functionName,
        ruleId: opt.ruleId,
        optimizationTitle: opt.title,
        category: opt.category,
        evidenceSource: opt.evidenceSource,
        correctnessStatus: gbVerification.status,
        correctnessDetails,
        benchmark: gatedBenchmark,
      };
      return {
        findingId: finding.id,
        candidateCode: prepared.candidateCode,
        correctnessStatus: gbVerification.status,
        correctnessDetails,
        benchmark: gatedBenchmark,
        environment: benchmark.environment,
        entry,
        limitations: benchmark.environment.limitations,
        durationMs: Date.now() - startedAt,
      };
    }

    const origCheck = await runProcess(origExe, args, { cwd: rootPath, timeoutMs, signal: options.signal });
    const candCheck = await runProcess(candExe, args, { cwd: candStageDir, timeoutMs, signal: options.signal });

    if (origCheck.exitCode !== 0) {
      return makeFailure(
        'inconclusive',
        `Baseline C++ executable exited with non-zero code ${origCheck.exitCode}.`,
        options.toolchain.limitations
      );
    }
    if (candCheck.exitCode !== 0 || candCheck.stdout !== origCheck.stdout) {
      return makeFailure(
        'failed',
        candCheck.exitCode !== 0
          ? `Candidate C++ executable failed with exit code ${candCheck.exitCode}.`
          : 'Candidate C++ stdout differed from original executable output.',
        options.toolchain.limitations
      );
    }

    const timeOne = async (exePath: string, runCwd: string): Promise<number> => {
      const t0 = process.hrtime.bigint();
      const res = await runProcess(exePath, args, { cwd: runCwd, timeoutMs, signal: options.signal });
      const ms = Number(process.hrtime.bigint() - t0) / 1_000_000;
      if (res.exitCode !== 0) {
        throw new Error(`Executable exited with code ${res.exitCode}`);
      }
      return ms;
    };

    for (let w = 0; w < warmupRuns; w++) {
      await timeOne(origExe, rootPath);
      await timeOne(candExe, candStageDir);
    }

    const origSamples: number[] = [];
    const candSamples: number[] = [];
    for (let r = 0; r < runs; r++) {
      if (r % 2 === 0) {
        origSamples.push(await timeOne(origExe, rootPath));
        candSamples.push(await timeOne(candExe, candStageDir));
      } else {
        candSamples.push(await timeOne(candExe, candStageDir));
        origSamples.push(await timeOne(origExe, rootPath));
      }
    }

    const limitations = [
      ...options.toolchain.limitations,
      'Wall-clock C++ benchmark timing includes process launch overhead unless compiled with a Google Benchmark target.',
    ];
    const environment: RuntimeEnvironment = {
      os: `${os.platform()} ${os.release()}`,
      runtimeOrCompilerVersion: `${options.toolchain.compiler.kind} ${options.toolchain.compiler.version}`,
      compilerFlags: effectiveFlags,
      inputDescription: `${toPosixPath(path.relative(rootPath, entrySafe))} ${args.join(' ')}`.trim(),
      profilerTool: `${options.toolchain.compiler.kind}-benchmark`,
      toolVersion: options.toolchain.compiler.version,
      limitations,
    };

    const benchmark = buildBenchmarkMetricsFromSamples({
      runs,
      warmupRuns,
      originalSamplesMs: origSamples,
      optimizedSamplesMs: candSamples,
      environment,
    });

    const opt = finding.optimization;
    const correctnessDetails =
      `Compiled cleanly (${origSources.length} TU(s), ${effectiveFlags.join(' ')}) and matched baseline stdout & exit code 0.`;
    const entry: BenchmarkComparisonEntry = {
      findingId: finding.id,
      filePath: finding.filePath,
      relativePath: finding.relativePath,
      functionName: finding.functionName,
      ruleId: opt.ruleId,
      optimizationTitle: opt.title,
      category: opt.category,
      evidenceSource: opt.evidenceSource,
      correctnessStatus: 'passed',
      correctnessDetails,
      benchmark,
    };

    return {
      findingId: finding.id,
      candidateCode: prepared.candidateCode,
      correctnessStatus: 'passed',
      correctnessDetails,
      benchmark,
      environment,
      entry,
      limitations,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
}
