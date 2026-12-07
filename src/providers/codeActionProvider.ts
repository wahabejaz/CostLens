import * as path from 'path';
import * as vscode from 'vscode';
import { CostFinding } from '../core/findings';
import { rankOptimizationFindings } from '../core/optimizationEngine';
import { WorkspaceStateStore } from '../utils/workspaceState';

function findingOverlapsRange(finding: CostFinding, range: vscode.Range): boolean {
  const fStartLine = Math.max(0, finding.range.start.line - 1);
  const fEndLine = Math.max(fStartLine, finding.range.end.line - 1);
  const rStartLine = range.start.line;
  const rEndLine = range.end.line;
  return fStartLine <= rEndLine && fEndLine >= rStartLine;
}

export class CostLensCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
    vscode.CodeActionKind.RefactorRewrite,
  ];

  constructor(private readonly store?: WorkspaceStateStore) {}

  public provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const costLensDiagnostics = context.diagnostics.filter(
      (d) => typeof d.source === 'string' && d.source.startsWith('CostLens')
    );

    const matchingOptFindings = this.findOptimizableFindings(
      document,
      range,
      costLensDiagnostics
    );

    if (costLensDiagnostics.length === 0 && matchingOptFindings.length === 0) {
      return [];
    }

    const actions: vscode.CodeAction[] = [];

    matchingOptFindings.slice(0, 3).forEach((finding, idx) => {
      const opt = finding.optimization!;
      const tag =
        opt.evidenceSource === 'profiler-confirmed'
          ? 'Profiler-Confirmed'
          : 'Static Estimate';
      const isGuidance = opt.transformationKind === 'guidance-only';
      const matchingDiags = costLensDiagnostics.filter((d) => d.code === finding.id);

      if (!isGuidance) {
        const quickFix = new vscode.CodeAction(
          `CostLens: Optimize This Function — ${opt.title} [${tag}]`,
          vscode.CodeActionKind.QuickFix
        );
        quickFix.command = {
          command: 'costlens.optimizeFunction',
          title: 'CostLens: Optimize This Function',
          arguments: [finding.id],
        };
        quickFix.diagnostics = matchingDiags.length > 0 ? matchingDiags : costLensDiagnostics;
        if (idx === 0 && opt.evidenceSource === 'profiler-confirmed') {
          quickFix.isPreferred = true;
        }
        actions.push(quickFix);
      }

      const refactor = new vscode.CodeAction(
        isGuidance
          ? `CostLens: Review Guidance — ${opt.title} [${tag}]`
          : `CostLens: Review Optimization Diff — ${opt.title} [${tag}]`,
        vscode.CodeActionKind.RefactorRewrite
      );
      refactor.command = {
        command: 'costlens.optimizeFunction',
        title: isGuidance ? 'CostLens: Review Guidance' : 'CostLens: Review Optimization Diff',
        arguments: [finding.id],
      };
      actions.push(refactor);

      const editAction = new vscode.CodeAction(
        `CostLens: Edit Optimization Candidate — ${opt.title} [${tag}]`,
        vscode.CodeActionKind.RefactorRewrite
      );
      editAction.command = {
        command: 'costlens.editCandidate',
        title: 'CostLens: Edit Optimization Candidate',
        arguments: [finding.id],
      };
      actions.push(editAction);

      if (!isGuidance) {
        const benchmarkAction = new vscode.CodeAction(
          `CostLens: Verify & Benchmark — ${opt.title} [${tag}]`,
          vscode.CodeActionKind.RefactorRewrite
        );
        benchmarkAction.command = {
          command: 'costlens.benchmarkOptimization',
          title: 'CostLens: Verify & Benchmark Optimization',
          arguments: [finding.id],
        };
        actions.push(benchmarkAction);
      }
    });

    if (costLensDiagnostics.length === 0) {
      return actions;
    }

    const hasConfirmed = costLensDiagnostics.some(
      (d) => d.source === 'CostLens (Profiler Confirmed)'
    );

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

  private findOptimizableFindings(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    costLensDiagnostics: readonly vscode.Diagnostic[]
  ): CostFinding[] {
    if (!this.store) {
      return [];
    }
    const docPath = path.resolve(document.uri.fsPath);
    const diagCodes = new Set(
      costLensDiagnostics
        .map((d) => (typeof d.code === 'string' ? d.code : undefined))
        .filter((c): c is string => Boolean(c))
    );

    const candidates = this.store.getSnapshot().findings.filter((f) => {
      if (!f.optimization || path.resolve(f.filePath) !== docPath) {
        return false;
      }
      return diagCodes.has(f.id) || findingOverlapsRange(f, range);
    });

    return rankOptimizationFindings(candidates);
  }
}
