import * as vscode from 'vscode';
import { DEFAULT_EXCLUDE_PATTERNS } from '../scanner/fileDiscovery';
import { scanProject } from '../scanner/projectScanner';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';

async function selectWorkspaceFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    vscode.window.showWarningMessage(
      'CostLens: Open a project folder before scanning.'
    );
    return undefined;
  }

  if (folders.length === 1) {
    return folders[0];
  }

  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folder,
    })),
    { placeHolder: 'Select the workspace folder to scan with CostLens' }
  );

  return picked?.folder;
}

export async function runScanProjectCommand(
  store: WorkspaceStateStore,
  logger: Logger
): Promise<void> {
  const activeOp = store.isOperationInProgress();
  if (activeOp) {
    vscode.window.showInformationMessage(
      `CostLens: A ${activeOp} is already running. Please wait for it to finish or cancel it first.`
    );
    return;
  }

  const folder = await selectWorkspaceFolder();
  if (!folder) {
    return;
  }

  const config = vscode.workspace.getConfiguration('costlens', folder.uri);
  const excludePatterns = config.get<string[]>('excludePatterns', [...DEFAULT_EXCLUDE_PATTERNS]);
  const respectGitignore = config.get<boolean>('respectGitignore', true);
  const maxFileSizeKB = config.get<number>('maxFileSizeKB', 1024);

  store.setScanning();
  logger.info(`Starting project scan in "${folder.uri.fsPath}"`);

  try {
    const summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `CostLens: Scanning ${folder.name}`,
        cancellable: true,
      },
      async (progress, token) => {
        return scanProject({
          rootPath: folder.uri.fsPath,
          projectName: folder.name,
          excludePatterns,
          respectGitignore,
          maxFileSizeKB,
          isCancelled: () => token.isCancellationRequested,
          onProgress: (message) => progress.report({ message }),
        });
      }
    );

    store.setScanResult(summary);

    if (summary.cancelled) {
      logger.warn('Project scan cancelled by user.');
      vscode.window.showInformationMessage('CostLens: Project scan cancelled.');
      return;
    }

    logger.info(
      `Scan complete: ${summary.totalFilesScanned} files ` +
        `(${summary.pythonFileCount} Python, ${summary.cppFileCount} C++), ` +
        `${summary.totalLinesOfCode} lines, ${summary.detectedConfigs.length} configs, ` +
        `${summary.dependencies.length} dependencies in ${summary.durationMs} ms.`
    );

    vscode.window.showInformationMessage(
      `CostLens: Scanned ${summary.totalFilesScanned} files ` +
        `(${summary.pythonFileCount} Python, ${summary.cppFileCount} C++) in ${summary.durationMs} ms.`
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.setScanError(message);
    logger.error('Project scan failed', err);
    vscode.window.showErrorMessage(`CostLens scan failed: ${message}`);
  }
}
