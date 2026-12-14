import * as vscode from 'vscode';
import { Logger } from '../utils/logger';

/**
 * Returns true when the current VS Code workspace is trusted (or when running
 * in unit-test mocks that omit `workspace.isTrusted`).
 */
export function isWorkspaceTrusted(): boolean {
  return (vscode.workspace as { isTrusted?: boolean }).isTrusted !== false;
}

/**
 * Gates operations that execute workspace Python scripts, compilers, or binaries
 * when VS Code is running in Restricted Mode.
 */
export async function requireTrustedWorkspace(
  operationName: string,
  logger?: Logger
): Promise<boolean> {
  if (isWorkspaceTrusted()) {
    return true;
  }

  const message =
    `CostLens: ${operationName} is disabled in Restricted Mode because it executes workspace code or native compilers. ` +
    'Static project scanning and AST analysis remain available safely.';
  logger?.warn(message);

  const action = await vscode.window.showWarningMessage(message, 'Manage Workspace Trust');
  if (action === 'Manage Workspace Trust') {
    await vscode.commands.executeCommand('workbench.action.manageTrust');
  }
  return false;
}
