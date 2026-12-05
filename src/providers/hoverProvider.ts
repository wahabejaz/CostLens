import * as path from 'path';
import * as vscode from 'vscode';
import { CostFinding } from '../core/findings';
import { WorkspaceStateStore } from '../utils/workspaceState';

function containsPosition(finding: CostFinding, pos: vscode.Position): boolean {
  const start = new vscode.Position(
    Math.max(0, finding.range.start.line - 1),
    Math.max(0, finding.range.start.column - 1)
  );
  const end = new vscode.Position(
    Math.max(start.line, finding.range.end.line - 1),
    Math.max(0, finding.range.end.column - 1)
  );
  return new vscode.Range(start, end).contains(pos);
}

export class CostLensHoverProvider implements vscode.HoverProvider {
  constructor(private readonly store: WorkspaceStateStore) {}

  public provideHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.Hover | undefined {
    const docPath = path.resolve(document.uri.fsPath);
    const matching = this.store
      .getSnapshot()
      .findings.filter(
        (f) => path.resolve(f.filePath) === docPath && containsPosition(f, position)
      );

    if (matching.length === 0) {
      return undefined;
    }

    const md = new vscode.MarkdownString();
    md.isTrusted = false;

    for (let i = 0; i < matching.length; i++) {
      const f = matching[i];
      if (i > 0) {
        md.appendMarkdown('\n\n---\n\n');
      }
      const badge = f.runtimeMetrics?.confirmedBottleneck
        ? 'Profiler Confirmed'
        : 'Static Estimate';
      md.appendMarkdown(`### CostLens [${badge}]: ${f.title}\n\n`);
      md.appendMarkdown(
        `**Severity:** \`${f.severity.toUpperCase()}\` | **Category:** \`${f.category}\` | **Tool:** \`${f.sourceTool}\`\n\n`
      );
      md.appendMarkdown(`${f.explanation}\n\n`);

      if (f.staticMetrics) {
        if (f.staticMetrics.timeComplexity) {
          md.appendMarkdown(`- **Estimated Time Complexity:** \`${f.staticMetrics.timeComplexity}\`\n`);
        }
        if (f.staticMetrics.spaceComplexity) {
          md.appendMarkdown(`- **Estimated Space Complexity:** \`${f.staticMetrics.spaceComplexity}\`\n`);
        }
        if (f.staticMetrics.estimatedOperations) {
          md.appendMarkdown(`- **Operation Estimate:** ${f.staticMetrics.estimatedOperations}\n`);
        }
        if (f.staticMetrics.cyclomaticComplexity !== undefined) {
          md.appendMarkdown(
            `- **Cyclomatic Complexity (control-flow metric):** ${f.staticMetrics.cyclomaticComplexity}\n`
          );
        }
        md.appendMarkdown(
          `- **Confidence:** \`${f.staticMetrics.confidence}\` — ${f.staticMetrics.confidenceReason}\n`
        );
      }

      md.appendMarkdown(`\n**Why it may be expensive:** ${f.rationale}\n\n`);
      md.appendMarkdown(`**Suggested improvement:** ${f.suggestedImprovement}`);
    }

    return new vscode.Hover(md);
  }
}
