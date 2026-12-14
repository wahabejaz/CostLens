import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  renderOptimizationComparisonReportHtml,
  renderPostExecutionReportHtml,
  renderPreExecutionReportHtml,
} from '../reporting/htmlExporter';
import { exportHtmlToPdf } from '../reporting/pdfExporter';
import {
  OptimizationComparisonReport,
  PostExecutionReport,
  PreExecutionReport,
} from '../reporting/reportBuilder';

async function saveHtmlReportWithDialog(
  rootPath: string,
  defaultFileName: string,
  standaloneHtml: string,
  saveLabel: string
): Promise<void> {
  const defaultUri = vscode.Uri.file(path.join(rootPath, defaultFileName));
  const saveUri = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { HTML: ['html'] },
    saveLabel,
  });
  if (!saveUri) {
    return;
  }
  try {
    await fs.promises.writeFile(saveUri.fsPath, standaloneHtml, 'utf8');
    vscode.window.showInformationMessage(`CostLens report exported to ${saveUri.fsPath}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`CostLens HTML export failed: ${msg}`);
  }
}

export async function savePdfReportWithDialog(
  rootPath: string,
  defaultFileName: string,
  standaloneHtml: string,
  saveLabel = 'Export CostLens Report (PDF)',
  pdfExporterFn: typeof exportHtmlToPdf = exportHtmlToPdf
): Promise<boolean> {
  const defaultUri = vscode.Uri.file(path.join(rootPath, defaultFileName));
  const saveUri = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { PDF: ['pdf'] },
    saveLabel,
  });
  if (!saveUri) {
    return false;
  }

  const res = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'CostLens: Exporting report to PDF...',
      cancellable: false,
    },
    () =>
      pdfExporterFn({
        htmlContent: standaloneHtml,
        outputPdfPath: saveUri.fsPath,
      })
  );

  if (res.ok && res.outputPath) {
    vscode.window.showInformationMessage(
      `CostLens PDF report exported to ${res.outputPath}${res.renderer ? ` via ${res.renderer}` : ''}`
    );
    return true;
  }

  const fallbackChoice = await vscode.window.showErrorMessage(
    `CostLens PDF export failed: ${res.reason ?? 'unknown error'}${res.installHint ? ` (${res.installHint})` : ''}`,
    'Export HTML Instead'
  );
  if (fallbackChoice === 'Export HTML Instead') {
    await saveHtmlReportWithDialog(
      rootPath,
      defaultFileName.replace(/\.pdf$/i, '.html'),
      standaloneHtml,
      'Export CostLens Report (HTML)'
    );
  }
  return false;
}

function openReportWebviewPanel(options: {
  viewType: string;
  title: string;
  rootPath: string;
  defaultBaseName: string;
  saveLabel: string;
  webviewHtml: string;
  standaloneHtml: string;
}): void {
  const panel = vscode.window.createWebviewPanel(
    options.viewType,
    options.title,
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [],
    }
  );

  panel.webview.html = options.webviewHtml;

  panel.webview.onDidReceiveMessage(async (msg: { command?: string }) => {
    if (msg.command === 'exportHtml') {
      await saveHtmlReportWithDialog(
        options.rootPath,
        `${options.defaultBaseName}.html`,
        options.standaloneHtml,
        options.saveLabel
      );
    } else if (msg.command === 'exportPdf') {
      await savePdfReportWithDialog(
        options.rootPath,
        `${options.defaultBaseName}.pdf`,
        options.standaloneHtml,
        `${options.saveLabel} (PDF)`
      );
    }
  });
}

export function showPreExecutionReportWebview(report: PreExecutionReport): void {
  openReportWebviewPanel({
    viewType: 'costlens.preExecutionReport',
    title: `CostLens Pre-Execution Report: ${report.project.name}`,
    rootPath: report.project.rootPath,
    defaultBaseName: 'costlens-pre-execution-report',
    saveLabel: 'Export CostLens Report',
    webviewHtml: renderPreExecutionReportHtml(report, { includeExportButton: true }),
    standaloneHtml: renderPreExecutionReportHtml(report, { includeExportButton: false }),
  });
}

export function showPostExecutionReportWebview(report: PostExecutionReport): void {
  openReportWebviewPanel({
    viewType: 'costlens.postExecutionReport',
    title: `CostLens Post-Execution Report: ${report.project.name}`,
    rootPath: report.project.rootPath,
    defaultBaseName: 'costlens-post-execution-report',
    saveLabel: 'Export CostLens Post-Execution Report',
    webviewHtml: renderPostExecutionReportHtml(report, { includeExportButton: true }),
    standaloneHtml: renderPostExecutionReportHtml(report, { includeExportButton: false }),
  });
}

export function showOptimizationComparisonReportWebview(
  report: OptimizationComparisonReport
): void {
  openReportWebviewPanel({
    viewType: 'costlens.optimizationComparisonReport',
    title: `CostLens Optimization Comparison (Report C): ${report.project.name}`,
    rootPath: report.project.rootPath,
    defaultBaseName: 'costlens-optimization-comparison-report',
    saveLabel: 'Export CostLens Report C',
    webviewHtml: renderOptimizationComparisonReportHtml(report, {
      includeExportButton: true,
    }),
    standaloneHtml: renderOptimizationComparisonReportHtml(report, {
      includeExportButton: false,
    }),
  });
}
