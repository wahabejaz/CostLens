import * as vscode from 'vscode';
import {
  buildDependencyHealthReport,
  DependencyHealthItem,
  DependencyHealthReport,
  detectCppToolchain,
  detectPythonToolchain,
} from '../integrations/toolManager';
import { discoverPdfRenderer } from '../reporting/pdfExporter';
import { isWorkspaceTrusted } from '../security/workspaceTrust';
import { runProcess } from '../security/processRunner';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';

function formatStatusIcon(status: DependencyHealthItem['status']): string {
  switch (status) {
    case 'available':
      return '$(check)';
    case 'misconfigured':
      return '$(error)';
    case 'missing':
      return '$(warning)';
    case 'restricted':
      return '$(shield)';
    case 'unsupported':
      return '$(circle-slash)';
  }
}

export async function runCheckEnvironmentCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  runProcessFn: typeof runProcess = runProcess
): Promise<DependencyHealthReport> {
  const snapshot = store.getSnapshot();
  const rootPath =
    snapshot.scanSummary?.rootPath ??
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
    process.cwd();

  const scopeUri = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(rootPath);
  const config = vscode.workspace.getConfiguration('costlens', scopeUri);
  const configuredPythonPath = config.get<string>('pythonPath', '');
  const configuredCppCompiler = config.get<string>('cppCompilerPath', '');
  const configuredClangTidy = config.get<string>('clangTidyPath', '');
  const configuredGoogleBenchmark = config.get<string>('googleBenchmarkPath', '');
  const timeoutMs = config.get<number>('executionTimeoutMs', 15000);
  const trustedWorkspace = isWorkspaceTrusted();

  const report = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'CostLens: Checking environment & dependencies...',
      cancellable: false,
    },
    async () => {
      const [pythonToolchain, cppToolchain, pdfRenderer] = await Promise.all([
        detectPythonToolchain({
          rootPath,
          configuredPythonPath,
          timeoutMs,
          untrustedWorkspace: !trustedWorkspace,
          runProcessFn,
        }),
        detectCppToolchain({
          rootPath,
          configuredCompilerPath: configuredCppCompiler,
          configuredClangTidyPath: configuredClangTidy,
          configuredGoogleBenchmarkPath: configuredGoogleBenchmark,
          timeoutMs,
          untrustedWorkspace: !trustedWorkspace,
          runProcessFn,
        }),
        discoverPdfRenderer(undefined, undefined, runProcessFn),
      ]);

      store.setToolchains(pythonToolchain, cppToolchain);

      return buildDependencyHealthReport({
        pythonToolchain,
        cppToolchain,
        pdfRenderer,
        trustedWorkspace,
      });
    }
  );

  logger.info(
    `Environment check (${report.platform}, trusted=${report.trustedWorkspace}): ` +
      `${report.counts.misconfigured} misconfigured, ${report.counts.required} required, ` +
      `${report.counts.optional} optional, ${report.counts.unsupported} platform-unsupported.`
  );
  for (const item of report.items) {
    logger.info(
      `  [${item.category.toUpperCase()} | ${item.status.toUpperCase()}] ${item.name}: ${item.detail}` +
        (item.installHint ? ` — ${item.installHint}` : '')
    );
  }

  type DepPick = vscode.QuickPickItem & { dep: DependencyHealthItem };
  const picks: DepPick[] = report.items.map((dep) => ({
    label: `${formatStatusIcon(dep.status)} [${dep.category.toUpperCase()}] ${dep.name}`,
    description: `${dep.status}${dep.version ? ` (v${dep.version})` : ''}`,
    detail: dep.installHint ? `${dep.detail} — Hint: ${dep.installHint}` : dep.detail,
    dep,
  }));

  const selected = await vscode.window.showQuickPick(picks, {
    placeHolder: report.hasActionableIssues
      ? 'Action needed: select any item to open its CostLens setting or view install hint'
      : 'CostLens Environment Check: all required tools look good (select any item for details)',
    ignoreFocusOut: true,
  });

  if (selected?.dep.settingKey) {
    await vscode.commands.executeCommand('workbench.action.openSettings', selected.dep.settingKey);
  } else if (selected?.dep.installHint) {
    await vscode.window.showInformationMessage(
      `CostLens Setup (${selected.dep.name}): ${selected.dep.installHint}`
    );
  }

  return report;
}
