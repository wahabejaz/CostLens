import * as vscode from 'vscode';
import { showPostExecutionReportWebview, showPreExecutionReportWebview } from '../providers/reportWebview';
import { buildPostExecutionReport, buildPreExecutionReport } from '../reporting/reportBuilder';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';
import { runAnalyzeProjectCommand } from './analyzeProject';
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
