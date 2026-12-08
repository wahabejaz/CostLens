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
        md.appendMarkdown(`#### Static Estimates (No Code Executed)\n`);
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

      if (f.runtimeMetrics) {
        const rm = f.runtimeMetrics;
        md.appendMarkdown(`\n#### Measured Runtime Metrics (${rm.environment.profilerTool})\n`);
        if (rm.totalTimeMs !== undefined) {
          md.appendMarkdown(`- **Total Time:** ${rm.totalTimeMs.toFixed(2)} ms`);
          if (rm.selfTimeMs !== undefined) {
            md.appendMarkdown(` (Self: ${rm.selfTimeMs.toFixed(2)} ms)`);
          }
          md.appendMarkdown(`\n`);
        }
        if (rm.cpuPercent !== undefined) {
          const cpuDetail =
            rm.cumulativeCpuPercent !== undefined && rm.selfCpuPercent !== undefined
              ? `${rm.selfCpuPercent}% self (${rm.cumulativeCpuPercent}% cumulative)`
              : `${rm.cpuPercent}%`;
          md.appendMarkdown(`- **CPU Share:** ${cpuDetail}\n`);
        }
        if (rm.allocatedBytes !== undefined) {
          const mb = (rm.allocatedBytes / (1024 * 1024)).toFixed(2);
          md.appendMarkdown(`- **Allocated Memory:** ${mb} MiB (${rm.allocatedBytes.toLocaleString()} bytes)\n`);
        }
        if (rm.callCount !== undefined) {
          md.appendMarkdown(`- **Call Count:** ${rm.callCount.toLocaleString()}\n`);
        }
        md.appendMarkdown(
          `- **Environment:** ${rm.environment.os} | ${rm.environment.runtimeOrCompilerVersion} | Input: \`${rm.environment.inputDescription}\`\n`
        );
      }

      if (f.correlation) {
        md.appendMarkdown(
          `\n**Correlation (\`${f.correlation.status}\`):** ${f.correlation.explanation}\n`
        );
      }

      md.appendMarkdown(`\n**Why it may be expensive:** ${f.rationale}\n\n`);
      md.appendMarkdown(`**Suggested improvement:** ${f.suggestedImprovement}`);

      if (f.optimization) {
        const opt = f.optimization;
        const optSourceLabel =
          opt.evidenceSource === 'profiler-confirmed'
            ? 'Profiler-Confirmed'
            : 'Static Estimate';
        const kindLabel =
          opt.transformationKind === 'guidance-only'
            ? 'Guidance Only (Manual Refactor / Edit Candidate)'
            : 'Code Transformation';
        md.appendMarkdown(
          `\n\n#### Optimization Recommendation [${optSourceLabel} | ${kindLabel} | Priority ${opt.priorityScore}/100]\n`
        );
        md.appendMarkdown(`- **Strategy (\`${opt.category}\`):** ${opt.title}\n`);
        md.appendMarkdown(`- **Rationale:** ${opt.rationale}\n`);
        if (opt.expectedComplexityDelta) {
          md.appendMarkdown(
            `- **Expected Structural/Complexity Delta:** \`${opt.expectedComplexityDelta}\` *(symbolic estimate, not a measured benchmark)*\n`
          );
        }
        if (opt.behaviorPreservationNotes.length > 0) {
          md.appendMarkdown(
            `- **Behavior Preservation:** ${opt.behaviorPreservationNotes.join(' ')}\n`
          );
        }
        if (opt.edgeCaseWarnings.length > 0) {
          md.appendMarkdown(
            `- **Caveats & Edge Cases:** ${opt.edgeCaseWarnings.join(' ')}\n`
          );
        }
        if (opt.correctnessStatus !== 'unverified' || opt.benchmark) {
          md.appendMarkdown(
            `- **Correctness Verification:** \`${opt.correctnessStatus.toUpperCase()}\`${
              opt.correctnessDetails ? ` — ${opt.correctnessDetails}` : ''
            }\n`
          );
        }
        if (opt.benchmark && opt.correctnessStatus !== 'failed') {
          const b = opt.benchmark;
          const hasVerifiedSpeedup =
            opt.correctnessStatus === 'passed' &&
            typeof b.speedupFactor === 'number' &&
            Number.isFinite(b.speedupFactor);
          const speedupText = hasVerifiedSpeedup ? `**${b.speedupFactor!.toFixed(2)}x**, ` : '';
          const memDelta =
            b.memoryDeltaBytes !== undefined
              ? ` | **Memory Delta:** ${b.memoryDeltaBytes >= 0 ? '+' : ''}${(b.memoryDeltaBytes / 1024).toFixed(1)} KiB`
              : '';
          md.appendMarkdown(
            `- **Controlled Benchmark (Report C):** ${b.originalMedianMs.toFixed(2)} ms → ${b.optimizedMedianMs.toFixed(2)} ms (${speedupText}${b.runs} runs + ${b.warmupRuns} warmup)${memDelta}\n`
          );
        }
        if (opt.editPreview) {
          md.appendMarkdown(
            `\n*Use CodeLens or Quick Fix (\`CostLens: Optimize This Function\`) to review the side-by-side diff before applying.*\n`
          );
        }
      }
    }

    return new vscode.Hover(md);
  }
}
