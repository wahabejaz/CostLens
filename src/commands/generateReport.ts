import * as vscode from 'vscode';
import { showPreExecutionReportWebview } from '../providers/reportWebview';
import { buildPreExecutionReport } from '../reporting/reportBuilder';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';
import { runAnalyzeProjectCommand } from './analyzeProject';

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
