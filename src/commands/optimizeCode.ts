import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CostFinding, OptimizationEditPreview } from '../core/findings';
import {
  PreparedCandidate,
  prepareOptimizationCandidate,
  rankOptimizationFindings,
} from '../core/optimizationEngine';
import {
  buildLineRange,
  computeMinimalLineDiffHunks,
  findPythonImportInsertLine,
  isCommentOnlyPreview,
} from '../core/pythonRefactor';
import { isJaxFinding } from '../integrations/jax/jaxEnvironment';
import { detectPythonToolchain, PythonCommandSpec } from '../integrations/toolManager';
import { runProcess } from '../security/processRunner';
import { isWorkspaceTrusted } from '../security/workspaceTrust';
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
  private readonly tempCandidateFiles = new Set<string>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  public setCandidate(uri: vscode.Uri, content: string): void {
    this.contents.set(uri.toString(), content);
    this.onDidChangeEmitter.fire(uri);
  }

  public clearCandidate(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }

  public trackTempCandidateFile(filePath: string): void {
    this.tempCandidateFiles.add(filePath);
  }

  public removeTempCandidateFile(filePath: string): void {
    this.tempCandidateFiles.delete(filePath);
    void fs.promises.rm(filePath, { force: true }).catch(() => undefined);
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  public dispose(): void {
    this.contents.clear();
    for (const filePath of this.tempCandidateFiles) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // Ignore cleanup failures
      }
    }
    this.tempCandidateFiles.clear();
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

function isGuidanceSuggestion(finding: CostFinding): boolean {
  const opt = finding.optimization;
  if (!opt) {
    return true;
  }
  if (opt.transformationKind === 'guidance-only') {
    return true;
  }
  if (
    opt.editPreview &&
    isCommentOnlyPreview(opt.editPreview.originalSnippet, opt.editPreview.suggestedSnippet)
  ) {
    return true;
  }
  return false;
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

  const extractId = (val: unknown): string | undefined => {
    if (typeof val === 'string') {
      return val;
    }
    if (val && typeof val === 'object') {
      const rec = val as {
        id?: unknown;
        findingId?: unknown;
        finding?: unknown;
        command?: { arguments?: unknown[] };
      };
      if (typeof rec.id === 'string') {
        return rec.id;
      }
      if (typeof rec.findingId === 'string') {
        return rec.findingId;
      }
      if (
        rec.finding &&
        typeof rec.finding === 'object' &&
        typeof (rec.finding as { id?: unknown }).id === 'string'
      ) {
        return (rec.finding as { id: string }).id;
      }
      if (rec.command?.arguments && typeof rec.command.arguments[0] === 'string') {
        return rec.command.arguments[0];
      }
    }
    return undefined;
  };

  const explicitId = extractId(arg);
  if (explicitId) {
    const byId = ranked.find((f) => f.id === explicitId);
    if (byId) {
      return byId;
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
      const kindTag = isGuidanceSuggestion(f) ? 'Guidance Only' : 'Code Transform';
      return {
        label: `[${tag} | ${kindTag} | P${opt.priorityScore}] ${opt.title}`,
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
 * Builds a targeted WorkspaceEdit using line-level insertions/replacements
 * (inserting required imports and minimal diff hunks separately) rather than
 * replacing the entire document, preserving undo history and untouched lines.
 */
export function buildTargetedWorkspaceEdit(
  doc: vscode.TextDocument,
  originalUri: vscode.Uri,
  currentSourceText: string,
  editPreview: OptimizationEditPreview,
  editedCandidateCode?: string
): vscode.WorkspaceEdit {
  const wsEdit = new vscode.WorkspaceEdit();
  const eol = currentSourceText.includes('\r\n') ? '\r\n' : '\n';
  const docLines = currentSourceText.split(/\r?\n/);

  // Custom full-file candidate from Edit Candidate workflow: apply minimal changed line hunks
  if (
    editedCandidateCode !== undefined &&
    editPreview.targetRange.start.line === 1 &&
    editPreview.targetRange.end.line === docLines.length
  ) {
    const hunks = computeMinimalLineDiffHunks(currentSourceText, editedCandidateCode);
    for (const hunk of hunks) {
      if (hunk.deleteCount === 0) {
        const insertLineIdx = Math.min(Math.max(0, hunk.startLine - 1), doc.lineCount);
        const prefix = insertLineIdx === doc.lineCount && doc.lineCount > 0 ? eol : '';
        const suffix = insertLineIdx < doc.lineCount ? eol : '';
        const text = `${prefix}${hunk.replacementLines.join(eol)}${suffix}`;
        const pos =
          insertLineIdx < doc.lineCount
            ? new vscode.Position(insertLineIdx, 0)
            : new vscode.Position(
                Math.max(0, doc.lineCount - 1),
                doc.lineAt(Math.max(0, doc.lineCount - 1)).text.length
              );
        wsEdit.insert(originalUri, pos, text);
      } else if (hunk.replacementLines.length === 0) {
        const startIdx = Math.max(0, hunk.startLine - 1);
        const endLineAfter = startIdx + hunk.deleteCount;
        const range =
          endLineAfter < doc.lineCount
            ? new vscode.Range(
                new vscode.Position(startIdx, 0),
                new vscode.Position(endLineAfter, 0)
              )
            : new vscode.Range(
                new vscode.Position(
                  Math.max(0, startIdx - 1),
                  startIdx > 0 ? doc.lineAt(startIdx - 1).text.length : 0
                ),
                new vscode.Position(
                  Math.max(0, doc.lineCount - 1),
                  doc.lineAt(Math.max(0, doc.lineCount - 1)).text.length
                )
              );
        wsEdit.delete(originalUri, range);
      } else {
        const range = toFullLineRange(
          doc,
          hunk.startLine,
          hunk.startLine + hunk.deleteCount - 1
        );
        wsEdit.replace(originalUri, range, hunk.replacementLines.join(eol));
      }
    }
    return wsEdit;
  }

  // Targeted import insertion + targeted snippet replacement in one atomic WorkspaceEdit
  if (editPreview.requiredImport) {
    const insertLineIdx = findPythonImportInsertLine(docLines, editPreview.requiredImport);
    if (insertLineIdx !== undefined) {
      wsEdit.insert(
        originalUri,
        new vscode.Position(insertLineIdx, 0),
        `${editPreview.requiredImport}${eol}`
      );
    }
  }

  const targetRange = toFullLineRange(
    doc,
    editPreview.targetRange.start.line,
    editPreview.targetRange.end.line
  );
  wsEdit.replace(originalUri, targetRange, editPreview.suggestedSnippet);
  return wsEdit;
}

export async function validatePythonSyntax(
  python: PythonCommandSpec,
  code: string,
  timeoutMs = 5000
): Promise<{ valid: boolean; error?: string }> {
  try {
    const res = await runProcess(
      python.command,
      [
        ...python.prefixArgs,
        '-c',
        'import ast, sys; ast.parse(sys.stdin.read())',
      ],
      { stdinData: code, timeoutMs }
    );
    if (res.exitCode === 0) {
      return { valid: true };
    }
    return {
      valid: false,
      error: res.stderr.trim() || res.stdout.trim() || `Syntax validation exited with ${res.exitCode}`,
    };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function resolvePythonSpec(
  store: WorkspaceStateStore,
  rootPath?: string
): Promise<PythonCommandSpec | undefined> {
  const cached = store.getSnapshot().pythonToolchain?.python;
  if (cached) {
    return cached;
  }
  if (!rootPath) {
    return undefined;
  }
  const tc = await detectPythonToolchain({
    rootPath,
    timeoutMs: 5000,
    untrustedWorkspace: !isWorkspaceTrusted(),
  });
  return tc.python ?? undefined;
}

async function createEditableTempCandidateFile(
  finding: CostFinding,
  content: string,
  candidateProvider: CostLensCandidateContentProvider
): Promise<string> {
  const tempDir = path.join(os.tmpdir(), 'costlens-candidates');
  await fs.promises.mkdir(tempDir, { recursive: true });
  const safeId = finding.id.replace(/[^A-Za-z0-9_-]/g, '_');
  const baseName = path.basename(finding.filePath);
  const tempFilePath = path.join(tempDir, `${safeId}-${Date.now()}-${baseName}`);
  await fs.promises.writeFile(tempFilePath, content, 'utf8');
  candidateProvider.trackTempCandidateFile(tempFilePath);
  return tempFilePath;
}

async function readCandidateBufferOrFile(tempFilePath: string): Promise<string> {
  const resolved = path.resolve(tempFilePath);
  const openDoc = vscode.workspace.textDocuments.find(
    (d) => path.resolve(d.uri.fsPath) === resolved
  );
  if (openDoc) {
    return openDoc.getText();
  }
  return fs.promises.readFile(resolved, 'utf8');
}

/**
 * Lets the developer freely edit an optimization candidate in an isolated temp
 * file opened side-by-side in `vscode.diff`, validates syntax, and stores the
 * customized candidate for Phase 5 verification/benchmarking or safe application.
 */
export async function runEditCandidateCommand(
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

  let initialCandidate = finding.optimization.candidateCode;
  if (!initialCandidate) {
    const prepared = prepareOptimizationCandidate(finding, sourceText, rootPath);
    if (!prepared.ok || !prepared.candidateCode) {
      vscode.window.showWarningMessage(
        `CostLens: Cannot initialize editable candidate — ${prepared.reason ?? 'source changed'}`
      );
      return false;
    }
    initialCandidate = prepared.candidateCode;
  }

  const tempCandidatePath = await createEditableTempCandidateFile(
    finding,
    initialCandidate,
    candidateProvider
  );
  const originalUri = vscode.Uri.file(finding.filePath);
  const tempUri = vscode.Uri.file(tempCandidatePath);

  await vscode.commands.executeCommand(
    'vscode.diff',
    originalUri,
    tempUri,
    `CostLens Edit Candidate: ${finding.functionName ?? finding.relativePath} (Right pane editable)`
  );

  const editAction = await vscode.window.showInformationMessage(
    `CostLens: Edit the candidate on the right side of the diff for "${finding.optimization.title}". Original source files remain untouched until you Accept & Apply.`,
    'Save & Review Diff',
    'Reject'
  );

  if (editAction !== 'Save & Review Diff') {
    candidateProvider.removeTempCandidateFile(tempCandidatePath);
    logger.info(`Cancelled editing CostLens candidate for ${finding.relativePath}.`);
    return false;
  }

  const editedText = await readCandidateBufferOrFile(tempCandidatePath);
  if (editedText.replace(/\r\n/g, '\n') === sourceText.replace(/\r\n/g, '\n')) {
    candidateProvider.removeTempCandidateFile(tempCandidatePath);
    vscode.window.showInformationMessage(
      'CostLens: Candidate matches original source with no code changes.'
    );
    return false;
  }

  if (finding.language === 'python') {
    const py = await resolvePythonSpec(store, rootPath);
    if (py) {
      const syntax = await validatePythonSyntax(py, editedText);
      if (!syntax.valid) {
        candidateProvider.removeTempCandidateFile(tempCandidatePath);
        vscode.window.showErrorMessage(
          `CostLens: Edited candidate has invalid Python syntax and was not saved: ${syntax.error}`
        );
        return false;
      }
    }
  }

  const origLines = sourceText.split(/\r?\n/);
  const updatedPreview: OptimizationEditPreview = {
    filePath: finding.filePath,
    targetRange: buildLineRange(1, Math.max(1, origLines.length), (origLines[origLines.length - 1]?.length ?? 0) + 1),
    originalSnippet: sourceText,
    suggestedSnippet: editedText,
    isSafeAutoApply: true,
  };

  store.updateOptimizationCandidate(finding.id, {
    candidateCode: editedText,
    candidateFilePath: tempCandidatePath,
    editPreview: updatedPreview,
    transformationKind: 'code-transformation',
  });
  candidateProvider.removeTempCandidateFile(tempCandidatePath);

  logger.info(`Updated CostLens candidate for ${finding.relativePath} (${finding.id}).`);
  return runOptimizeFunctionCommand(store, logger, candidateProvider, finding.id, extensionPath);
}

/**
 * Generates candidate optimized code without mutating user source files,
 * opens VS Code's side-by-side diff view, and requires explicit Accept/Reject
 * confirmation before applying targeted WorkspaceEdits.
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
  const guidanceOnly = isGuidanceSuggestion(finding);
  const evidenceTag =
    opt.evidenceSource === 'profiler-confirmed'
      ? 'Profiler-Confirmed'
      : 'Static Estimate';

  const originalUri = vscode.Uri.file(finding.filePath);
  const candidateUri = buildCandidateUri(finding);
  candidateProvider.setCandidate(candidateUri, prepared.candidateCode);

  const kindTitle = guidanceOnly ? 'Guidance Preview' : 'Optimization';
  const diffTitle = `CostLens ${kindTitle} (${evidenceTag}): ${finding.functionName ?? finding.relativePath}`;
  await vscode.commands.executeCommand('vscode.diff', originalUri, candidateUri, diffTitle);

  const caveatSummary = opt.edgeCaseWarnings[0] ?? opt.behaviorPreservationNotes[0] ?? '';
  let confirmMessage =
    `CostLens [${evidenceTag}${guidanceOnly ? ' | Guidance Only' : ''}]: ${opt.title}` +
    (opt.expectedComplexityDelta ? ` (${opt.expectedComplexityDelta})` : '') +
    (caveatSummary ? ` — Note: ${caveatSummary}` : '');
  const canBenchmark = Boolean(
    !guidanceOnly &&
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

  if (guidanceOnly) {
    const guidanceChoice = await vscode.window.showInformationMessage(
      `${confirmMessage} (Guidance-only suggestion — edit candidate to write executable code before applying.)`,
      'Edit Candidate',
      'Reject'
    );
    candidateProvider.clearCandidate(candidateUri);
    if (guidanceChoice === 'Edit Candidate') {
      return runEditCandidateCommand(store, logger, candidateProvider, finding.id, extensionPath);
    }
    logger.info(
      `Dismissed guidance-only CostLens suggestion (${opt.ruleId}) for ${finding.relativePath}:${finding.range.start.line}; no files modified.`
    );
    return false;
  }

  if (opt.correctnessStatus === 'failed') {
    const failedDetail = opt.correctnessDetails ? ` (${opt.correctnessDetails})` : '';
    const failedChoice = await vscode.window.showErrorMessage(
      `CostLens: Cannot apply "${opt.title}" — correctness verification FAILED${failedDetail}.`,
      'Edit Candidate',
      ...(canBenchmark ? ['Verify & Benchmark'] : []),
      'Open Report C',
      'Reject'
    );
    if (failedChoice === 'Edit Candidate') {
      candidateProvider.clearCandidate(candidateUri);
      return runEditCandidateCommand(store, logger, candidateProvider, finding.id, extensionPath);
    }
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
          'Edit Candidate',
          'Verify & Benchmark',
          'Reject'
        )
      : await vscode.window.showInformationMessage(
          confirmMessage,
          'Accept & Apply',
          'Edit Candidate',
          'Reject'
        );
  }

  if (choice === 'Edit Candidate') {
    candidateProvider.clearCandidate(candidateUri);
    return runEditCandidateCommand(store, logger, candidateProvider, finding.id, extensionPath);
  }

  if (choice === 'Verify & Benchmark' && snapshot.scanSummary && extensionPath) {
    const langFiles = snapshot.scanSummary.files.filter((f) => f.language === finding.language);
    const workload: { entryArgs: string[]; entryFile?: string; callExpression?: string } | undefined =
      isJaxFinding(finding)
        ? { entryArgs: [] }
        : await resolveBenchmarkWorkload(snapshot.scanSummary.rootPath, langFiles, finding);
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
            'Edit Candidate',
            'Open Report C',
            'Reject'
          );
          if (failedPostChoice === 'Edit Candidate') {
            candidateProvider.clearCandidate(candidateUri);
            return runEditCandidateCommand(store, logger, candidateProvider, finding.id, extensionPath);
          }
          if (failedPostChoice === 'Open Report C') {
            await vscode.commands.executeCommand('costlens.generateComparisonReport');
          }
          choice = 'Reject';
        } else {
          const postBenchChoice = await vscode.window.showInformationMessage(
            benchSummaryText,
            'Accept & Apply',
            'Edit Candidate',
            'Open Report C',
            'Reject'
          );
          if (postBenchChoice === 'Edit Candidate') {
            candidateProvider.clearCandidate(candidateUri);
            return runEditCandidateCommand(store, logger, candidateProvider, finding.id, extensionPath);
          }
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
  const activeFinding = latestFinding ?? finding;
  const recheck = prepareOptimizationCandidate(activeFinding, latestText, rootPath);
  if (!recheck.ok || !recheck.editPreview || recheck.candidateCode === undefined) {
    candidateProvider.clearCandidate(candidateUri);
    vscode.window.showWarningMessage(
      `CostLens: Could not apply optimization — ${recheck.reason ?? 'source changed during review'}`
    );
    return false;
  }

  if (activeFinding.language === 'python') {
    const py = await resolvePythonSpec(store, rootPath);
    if (py) {
      const syntax = await validatePythonSyntax(py, recheck.candidateCode);
      if (!syntax.valid) {
        candidateProvider.clearCandidate(candidateUri);
        vscode.window.showErrorMessage(
          `CostLens: Refusing to apply candidate with Python syntax error: ${syntax.error}`
        );
        return false;
      }
    }
  }

  const doc = await vscode.workspace.openTextDocument(originalUri);
  const wsEdit = buildTargetedWorkspaceEdit(
    doc,
    originalUri,
    latestText,
    recheck.editPreview,
    activeFinding.optimization?.candidateFilePath ? recheck.candidateCode : undefined
  );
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
    `CostLens: Applied "${opt.title}" to ${finding.relativePath} (use Ctrl+Z to undo). Re-run Analyze/Profile to refresh findings.`
  );
  return true;
}
