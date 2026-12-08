import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CostFinding } from '../core/findings';
import {
  PreparedCandidate,
  prepareOptimizationCandidate,
  rankOptimizationFindings,
} from '../core/optimizationEngine';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';
import {
  executeBenchmarkForFinding,
  formatBenchmarkSummaryToast,
  resolveBenchmarkWorkload,
} from './benchmarkOptimization';

export { PreparedCandidate, prepareOptimizationCandidate };

export const CANDIDATE_URI_SCHEME = 'costlens-candidate';

export class CostLensCandidateContentProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly contents = new Map<string, string>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  public setCandidate(uri: vscode.Uri, content: string): void {
    this.contents.set(uri.toString(), content);
    this.onDidChangeEmitter.fire(uri);
  }

  public clearCandidate(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  public dispose(): void {
    this.contents.clear();
    this.onDidChangeEmitter.dispose();
  }
}

export function buildCandidateUri(finding: CostFinding): vscode.Uri {
  const normalizedPath = finding.filePath.replace(/\\/g, '/');
  const prefixed = normalizedPath.startsWith('/') ? normalizedPath : `/${normalizedPath}`;
  return vscode.Uri.parse(
    `${CANDIDATE_URI_SCHEME}:${encodeURI(prefixed)}?finding=${encodeURIComponent(finding.id)}`
  );
}

async function resolveTargetFinding(
  store: WorkspaceStateStore,
  arg?: unknown
): Promise<CostFinding | undefined> {
  const snapshot = store.getSnapshot();
  const ranked = rankOptimizationFindings(snapshot.findings);

  if (ranked.length === 0) {
    vscode.window.showInformationMessage(
      'CostLens: No optimization recommendations available yet. Run "CostLens: Analyze Code" first.'
    );
    return undefined;
  }

  if (typeof arg === 'string') {
    const byId = ranked.find((f) => f.id === arg);
    if (byId) {
      return byId;
    }
  } else if (arg && typeof arg === 'object') {
    const maybeRecord = arg as { id?: unknown; findingId?: unknown; finding?: unknown };
    if (typeof maybeRecord.id === 'string') {
      const byId = ranked.find((f) => f.id === maybeRecord.id);
      if (byId) {
        return byId;
      }
    }
    if (typeof maybeRecord.findingId === 'string') {
      const byId = ranked.find((f) => f.id === maybeRecord.findingId);
      if (byId) {
        return byId;
      }
    }
    if (
      maybeRecord.finding &&
      typeof maybeRecord.finding === 'object' &&
      typeof (maybeRecord.finding as { id?: unknown }).id === 'string'
    ) {
      const byId = ranked.find((f) => f.id === (maybeRecord.finding as { id: string }).id);
      if (byId) {
        return byId;
      }
    }
  }

  const activeEditor = vscode.window.activeTextEditor;
  let candidates = ranked;
  if (activeEditor) {
    const activePath = path.resolve(activeEditor.document.uri.fsPath);
    const cursorLine = activeEditor.selection.active.line + 1;
    const atCursor = ranked.filter(
      (f) =>
        path.resolve(f.filePath) === activePath &&
        cursorLine >= f.range.start.line &&
        cursorLine <= f.range.end.line
    );
    if (atCursor.length === 1) {
      return atCursor[0];
    }
    if (atCursor.length > 1) {
      candidates = atCursor;
    } else {
      const inFile = ranked.filter((f) => path.resolve(f.filePath) === activePath);
      if (inFile.length > 0) {
        candidates = inFile;
      }
    }
  }

  const picked = await vscode.window.showQuickPick(
    candidates.map((f) => {
      const opt = f.optimization!;
      const tag =
        opt.evidenceSource === 'profiler-confirmed'
          ? 'Profiler-Confirmed'
          : 'Static Estimate';
      return {
        label: `[${tag} | P${opt.priorityScore}] ${opt.title}`,
        description: `${f.relativePath}:${f.range.start.line}${
          f.functionName ? ` (${f.functionName})` : ''
        }`,
        detail: `${opt.rationale}${
          opt.edgeCaseWarnings[0] ? ` | Caveat: ${opt.edgeCaseWarnings[0]}` : ''
        }`,
        finding: f,
      };
    }),
    {
      placeHolder: 'Select a CostLens optimization recommendation to review in side-by-side diff',
      ignoreFocusOut: true,
    }
  );

  return picked?.finding;
}

async function readCurrentSourceText(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  const openDoc = vscode.workspace.textDocuments.find(
    (d) => path.resolve(d.uri.fsPath) === resolved
  );
  if (openDoc) {
    return openDoc.getText();
  }
  return fs.promises.readFile(resolved, 'utf8');
}

function toFullLineRange(
  document: vscode.TextDocument,
  startLine1Based: number,
  endLine1Based: number
): vscode.Range {
  const startIdx = Math.max(0, startLine1Based - 1);
  const endIdx = Math.max(startIdx, Math.min(endLine1Based - 1, document.lineCount - 1));
  const endLineLen = document.lineAt(endIdx).text.length;
  return new vscode.Range(
    new vscode.Position(startIdx, 0),
    new vscode.Position(endIdx, endLineLen)
  );
}

/**
 * Generates candidate optimized code without mutating user source files,
 * opens VS Code's side-by-side diff view, and requires explicit Accept/Reject
 * confirmation before applying edits.
 */
export async function runOptimizeFunctionCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  candidateProvider: CostLensCandidateContentProvider,
  arg?: unknown,
  extensionPath?: string
): Promise<boolean> {
  const finding = await resolveTargetFinding(store, arg);
  if (!finding || !finding.optimization) {
    return false;
  }

  const snapshot = store.getSnapshot();
  const rootPath = snapshot.scanSummary?.rootPath;

  let sourceText: string;
  try {
    sourceText = await readCurrentSourceText(finding.filePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`CostLens: Unable to read ${finding.relativePath}: ${msg}`);
    return false;
  }

  const prepared = prepareOptimizationCandidate(finding, sourceText, rootPath);
  if (!prepared.ok || !prepared.candidateCode || !prepared.editPreview) {
    vscode.window.showWarningMessage(
      `CostLens: Cannot prepare optimization diff — ${prepared.reason ?? 'unknown error'}`
    );
    return false;
  }

  const opt = finding.optimization;
  const evidenceTag =
    opt.evidenceSource === 'profiler-confirmed'
      ? 'Profiler-Confirmed'
      : 'Static Estimate';

  const originalUri = vscode.Uri.file(finding.filePath);
  const candidateUri = buildCandidateUri(finding);
  candidateProvider.setCandidate(candidateUri, prepared.candidateCode);

  const diffTitle = `CostLens Optimization (${evidenceTag}): ${finding.functionName ?? finding.relativePath}`;
  await vscode.commands.executeCommand('vscode.diff', originalUri, candidateUri, diffTitle);

  const caveatSummary = opt.edgeCaseWarnings[0] ?? opt.behaviorPreservationNotes[0] ?? '';
  let confirmMessage =
    `CostLens [${evidenceTag}]: ${opt.title}` +
    (opt.expectedComplexityDelta ? ` (${opt.expectedComplexityDelta})` : '') +
    (caveatSummary ? ` — Note: ${caveatSummary}` : '');
  const canBenchmark = Boolean(
    extensionPath &&
      snapshot.scanSummary &&
      (finding.language === 'python' || finding.language === 'cpp')
  );

  if (opt.correctnessStatus !== 'unverified' && opt.benchmark && opt.correctnessStatus !== 'failed') {
    const hasVerifiedSpeedup =
      opt.correctnessStatus === 'passed' &&
      typeof opt.benchmark.speedupFactor === 'number' &&
      Number.isFinite(opt.benchmark.speedupFactor);
    const speedupPart = hasVerifiedSpeedup ? ` (${opt.benchmark.speedupFactor!.toFixed(2)}x)` : '';
    confirmMessage +=
      ` | Correctness: ${opt.correctnessStatus.toUpperCase()} | Measured: ` +
      `${opt.benchmark.originalMedianMs.toFixed(2)} ms → ${opt.benchmark.optimizedMedianMs.toFixed(2)} ms${speedupPart}`;
  }

  if (opt.correctnessStatus === 'failed') {
    const failedDetail = opt.correctnessDetails ? ` (${opt.correctnessDetails})` : '';
    const failedChoice = await vscode.window.showErrorMessage(
      `CostLens: Cannot apply "${opt.title}" — correctness verification FAILED${failedDetail}.`,
      ...(canBenchmark ? ['Verify & Benchmark'] : []),
      'Open Report C',
      'Reject'
    );
    if (failedChoice === 'Open Report C') {
      await vscode.commands.executeCommand('costlens.generateComparisonReport');
      candidateProvider.clearCandidate(candidateUri);
      return false;
    }
    if (failedChoice !== 'Verify & Benchmark') {
      candidateProvider.clearCandidate(candidateUri);
      logger.info(
        `Blocked applying failed CostLens optimization (${opt.ruleId}) for ${finding.relativePath}:${finding.range.start.line}.`
      );
      return false;
    }
  }

  let choice: string | undefined;
  if (opt.correctnessStatus === 'failed') {
    choice = 'Verify & Benchmark';
  } else {
    choice = canBenchmark
      ? await vscode.window.showInformationMessage(
          confirmMessage,
          'Accept & Apply',
          'Verify & Benchmark',
          'Reject'
        )
      : await vscode.window.showInformationMessage(
          confirmMessage,
          'Accept & Apply',
          'Reject'
        );
  }

  if (choice === 'Verify & Benchmark' && snapshot.scanSummary && extensionPath) {
    const langFiles = snapshot.scanSummary.files.filter((f) => f.language === finding.language);
    const workload = await resolveBenchmarkWorkload(
      snapshot.scanSummary.rootPath,
      langFiles,
      finding
    );
    if (workload) {
      const benchResult = await executeBenchmarkForFinding(
        store,
        logger,
        extensionPath,
        finding,
        workload
      );
      if (benchResult) {
        const benchSummaryText = formatBenchmarkSummaryToast(finding, benchResult);
        if (benchResult.correctnessStatus === 'failed') {
          const failedPostChoice = await vscode.window.showErrorMessage(
            `ERROR — Correctness check FAILED! Apply is blocked. ${benchSummaryText}`,
            'Open Report C',
            'Reject'
          );
          if (failedPostChoice === 'Open Report C') {
            await vscode.commands.executeCommand('costlens.generateComparisonReport');
          }
          choice = 'Reject';
        } else {
          const postBenchChoice = await vscode.window.showInformationMessage(
            benchSummaryText,
            'Accept & Apply',
            'Open Report C',
            'Reject'
          );
          if (postBenchChoice === 'Open Report C') {
            await vscode.commands.executeCommand('costlens.generateComparisonReport');
            choice = await vscode.window.showInformationMessage(
              `Apply "${opt.title}" to ${finding.relativePath}?`,
              'Accept & Apply',
              'Reject'
            );
          } else {
            choice = postBenchChoice;
          }
        }
      } else {
        choice = 'Reject';
      }
    } else {
      choice = 'Reject';
    }
  }

  // Final guard: never apply a candidate whose latest correctness status is failed
  const latestFinding = store.getSnapshot().findings.find((f) => f.id === finding.id);
  if (latestFinding?.optimization?.correctnessStatus === 'failed') {
    candidateProvider.clearCandidate(candidateUri);
    logger.warn(
      `Blocked applying optimization (${opt.ruleId}) for ${finding.relativePath}:${finding.range.start.line} because correctness verification failed.`
    );
    return false;
  }

  if (choice !== 'Accept & Apply') {
    candidateProvider.clearCandidate(candidateUri);
    logger.info(
      `Rejected CostLens optimization (${opt.ruleId}) for ${finding.relativePath}:${finding.range.start.line}; no files modified.`
    );
    return false;
  }

  const latestText = await readCurrentSourceText(finding.filePath);
  const recheck = prepareOptimizationCandidate(finding, latestText, rootPath);
  if (!recheck.ok || !recheck.editPreview) {
    candidateProvider.clearCandidate(candidateUri);
    vscode.window.showWarningMessage(
      `CostLens: Could not apply optimization — ${recheck.reason ?? 'source changed during review'}`
    );
    return false;
  }

  const doc = await vscode.workspace.openTextDocument(originalUri);
  const wsEdit = new vscode.WorkspaceEdit();
  if (recheck.editPreview.requiredImport && recheck.candidateCode !== undefined) {
    const fullRange = toFullLineRange(doc, 1, Math.max(1, doc.lineCount));
    wsEdit.replace(originalUri, fullRange, recheck.candidateCode);
  } else {
    const targetRange = toFullLineRange(
      doc,
      recheck.editPreview.targetRange.start.line,
      recheck.editPreview.targetRange.end.line
    );
    wsEdit.replace(originalUri, targetRange, recheck.editPreview.suggestedSnippet);
  }
  const applied = await vscode.workspace.applyEdit(wsEdit);
  candidateProvider.clearCandidate(candidateUri);

  if (!applied) {
    vscode.window.showErrorMessage(
      `CostLens: Failed to apply optimization edit to ${finding.relativePath}.`
    );
    return false;
  }

  await doc.save();
  store.markOptimizationAccepted(finding.id);
  logger.info(
    `Applied CostLens optimization (${opt.ruleId}) to ${finding.relativePath}:${finding.range.start.line}.`
  );
  vscode.window.showInformationMessage(
    `CostLens: Applied "${opt.title}" to ${finding.relativePath}. Re-run Analyze/Profile to refresh findings.`
  );
  return true;
}
