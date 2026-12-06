import * as vscode from 'vscode';
import {
  showOptimizationComparisonReportWebview,
  showPostExecutionReportWebview,
  showPreExecutionReportWebview,
} from '../providers/reportWebview';
import {
  buildOptimizationComparisonReport,
  buildPostExecutionReport,
  buildPreExecutionReport,
} from '../reporting/reportBuilder';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';
import { runAnalyzeProjectCommand } from './analyzeProject';
import { runBenchmarkOptimizationCommand } from './benchmarkOptimization';
import { runProfileProjectCommand } from './profileProject';

export async function runGeneratePreExecutionReportCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  extensionPath: string
): Promise<void> {
  if (!store.getSnapshot().analysisSummary) {
    const ok = await runAnalyzeProjectCommand(store, logger, extensionPath);
    if (!ok) {
      return;
    }
  }

  const snapshot = store.getSnapshot();
  if (!snapshot.scanSummary || !snapshot.analysisSummary) {
    vscode.window.showWarningMessage(
      'CostLens: Scan and analyze a project before generating the Pre-Execution Report.'
    );
    return;
  }

  const report = buildPreExecutionReport({
    scanSummary: snapshot.scanSummary,
    analysisSummary: snapshot.analysisSummary,
    findings: snapshot.findings,
    toolchain: snapshot.pythonToolchain,
    cppToolchain: snapshot.cppToolchain,
  });

  logger.info('Opened Pre-Execution Cost Report.');
  showPreExecutionReportWebview(report);
}

export async function runGeneratePostExecutionReportCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  extensionPath: string
): Promise<void> {
  if (!store.getSnapshot().profilingSummary) {
    const ok = await runProfileProjectCommand(store, logger, extensionPath);
    if (!ok) {
      return;
    }
  }

  const snapshot = store.getSnapshot();
  if (!snapshot.scanSummary || !snapshot.profilingSummary) {
    vscode.window.showWarningMessage(
      'CostLens: Profile a project before generating the Post-Execution Report.'
    );
    return;
  }

  const report = buildPostExecutionReport({
    scanSummary: snapshot.scanSummary,
    profilingSummary: snapshot.profilingSummary,
    findings: snapshot.findings,
  });

  logger.info('Opened Post-Execution Cost Report.');
  showPostExecutionReportWebview(report);
}

export async function runGenerateComparisonReportCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  extensionPath: string
): Promise<void> {
  if (!store.getSnapshot().benchmarkSummary) {
    const ok = await runBenchmarkOptimizationCommand(store, logger, extensionPath);
    if (!ok) {
      return;
    }
  }

  const snapshot = store.getSnapshot();
  if (!snapshot.scanSummary || !snapshot.benchmarkSummary) {
    vscode.window.showWarningMessage(
      'CostLens: Benchmark at least one optimization candidate before generating Report C.'
    );
    return;
  }

  const report = buildOptimizationComparisonReport({
    scanSummary: snapshot.scanSummary,
    benchmarkSummary: snapshot.benchmarkSummary,
    findings: snapshot.findings,
  });

  logger.info('Opened Optimization Comparison Report (Report C).');
  showOptimizationComparisonReportWebview(report);
}
