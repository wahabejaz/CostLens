import * as vscode from 'vscode';
import {
  savePdfReportWithDialog,
  showOptimizationComparisonReportWebview,
  showPostExecutionReportWebview,
  showPreExecutionReportWebview,
} from '../providers/reportWebview';
import {
  renderOptimizationComparisonReportHtml,
  renderPostExecutionReportHtml,
  renderPreExecutionReportHtml,
} from '../reporting/htmlExporter';
import { exportHtmlToPdf } from '../reporting/pdfExporter';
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

/**
 * Exports any available CostLens report (Report A, B, or C) directly to PDF.
 */
export async function runExportReportPdfCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  extensionPath: string,
  pdfExporterFn: typeof exportHtmlToPdf = exportHtmlToPdf
): Promise<boolean> {
  if (!store.getSnapshot().analysisSummary) {
    const analyzed = await runAnalyzeProjectCommand(store, logger, extensionPath);
    if (!analyzed) {
      return false;
    }
  }

  const snapshot = store.getSnapshot();
  if (!snapshot.scanSummary) {
    return false;
  }

  type ReportPick = vscode.QuickPickItem & { reportKind: 'A' | 'B' | 'C' };
  const availablePicks: ReportPick[] = [];
  if (snapshot.benchmarkSummary) {
    availablePicks.push({
      label: 'Optimization Comparison Report (Report C)',
      description: 'Before/after benchmark comparison',
      reportKind: 'C',
    });
  }
  if (snapshot.profilingSummary) {
    availablePicks.push({
      label: 'Post-Execution Cost Report (Report B)',
      description: 'Measured runtime profile & correlation',
      reportKind: 'B',
    });
  }
  if (snapshot.analysisSummary) {
    availablePicks.push({
      label: 'Pre-Execution Cost Report (Report A)',
      description: 'Static complexity & cost estimates',
      reportKind: 'A',
    });
  }

  if (availablePicks.length === 0) {
    vscode.window.showWarningMessage(
      'CostLens: Analyze a project before exporting a PDF report.'
    );
    return false;
  }

  let chosen = availablePicks[0];
  if (availablePicks.length > 1) {
    const picked = await vscode.window.showQuickPick(availablePicks, {
      placeHolder: 'Select which CostLens report to export as PDF',
      ignoreFocusOut: true,
    });
    if (!picked) {
      return false;
    }
    chosen = picked;
  }

  let defaultName: string;
  let standaloneHtml: string;
  if (chosen.reportKind === 'C' && snapshot.benchmarkSummary) {
    const report = buildOptimizationComparisonReport({
      scanSummary: snapshot.scanSummary,
      benchmarkSummary: snapshot.benchmarkSummary,
      findings: snapshot.findings,
    });
    defaultName = 'costlens-optimization-comparison-report.pdf';
    standaloneHtml = renderOptimizationComparisonReportHtml(report, {
      includeExportButton: false,
    });
  } else if (chosen.reportKind === 'B' && snapshot.profilingSummary) {
    const report = buildPostExecutionReport({
      scanSummary: snapshot.scanSummary,
      profilingSummary: snapshot.profilingSummary,
      findings: snapshot.findings,
    });
    defaultName = 'costlens-post-execution-report.pdf';
    standaloneHtml = renderPostExecutionReportHtml(report, {
      includeExportButton: false,
    });
  } else if (snapshot.analysisSummary) {
    const report = buildPreExecutionReport({
      scanSummary: snapshot.scanSummary,
      analysisSummary: snapshot.analysisSummary,
      findings: snapshot.findings,
      toolchain: snapshot.pythonToolchain,
      cppToolchain: snapshot.cppToolchain,
    });
    defaultName = 'costlens-pre-execution-report.pdf';
    standaloneHtml = renderPreExecutionReportHtml(report, {
      includeExportButton: false,
    });
  } else {
    return false;
  }

  const ok = await savePdfReportWithDialog(
    snapshot.scanSummary.rootPath,
    defaultName,
    standaloneHtml,
    'Export CostLens Report (PDF)',
    pdfExporterFn
  );
  if (ok) {
    logger.info(`Exported CostLens Report ${chosen.reportKind} as PDF.`);
  }
  return ok;
}
