import * as vscode from 'vscode';
import { runAnalyzeProjectCommand } from './commands/analyzeProject';
import { runBenchmarkOptimizationCommand } from './commands/benchmarkOptimization';
import { runCheckEnvironmentCommand } from './commands/checkEnvironment';
import {
  runExportReportPdfCommand,
  runGenerateComparisonReportCommand,
  runGeneratePostExecutionReportCommand,
  runGeneratePreExecutionReportCommand,
} from './commands/generateReport';
import {
  CANDIDATE_URI_SCHEME,
  CostLensCandidateContentProvider,
  runEditCandidateCommand,
  runOptimizeFunctionCommand,
} from './commands/optimizeCode';
import { runProfileProjectCommand } from './commands/profileProject';
import { runScanProjectCommand } from './commands/scanProject';
import { SourceRange } from './core/findings';
import { CostLensCodeActionProvider } from './providers/codeActionProvider';
import { CostLensCodeLensProvider } from './providers/codeLensProvider';
import { CostLensDecorationProvider } from './providers/decorationProvider';
import { CostLensDiagnosticsProvider } from './providers/diagnosticsProvider';
import { CostLensHoverProvider } from './providers/hoverProvider';
import { DashboardTreeProvider, FindingsTreeProvider } from './providers/treeViewProvider';
import { Logger } from './utils/logger';
import { WorkspaceStateStore } from './utils/workspaceState';

class OutputChannelLogger implements Logger {
  constructor(private readonly channel: vscode.OutputChannel) {}

  info(message: string): void {
    this.channel.appendLine(`[INFO] ${message}`);
  }

  warn(message: string): void {
    this.channel.appendLine(`[WARN] ${message}`);
  }

  error(message: string, err?: unknown): void {
    const suffix = err instanceof Error ? `: ${err.message}` : err ? `: ${String(err)}` : '';
    this.channel.appendLine(`[ERROR] ${message}${suffix}`);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel('CostLens');
  const logger = new OutputChannelLogger(outputChannel);
  const store = new WorkspaceStateStore();

  const dashboardProvider = new DashboardTreeProvider(store);
  const findingsProvider = new FindingsTreeProvider(store);
  const diagnosticsProvider = new CostLensDiagnosticsProvider(store);
  const codeLensProvider = new CostLensCodeLensProvider(store);
  const hoverProvider = new CostLensHoverProvider(store);
  const codeActionProvider = new CostLensCodeActionProvider(store);
  const decorationProvider = new CostLensDecorationProvider(store);
  const candidateProvider = new CostLensCandidateContentProvider();

  const candidateProviderRegistration = vscode.workspace.registerTextDocumentContentProvider(
    CANDIDATE_URI_SCHEME,
    candidateProvider
  );

  const dashboardView = vscode.window.createTreeView('costlens.dashboard', {
    treeDataProvider: dashboardProvider,
  });
  const findingsView = vscode.window.createTreeView('costlens.findings', {
    treeDataProvider: findingsProvider,
  });

  const supportedSelector: vscode.DocumentSelector = [
    { language: 'python', scheme: 'file' },
    { language: 'cpp', scheme: 'file' },
  ];

  const codeLensRegistration = vscode.languages.registerCodeLensProvider(
    supportedSelector,
    codeLensProvider
  );
  const hoverRegistration = vscode.languages.registerHoverProvider(
    supportedSelector,
    hoverProvider
  );
  const codeActionRegistration = vscode.languages.registerCodeActionsProvider(
    supportedSelector,
    codeActionProvider,
    { providedCodeActionKinds: CostLensCodeActionProvider.providedCodeActionKinds }
  );

  const activeEditorListener = vscode.window.onDidChangeActiveTextEditor((editor) => {
    if (editor) {
      decorationProvider.applyToEditor(editor);
    }
  });
  const openDocListener = vscode.workspace.onDidOpenTextDocument(() => {
    decorationProvider.refreshAllVisibleEditors();
  });

  const scanCmd = vscode.commands.registerCommand('costlens.scanProject', () =>
    runScanProjectCommand(store, logger)
  );

  const analyzeCmd = vscode.commands.registerCommand('costlens.analyzeProject', () =>
    runAnalyzeProjectCommand(store, logger, context.extensionPath)
  );

  const preReportCmd = vscode.commands.registerCommand('costlens.generatePreReport', () =>
    runGeneratePreExecutionReportCommand(store, logger, context.extensionPath)
  );

  const profileCmd = vscode.commands.registerCommand('costlens.profileProject', () =>
    runProfileProjectCommand(store, logger, context.extensionPath)
  );

  const postReportCmd = vscode.commands.registerCommand('costlens.generatePostReport', () =>
    runGeneratePostExecutionReportCommand(store, logger, context.extensionPath)
  );

  const optimizeCmd = vscode.commands.registerCommand(
    'costlens.optimizeFunction',
    (arg?: unknown) =>
      runOptimizeFunctionCommand(store, logger, candidateProvider, arg, context.extensionPath)
  );

  const editCandidateCmd = vscode.commands.registerCommand(
    'costlens.editCandidate',
    (arg?: unknown) =>
      runEditCandidateCommand(store, logger, candidateProvider, arg, context.extensionPath)
  );

  const benchmarkCmd = vscode.commands.registerCommand(
    'costlens.benchmarkOptimization',
    (arg?: unknown) =>
      runBenchmarkOptimizationCommand(store, logger, context.extensionPath, arg)
  );

  const comparisonReportCmd = vscode.commands.registerCommand(
    'costlens.generateComparisonReport',
    () => runGenerateComparisonReportCommand(store, logger, context.extensionPath)
  );

  const exportPdfCmd = vscode.commands.registerCommand(
    'costlens.exportReportPdf',
    () => runExportReportPdfCommand(store, logger, context.extensionPath)
  );

  const checkEnvCmd = vscode.commands.registerCommand(
    'costlens.checkEnvironment',
    () => runCheckEnvironmentCommand(store, logger)
  );

  const refreshCmd = vscode.commands.registerCommand('costlens.refreshDashboard', () => {
    dashboardProvider.refresh();
    findingsProvider.refresh();
  });

  const clearCmd = vscode.commands.registerCommand('costlens.clearResults', () => {
    store.clear();
    logger.info('Cleared CostLens scan results and findings.');
  });

  const openSettingsCmd = vscode.commands.registerCommand('costlens.openSettings', () =>
    vscode.commands.executeCommand('workbench.action.openSettings', 'costlens')
  );

  const openLocationCmd = vscode.commands.registerCommand(
    'costlens.openFileLocation',
    async (filePath: string, range?: SourceRange) => {
      if (!filePath) {
        return;
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      const editor = await vscode.window.showTextDocument(doc);
      if (range) {
        const start = new vscode.Position(
          Math.max(0, range.start.line - 1),
          Math.max(0, range.start.column - 1)
        );
        const end = new vscode.Position(
          Math.max(0, range.end.line - 1),
          Math.max(0, range.end.column - 1)
        );
        const vsRange = new vscode.Range(start, end);
        editor.selection = new vscode.Selection(start, end);
        editor.revealRange(vsRange, vscode.TextEditorRevealType.InCenter);
      }
    }
  );

  context.subscriptions.push(
    outputChannel,
    dashboardView,
    findingsView,
    diagnosticsProvider,
    decorationProvider,
    candidateProvider,
    candidateProviderRegistration,
    codeLensRegistration,
    hoverRegistration,
    codeActionRegistration,
    activeEditorListener,
    openDocListener,
    scanCmd,
    analyzeCmd,
    preReportCmd,
    profileCmd,
    postReportCmd,
    optimizeCmd,
    editCandidateCmd,
    benchmarkCmd,
    comparisonReportCmd,
    exportPdfCmd,
    checkEnvCmd,
    refreshCmd,
    clearCmd,
    openSettingsCmd,
    openLocationCmd
  );

  logger.info('CostLens extension activated.');
}

export function deactivate(): void {
  // Resources disposed via context.subscriptions
}
