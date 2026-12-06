import * as path from 'path';
import * as vscode from 'vscode';
import { correlateFindings } from '../core/correlation';
import { ScannedFileInfo } from '../core/findings';
import { generateOptimizationSuggestions } from '../core/optimizationEngine';
import { ProfilerMode, runPythonRuntimeProfiler } from '../integrations/python/pythonRuntimeProfiler';
import { detectPythonToolchain } from '../integrations/toolManager';
import { resolveSafePath } from '../security/pathValidator';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';
import { runAnalyzeProjectCommand } from './analyzeProject';
import { runScanProjectCommand } from './scanProject';

/**
 * Splits a CLI argument string into an argv array without invoking a shell.
 */
export function parseCliArgs(rawInput: string): string[] {
  const args: string[] = [];
  let current = '';
  let quoteChar: '"' | "'" | null = null;
  let escaping = false;

  for (const ch of rawInput.trim()) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quoteChar !== "'") {
      escaping = true;
      continue;
    }
    if (quoteChar) {
      if (ch === quoteChar) {
        quoteChar = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (escaping) {
    current += '\\';
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

async function selectPythonEntrypoint(
  rootPath: string,
  pythonFiles: readonly ScannedFileInfo[],
  configuredEntry: string
): Promise<string | undefined> {
  if (configuredEntry.trim().length > 0) {
    return resolveSafePath(rootPath, configuredEntry.trim());
  }

  if (pythonFiles.length === 1) {
    return pythonFiles[0].filePath;
  }

  const activePath = vscode.window.activeTextEditor?.document.uri.fsPath;
  const sorted = [...pythonFiles].sort((a, b) => {
    if (activePath) {
      const aActive = path.resolve(a.filePath) === path.resolve(activePath) ? 0 : 1;
      const bActive = path.resolve(b.filePath) === path.resolve(activePath) ? 0 : 1;
      if (aActive !== bActive) {
        return aActive - bActive;
      }
    }
    const commonNames = ['main.py', 'app.py', 'run.py', 'cli.py'];
    const aCommon = commonNames.includes(path.basename(a.filePath)) ? 0 : 1;
    const bCommon = commonNames.includes(path.basename(b.filePath)) ? 0 : 1;
    if (aCommon !== bCommon) {
      return aCommon - bCommon;
    }
    return a.relativePath.localeCompare(b.relativePath);
  });

  const picked = await vscode.window.showQuickPick(
    sorted.map((f) => ({
      label: f.relativePath,
      description: `${f.lineCount} lines`,
      filePath: f.filePath,
    })),
    {
      placeHolder: 'Select the Python entrypoint script to profile (executed in an isolated child process)',
      ignoreFocusOut: true,
    }
  );

  return picked?.filePath;
}

export async function runProfileProjectCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  extensionPath: string
): Promise<boolean> {
  if (!store.getSnapshot().scanSummary) {
    await runScanProjectCommand(store, logger);
  }

  const scanSummary = store.getSnapshot().scanSummary;
  if (!scanSummary || scanSummary.cancelled) {
    return false;
  }

  const pythonFiles = scanSummary.files.filter((f) => f.language === 'python');
  if (pythonFiles.length === 0) {
    vscode.window.showInformationMessage('CostLens: No Python files found to profile.');
    return false;
  }

  if (!store.getSnapshot().analysisSummary) {
    await runAnalyzeProjectCommand(store, logger, extensionPath);
  }

  const config = vscode.workspace.getConfiguration('costlens', vscode.Uri.file(scanSummary.rootPath));
  const configuredEntry = config.get<string>('profilingEntryFile', '');
  const configuredArgs = config.get<string[]>('profilingArgs', []);
  const profilerMode = config.get<ProfilerMode>('profilerMode', 'auto');
  const cpuThreshold = config.get<number>('bottleneckCpuThresholdPercent', 15);
  const configuredPythonPath = config.get<string>('pythonPath', '');
  const timeoutMs = config.get<number>('executionTimeoutMs', 30000);

  let entryFile: string | undefined;
  try {
    entryFile = await selectPythonEntrypoint(scanSummary.rootPath, pythonFiles, configuredEntry);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`CostLens profiling entrypoint error: ${msg}`);
    return false;
  }

  if (!entryFile) {
    return false;
  }

  let args: string[] = configuredArgs;
  if (configuredArgs.length === 0) {
    const argsInput = await vscode.window.showInputBox({
      prompt: 'Optional CLI arguments for the profiled script (leave empty for none)',
      placeHolder: 'e.g. --size 5000 --mode fast',
      ignoreFocusOut: true,
    });
    if (argsInput === undefined) {
      return false;
    }
    args = parseCliArgs(argsInput);
  }

  store.setProfiling();
  logger.info(`Starting Python runtime profiling for ${entryFile} (mode: ${profilerMode})...`);

  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'CostLens: Profiling Python runtime cost...',
        cancellable: true,
      },
      async (progress, token) => {
        const controller = new AbortController();
        const cancelDisp = token.onCancellationRequested(() => controller.abort());

        try {
          progress.report({ message: 'Checking Python & Scalene toolchain...' });
          const toolchain = await detectPythonToolchain({
            rootPath: scanSummary.rootPath,
            configuredPythonPath,
            timeoutMs,
          });

          if (!toolchain.python) {
            throw new Error(
              'Python 3 interpreter not found. Install Python 3.10+ or set `costlens.pythonPath`.'
            );
          }

          progress.report({
            message: toolchain.scalene.available
              ? 'Running Scalene / runtime profiler in isolated subprocess...'
              : 'Running built-in cProfile + tracemalloc profiler in isolated subprocess...',
          });

          const rawProfile = await runPythonRuntimeProfiler({
            rootPath: scanSummary.rootPath,
            entryFile,
            args,
            toolchain,
            mode: profilerMode,
            bottleneckCpuThresholdPercent: cpuThreshold,
            extensionPath,
            timeoutMs,
            signal: controller.signal,
          });

          const snapshot = store.getSnapshot();
          // Preserve only static findings as correlation input so repeated profiling runs do not duplicate runtime-only entries
          const staticFindings = snapshot.findings.filter(
            (f) => f.correlation?.status !== 'runtime-only'
          );

          const correlated = correlateFindings(staticFindings, rawProfile, {
            bottleneckCpuThresholdPercent: cpuThreshold,
            staticFunctions: snapshot.analysisSummary?.functions,
          });
          const optimizedFindings = generateOptimizationSuggestions(correlated.findings, {
            rootPath: scanSummary.rootPath,
          });

          return {
            toolchain,
            correlated: {
              ...correlated,
              findings: optimizedFindings,
            },
          };
        } finally {
          cancelDisp.dispose();
        }
      }
    );

    const { toolchain, correlated } = result;
    store.setProfilingResult(correlated.profilingSummary, correlated.findings, toolchain);

    logger.info(
      `Runtime profiling complete in ${correlated.profilingSummary.durationMs} ms ` +
        `(run time: ${correlated.profilingSummary.totalRunTimeMs.toFixed(2)} ms, ` +
        `profiler: ${correlated.profilingSummary.environment.profilerTool}, ` +
        `confirmed: ${correlated.counts.confirmed}, runtime-only: ${correlated.counts.runtimeOnly}, ` +
        `low-impact: ${correlated.counts.lowRuntimeImpact}, unconfirmed: ${correlated.counts.unconfirmedHotspot}).`
    );

    vscode.window.showInformationMessage(
      `CostLens: Profiled ${correlated.profilingSummary.entryRelativePath} in ${correlated.profilingSummary.totalRunTimeMs.toFixed(1)} ms ` +
        `(${correlated.counts.confirmed + correlated.counts.runtimeOnly} confirmed bottleneck(s)).`
    );
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.setProfilingError(message);
    logger.error('Runtime profiling failed', err);
    vscode.window.showErrorMessage(`CostLens profiling failed: ${message}`);
    return false;
  }
}
