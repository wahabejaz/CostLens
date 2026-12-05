import * as path from 'path';
import * as vscode from 'vscode';
import { WorkspaceStateStore } from '../utils/workspaceState';

export class CostLensCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.onDidChangeEmitter.event;

  constructor(private readonly store: WorkspaceStateStore) {
    this.store.on('change', () => this.onDidChangeEmitter.fire());
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const snapshot = this.store.getSnapshot();
    const functions = snapshot.analysisSummary?.functions ?? [];
    const docPath = path.resolve(document.uri.fsPath);
    const lenses: vscode.CodeLens[] = [];

    const fileFindings = snapshot.findings.filter(
      (f) => path.resolve(f.filePath) === docPath
    );

    for (const fn of functions) {
      if (path.resolve(fn.filePath) !== docPath) {
        continue;
      }
      const line = Math.max(0, fn.range.start.line - 1);
      const col = Math.max(0, fn.range.start.column - 1);
      const range = new vscode.Range(line, col, line, col);

      const fnFindings = fileFindings.filter((f) => f.functionName === fn.qualifiedName);
      const hasConfirmed = fnFindings.some((f) => f.runtimeMetrics?.confirmedBottleneck);
      const tag = hasConfirmed ? 'Profiler Confirmed' : 'Static Estimate';
      const parts = [`Est. ${fn.estimatedTimeComplexity}`];
      if (fn.maxLoopDepth > 0) {
        parts.push(`Depth ${fn.maxLoopDepth}`);
      }
      if (fn.cyclomaticComplexity !== undefined) {
        parts.push(`CC ${fn.cyclomaticComplexity}`);
      }
      if (fnFindings.length > 0) {
        parts.push(`${fnFindings.length} finding(s)`);
      }

      lenses.push(
        new vscode.CodeLens(range, {
          title: `CostLens: ${parts.join(' | ')} [${tag}]`,
          command: 'costlens.generatePreReport',
          tooltip: 'Open CostLens Pre-Execution Cost Report',
        })
      );
    }

    return lenses;
  }
}
