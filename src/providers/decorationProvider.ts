import * as path from 'path';
import * as vscode from 'vscode';
import { WorkspaceStateStore } from '../utils/workspaceState';

export class CostLensDecorationProvider implements vscode.Disposable {
  private readonly staticHotspotType: vscode.TextEditorDecorationType;
  private readonly confirmedHotspotType: vscode.TextEditorDecorationType;

  constructor(private readonly store: WorkspaceStateStore) {
    this.staticHotspotType = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: 'rgba(255, 193, 7, 0.08)',
      overviewRulerColor: 'rgba(255, 193, 7, 0.6)',
      overviewRulerLane: vscode.OverviewRulerLane.Right,
      after: {
        color: 'rgba(255, 193, 7, 0.85)',
        margin: '0 0 0 1.5em',
      },
    });

    this.confirmedHotspotType = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: 'rgba(244, 67, 54, 0.12)',
      overviewRulerColor: 'rgba(244, 67, 54, 0.8)',
      overviewRulerLane: vscode.OverviewRulerLane.Right,
      after: {
        color: 'rgba(244, 67, 54, 0.9)',
        margin: '0 0 0 1.5em',
      },
    });

    this.store.on('change', () => this.refreshAllVisibleEditors());
  }

  public refreshAllVisibleEditors(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      this.applyToEditor(editor);
    }
  }

  public applyToEditor(editor: vscode.TextEditor): void {
    const docPath = path.resolve(editor.document.uri.fsPath);
    const findings = this.store
      .getSnapshot()
      .findings.filter((f) => path.resolve(f.filePath) === docPath);

    const staticDecorations: vscode.DecorationOptions[] = [];
    const confirmedDecorations: vscode.DecorationOptions[] = [];

    for (const f of findings) {
      if (f.severity !== 'critical' && f.severity !== 'high' && !f.runtimeMetrics?.confirmedBottleneck) {
        continue;
      }
      const lineIdx = Math.max(0, Math.min(f.range.start.line - 1, editor.document.lineCount - 1));
      const lineRange = editor.document.lineAt(lineIdx).range;
      const complexity = f.staticMetrics?.timeComplexity ? ` ${f.staticMetrics.timeComplexity}` : '';
      const isConfirmed = f.runtimeMetrics?.confirmedBottleneck === true;
      const measuredSuffix =
        isConfirmed && f.runtimeMetrics?.totalTimeMs !== undefined
          ? ` ${f.runtimeMetrics.totalTimeMs.toFixed(1)} ms (${f.runtimeMetrics.cpuPercent ?? 0}% CPU)`
          : '';

      const dec: vscode.DecorationOptions = {
        range: lineRange,
        renderOptions: {
          after: {
            contentText: isConfirmed
              ? `CostLens [Confirmed]:${measuredSuffix}${complexity}`
              : `CostLens [Est.]:${complexity}`,
          },
        },
      };

      if (isConfirmed) {
        confirmedDecorations.push(dec);
      } else {
        staticDecorations.push(dec);
      }
    }

    editor.setDecorations(this.staticHotspotType, staticDecorations);
    editor.setDecorations(this.confirmedHotspotType, confirmedDecorations);
  }

  public dispose(): void {
    this.staticHotspotType.dispose();
    this.confirmedHotspotType.dispose();
  }
}
