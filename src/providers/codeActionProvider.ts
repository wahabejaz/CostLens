import * as vscode from 'vscode';

export class CostLensCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  public provideCodeActions(
    _document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const costLensDiagnostics = context.diagnostics.filter(
      (d) => typeof d.source === 'string' && d.source.startsWith('CostLens')
    );
    if (costLensDiagnostics.length === 0) {
      return [];
    }

    const hasConfirmed = costLensDiagnostics.some(
      (d) => d.source === 'CostLens (Profiler Confirmed)'
    );

    const actions: vscode.CodeAction[] = [];

    if (hasConfirmed) {
      const postReportAction = new vscode.CodeAction(
        'CostLens: Open Post-Execution Cost Report',
        vscode.CodeActionKind.QuickFix
      );
      postReportAction.command = {
        command: 'costlens.generatePostReport',
        title: 'Open Post-Execution Cost Report',
      };
      postReportAction.diagnostics = costLensDiagnostics;
      actions.push(postReportAction);
    }

    const reportAction = new vscode.CodeAction(
      'CostLens: Open Pre-Execution Cost Report',
      vscode.CodeActionKind.QuickFix
    );
    reportAction.command = {
      command: 'costlens.generatePreReport',
      title: 'Open Pre-Execution Cost Report',
    };
    reportAction.diagnostics = costLensDiagnostics;
    actions.push(reportAction);

    const focusAction = new vscode.CodeAction(
      'CostLens: Focus Findings Panel',
      vscode.CodeActionKind.QuickFix
    );
    focusAction.command = {
      command: 'costlens.findings.focus',
      title: 'Focus CostLens Findings',
    };
    actions.push(focusAction);

    return actions;
  }
}
