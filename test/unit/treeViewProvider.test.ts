import * as assert from 'assert';
import Module = require('module');
import { CostFinding, ProjectScanSummary } from '../../src/core/findings';
import { WorkspaceStateStore } from '../../src/utils/workspaceState';

// Minimal in-memory vscode mock so TreeProviders and extension activation can be unit-tested in Node
const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
const registeredTreeViews = new Map<string, unknown>();

const vscodeMock = {
  TreeItem: class {
    label: string;
    collapsibleState: number;
    description?: string;
    tooltip?: string;
    command?: unknown;
    iconPath?: unknown;
    constructor(label: string, collapsibleState = 0) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  },
  TreeItemCollapsibleState: {
    None: 0,
    Collapsed: 1,
    Expanded: 2,
  },
  ThemeIcon: class {
    constructor(public readonly id: string) {}
  },
  EventEmitter: class {
    private listeners: Array<(e: unknown) => void> = [];
    event = (listener: (e: unknown) => void) => {
      this.listeners.push(listener);
      return { dispose: () => {} };
    };
    fire(data?: unknown) {
      for (const l of this.listeners) {
        l(data);
      }
    }
  },
  ProgressLocation: { Notification: 15 },
  Position: class {
    constructor(public readonly line: number, public readonly character: number) {}
  },
  Range: class {
    constructor(public readonly start: unknown, public readonly end: unknown) {}
  },
  Selection: class {
    constructor(public readonly anchor: unknown, public readonly active: unknown) {}
  },
  TextEditorRevealType: { InCenter: 2 },
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
  },
  workspace: {
    workspaceFolders: [{ name: 'SampleWorkspace', uri: { fsPath: '/sample' } }],
    getConfiguration: () => ({
      get: (_key: string, defaultValue: unknown) => defaultValue,
    }),
  },
  window: {
    createOutputChannel: () => ({
      appendLine: () => {},
      dispose: () => {},
    }),
    createTreeView: (id: string, opts: unknown) => {
      registeredTreeViews.set(id, opts);
      return { dispose: () => {} };
    },
    showWarningMessage: () => Promise.resolve(undefined),
    showInformationMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
  },
  commands: {
    registerCommand: (id: string, cb: (...args: unknown[]) => unknown) => {
      registeredCommands.set(id, cb);
      return { dispose: () => {} };
    },
    executeCommand: () => Promise.resolve(undefined),
  },
};

const originalLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;
(Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown })._load =
  function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'vscode') {
      return vscodeMock;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

// Import modules after installing the vscode mock
import { DashboardTreeProvider, FindingsTreeProvider } from '../../src/providers/treeViewProvider';
import { activate } from '../../src/extension';

describe('VS Code Providers & Extension Activation', () => {
  it('renders dashboard metrics, configs, dependencies, and actions after a scan', () => {
    const store = new WorkspaceStateStore();
    const dashboard = new DashboardTreeProvider(store);

    const initialLabels = dashboard.getChildren().map((item) => item.label);
    assert.ok(initialLabels.includes('Project'));
    assert.ok(initialLabels.includes('Actions'));

    const summary: ProjectScanSummary = {
      projectName: 'CostLensDemo',
      rootPath: '/demo',
      languageMode: 'mixed',
      scannedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 25,
      totalFilesScanned: 4,
      totalLinesOfCode: 120,
      pythonFileCount: 3,
      cppFileCount: 1,
      files: [],
      detectedConfigs: [{ relativePath: 'requirements.txt', kind: 'python-requirements' }],
      dependencies: [{ name: 'radon', sourceFile: 'requirements.txt', ecosystem: 'python' }],
      skippedFiles: [],
      excludedCount: 2,
      cancelled: false,
    };
    store.setScanResult(summary);

    const items = dashboard.getChildren();
    const langItem = items.find((i) => i.label === 'Language');
    const filesItem = items.find((i) => i.label === 'Files Scanned');
    const configsGroup = items.find((i) => i.label === 'Detected Configs');
    const depsGroup = items.find((i) => i.label === 'Dependencies');

    assert.strictEqual(langItem?.description, 'Python + C++');
    assert.strictEqual(filesItem?.description, '4 (3 Py, 1 C++)');
    assert.strictEqual(configsGroup?.description, '1');
    assert.strictEqual(depsGroup?.description, '1');
  });

  it('groups findings by priority, runtime bottlenecks, and optimization opportunities', () => {
    const store = new WorkspaceStateStore();
    const findingsProvider = new FindingsTreeProvider(store);

    const sampleFinding: CostFinding = {
      id: 'f1',
      language: 'python',
      filePath: '/demo/app.py',
      relativePath: 'app.py',
      functionName: 'find_dupes',
      range: { start: { line: 10, column: 1 }, end: { line: 15, column: 1 } },
      category: 'nested-loop',
      severity: 'high',
      sourceTool: 'python-ast',
      title: 'Nested loop over collection',
      explanation: 'Quadratic iteration detected.',
      rationale: 'Two nested loops scale as O(n^2).',
      suggestedImprovement: 'Use a set for O(1) lookup.',
      staticMetrics: {
        isEstimate: true,
        timeComplexity: 'O(n^2)',
        confidence: 'medium',
        confidenceReason: 'Static loop nesting depth 2',
      },
      runtimeMetrics: {
        confirmedBottleneck: true,
        selfTimeMs: 420,
        environment: {
          os: 'win32',
          runtimeOrCompilerVersion: '3.12.10',
          inputDescription: 'n=5000',
          profilerTool: 'cProfile',
          toolVersion: 'stdlib',
          limitations: [],
        },
      },
    };

    store.setFindings([sampleFinding]);
    const groups = findingsProvider.getChildren();
    const labels = groups.map((g) => g.label);

    assert.ok(labels.includes('Critical & High Priority'));
    assert.ok(labels.includes('Runtime-Confirmed Bottlenecks'));
    assert.ok(labels.includes('Optimization Opportunities'));
  });

  it('activates extension and registers all Phase 1 commands and views', () => {
    registeredCommands.clear();
    registeredTreeViews.clear();

    const subscriptions: Array<{ dispose(): void }> = [];
    activate({ subscriptions } as unknown as Parameters<typeof activate>[0]);

    assert.ok(registeredTreeViews.has('costlens.dashboard'));
    assert.ok(registeredTreeViews.has('costlens.findings'));
    assert.ok(registeredCommands.has('costlens.scanProject'));
    assert.ok(registeredCommands.has('costlens.refreshDashboard'));
    assert.ok(registeredCommands.has('costlens.clearResults'));
    assert.ok(registeredCommands.has('costlens.openSettings'));
    assert.ok(registeredCommands.has('costlens.openFileLocation'));
    assert.ok(subscriptions.length >= 8);
  });
});
