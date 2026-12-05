import * as vscode from 'vscode';
import { normalizePythonStaticAnalysis } from '../core/costModel';
import { generateOptimizationSuggestions } from '../core/optimizationEngine';
import { runPythonStaticAnalyzers } from '../integrations/python/pythonStaticAnalyzer';
import { detectPythonToolchain } from '../integrations/toolManager';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';
import { runScanProjectCommand } from './scanProject';

export async function runAnalyzeProjectCommand(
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

  const pythonFiles = scanSummary.files.filter((f) => f.language === 'python').map((f) => f.filePath);
  if (pythonFiles.length === 0) {
    const msg =
      scanSummary.cppFileCount > 0
        ? 'CostLens: No Python files found. C++ static analysis is scheduled for Phase 6.'
        : 'CostLens: No Python files found to analyze.';
    vscode.window.showInformationMessage(msg);
    return false;
  }

  const config = vscode.workspace.getConfiguration('costlens', vscode.Uri.file(scanSummary.rootPath));
  const configuredPythonPath = config.get<string>('pythonPath', '');
  const timeoutMs = config.get<number>('executionTimeoutMs', 30000);
  const cyclomaticThreshold = config.get<number>('cyclomaticComplexityThreshold', 10);

  store.setAnalyzing();
  logger.info(`Starting Python static analysis across ${pythonFiles.length} file(s)...`);

  try {
    const startTime = Date.now();

    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'CostLens: Analyzing Python code statically...',
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: 'Checking Python & Radon toolchain...' });
        const toolchain = await detectPythonToolchain({
          rootPath: scanSummary.rootPath,
          configuredPythonPath,
          timeoutMs,
        });

        if (!toolchain.python) {
          throw new Error(
            'Python 3 interpreter not found. Install Python 3.10+ or set `costlens.pythonPath` in settings.'
          );
        }

        logger.info(
          `Using Python ${toolchain.python.version} (${toolchain.python.executablePath}); ` +
            `Radon: ${toolchain.radon.available ? `v${toolchain.radon.version}` : 'not installed'}` +
            (toolchain.radon.reason ? ` (${toolchain.radon.reason})` : '')
        );

        if (!toolchain.radon.available && toolchain.radon.installHint) {
          logger.warn(`Radon missing: ${toolchain.radon.installHint}`);
          vscode.window.showWarningMessage(
            `CostLens: Radon is not installed (${toolchain.radon.installHint}). Continuing with AST static analysis.`
          );
        }

        progress.report({ message: `Running static analyzers on ${pythonFiles.length} file(s)...` });
        const raw = await runPythonStaticAnalyzers({
          rootPath: scanSummary.rootPath,
          filePaths: pythonFiles,
          toolchain,
          extensionPath,
          timeoutMs,
        });

        if (scanSummary.cppFileCount > 0) {
          raw.limitations.push(
            `${scanSummary.cppFileCount} C++ file(s) were scanned, but C++ static analysis will be added in Phase 6.`
          );
        }

        const normalized = normalizePythonStaticAnalysis({
          rootPath: scanSummary.rootPath,
          raw,
          durationMs: Date.now() - startTime,
          cyclomaticThreshold,
        });
        const enrichedFindings = generateOptimizationSuggestions(normalized.findings, {
          rootPath: scanSummary.rootPath,
        });
        normalized.findings = enrichedFindings;
        normalized.summary.optimizationOpportunitiesCount = enrichedFindings.filter((f) =>
          Boolean(f.optimization)
        ).length;

        return { toolchain, normalized };
      }
    );

    store.setAnalysisResult(
      result.normalized.summary,
      result.normalized.findings,
      result.toolchain
    );

    const { summary, findings } = result.normalized;
    logger.info(
      `Static analysis complete in ${summary.durationMs} ms: ` +
        `${summary.functionsAnalyzed} functions analyzed, ${findings.length} finding(s), ` +
        `${summary.parseErrors.length} parse error(s).`
    );

    vscode.window.showInformationMessage(
      `CostLens: Analyzed ${summary.functionsAnalyzed} Python function(s) — ${findings.length} static finding(s) (${summary.highPriorityCount} high/critical).`
    );
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.setAnalysisError(message);
    logger.error('Static analysis failed', err);
    vscode.window.showErrorMessage(`CostLens analysis failed: ${message}`);
    return false;
  }
}
