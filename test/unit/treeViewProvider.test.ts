import * as assert from 'assert';
import Module = require('module');
import { CostFinding, ProjectScanSummary, RuntimeProfilingSummary, StaticAnalysisSummary } from '../../src/core/findings';
import { WorkspaceStateStore } from '../../src/utils/workspaceState';

const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
const registeredTreeViews = new Map<string, unknown>();
const diagnosticsByUri = new Map<string, unknown[]>();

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
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  OverviewRulerLane: { Right: 4 },
  CodeActionKind: { QuickFix: { value: 'quickfix' } },
  CodeAction: class {
    command?: unknown;
    diagnostics?: unknown[];
    constructor(public readonly title: string, public readonly kind?: unknown) {}
  },
  CodeLens: class {
    constructor(public readonly range: unknown, public readonly command?: unknown) {}
  },
  Hover: class {
    constructor(public readonly contents: unknown) {}
  },
  MarkdownString: class {
    isTrusted = false;
    value = '';
    appendMarkdown(text: string) {
      this.value += text;
    }
  },
  Diagnostic: class {
    source?: string;
    code?: unknown;
    constructor(
      public readonly range: unknown,
      public readonly message: string,
      public readonly severity: number
    ) {}
  },
  Position: class {
    constructor(public readonly line: number, public readonly character: number) {}
  },
  Range: class {
    constructor(public readonly start: unknown, public readonly end: unknown) {}
    contains(pos: { line: number }) {
      const startLine = (this.start as { line: number }).line;
      const endLine = (this.end as { line: number }).line;
      return pos.line >= startLine && pos.line <= endLine;
    }
  },
  Selection: class {
    constructor(public readonly anchor: unknown, public readonly active: unknown) {}
  },
  TextEditorRevealType: { InCenter: 2 },
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
  },
  languages: {
    createDiagnosticCollection: () => ({
      clear: () => diagnosticsByUri.clear(),
      set: (uri: { fsPath: string }, diags: unknown[]) => diagnosticsByUri.set(uri.fsPath, diags),
      dispose: () => {},
    }),
    registerCodeLensProvider: () => ({ dispose: () => {} }),
    registerHoverProvider: () => ({ dispose: () => {} }),
    registerCodeActionsProvider: () => ({ dispose: () => {} }),
  },
  workspace: {
    workspaceFolders: [{ name: 'SampleWorkspace', uri: { fsPath: '/sample' } }],
    getConfiguration: () => ({
      get: (_key: string, defaultValue: unknown) => defaultValue,
    }),
    onDidOpenTextDocument: () => ({ dispose: () => {} }),
  },
  window: {
    visibleTextEditors: [] as unknown[],
    createOutputChannel: () => ({
      appendLine: () => {},
      dispose: () => {},
    }),
    createTreeView: (id: string, opts: unknown) => {
      registeredTreeViews.set(id, opts);
      return { dispose: () => {} };
    },
    createTextEditorDecorationType: () => ({ dispose: () => {} }),
    onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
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

import { activate } from '../../src/extension';
import { CostLensCodeActionProvider } from '../../src/providers/codeActionProvider';
import { CostLensCodeLensProvider } from '../../src/providers/codeLensProvider';
import { CostLensDiagnosticsProvider } from '../../src/providers/diagnosticsProvider';
import { CostLensHoverProvider } from '../../src/providers/hoverProvider';
import { DashboardTreeProvider, FindingsTreeProvider } from '../../src/providers/treeViewProvider';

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
    assert.strictEqual(items.find((i) => i.label === 'Language')?.description, 'Python + C++');
    assert.strictEqual(items.find((i) => i.label === 'Files Scanned')?.description, '4 (3 Py, 1 C++)');
    assert.strictEqual(items.find((i) => i.label === 'Detected Configs')?.description, '1');
    assert.strictEqual(items.find((i) => i.label === 'Dependencies')?.description, '1');
  });

  it('groups findings and populates Diagnostics, CodeLens, Hover, and CodeActions', () => {
    const store = new WorkspaceStateStore();
    const findingsProvider = new FindingsTreeProvider(store);
    const diagProvider = new CostLensDiagnosticsProvider(store);
    const lensProvider = new CostLensCodeLensProvider(store);
    const hoverProvider = new CostLensHoverProvider(store);
    const actionProvider = new CostLensCodeActionProvider();

    const filePath = require('path').resolve('/demo/app.py');
    const sampleFinding: CostFinding = {
      id: 'f1',
      language: 'python',
      filePath,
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
    };

    const analysisSummary: StaticAnalysisSummary = {
      analyzedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 10,
      filesAnalyzed: 1,
      functionsAnalyzed: 1,
      classesFound: 0,
      complexityDistribution: { 'O(n^2) / Quadratic': 1 },
      highPriorityCount: 1,
      cpuConcernsCount: 1,
      memoryConcernsCount: 0,
      optimizationOpportunitiesCount: 1,
      functions: [
        {
          language: 'python',
          filePath,
          relativePath: 'app.py',
          name: 'find_dupes',
          qualifiedName: 'find_dupes',
          range: { start: { line: 9, column: 1 }, end: { line: 15, column: 1 } },
          loopCount: 2,
          maxLoopDepth: 2,
          conditionalCount: 0,
          callCount: 0,
          isRecursive: false,
          estimatedTimeComplexity: 'O(n^2)',
          estimatedSpaceComplexity: 'O(1)',
          confidence: 'medium',
          confidenceReason: 'Loop depth 2',
        },
      ],
      parseErrors: [],
      limitations: [],
    };

    store.setAnalysisResult(analysisSummary, [sampleFinding]);

    const groups = findingsProvider.getChildren();
    assert.ok(groups.map((g) => g.label).includes('Critical & High Priority'));
    assert.ok(groups.map((g) => g.label).includes('Optimization Opportunities'));

    // Diagnostics distinguish static estimate from profiler confirmed
    const diags = diagnosticsByUri.get(filePath) as Array<{ source: string; message: string }>;
    assert.strictEqual(diags.length, 1);
    assert.strictEqual(diags[0].source, 'CostLens (Static Estimate)');
    assert.ok(diags[0].message.includes('[Static Estimate]'));

    // CodeLens and Hover
    const mockDoc = { uri: { fsPath: filePath } } as unknown as Parameters<typeof lensProvider.provideCodeLenses>[0];
    const lenses = lensProvider.provideCodeLenses(mockDoc);
    assert.strictEqual(lenses.length, 1);
    assert.ok((lenses[0].command?.title ?? '').includes('Est. O(n^2)'));

    const hover = hoverProvider.provideHover(mockDoc, new vscodeMock.Position(10, 0) as never);
    assert.ok(hover);
    assert.ok(((hover.contents as unknown as { value: string }).value).includes('Why it may be expensive'));

    // CodeActions
    const actions = actionProvider.provideCodeActions(
      mockDoc,
      new vscodeMock.Range(new vscodeMock.Position(9, 0), new vscodeMock.Position(10, 0)) as never,
      { diagnostics: diags as never } as never
    );
    assert.strictEqual(actions.length, 2);

    diagProvider.dispose();
  });

  it('activates extension and registers all Phase 1, Phase 2, and Phase 3 commands', () => {
    registeredCommands.clear();
    registeredTreeViews.clear();

    const subscriptions: Array<{ dispose(): void }> = [];
    activate({ subscriptions, extensionPath: '/ext' } as unknown as Parameters<typeof activate>[0]);

    assert.ok(registeredTreeViews.has('costlens.dashboard'));
    assert.ok(registeredTreeViews.has('costlens.findings'));
    assert.ok(registeredCommands.has('costlens.scanProject'));
    assert.ok(registeredCommands.has('costlens.analyzeProject'));
    assert.ok(registeredCommands.has('costlens.generatePreReport'));
    assert.ok(registeredCommands.has('costlens.profileProject'));
    assert.ok(registeredCommands.has('costlens.generatePostReport'));
    assert.ok(registeredCommands.has('costlens.refreshDashboard'));
    assert.ok(registeredCommands.has('costlens.clearResults'));
    assert.ok(registeredCommands.has('costlens.openSettings'));
    assert.ok(registeredCommands.has('costlens.openFileLocation'));
  });

  it('distinguishes profiler-confirmed bottlenecks in Dashboard, Diagnostics, CodeLens, Hover, and CodeActions', () => {
    const store = new WorkspaceStateStore();
    const dashboard = new DashboardTreeProvider(store);
    const findingsProvider = new FindingsTreeProvider(store);
    const diagProvider = new CostLensDiagnosticsProvider(store);
    const lensProvider = new CostLensCodeLensProvider(store);
    const hoverProvider = new CostLensHoverProvider(store);
    const actionProvider = new CostLensCodeActionProvider();

    const filePath = require('path').resolve('/demo/app.py');
    const env = {
      os: 'Linux',
      runtimeOrCompilerVersion: 'Python 3.12.0',
      inputDescription: 'app.py --n 100',
      profilerTool: 'cProfile+tracemalloc',
      toolVersion: 'Python 3.12.0 stdlib',
      limitations: [],
    };

    const confirmedFinding: CostFinding = {
      id: 'f-conf',
      language: 'python',
      filePath,
      relativePath: 'app.py',
      functionName: 'hot_fn',
      range: { start: { line: 5, column: 1 }, end: { line: 10, column: 1 } },
      category: 'nested-loop',
      severity: 'high',
      sourceTool: 'python-ast',
      title: 'Nested loop',
      explanation: 'Quadratic loop.',
      rationale: 'O(n^2).',
      suggestedImprovement: 'Use a set.',
      staticMetrics: {
        isEstimate: true,
        timeComplexity: 'O(n^2)',
        confidence: 'medium',
        confidenceReason: 'Loop depth 2',
      },
      runtimeMetrics: {
        confirmedBottleneck: true,
        selfTimeMs: 88.5,
        totalTimeMs: 88.5,
        cpuPercent: 75,
        allocatedBytes: 262144,
        callCount: 1,
        environment: env,
      },
      correlation: {
        status: 'confirmed',
        explanation: 'Confirmed at runtime.',
      },
    };

    const profilingSummary: RuntimeProfilingSummary = {
      profiledAt: '2026-12-05T00:00:00.000Z',
      durationMs: 110,
      entryFile: filePath,
      entryRelativePath: 'app.py',
      profilerMode: 'auto',
      totalRunTimeMs: 118,
      peakMemoryBytes: 2 * 1024 * 1024,
      confirmedBottlenecksCount: 1,
      runtimeOnlyCount: 0,
      functions: [
        {
          language: 'python',
          filePath,
          relativePath: 'app.py',
          name: 'hot_fn',
          qualifiedName: 'hot_fn',
          range: { start: { line: 4, column: 1 }, end: { line: 10, column: 1 } },
          selfTimeMs: 88.5,
          totalTimeMs: 88.5,
          cpuPercent: 75,
          allocatedBytes: 262144,
          callCount: 1,
          confirmedBottleneck: true,
          sourceProfiler: 'cProfile+tracemalloc',
        },
      ],
      environment: env,
      limitations: [],
    };

    store.setAnalysisResult(
      {
        analyzedAt: '2026-12-05T00:00:00.000Z',
        durationMs: 15,
        filesAnalyzed: 1,
        functionsAnalyzed: 1,
        classesFound: 0,
        complexityDistribution: { 'O(n^2) / Quadratic': 1 },
        highPriorityCount: 1,
        cpuConcernsCount: 1,
        memoryConcernsCount: 0,
        optimizationOpportunitiesCount: 1,
        functions: [
          {
            language: 'python',
            filePath,
            relativePath: 'app.py',
            name: 'hot_fn',
            qualifiedName: 'hot_fn',
            range: { start: { line: 4, column: 1 }, end: { line: 10, column: 1 } },
            loopCount: 2,
            maxLoopDepth: 2,
            conditionalCount: 0,
            callCount: 0,
            isRecursive: false,
            estimatedTimeComplexity: 'O(n^2)',
            estimatedSpaceComplexity: 'O(1)',
            confidence: 'medium',
            confidenceReason: 'Loop depth 2',
          },
        ],
        parseErrors: [],
        limitations: [],
      },
      [confirmedFinding]
    );
    store.setProfilingResult(profilingSummary, [confirmedFinding]);

    const dashItems = dashboard.getChildren();
    assert.ok(dashItems.some((i) => i.label === 'Measured Run Time'));
    assert.strictEqual(dashItems.find((i) => i.label === 'Confirmed Bottlenecks')?.description, '1 (0 runtime-only)');

    const groups = findingsProvider.getChildren();
    assert.strictEqual(groups[0].label, 'Runtime-Confirmed Bottlenecks');

    const diags = diagnosticsByUri.get(filePath) as Array<{ source: string; message: string }>;
    assert.strictEqual(diags[0].source, 'CostLens (Profiler Confirmed)');
    assert.ok(diags[0].message.includes('[Profiler Confirmed]'));
    assert.ok(diags[0].message.includes('88.5 ms'));

    const mockDoc = { uri: { fsPath: filePath } } as unknown as Parameters<typeof lensProvider.provideCodeLenses>[0];
    const lenses = lensProvider.provideCodeLenses(mockDoc);
    assert.ok((lenses[0].command?.title ?? '').includes('Profiler Confirmed'));
    assert.strictEqual(lenses[0].command?.command, 'costlens.generatePostReport');

    const hover = hoverProvider.provideHover(mockDoc, new vscodeMock.Position(6, 0) as never);
    assert.ok(hover);
    const hoverMd = (hover.contents as unknown as { value: string }).value;
    assert.ok(hoverMd.includes('Static Estimates (No Code Executed)'));
    assert.ok(hoverMd.includes('Measured Runtime Metrics'));

    const actions = actionProvider.provideCodeActions(
      mockDoc,
      new vscodeMock.Range(new vscodeMock.Position(5, 0), new vscodeMock.Position(6, 0)) as never,
      { diagnostics: diags as never } as never
    );
    assert.strictEqual(actions.length, 3);
    assert.ok(actions.some((a) => a.title.includes('Post-Execution Cost Report')));

    diagProvider.dispose();
  });
});
