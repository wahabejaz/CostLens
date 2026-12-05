import * as path from 'path';
import * as vscode from 'vscode';
import { CostFinding } from '../core/findings';
import { WorkspaceStateStore } from '../utils/workspaceState';

function toVsCodeRange(finding: CostFinding): vscode.Range {
  const startLine = Math.max(0, finding.range.start.line - 1);
  const startCol = Math.max(0, finding.range.start.column - 1);
  const endLine = Math.max(startLine, finding.range.end.line - 1);
  const endCol = Math.max(0, finding.range.end.column - 1);
  return new vscode.Range(startLine, startCol, endLine, endCol);
}

function mapSeverity(finding: CostFinding): vscode.DiagnosticSeverity {
  if (finding.staticMetrics?.confidence === 'low' && !finding.runtimeMetrics?.confirmedBottleneck) {
    return vscode.DiagnosticSeverity.Information;
  }
  switch (finding.severity) {
    case 'critical':
    case 'high':
      return vscode.DiagnosticSeverity.Warning;
    case 'medium':
      return vscode.DiagnosticSeverity.Information;
    case 'low':
      return vscode.DiagnosticSeverity.Hint;
  }
}

export class CostLensDiagnosticsProvider implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;

  constructor(private readonly store: WorkspaceStateStore) {
    this.collection = vscode.languages.createDiagnosticCollection('costlens');
    this.store.on('change', () => this.sync());
  }

  public sync(): void {
    this.collection.clear();
    const { findings } = this.store.getSnapshot();
    const byFile = new Map<string, vscode.Diagnostic[]>();

    for (const finding of findings) {
      const normalizedFile = path.resolve(finding.filePath);
      const isConfirmed = finding.runtimeMetrics?.confirmedBottleneck === true;
      let prefix = '[Static Estimate]';
      if (isConfirmed) {
        prefix = '[Profiler Confirmed]';
      } else if (finding.correlation?.status === 'low-runtime-impact') {
        prefix = '[Static Estimate — Low Runtime Impact]';
      } else if (finding.correlation?.status === 'unconfirmed-hotspot') {
        prefix = '[Static Estimate — Not Executed]';
      }

      const complexity = finding.staticMetrics?.timeComplexity
        ? ` (Est. ${finding.staticMetrics.timeComplexity})`
        : '';
      const runtimeInfo =
        finding.runtimeMetrics?.totalTimeMs !== undefined
          ? ` [Measured: ${finding.runtimeMetrics.totalTimeMs.toFixed(1)} ms, ${finding.runtimeMetrics.cpuPercent ?? 0}% CPU]`
          : '';

      const diag = new vscode.Diagnostic(
        toVsCodeRange(finding),
        `${prefix} ${finding.title}${complexity}${runtimeInfo} — ${finding.explanation}`,
        mapSeverity(finding)
      );
      diag.source = isConfirmed
        ? 'CostLens (Profiler Confirmed)'
        : 'CostLens (Static Estimate)';
      diag.code = finding.id;

      const list = byFile.get(normalizedFile) ?? [];
      list.push(diag);
      byFile.set(normalizedFile, list);
    }

    for (const [filePath, diagnostics] of byFile.entries()) {
      this.collection.set(vscode.Uri.file(filePath), diagnostics);
    }
  }

  public dispose(): void {
    this.collection.dispose();
  }
}
