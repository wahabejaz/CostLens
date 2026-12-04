import * as vscode from 'vscode';
import { runScanProjectCommand } from './commands/scanProject';
import { SourceRange } from './core/findings';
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

  const dashboardView = vscode.window.createTreeView('costlens.dashboard', {
    treeDataProvider: dashboardProvider,
  });
  const findingsView = vscode.window.createTreeView('costlens.findings', {
    treeDataProvider: findingsProvider,
  });

  const scanCmd = vscode.commands.registerCommand('costlens.scanProject', () =>
    runScanProjectCommand(store, logger)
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
        const start = new vscode.Position(Math.max(0, range.start.line - 1), Math.max(0, range.start.column - 1));
        const end = new vscode.Position(Math.max(0, range.end.line - 1), Math.max(0, range.end.column - 1));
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
    scanCmd,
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
