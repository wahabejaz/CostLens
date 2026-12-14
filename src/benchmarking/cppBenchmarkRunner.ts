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
  buildRuntimeExecutionEnv,
  CompileCommandInfo,
  hasMainEntrypoint,
  mergeCompileCommandFlags,
  normalizeComparePath,
  parseCompileCommandsJson,
  rebaseFlagsForStagedWorkspace,
  resolveCompanionCppSources,
  resolveMsvcEnv,
  stageCppWorkspaceCopy,
} from '../integrations/cpp/cppBuildHelper';
import { CppToolchainStatus } from '../integrations/toolManager';
import {
  getCanonicalRelativePath,
  isPathInsideRoot,
  resolveSafePath,
} from '../security/pathValidator';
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
  runProcessFn?: typeof runProcess;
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

async function tryRunProcess(
  execFn: typeof runProcess,
  command: string,
  args: readonly string[],
  options: Parameters<typeof runProcess>[2]
): Promise<
  | { ok: true; result: Awaited<ReturnType<typeof runProcess>> }
  | { ok: false; error: string }
> {
  try {
    const result = await execFn(command, args, options);
    if (result.timedOut) {
      return { ok: false, error: `Timed out executing ${path.basename(command)}` };
    }
    if (result.cancelled) {
      return { ok: false, error: `Cancelled executing ${path.basename(command)}` };
    }
    return { ok: true, result };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export type CppTestFileKind = 'standalone' | 'framework-dependent' | 'helper';

export interface DiscoveredCppTestCandidate {
  filePath: string;
  kind: CppTestFileKind;
  reason: string;
}

export interface CppTestDiscoveryResult {
  standaloneFiles: string[];
  frameworkDependentFiles: string[];
  helperFiles: string[];
  hasCmakeTests: boolean;
}

const CPP_HEADER_EXTS = new Set(['.h', '.hpp', '.hh', '.hxx', '.h++']);

function isCppTestFilename(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    /^test_.+\.(?:cpp|cc|cxx)$/.test(lower) ||
    /_test\.(?:cpp|cc|cxx)$/.test(lower) ||
    /^tests?\.(?:cpp|cc|cxx)$/.test(lower)
  );
}

/**
 * Classifies a candidate C++ test file as standalone, framework-dependent, or
 * helper-only so external test verification never compiles arbitrary files blindly
 * and never relies on `compile_commands.json` as a linker-library guarantee.
 */
export function classifyCppTestCandidate(
  filePath: string,
  content: string,
  _compileCommands: readonly CompileCommandInfo[] = []
): DiscoveredCppTestCandidate {
  const hasMain = hasMainEntrypoint(content);
  const includesExternalFramework =
    /#\s*include\s*[<"](?:gtest\/gtest\.h|gmock\/gmock\.h|boost\/test\/|catch2\/|doctest\/)/.test(
      content
    );
  const usesTestMacros =
    /\b(?:TEST|TEST_F|TEST_P|TYPED_TEST|TEST_CASE|SCENARIO|BOOST_AUTO_TEST_CASE)\s*\(/.test(
      content
    );

  if (!hasMain) {
    if (includesExternalFramework || usesTestMacros) {
      return {
        filePath,
        kind: 'framework-dependent',
        reason: 'Uses unit-test framework macros without a standalone entrypoint.',
      };
    }
    return {
      filePath,
      kind: 'helper',
      reason: 'Defines no test entrypoint (treated as helper/support file).',
    };
  }

  if (includesExternalFramework) {
    return {
      filePath,
      kind: 'framework-dependent',
      reason: 'Includes external test framework headers requiring CMake/CTest or framework linkage.',
    };
  }

  return {
    filePath,
    kind: 'standalone',
    reason: 'Defines a self-contained test entrypoint.',
  };
}

function findCtestTestfile(rootPath: string): boolean {
  const directCandidates = [
    path.join(rootPath, 'build', 'CTestTestfile.cmake'),
    path.join(rootPath, 'out', 'build', 'CTestTestfile.cmake'),
  ];
  if (directCandidates.some((p) => fs.existsSync(p))) {
    return true;
  }
  const outBuild = path.join(rootPath, 'out', 'build');
  if (fs.existsSync(outBuild)) {
    try {
      for (const ent of fs.readdirSync(outBuild, { withFileTypes: true })) {
        if (ent.isDirectory() && fs.existsSync(path.join(outBuild, ent.name, 'CTestTestfile.cmake'))) {
          return true;
        }
      }
    } catch {
      // Ignore unreadable out/build directory
    }
  }
  return false;
}

export async function discoverCppTestCandidates(
  rootPath: string,
  explicitTestFile?: string,
  compileCommands: readonly CompileCommandInfo[] = []
): Promise<CppTestDiscoveryResult> {
  const standaloneFiles: string[] = [];
  const frameworkDependentFiles: string[] = [];
  const helperFiles: string[] = [];

  const classifyAndPush = async (candidatePath: string) => {
    try {
      const text = await fs.promises.readFile(candidatePath, 'utf8');
      const classified = classifyCppTestCandidate(candidatePath, text, compileCommands);
      if (classified.kind === 'standalone') {
        standaloneFiles.push(candidatePath);
      } else if (classified.kind === 'framework-dependent') {
        frameworkDependentFiles.push(candidatePath);
      } else {
        helperFiles.push(candidatePath);
      }
    } catch {
      // Ignore unreadable test file
    }
  };

  if (explicitTestFile?.trim()) {
    const resolved = await resolveSafePath(rootPath, explicitTestFile);
    if (fs.existsSync(resolved)) {
      await classifyAndPush(resolved);
    }
  } else {
    const discoveredPaths: string[] = [];
    for (const sub of ['test', 'tests']) {
      const dir = path.join(rootPath, sub);
      if (!fs.existsSync(dir)) {
        continue;
      }
      try {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.isFile() && isCppTestFilename(ent.name)) {
            discoveredPaths.push(path.join(dir, ent.name));
          }
        }
      } catch {
        // Ignore unreadable test directory
      }
    }
    discoveredPaths.sort();
    for (const p of discoveredPaths) {
      await classifyAndPush(p);
    }
  }

  let hasCmakeTests = false;
  const cmakeFile = path.join(rootPath, 'CMakeLists.txt');
  if (fs.existsSync(cmakeFile)) {
    if (findCtestTestfile(rootPath)) {
      hasCmakeTests = true;
    } else {
      try {
        const cmakeText = await fs.promises.readFile(cmakeFile, 'utf8');
        hasCmakeTests = /\b(?:enable_testing|add_test|gtest_discover_tests|catch_discover_tests)\s*\(/i.test(
          cmakeText
        );
      } catch {
        hasCmakeTests = false;
      }
    }
  }

  return {
    standaloneFiles,
    frameworkDependentFiles,
    helperFiles,
    hasCmakeTests,
  };
}

/**
 * Executes external C++ verification via standalone C++ test files or CMake/CTest
 * on both original and staged candidate sources so `verifyGoogleBenchmarkCorrectness()`
 * receives a conservative, authentic verification result.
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
  toolchain?: CppToolchainStatus;
  compileCommands?: readonly CompileCommandInfo[];
  timeoutMs: number;
  signal?: AbortSignal;
  runProcessFn?: typeof runProcess;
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
    toolchain,
    compileCommands = [],
    timeoutMs,
    signal,
    runProcessFn = runProcess,
  } = options;

  const discovery = await discoverCppTestCandidates(rootPath, testFile, compileCommands);
  const runEnv = buildRuntimeExecutionEnv(toolchain?.googleBenchmark.binDirs, compilerEnv);
  const targetIsHeader = CPP_HEADER_EXTS.has(path.extname(targetSafe).toLowerCase());
  const targetText = await fs.promises.readFile(targetSafe, 'utf8').catch(() => '');
  const targetDefinesMain = !targetIsHeader && hasMainEntrypoint(targetText);
  let standaloneFallbackNote: string | undefined;

  // 1. Standalone C++ test files: verify ALL baselines first, then verify candidates
  if (discovery.standaloneFiles.length > 0 && !targetDefinesMain) {
    const exeSuffix = process.platform === 'win32' ? '.exe' : '';
    const testCompanionSet = new Set(companionSources.map((s) => path.resolve(s)));
    if (!targetIsHeader) {
      testCompanionSet.add(path.resolve(targetSafe));
    }
    for (const resolvedTestFile of discovery.standaloneFiles) {
      const testHelpers = await resolveCompanionCppSources(rootPath, resolvedTestFile, compileCommands);
      for (const h of testHelpers) {
        testCompanionSet.add(path.resolve(h));
      }
    }
    const safeCompanions = Array.from(testCompanionSet);

    interface PreparedStandaloneTest {
      testName: string;
      resolvedTestFile: string;
      candTestFile: string;
      origSources: string[];
      candSources: string[];
      origFlags: string[];
      candFlags: string[];
      extraIncludeDirs: string[];
      libraryDirs: string[];
      libraries: string[];
      testOrigExe: string;
      testCandExe: string;
      testOrigObj: string;
      testCandObj: string;
    }

    const preparedTests: PreparedStandaloneTest[] = [];
    for (let idx = 0; idx < discovery.standaloneFiles.length; idx++) {
      const resolvedTestFile = discovery.standaloneFiles[idx];
      const testName = path.basename(resolvedTestFile);
      const testText = await fs.promises.readFile(resolvedTestFile, 'utf8').catch(() => '');
      const testOrigExe = path.join(tmpDir, `test_orig_${idx}${exeSuffix}`);
      const testCandExe = path.join(tmpDir, `test_cand_${idx}${exeSuffix}`);
      const testOrigObj = path.join(tmpDir, `_obj_test_orig_${idx}`);
      const testCandObj = path.join(tmpDir, `_obj_test_cand_${idx}`);
      await fs.promises.mkdir(testOrigObj, { recursive: true });
      await fs.promises.mkdir(testCandObj, { recursive: true });

      const origSources = Array.from(
        new Set([
          resolvedTestFile,
          ...safeCompanions.filter((s) => normalizeComparePath(s) !== normalizeComparePath(resolvedTestFile)),
        ])
      );
      const candSources = origSources.map(toStagedPath);
      const candTestFile = toStagedPath(resolvedTestFile);
      const merged = mergeCompileCommandFlags(compileCommands, origSources, compileFlags);
      const needsGbench = /\bbenchmark\/benchmark\.h\b/.test(testText);
      const extraIncludeDirs = needsGbench ? toolchain?.googleBenchmark.includeDirs ?? [] : [];
      const libraryDirs = Array.from(
        new Set([
          ...merged.libraryDirs,
          ...(needsGbench ? toolchain?.googleBenchmark.libraryDirs ?? [] : []),
        ])
      );
      const libraries = Array.from(
        new Set([
          ...merged.libraries,
          ...(needsGbench ? toolchain?.googleBenchmark.libraries ?? [] : []),
        ])
      );

      preparedTests.push({
        testName,
        resolvedTestFile,
        candTestFile,
        origSources,
        candSources,
        origFlags: merged.flags,
        candFlags: rebaseFlagsForStagedWorkspace(merged.flags, rootPath, candStageDir),
        extraIncludeDirs,
        libraryDirs,
        libraries,
        testOrigExe,
        testCandExe,
        testOrigObj,
        testCandObj,
      });
    }

    // Phase 1A: establish baseline health across all standalone tests before judging candidate
    let baselineCompileAborted = false;
    for (const item of preparedTests) {
      const origCompProc = await tryRunProcess(
        runProcessFn,
        compiler.command,
        buildCppCompileArgs({
          compiler,
          compileFlags: item.origFlags,
          sources: item.origSources,
          includeDirs: [
            path.dirname(item.resolvedTestFile),
            path.dirname(targetSafe),
            rootPath,
            ...item.extraIncludeDirs,
          ],
          outputExe: item.testOrigExe,
          objDir: item.testOrigObj,
          libraryDirs: item.libraryDirs,
          libraries: item.libraries,
        }),
        { cwd: rootPath, env: compilerEnv, timeoutMs, signal }
      );
      if (!origCompProc.ok) {
        standaloneFallbackNote = `Baseline C++ test '${item.testName}' compiler launch failed: ${origCompProc.error}`;
        baselineCompileAborted = true;
        break;
      }
      if (origCompProc.result.exitCode !== 0) {
        standaloneFallbackNote = `Baseline C++ test '${item.testName}' failed to compile (exit ${origCompProc.result.exitCode}): ${origCompProc.result.stderr.trim() || origCompProc.result.stdout.trim() || 'compile error'}`;
        baselineCompileAborted = true;
        break;
      }

      const origRunProc = await tryRunProcess(runProcessFn, item.testOrigExe, [], {
        cwd: rootPath,
        env: runEnv,
        timeoutMs,
        signal,
      });
      if (!origRunProc.ok) {
        return {
          externalTestsPassed: undefined,
          detail: `Baseline C++ test '${item.testName}' execution failed before optimization: ${origRunProc.error}`,
        };
      }
      if (origRunProc.result.exitCode !== 0) {
        return {
          externalTestsPassed: undefined,
          detail: `Baseline C++ test '${item.testName}' failed (exit ${origRunProc.result.exitCode}) before optimization.`,
        };
      }
    }

    if (baselineCompileAborted) {
      if (!discovery.hasCmakeTests) {
        return {
          externalTestsPassed: undefined,
          detail: standaloneFallbackNote,
        };
      }
      // Fall through to CMake/CTest when standalone direct compilation could not resolve project dependencies
    } else {
      // Phase 1B: all baseline standalone tests passed; verify candidate builds & runs
      for (const item of preparedTests) {
        const candCompProc = await tryRunProcess(
          runProcessFn,
          compiler.command,
          buildCppCompileArgs({
            compiler,
            compileFlags: item.candFlags,
            sources: item.candSources,
            includeDirs: [
              path.dirname(item.candTestFile),
              path.dirname(stagedTarget),
              candStageDir,
              ...item.extraIncludeDirs,
            ],
            outputExe: item.testCandExe,
            objDir: item.testCandObj,
            libraryDirs: item.libraryDirs,
            libraries: item.libraries,
          }),
          { cwd: candStageDir, env: compilerEnv, timeoutMs, signal }
        );
        if (!candCompProc.ok) {
          return {
            externalTestsPassed: false,
            detail: `Candidate C++ test '${item.testName}' compiler launch failed: ${candCompProc.error}`,
          };
        }
        if (candCompProc.result.exitCode !== 0) {
          return {
            externalTestsPassed: false,
            detail: `Candidate C++ test '${item.testName}' failed to compile: ${candCompProc.result.stderr.trim() || candCompProc.result.stdout.trim() || `exit ${candCompProc.result.exitCode}`}`,
          };
        }

        const candRunProc = await tryRunProcess(runProcessFn, item.testCandExe, [], {
          cwd: candStageDir,
          env: runEnv,
          timeoutMs,
          signal,
        });
        if (!candRunProc.ok) {
          return {
            externalTestsPassed: false,
            detail: `Candidate C++ test '${item.testName}' execution failed: ${candRunProc.error}`,
          };
        }
        if (candRunProc.result.exitCode !== 0) {
          return {
            externalTestsPassed: false,
            detail: `Candidate failed C++ test '${item.testName}' (exit ${candRunProc.result.exitCode}).`,
          };
        }
      }

      return {
        externalTestsPassed: true,
        detail: `C++ standalone test(s) passed on both baseline and candidate (${preparedTests
          .map((t) => t.testName)
          .join(', ')}).`,
      };
    }
  }

  // 2. CMake/CTest path (baseline verified before blaming candidate; forwards toolchain/prefix/multi-config args)
  if (discovery.hasCmakeTests) {
    const cmakeConfigureArgs: string[] = [];
    if (toolchain?.cmakeToolchainFile) {
      cmakeConfigureArgs.push(`-DCMAKE_TOOLCHAIN_FILE=${toolchain.cmakeToolchainFile}`);
    }
    const prefixCandidates = [
      toolchain?.googleBenchmark.cmakePrefixPath,
      process.env.CMAKE_PREFIX_PATH,
    ].filter((v): v is string => Boolean(v && v.trim()));
    if (prefixCandidates.length > 0) {
      cmakeConfigureArgs.push(`-DCMAKE_PREFIX_PATH=${prefixCandidates.join(';')}`);
    }
    if (compiler.kind !== 'cl') {
      cmakeConfigureArgs.push(`-DCMAKE_CXX_COMPILER=${compiler.command}`);
    }

    const isDebugFlags = compileFlags.some((f) => f === '-O0' || f === '/Od' || f === '/DEBUG');
    const cmakeBuildConfig = isDebugFlags ? 'Debug' : 'Release';
    const isMultiConfigGenerator = (buildDir: string): boolean => {
      if (compiler.kind === 'cl') {
        return true;
      }
      const cachePath = path.join(buildDir, 'CMakeCache.txt');
      if (fs.existsSync(cachePath)) {
        try {
          return /CMAKE_CONFIGURATION_TYPES:/m.test(fs.readFileSync(cachePath, 'utf8'));
        } catch {
          return false;
        }
      }
      return false;
    };

    const runCtestSuite = async (sourceDir: string, buildDir: string) => {
      const cfgProc = await tryRunProcess(
        runProcessFn,
        'cmake',
        ['-S', sourceDir, '-B', buildDir, ...cmakeConfigureArgs],
        { cwd: sourceDir, env: compilerEnv, timeoutMs, signal }
      );
      if (!cfgProc.ok) {
        return { ok: false as const, stage: 'configure' as const, output: cfgProc.error };
      }
      if (cfgProc.result.exitCode !== 0) {
        return {
          ok: false as const,
          stage: 'configure' as const,
          output:
            cfgProc.result.stderr.trim() ||
            cfgProc.result.stdout.trim() ||
            `exit ${cfgProc.result.exitCode}`,
        };
      }

      const multiConfig = isMultiConfigGenerator(buildDir);
      const buildArgs = multiConfig
        ? ['--build', buildDir, '--config', cmakeBuildConfig]
        : ['--build', buildDir];
      const buildProc = await tryRunProcess(runProcessFn, 'cmake', buildArgs, {
        cwd: sourceDir,
        env: compilerEnv,
        timeoutMs,
        signal,
      });
      if (!buildProc.ok) {
        return { ok: false as const, stage: 'build' as const, output: buildProc.error };
      }
      if (buildProc.result.exitCode !== 0) {
        return {
          ok: false as const,
          stage: 'build' as const,
          output:
            buildProc.result.stderr.trim() ||
            buildProc.result.stdout.trim() ||
            `exit ${buildProc.result.exitCode}`,
        };
      }

      const ctestArgs = multiConfig
        ? ['--test-dir', buildDir, '-C', cmakeBuildConfig, '--output-on-failure']
        : ['--test-dir', buildDir, '--output-on-failure'];
      const ctestProc = await tryRunProcess(runProcessFn, 'ctest', ctestArgs, {
        cwd: sourceDir,
        env: runEnv,
        timeoutMs,
        signal,
      });
      if (!ctestProc.ok) {
        return { ok: false as const, stage: 'test' as const, output: ctestProc.error };
      }
      if (ctestProc.result.exitCode !== 0) {
        return {
          ok: false as const,
          stage: 'test' as const,
          output:
            ctestProc.result.stderr.trim() ||
            ctestProc.result.stdout.trim() ||
            `exit ${ctestProc.result.exitCode}`,
        };
      }
      return { ok: true as const };
    };

    const ctestOrigBuildDir = path.join(tmpDir, '_ctest_orig_build');
    const origCtest = await runCtestSuite(rootPath, ctestOrigBuildDir);
    if (!origCtest.ok) {
      const combined = [
        standaloneFallbackNote,
        `Baseline CMake/CTest ${origCtest.stage} failed prior to optimization: ${origCtest.output}`,
      ]
        .filter(Boolean)
        .join(' | ');
      return {
        externalTestsPassed: undefined,
        detail: combined,
      };
    }

    const ctestCandBuildDir = path.join(tmpDir, '_ctest_cand_build');
    const candCtest = await runCtestSuite(candStageDir, ctestCandBuildDir);
    if (!candCtest.ok) {
      return {
        externalTestsPassed: false,
        detail: `Candidate CMake/CTest ${candCtest.stage} failed: ${candCtest.output}`,
      };
    }

    return {
      externalTestsPassed: true,
      detail: 'CMake/CTest suite passed on both baseline and candidate builds.',
    };
  }

  if (standaloneFallbackNote) {
    return {
      externalTestsPassed: undefined,
      detail: standaloneFallbackNote,
    };
  }

  if (discovery.standaloneFiles.length > 0 && targetDefinesMain) {
    return {
      externalTestsPassed: undefined,
      detail:
        'Target C++ file defines main()/BENCHMARK_MAIN(), so standalone C++ tests cannot link directly without duplicate entrypoint errors; extract tested logic into a header/companion source or use CMake/CTest.',
    };
  }

  if (discovery.frameworkDependentFiles.length > 0 || discovery.helperFiles.length > 0) {
    const skipped = [...discovery.frameworkDependentFiles, ...discovery.helperFiles].map((f) =>
      path.basename(f)
    );
    return {
      externalTestsPassed: undefined,
      detail: `Skipped non-standalone C++ test/helper file(s) (${skipped.join(', ')}) because no CMake/CTest or framework linkage configuration was available.`,
    };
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
        ? toPosixPath(getCanonicalRelativePath(rootPath, options.entryFile))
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
  const companionSources = await resolveCompanionCppSources(
    rootPath,
    entrySafe,
    compileCommands
  );
  const origSources = [entrySafe, ...companionSources];
  const mergedOrig = mergeCompileCommandFlags(compileCommands, origSources, compileFlags);
  const effectiveFlags = mergedOrig.flags;
  const compilerEnv =
    options.toolchain.compiler.kind === 'cl'
      ? resolveMsvcEnv(options.toolchain.compiler.command)
      : undefined;
  const runEnv = buildRuntimeExecutionEnv(options.toolchain.googleBenchmark.binDirs, compilerEnv);
  const execProcess = options.runProcessFn ?? runProcess;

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
    const libraryDirs = Array.from(
      new Set([
        ...mergedOrig.libraryDirs,
        ...(isGoogleBenchmarkTarget ? options.toolchain.googleBenchmark.libraryDirs ?? [] : []),
      ])
    );
    const libraries = Array.from(
      new Set([
        ...mergedOrig.libraries,
        ...(isGoogleBenchmarkTarget
          ? options.toolchain.googleBenchmark.libraries ??
            (process.platform === 'win32' ? ['benchmark', 'shlwapi'] : ['benchmark', 'pthread'])
          : []),
      ])
    );

    const origCompileProc = await tryRunProcess(
      execProcess,
      options.toolchain.compiler.command,
      buildCppCompileArgs({
        compiler: options.toolchain.compiler,
        compileFlags: effectiveFlags,
        sources: origSources,
        includeDirs: [path.dirname(entrySafe), rootPath, ...gbenchIncludeDirs],
        outputExe: origExe,
        objDir: origObjDir,
        libraryDirs,
        libraries,
      }),
      { cwd: rootPath, env: compilerEnv, timeoutMs, signal: options.signal }
    );
    if (!origCompileProc.ok) {
      return makeFailure(
        'inconclusive',
        `Original C++ compiler launch failed: ${origCompileProc.error}`,
        options.toolchain.limitations
      );
    }
    if (origCompileProc.result.exitCode !== 0) {
      return makeFailure(
        'inconclusive',
        `Original C++ target failed to compile: ${origCompileProc.result.stderr.trim() || origCompileProc.result.stdout.trim()}`,
        options.toolchain.limitations
      );
    }

    const candCompileFlags = rebaseFlagsForStagedWorkspace(effectiveFlags, rootPath, candStageDir);
    const candCompileProc = await tryRunProcess(
      execProcess,
      options.toolchain.compiler.command,
      buildCppCompileArgs({
        compiler: options.toolchain.compiler,
        compileFlags: candCompileFlags,
        sources: candSources,
        includeDirs: [path.dirname(stagedTarget), path.dirname(candEntry), candStageDir, ...gbenchIncludeDirs],
        outputExe: candExe,
        objDir: candObjDir,
        libraryDirs,
        libraries,
      }),
      { cwd: candStageDir, env: compilerEnv, timeoutMs, signal: options.signal }
    );
    if (!candCompileProc.ok) {
      return makeFailure(
        'failed',
        `Candidate C++ compiler launch failed: ${candCompileProc.error}`,
        options.toolchain.limitations
      );
    }
    if (candCompileProc.result.exitCode !== 0) {
      return makeFailure(
        'failed',
        `Candidate C++ code failed to compile: ${candCompileProc.result.stderr.trim() || candCompileProc.result.stdout.trim()}`,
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
      const origGbProc = await tryRunProcess(execProcess, origExe, gbArgs, {
        cwd: rootPath,
        env: runEnv,
        timeoutMs,
        signal: options.signal,
      });
      if (!origGbProc.ok) {
        return makeFailure(
          'inconclusive',
          `Baseline Google Benchmark launch failed: ${origGbProc.error}`,
          options.toolchain.limitations
        );
      }
      if (origGbProc.result.exitCode !== 0) {
        return makeFailure(
          'inconclusive',
          `Baseline Google Benchmark exited with code ${origGbProc.result.exitCode}: ${origGbProc.result.stderr.trim()}`,
          options.toolchain.limitations
        );
      }

      const candGbProc = await tryRunProcess(execProcess, candExe, gbArgs, {
        cwd: candStageDir,
        env: runEnv,
        timeoutMs,
        signal: options.signal,
      });
      if (!candGbProc.ok) {
        return makeFailure(
          'failed',
          `Candidate Google Benchmark launch failed: ${candGbProc.error}`,
          options.toolchain.limitations
        );
      }
      if (candGbProc.result.exitCode !== 0) {
        return makeFailure(
          'failed',
          `Candidate Google Benchmark exited with code ${candGbProc.result.exitCode}: ${candGbProc.result.stderr.trim()}`,
          options.toolchain.limitations
        );
      }
      const origGb = origGbProc.result;
      const candGb = candGbProc.result;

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
        toolchain: options.toolchain,
        compileCommands,
        timeoutMs,
        signal: options.signal,
        runProcessFn: execProcess,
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

    const origCheckProc = await tryRunProcess(execProcess, origExe, args, {
      cwd: rootPath,
      env: runEnv,
      timeoutMs,
      signal: options.signal,
    });
    if (!origCheckProc.ok) {
      return makeFailure(
        'inconclusive',
        `Baseline C++ executable launch failed: ${origCheckProc.error}`,
        options.toolchain.limitations
      );
    }
    if (origCheckProc.result.exitCode !== 0) {
      return makeFailure(
        'inconclusive',
        `Baseline C++ executable exited with non-zero code ${origCheckProc.result.exitCode}.`,
        options.toolchain.limitations
      );
    }

    const candCheckProc = await tryRunProcess(execProcess, candExe, args, {
      cwd: candStageDir,
      env: runEnv,
      timeoutMs,
      signal: options.signal,
    });
    if (!candCheckProc.ok) {
      return makeFailure(
        'failed',
        `Candidate C++ executable launch failed: ${candCheckProc.error}`,
        options.toolchain.limitations
      );
    }
    if (candCheckProc.result.exitCode !== 0 || candCheckProc.result.stdout !== origCheckProc.result.stdout) {
      return makeFailure(
        'failed',
        candCheckProc.result.exitCode !== 0
          ? `Candidate C++ executable failed with exit code ${candCheckProc.result.exitCode}.`
          : 'Candidate C++ stdout differed from original executable output.',
        options.toolchain.limitations
      );
    }

    // Subtask: verify external C++ tests safely when present (blocks regressions, clearly discloses stdout-only scope when absent)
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
      toolchain: options.toolchain,
      compileCommands,
      timeoutMs,
      signal: options.signal,
      runProcessFn: execProcess,
    });
    if (extVerification.externalTestsPassed === false) {
      return makeFailure(
        'failed',
        extVerification.detail ?? 'Candidate failed external C++ unit test verification.',
        options.toolchain.limitations
      );
    }

    const timeOne = async (exePath: string, runCwd: string): Promise<number> => {
      const t0 = process.hrtime.bigint();
      const proc = await tryRunProcess(execProcess, exePath, args, {
        cwd: runCwd,
        env: runEnv,
        timeoutMs,
        signal: options.signal,
      });
      const ms = Number(process.hrtime.bigint() - t0) / 1_000_000;
      if (!proc.ok) {
        throw new Error(proc.error);
      }
      if (proc.result.exitCode !== 0) {
        throw new Error(`Executable exited with code ${proc.result.exitCode}`);
      }
      return ms;
    };

    const origSamples: number[] = [];
    const candSamples: number[] = [];
    try {
      for (let w = 0; w < warmupRuns; w++) {
        await timeOne(origExe, rootPath);
        await timeOne(candExe, candStageDir);
      }

      for (let r = 0; r < runs; r++) {
        if (r % 2 === 0) {
          origSamples.push(await timeOne(origExe, rootPath));
          candSamples.push(await timeOne(candExe, candStageDir));
        } else {
          candSamples.push(await timeOne(candExe, candStageDir));
          origSamples.push(await timeOne(origExe, rootPath));
        }
      }
    } catch (err) {
      return makeFailure(
        'inconclusive',
        `Benchmark timing run interrupted: ${err instanceof Error ? err.message : String(err)}`,
        options.toolchain.limitations
      );
    }

    const hasVerifiedExternalTests = extVerification.externalTestsPassed === true;
    const limitations = [
      ...options.toolchain.limitations,
      ...(!hasVerifiedExternalTests
        ? [
            'Stdout-only verification: correctness reflects only matching stdout and exit code 0 for the executed entrypoint inputs; no external C++ tests ran.',
          ]
        : []),
      'Wall-clock C++ benchmark timing includes process launch overhead unless compiled with a Google Benchmark target.',
    ];
    const environment: RuntimeEnvironment = {
      os: `${os.platform()} ${os.release()}`,
      runtimeOrCompilerVersion: `${options.toolchain.compiler.kind} ${options.toolchain.compiler.version}`,
      compilerFlags: effectiveFlags,
      inputDescription: `${toPosixPath(getCanonicalRelativePath(rootPath, entrySafe))} ${args.join(' ')}`.trim(),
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
    const finalCorrectnessStatus: CorrectnessStatus = hasVerifiedExternalTests ? 'passed' : 'inconclusive';
    const gatedBenchmark: BenchmarkMetrics = hasVerifiedExternalTests
      ? benchmark
      : { ...benchmark, speedupFactor: undefined };
    const correctnessDetails = hasVerifiedExternalTests
      ? [
          `Compiled cleanly (${origSources.length} TU(s), ${effectiveFlags.join(' ')}), matched baseline stdout & exit code 0, and passed external C++ tests.`,
          extVerification.detail,
        ]
          .filter(Boolean)
          .join(' ')
      : [
          `Stdout-only check on executed entrypoint (${origSources.length} TU(s), ${effectiveFlags.join(' ')}): matched baseline stdout & exit code 0, but marked INCONCLUSIVE because no external C++ test suite verified untested inputs.`,
          extVerification.detail,
        ]
          .filter(Boolean)
          .join(' ');
    const entry: BenchmarkComparisonEntry = {
      findingId: finding.id,
      filePath: finding.filePath,
      relativePath: finding.relativePath,
      functionName: finding.functionName,
      ruleId: opt.ruleId,
      optimizationTitle: opt.title,
      category: opt.category,
      evidenceSource: opt.evidenceSource,
      correctnessStatus: finalCorrectnessStatus,
      correctnessDetails,
      benchmark: gatedBenchmark,
    };

    return {
      findingId: finding.id,
      candidateCode: prepared.candidateCode,
      correctnessStatus: finalCorrectnessStatus,
      correctnessDetails,
      benchmark: gatedBenchmark,
      environment,
      entry,
      limitations,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
}
