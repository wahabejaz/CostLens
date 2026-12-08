import * as path from 'path';
import * as vscode from 'vscode';
import { CostFinding } from '../core/findings';
import { rankOptimizationFindings } from '../core/optimizationEngine';
import { WorkspaceStateStore } from '../utils/workspaceState';

function buildOptimizeLens(range: vscode.Range, fnFindings: readonly CostFinding[]): vscode.CodeLens | undefined {
  const ranked = rankOptimizationFindings(fnFindings);
  if (ranked.length === 0) {
    return undefined;
  }
  const best = ranked[0];
  const opt = best.optimization!;
  const evidenceTag =
    opt.evidenceSource === 'profiler-confirmed' ? 'Profiler-Confirmed' : 'Static Estimate';
  const kindTag = opt.transformationKind === 'guidance-only' ? 'Guidance Only' : 'Code Transform';
  const actionLabel =
    opt.transformationKind === 'guidance-only' ? 'Review Guidance' : 'Optimize This Function';
  const caveat = opt.edgeCaseWarnings[0] ? ` | Caveat: ${opt.edgeCaseWarnings[0]}` : '';
  const extraCount = ranked.length > 1 ? ` (+${ranked.length - 1} more)` : '';
  const hasVerifiedSpeedup =
    opt.correctnessStatus === 'passed' &&
    typeof opt.benchmark?.speedupFactor === 'number' &&
    Number.isFinite(opt.benchmark.speedupFactor);
  const benchTag =
    opt.correctnessStatus !== 'unverified'
      ? hasVerifiedSpeedup
        ? ` | ${opt.correctnessStatus.toUpperCase()} ${opt.benchmark!.speedupFactor!.toFixed(2)}x`
        : ` | ${opt.correctnessStatus.toUpperCase()}`
      : '';
  return new vscode.CodeLens(range, {
    title: `${actionLabel}: ${opt.title} [${evidenceTag} | ${kindTag}${benchTag}]${extraCount}`,
    command: 'costlens.optimizeFunction',
    arguments: [best.id],
    tooltip: `${opt.rationale}${caveat}`,
  });
}

export class CostLensCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.onDidChangeEmitter.event;

  constructor(private readonly store: WorkspaceStateStore) {
    this.store.on('change', () => this.onDidChangeEmitter.fire());
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const snapshot = this.store.getSnapshot();
    const functions = snapshot.analysisSummary?.functions ?? [];
    const profiledFunctions = snapshot.profilingSummary?.functions ?? [];
    const docPath = path.resolve(document.uri.fsPath);
    const lenses: vscode.CodeLens[] = [];

    const fileFindings = snapshot.findings.filter(
      (f) => path.resolve(f.filePath) === docPath
    );
    const profiledByQName = new Map(
      profiledFunctions
        .filter((pf) => path.resolve(pf.filePath) === docPath)
        .map((pf) => [pf.qualifiedName, pf])
    );
    const profiledByName = new Map(
      profiledFunctions
        .filter((pf) => path.resolve(pf.filePath) === docPath)
        .map((pf) => [pf.name, pf])
    );

    const seenLines = new Set<number>();

    for (const fn of functions) {
      if (path.resolve(fn.filePath) !== docPath) {
        continue;
      }
      const line = Math.max(0, fn.range.start.line - 1);
      seenLines.add(line);
      const col = Math.max(0, fn.range.start.column - 1);
      const range = new vscode.Range(line, col, line, col);

      const fnFindings = fileFindings.filter((f) => f.functionName === fn.qualifiedName);
      const profiledMatch = profiledByQName.get(fn.qualifiedName) ?? profiledByName.get(fn.name);
      const hasConfirmed =
        Boolean(profiledMatch?.confirmedBottleneck) ||
        fnFindings.some((f) => f.runtimeMetrics?.confirmedBottleneck);

      const tag = hasConfirmed
        ? 'Profiler Confirmed'
        : profiledMatch
          ? 'Profiled + Static'
          : 'Static Estimate';

      const parts = [`Est. ${fn.estimatedTimeComplexity}`];
      if (profiledMatch) {
        parts.push(
          `Measured ${profiledMatch.totalTimeMs.toFixed(1)} ms (${profiledMatch.cpuPercent}% CPU)`
        );
      }
      if (fn.maxLoopDepth > 0) {
        parts.push(`Depth ${fn.maxLoopDepth}`);
      }
      if (fn.cyclomaticComplexity !== undefined) {
        parts.push(`CC ${fn.cyclomaticComplexity}`);
      }
      if (fnFindings.length > 0) {
        parts.push(`${fnFindings.length} finding(s)`);
      }

      const usePostReport = snapshot.profilingStatus === 'completed';
      lenses.push(
        new vscode.CodeLens(range, {
          title: `CostLens: ${parts.join(' | ')} [${tag}]`,
          command: usePostReport ? 'costlens.generatePostReport' : 'costlens.generatePreReport',
          tooltip: usePostReport
            ? 'Open CostLens Post-Execution Cost Report'
            : 'Open CostLens Pre-Execution Cost Report',
        })
      );

      const optimizeLens = buildOptimizeLens(range, fnFindings);
      if (optimizeLens) {
        lenses.push(optimizeLens);
      }
    }

    // Surface runtime-only confirmed hotspots for functions not in static analysis summary
    for (const pf of profiledFunctions) {
      if (path.resolve(pf.filePath) !== docPath || !pf.confirmedBottleneck) {
        continue;
      }
      const line = Math.max(0, pf.range.start.line - 1);
      if (seenLines.has(line)) {
        continue;
      }
      const col = Math.max(0, pf.range.start.column - 1);
      const pfRange = new vscode.Range(line, col, line, col);
      lenses.push(
        new vscode.CodeLens(pfRange, {
          title: `CostLens: Measured ${pf.totalTimeMs.toFixed(1)} ms (${pf.cpuPercent}% CPU) [Profiler Confirmed]`,
          command: 'costlens.generatePostReport',
          tooltip: 'Open CostLens Post-Execution Cost Report',
        })
      );
      const pfFindings = fileFindings.filter(
        (f) => f.functionName === pf.qualifiedName || f.range.start.line === pf.range.start.line
      );
      const optimizeLens = buildOptimizeLens(pfRange, pfFindings);
      if (optimizeLens) {
        lenses.push(optimizeLens);
      }
    }

    return lenses;
  }
}
