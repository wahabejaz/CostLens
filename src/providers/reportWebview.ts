import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  renderOptimizationComparisonReportHtml,
  renderPostExecutionReportHtml,
  renderPreExecutionReportHtml,
} from '../reporting/htmlExporter';
import {
  OptimizationComparisonReport,
  PostExecutionReport,
  PreExecutionReport,
} from '../reporting/reportBuilder';

export function showPreExecutionReportWebview(report: PreExecutionReport): void {
  const panel = vscode.window.createWebviewPanel(
    'costlens.preExecutionReport',
    `CostLens Pre-Execution Report: ${report.project.name}`,
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    }
  );

  panel.webview.html = renderPreExecutionReportHtml(report, { includeExportButton: true });

  panel.webview.onDidReceiveMessage(async (msg: { command?: string }) => {
    if (msg.command === 'exportHtml') {
      const defaultUri = vscode.Uri.file(
        path.join(report.project.rootPath, 'costlens-pre-execution-report.html')
      );
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { HTML: ['html'] },
        saveLabel: 'Export CostLens Report',
      });
      if (!saveUri) {
        return;
      }
      const standaloneHtml = renderPreExecutionReportHtml(report, { includeExportButton: false });
      await fs.promises.writeFile(saveUri.fsPath, standaloneHtml, 'utf8');
      vscode.window.showInformationMessage(`CostLens report exported to ${saveUri.fsPath}`);
    }
  });
}

export function showPostExecutionReportWebview(report: PostExecutionReport): void {
  const panel = vscode.window.createWebviewPanel(
    'costlens.postExecutionReport',
    `CostLens Post-Execution Report: ${report.project.name}`,
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    }
  );

  panel.webview.html = renderPostExecutionReportHtml(report, { includeExportButton: true });

  panel.webview.onDidReceiveMessage(async (msg: { command?: string }) => {
    if (msg.command === 'exportHtml') {
      const defaultUri = vscode.Uri.file(
        path.join(report.project.rootPath, 'costlens-post-execution-report.html')
      );
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { HTML: ['html'] },
        saveLabel: 'Export CostLens Post-Execution Report',
      });
      if (!saveUri) {
        return;
      }
      const standaloneHtml = renderPostExecutionReportHtml(report, { includeExportButton: false });
      await fs.promises.writeFile(saveUri.fsPath, standaloneHtml, 'utf8');
      vscode.window.showInformationMessage(`CostLens report exported to ${saveUri.fsPath}`);
    }
  });
}

export function showOptimizationComparisonReportWebview(
  report: OptimizationComparisonReport
): void {
  const panel = vscode.window.createWebviewPanel(
    'costlens.optimizationComparisonReport',
    `CostLens Optimization Comparison (Report C): ${report.project.name}`,
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    }
  );

  panel.webview.html = renderOptimizationComparisonReportHtml(report, {
    includeExportButton: true,
  });

  panel.webview.onDidReceiveMessage(async (msg: { command?: string }) => {
    if (msg.command === 'exportHtml') {
      const defaultUri = vscode.Uri.file(
        path.join(report.project.rootPath, 'costlens-optimization-comparison-report.html')
      );
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { HTML: ['html'] },
        saveLabel: 'Export CostLens Report C',
      });
      if (!saveUri) {
        return;
      }
      const standaloneHtml = renderOptimizationComparisonReportHtml(report, {
        includeExportButton: false,
      });
      await fs.promises.writeFile(saveUri.fsPath, standaloneHtml, 'utf8');
      vscode.window.showInformationMessage(`CostLens Report C exported to ${saveUri.fsPath}`);
    }
  });
}
