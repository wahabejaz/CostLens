import * as assert from 'assert';
import * as vscode from 'vscode';

suite('CostLens Extension Integration Suite', () => {
  test('Extension activates and registers CostLens commands', async () => {
    const extension = vscode.extensions.getExtension('costlens.costlens');
    assert.ok(extension, 'CostLens extension should be discovered by VS Code');
    await extension.activate();
    assert.strictEqual(extension.isActive, true);

    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('costlens.scanProject'), 'costlens.scanProject should be registered');
    assert.ok(commands.includes('costlens.analyzeProject'), 'costlens.analyzeProject should be registered');
    assert.ok(commands.includes('costlens.generatePreReport'), 'costlens.generatePreReport should be registered');
    assert.ok(commands.includes('costlens.profileProject'), 'costlens.profileProject should be registered');
    assert.ok(commands.includes('costlens.generatePostReport'), 'costlens.generatePostReport should be registered');
    assert.ok(commands.includes('costlens.optimizeFunction'), 'costlens.optimizeFunction should be registered');
    assert.ok(commands.includes('costlens.editCandidate'), 'costlens.editCandidate should be registered');
    assert.ok(commands.includes('costlens.benchmarkOptimization'), 'costlens.benchmarkOptimization should be registered');
    assert.ok(commands.includes('costlens.generateComparisonReport'), 'costlens.generateComparisonReport should be registered');
    assert.ok(commands.includes('costlens.exportReportPdf'), 'costlens.exportReportPdf should be registered');
    assert.ok(commands.includes('costlens.refreshDashboard'), 'costlens.refreshDashboard should be registered');
    assert.ok(commands.includes('costlens.clearResults'), 'costlens.clearResults should be registered');
    assert.ok(commands.includes('costlens.openSettings'), 'costlens.openSettings should be registered');
    assert.ok(commands.includes('costlens.openFileLocation'), 'costlens.openFileLocation should be registered');
  });
});
