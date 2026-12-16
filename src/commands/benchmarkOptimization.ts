import * as path from 'path';
import * as vscode from 'vscode';
import {
  BenchmarkTestMode,
  PythonBenchmarkResult,
  benchmarkOptimizationBatch,
  isAdvisoryOnlyEditPreview,
  runPythonOptimizationBenchmark,
} from '../benchmarking/benchmarkRunner';
import { runCppOptimizationBenchmark } from '../benchmarking/cppBenchmarkRunner';
import { runJaxOptimizationBenchmark } from '../benchmarking/jaxBenchmarkRunner';
import { CostFinding, ScannedFileInfo } from '../core/findings';
import { rankOptimizationFindings } from '../core/optimizationEngine';
import { isJaxFinding } from '../integrations/jax/jaxEnvironment';
import { CppToolchainStatus, detectCppToolchain, detectPythonToolchain } from '../integrations/toolManager';
import { resolveSafePath } from '../security/pathValidator';
import { requireTrustedWorkspace } from '../security/workspaceTrust';
import { parseCliArgs } from '../utils/cliArgs';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';
import { runAnalyzeProjectCommand } from './analyzeProject';

function canReuseCachedCppToolchain(
  cached: CppToolchainStatus | undefined,
  configuredCompilerPath: string,
  configuredGoogleBenchmarkPath: string
): cached is CppToolchainStatus {
  if (!cached) {
    return false;
  }
  const compilerTrimmed = configuredCompilerPath.trim();
  if (
    compilerTrimmed.length > 0 &&
    cached.compiler?.command !== compilerTrimmed &&
    cached.compiler?.displayPath !== compilerTrimmed
  ) {
    return false;
  }
  const gbTrimmed = configuredGoogleBenchmarkPath.trim();
  if (gbTrimmed.length > 0) {
    const resolvedGb = path.resolve(gbTrimmed);
    const resolvedPrefix = cached.googleBenchmark.cmakePrefixPath
      ? path.resolve(cached.googleBenchmark.cmakePrefixPath)
      : undefined;
    if (!cached.googleBenchmark.available || (resolvedPrefix && resolvedPrefix !== resolvedGb)) {
      return false;
    }
  }
  return true;
}

async function resolveCppToolchainForBenchmark(options: {
  cached?: CppToolchainStatus;
  rootPath: string;
  configuredCompilerPath: string;
  configuredGoogleBenchmarkPath: string;
  timeoutMs: number;
}): Promise<CppToolchainStatus> {
  if (
    canReuseCachedCppToolchain(
      options.cached,
      options.configuredCompilerPath,
      options.configuredGoogleBenchmarkPath
    )
  ) {
    return options.cached;
  }
  return detectCppToolchain({
    rootPath: options.rootPath,
    configuredCompilerPath: options.configuredCompilerPath,
    configuredGoogleBenchmarkPath: options.configuredGoogleBenchmarkPath,
    timeoutMs: options.timeoutMs,
  });
}

export interface BenchmarkWorkloadSelection {
  entryFile?: string;
  entryArgs: string[];
  callExpression?: string;
}

function extractFindingId(arg?: unknown): string | undefined {
  if (typeof arg === 'string') {
    return arg;
  }
  if (arg && typeof arg === 'object') {
    const rec = arg as { id?: unknown; findingId?: unknown; finding?: unknown; command?: { arguments?: unknown[] } };
    if (typeof rec.id === 'string') {
      return rec.id;
    }
    if (typeof rec.findingId === 'string') {
      return rec.findingId;
    }
    if (rec.finding && typeof rec.finding === 'object' && typeof (rec.finding as { id?: unknown }).id === 'string') {
      return (rec.finding as { id: string }).id;
    }
    if (rec.command?.arguments && typeof rec.command.arguments[0] === 'string') {
      return rec.command.arguments[0];
    }
  }
  return undefined;
}

const CPP_EXEC_EXTS = new Set(['.cpp', '.cc', '.cxx', '.c++']);

export async function resolveBenchmarkWorkload(
  rootPath: string,
  candidateFiles: readonly ScannedFileInfo[],
  targetFinding?: CostFinding
): Promise<BenchmarkWorkloadSelection | undefined> {
  const targetLang = targetFinding?.language ?? candidateFiles[0]?.language ?? 'python';
  const executableFiles =
    targetLang === 'cpp'
      ? candidateFiles.filter((f) => CPP_EXEC_EXTS.has(path.extname(f.filePath).toLowerCase()))
      : candidateFiles;
  const scopedFiles = executableFiles.length > 0 ? executableFiles : candidateFiles;

  const config = vscode.workspace.getConfiguration(
    'costlens',
    vscode.Uri.file(targetFinding?.filePath ?? rootPath)
  );
  const configuredEntry = config.get<string>('profilingEntryFile', '').trim();
  const configuredArgs = config.get<string[]>('profilingArgs', []);

  if (configuredEntry.length > 0) {
    try {
      const resolved = await resolveSafePath(rootPath, configuredEntry);
      const entryExt = path.extname(resolved).toLowerCase();
      const entryLang = entryExt === '.py' || entryExt === '.pyw' ? 'python' : 'cpp';
      if (entryLang === targetLang) {
        return {
          entryFile: resolved,
          entryArgs: [...configuredArgs],
        };
      }
    } catch {
      vscode.window.showErrorMessage(
        `CostLens: Configured profilingEntryFile '${configuredEntry}' is outside workspace root.`
      );
      return undefined;
    }
  }

  if (scopedFiles.length === 1) {
    return {
      entryFile: scopedFiles[0].filePath,
      entryArgs: [...configuredArgs],
    };
  }

  const commonNames =
    targetLang === 'cpp'
      ? ['main.cpp', 'app.cpp', 'benchmark.cpp', 'algorithms.cpp']
      : ['profile_target.py', 'main.py', 'app.py', 'run.py', 'cli.py'];
  const sorted = [...scopedFiles].sort((a, b) => {
    const aCommon = commonNames.includes(path.basename(a.filePath)) ? 0 : 1;
    const bCommon = commonNames.includes(path.basename(b.filePath)) ? 0 : 1;
    if (aCommon !== bCommon) {
      return aCommon - bCommon;
    }
    if (targetFinding) {
      const aTarget = path.resolve(a.filePath) === path.resolve(targetFinding.filePath) ? 0 : 1;
      const bTarget = path.resolve(b.filePath) === path.resolve(targetFinding.filePath) ? 0 : 1;
      if (aTarget !== bTarget) {
        return aTarget - bTarget;
      }
    }
    return a.relativePath.localeCompare(b.relativePath);
  });

  type WorkloadPick = vscode.QuickPickItem & {
    kindMode: 'entry' | 'expression' | 'tests-only';
    filePath?: string;
  };

  const runnerLabel = targetLang === 'cpp' ? 'isolated C++ binary' : 'isolated Python runner';
  const picks: WorkloadPick[] = [
    ...sorted.map((f) => ({
      label: `$(file-code) Entrypoint: ${f.relativePath}`,
      description: `${f.lineCount} lines`,
      detail: `Execute this ${targetLang === 'cpp' ? 'C++ target' : 'script'} before & after optimization in an ${runnerLabel}`,
      kindMode: 'entry' as const,
      filePath: f.filePath,
    })),
    ...(targetFinding && targetLang === 'python'
      ? [
          {
            label: '$(code) Custom Python Call Expression...',
            description: targetFinding.functionName
              ? `e.g. ${targetFinding.functionName}(...)`
              : 'Evaluate a Python expression against the target module',
            detail: 'Compare return value, stdout, runtime, and peak memory on a specific input',
            kindMode: 'expression' as const,
          },
        ]
      : []),
    {
      label:
        targetLang === 'cpp'
          ? '$(beaker) C++ Tests / Target Source Verification Only'
          : '$(beaker) Project Tests / Zero-Arg Function Only',
      description: 'No explicit entrypoint',
      detail:
        targetLang === 'cpp'
          ? 'Run standalone C++ tests, CMake/CTest, or target compilation verification'
          : 'Run pytest/unittest suite (and zero-arg function if applicable) without a workload script',
      kindMode: 'tests-only' as const,
    },
  ];

  const picked = await vscode.window.showQuickPick(picks, {
    placeHolder: 'Select how CostLens should execute & benchmark the optimization candidate',
    ignoreFocusOut: true,
  });

  if (!picked) {
    return undefined;
  }

  if (picked.kindMode === 'tests-only') {
    return { entryArgs: [] };
  }

  if (picked.kindMode === 'expression') {
    const expr = await vscode.window.showInputBox({
      prompt: `Enter a Python call expression to benchmark in ${targetFinding?.relativePath ?? 'target module'}`,
      placeHolder: targetFinding?.functionName
        ? `${targetFinding.functionName}(...)`
        : 'my_function(arg1, arg2)',
      ignoreFocusOut: true,
    });
    if (!expr || !expr.trim()) {
      return undefined;
    }
    return {
      entryArgs: [],
      callExpression: expr.trim(),
    };
  }

  let entryArgs = [...configuredArgs];
  if (entryArgs.length === 0) {
    const rawArgs = await vscode.window.showInputBox({
      prompt: `Optional CLI arguments for ${path.basename(picked.filePath!)} (leave empty for none)`,
      placeHolder: 'e.g. --size 80',
      ignoreFocusOut: true,
    });
    if (rawArgs === undefined) {
      return undefined;
    }
    if (rawArgs.trim().length > 0) {
      entryArgs = parseCliArgs(rawArgs);
    }
  }

  return {
    entryFile: picked.filePath,
    entryArgs,
  };
}

export function formatBenchmarkSummaryToast(
  finding: CostFinding,
  result: PythonBenchmarkResult
): string {
  const status = result.correctnessStatus.toUpperCase();
  const label = finding.functionName ?? finding.relativePath;
  if (!result.benchmark || result.correctnessStatus === 'failed') {
    return `CostLens Benchmark [${status}] for ${label}: ${result.correctnessDetails}`;
  }
  const b = result.benchmark;
  const hasVerifiedSpeedup =
    result.correctnessStatus === 'passed' &&
    typeof b.speedupFactor === 'number' &&
    Number.isFinite(b.speedupFactor);
  const speedupNote = hasVerifiedSpeedup ? ` (${b.speedupFactor!.toFixed(2)}x)` : ' (unverified)';
  const memNote =
    b.memoryDeltaBytes !== undefined
      ? ` | Mem delta: ${b.memoryDeltaBytes >= 0 ? '+' : ''}${(b.memoryDeltaBytes / 1024).toFixed(1)} KiB`
      : '';
  const jaxNote =
    b.jax && typeof b.jax.jitCompileTimeMs === 'number'
      ? ` | JIT compile (est.): ${b.jax.jitCompileTimeMs.toFixed(1)} ms excluded`
      : b.jax && typeof b.jax.firstOptimizedCallMs === 'number'
        ? ` | First optimized call: ${b.jax.firstOptimizedCallMs.toFixed(1)} ms excluded`
        : '';
  return (
    `CostLens [${status}] ${label}: ${b.originalMedianMs.toFixed(2)} ms → ${b.optimizedMedianMs.toFixed(2)} ms` +
    `${speedupNote}${memNote}${jaxNote}`
  );
}

/**
 * Benchmarks a single finding and records the result in WorkspaceStateStore.
 */
export async function executeBenchmarkForFinding(
  store: WorkspaceStateStore,
  logger: Logger,
  extensionPath: string,
  finding: CostFinding,
  workload: BenchmarkWorkloadSelection
): Promise<PythonBenchmarkResult | undefined> {
  const activeOp = store.isOperationInProgress();
  if (activeOp) {
    vscode.window.showInformationMessage(
      `CostLens: A ${activeOp} is already running. Please wait for it to finish or cancel it first.`
    );
    return undefined;
  }

  if (!(await requireTrustedWorkspace('Optimization verification and benchmarking', logger))) {
    return undefined;
  }

  const snapshot = store.getSnapshot();
  const rootPath = snapshot.scanSummary?.rootPath;
  if (!rootPath) {
    return undefined;
  }

  const config = vscode.workspace.getConfiguration('costlens', vscode.Uri.file(finding.filePath));
  const configuredPythonPath = config.get<string>('pythonPath', '');
  const configuredCppCompiler = config.get<string>('cppCompilerPath', '');
  const configuredGoogleBenchmark = config.get<string>('googleBenchmarkPath', '');
  const cppCompileFlags = config.get<string[]>('cppCompileFlags', ['-O2', '-std=c++17']);
  const timeoutMs = config.get<number>('executionTimeoutMs', 30000);
  const runs = config.get<number>('benchmarkRuns', 7);
  const warmupRuns = config.get<number>('benchmarkWarmupRuns', 2);
  const testMode = config.get<BenchmarkTestMode>('benchmarkTestCommand', 'auto');

  store.setBenchmarking();

  const isJaxCandidate = finding.language === 'python' && isJaxFinding(finding);
  const toolchain =
    finding.language === 'python'
      ? isJaxCandidate || !snapshot.pythonToolchain
        ? await detectPythonToolchain({
            rootPath,
            configuredPythonPath,
            timeoutMs,
          })
        : snapshot.pythonToolchain
      : undefined;

  const cppToolchain =
    finding.language === 'cpp'
      ? await resolveCppToolchainForBenchmark({
          cached: snapshot.cppToolchain,
          rootPath,
          configuredCompilerPath: configuredCppCompiler,
          configuredGoogleBenchmarkPath: configuredGoogleBenchmark,
          timeoutMs,
        })
      : undefined;

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `CostLens: Verifying & benchmarking ${finding.functionName ?? finding.relativePath}...`,
      cancellable: true,
    },
    async (_progress, token) => {
      const controller = new AbortController();
      token.onCancellationRequested(() => controller.abort());

      try {
        const result =
          finding.language === 'cpp' && cppToolchain
            ? await runCppOptimizationBenchmark({
                rootPath,
                finding,
                toolchain: cppToolchain,
                entryFile: workload.entryFile,
                entryArgs: workload.entryArgs,
                compileFlags: cppCompileFlags,
                runs,
                warmupRuns,
                timeoutMs,
                signal: controller.signal,
              })
            : isJaxCandidate
              ? await runJaxOptimizationBenchmark({
                  rootPath,
                  finding,
                  toolchain: toolchain!,
                  runs,
                  warmupRuns,
                  extensionPath,
                  timeoutMs,
                  signal: controller.signal,
                })
              : await runPythonOptimizationBenchmark({
                  rootPath,
                  finding,
                  toolchain: toolchain!,
                  entryFile: workload.entryFile,
                  entryArgs: workload.entryArgs,
                  callExpression: workload.callExpression,
                  runs,
                  warmupRuns,
                  testMode,
                  extensionPath,
                  timeoutMs,
                  signal: controller.signal,
                });

        store.recordFindingBenchmark(finding.id, {
          correctnessStatus: result.correctnessStatus,
          correctnessDetails: result.correctnessDetails,
          benchmark: result.benchmark,
          candidateCode: result.candidateCode,
        }, result.entry, {
          durationMs: result.durationMs,
          entryRelativePath: workload.entryFile
            ? path.relative(rootPath, workload.entryFile).replace(/\\/g, '/')
            : undefined,
          runs,
          warmupRuns,
          environment: result.environment,
          limitations: result.limitations,
        });

        logger.info(formatBenchmarkSummaryToast(finding, result));
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        store.setBenchmarkError(msg);
        logger.error('Benchmarking failed', err);
        vscode.window.showErrorMessage(`CostLens: Benchmarking failed: ${msg}`);
        return undefined;
      }
    }
  );
}

export async function runBenchmarkOptimizationCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  extensionPath: string,
  arg?: unknown
): Promise<boolean> {
  const activeOp = store.isOperationInProgress();
  if (activeOp) {
    vscode.window.showInformationMessage(
      `CostLens: A ${activeOp} is already running. Please wait for it to finish or cancel it first.`
    );
    return false;
  }

  if (!(await requireTrustedWorkspace('Optimization verification and benchmarking', logger))) {
    return false;
  }

  if (!store.getSnapshot().analysisSummary) {
    const analyzed = await runAnalyzeProjectCommand(store, logger, extensionPath);
    if (!analyzed) {
      return false;
    }
  }

  const snapshot = store.getSnapshot();
  const scanSummary = snapshot.scanSummary;
  if (!scanSummary) {
    return false;
  }

  const ranked = rankOptimizationFindings(snapshot.findings);
  if (ranked.length === 0) {
    vscode.window.showInformationMessage(
      'CostLens: No optimization recommendations available to benchmark.'
    );
    return false;
  }

  const explicitId = extractFindingId(arg);
  let targetFindings: CostFinding[] = [];
  let singleFinding: CostFinding | undefined;

  if (explicitId) {
    singleFinding = ranked.find((f) => f.id === explicitId);
  }

  if (!singleFinding) {
    const executableRanked = ranked.filter(
      (f) => !isAdvisoryOnlyEditPreview(f.optimization?.editPreview)
    );
    const batchTargets = (executableRanked.length > 0 ? executableRanked : ranked).slice(0, 5);
    type TargetPick = vscode.QuickPickItem & { mode: 'single' | 'batch'; finding?: CostFinding };
    const picks: TargetPick[] = [
      {
        label: `$(pulse) Benchmark Top ${batchTargets.length} Executable Optimizations`,
        description: 'Batch controlled benchmark + Report C',
        detail: 'Runs correctness verification and before/after timing sequentially for top candidates with code edits',
        mode: 'batch',
      },
      ...ranked.map((f) => {
        const opt = f.optimization!;
        const tag =
          opt.evidenceSource === 'profiler-confirmed' ? 'Profiler-Confirmed' : 'Static Estimate';
        const advisoryTag = isAdvisoryOnlyEditPreview(opt.editPreview)
          ? ' | Advisory Only'
          : '';
        return {
          label: `[${tag} | P${opt.priorityScore}${advisoryTag}] ${opt.title}`,
          description: `${f.relativePath}:${f.range.start.line}${
            f.functionName ? ` (${f.functionName})` : ''
          }`,
          detail: opt.rationale,
          mode: 'single' as const,
          finding: f,
        };
      }),
    ];

    const chosen = await vscode.window.showQuickPick(picks, {
      placeHolder: 'Select an optimization candidate (or top batch) to verify & benchmark',
      ignoreFocusOut: true,
    });
    if (!chosen) {
      return false;
    }

    if (chosen.mode === 'batch') {
      targetFindings = batchTargets;
    } else if (chosen.finding) {
      singleFinding = chosen.finding;
    }
  }

  const targetLang = singleFinding?.language ?? targetFindings[0]?.language ?? 'python';
  const candidateFiles = scanSummary.files.filter((f) => f.language === targetLang);
  const needsWorkloadSelection = singleFinding
    ? !isJaxFinding(singleFinding)
    : targetFindings.some((f) => !isJaxFinding(f));
  const workload: BenchmarkWorkloadSelection | undefined = needsWorkloadSelection
    ? await resolveBenchmarkWorkload(scanSummary.rootPath, candidateFiles, singleFinding)
    : { entryArgs: [] };
  if (!workload) {
    return false;
  }

  if (singleFinding) {
    const res = await executeBenchmarkForFinding(
      store,
      logger,
      extensionPath,
      singleFinding,
      workload
    );
    if (!res) {
      return false;
    }
    const toast = formatBenchmarkSummaryToast(singleFinding, res);
    const action = await vscode.window.showInformationMessage(
      toast,
      'Open Report C',
      'Review Diff'
    );
    if (action === 'Open Report C') {
      await vscode.commands.executeCommand('costlens.generateComparisonReport');
    } else if (action === 'Review Diff') {
      await vscode.commands.executeCommand('costlens.optimizeFunction', singleFinding.id);
    }
    return true;
  }

  // Batch benchmarking
  const config = vscode.workspace.getConfiguration('costlens', vscode.Uri.file(scanSummary.rootPath));
  const configuredPythonPath = config.get<string>('pythonPath', '');
  const configuredCppCompiler = config.get<string>('cppCompilerPath', '');
  const configuredGoogleBenchmark = config.get<string>('googleBenchmarkPath', '');
  const cppCompileFlags = config.get<string[]>('cppCompileFlags', ['-O2', '-std=c++17']);
  const timeoutMs = config.get<number>('executionTimeoutMs', 30000);
  const runs = config.get<number>('benchmarkRuns', 7);
  const warmupRuns = config.get<number>('benchmarkWarmupRuns', 2);
  const testMode = config.get<BenchmarkTestMode>('benchmarkTestCommand', 'auto');

  store.setBenchmarking();
  const hasPy = targetFindings.some((f) => f.language === 'python');
  const hasJax = targetFindings.some((f) => f.language === 'python' && isJaxFinding(f));
  const hasCpp = targetFindings.some((f) => f.language === 'cpp');
  const toolchain = hasPy
    ? hasJax || !snapshot.pythonToolchain
      ? await detectPythonToolchain({
          rootPath: scanSummary.rootPath,
          configuredPythonPath,
          timeoutMs,
        })
      : snapshot.pythonToolchain
    : undefined;
  const cppToolchain = hasCpp
    ? await resolveCppToolchainForBenchmark({
        cached: snapshot.cppToolchain,
        rootPath: scanSummary.rootPath,
        configuredCompilerPath: configuredCppCompiler,
        configuredGoogleBenchmarkPath: configuredGoogleBenchmark,
        timeoutMs,
      })
    : undefined;

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `CostLens: Benchmarking ${targetFindings.length} optimization candidates...`,
      cancellable: true,
    },
    async (progress, token) => {
      const controller = new AbortController();
      token.onCancellationRequested(() => controller.abort());

      try {
        const { summary, updatedFindings } = await benchmarkOptimizationBatch({
          rootPath: scanSummary.rootPath,
          findings: snapshot.findings,
          targetFindingIds: targetFindings.map((f) => f.id),
          toolchain,
          cppToolchain,
          compileFlags: cppCompileFlags,
          entryFile: workload.entryFile,
          entryArgs: workload.entryArgs,
          callExpression: workload.callExpression,
          runs,
          warmupRuns,
          testMode,
          extensionPath,
          timeoutMs,
          signal: controller.signal,
          onProgress: (completed, total, finding) => {
            progress.report({
              increment: Math.round(100 / Math.max(1, total)),
              message: `${completed + 1}/${total}: ${finding.functionName ?? finding.relativePath}`,
            });
          },
        });

        store.setBenchmarkResult(summary, updatedFindings, toolchain, cppToolchain);
        logger.info(
          `Batch benchmark finished: ${summary.totalEvaluated} evaluated (${summary.passedCount} passed, ${summary.failedCount} failed, ${summary.improvedCount} improved).`
        );

        const action = await vscode.window.showInformationMessage(
          `CostLens Benchmark Complete: ${summary.passedCount}/${summary.totalEvaluated} passed correctness, ${summary.improvedCount} measured faster.`,
          'Open Report C'
        );
        if (action === 'Open Report C') {
          await vscode.commands.executeCommand('costlens.generateComparisonReport');
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        store.setBenchmarkError(msg);
        logger.error('Batch benchmarking failed', err);
        vscode.window.showErrorMessage(`CostLens: Benchmarking failed: ${msg}`);
        return false;
      }
    }
  );
}
