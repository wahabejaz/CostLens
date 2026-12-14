import * as assert from 'assert';
import * as vscode from 'vscode';

suite('CostLens Extension Integration Suite', () => {
  test('Extension activates and registers all CostLens commands', async () => {
    const extension = vscode.extensions.getExtension('wahabejaz.costlens');
    assert.ok(extension, 'CostLens extension (wahabejaz.costlens) should be discovered by VS Code');
    await extension.activate();
    assert.strictEqual(extension.isActive, true);

    const commands = await vscode.commands.getCommands(true);
    const expectedCommands = [
      'costlens.scanProject',
      'costlens.analyzeProject',
      'costlens.generatePreReport',
      'costlens.profileProject',
      'costlens.generatePostReport',
      'costlens.optimizeFunction',
      'costlens.editCandidate',
      'costlens.benchmarkOptimization',
      'costlens.generateComparisonReport',
      'costlens.exportReportPdf',
      'costlens.checkEnvironment',
      'costlens.refreshDashboard',
      'costlens.clearResults',
      'costlens.openSettings',
      'costlens.openFileLocation',
    ];
    for (const cmd of expectedCommands) {
      assert.ok(commands.includes(cmd), `${cmd} should be registered`);
    }
  });
});
