import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module = require('module');
import { CostFinding, ProjectScanSummary, RuntimeProfilingSummary, StaticAnalysisSummary } from '../../src/core/findings';
import { WorkspaceStateStore } from '../../src/utils/workspaceState';

const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
const registeredTreeViews = new Map<string, unknown>();
const diagnosticsByUri = new Map<string, unknown[]>();
const executedCommands: Array<{ command: string; args: unknown[] }> = [];
let mockOpenDocs: Array<{
  uri: { fsPath: string };
  lineCount: number;
  getText: () => string;
  lineAt: (idx: number) => { text: string };
  save: () => Promise<boolean>;
}> = [];
let nextInfoResponse: string | undefined;
let nextWarningResponse: string | undefined;
let nextErrorResponse: string | undefined;
let nextSaveDialogUri: { fsPath: string } | undefined;
let nextQuickPickItem: unknown;
let warningMessagesShown: string[] = [];
let errorMessagesShown: Array<{ message: string; buttons: string[] }> = [];
let getConfigurationCalls: Array<{ section: string; scopePath?: string }> = [];
let applyEditCalls: unknown[] = [];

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
    dispose() {
      this.listeners = [];
    }
  },
  ProgressLocation: { Notification: 15 },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  OverviewRulerLane: { Right: 4 },
  CodeActionKind: {
    QuickFix: { value: 'quickfix' },
    RefactorRewrite: { value: 'refactor.rewrite' },
  },
  CodeAction: class {
    command?: unknown;
    diagnostics?: unknown[];
    isPreferred?: boolean;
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
    file: (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` }),
    parse: (raw: string) => ({ fsPath: raw, toString: () => raw }),
  },
  WorkspaceEdit: class {
    public readonly replacements: Array<{ uri: unknown; range: unknown; text: string }> = [];
    public readonly insertions: Array<{ uri: unknown; pos: unknown; text: string }> = [];
    public readonly deletions: Array<{ uri: unknown; range: unknown }> = [];
    replace(uri: unknown, range: unknown, text: string) {
      this.replacements.push({ uri, range, text });
    }
    insert(uri: unknown, pos: unknown, text: string) {
      this.insertions.push({ uri, pos, text });
    }
    delete(uri: unknown, range: unknown) {
      this.deletions.push({ uri, range });
    }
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
    isTrusted: true,
    workspaceFolders: [{ name: 'SampleWorkspace', uri: { fsPath: '/sample' } }],
    get textDocuments() {
      return mockOpenDocs;
    },
    getConfiguration: (section: string, scope?: { fsPath?: string }) => {
      getConfigurationCalls.push({ section, scopePath: scope?.fsPath });
      return {
        get: (_key: string, defaultValue: unknown) => defaultValue,
      };
    },
    onDidOpenTextDocument: () => ({ dispose: () => {} }),
    registerTextDocumentContentProvider: () => ({ dispose: () => {} }),
    openTextDocument: async (uri: { fsPath: string }) => {
      const found = mockOpenDocs.find((d) => d.uri.fsPath === uri.fsPath);
      if (found) {
        return found;
      }
      throw new Error(`Document not mocked: ${uri.fsPath}`);
    },
    applyEdit: async (edit: unknown) => {
      applyEditCalls.push(edit);
      return true;
    },
  },
  window: {
    visibleTextEditors: [] as unknown[],
    activeTextEditor: undefined as unknown,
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
    showWarningMessage: (message: string) => {
      warningMessagesShown.push(message);
      return Promise.resolve(nextWarningResponse);
    },
    showInformationMessage: () => Promise.resolve(nextInfoResponse),
    showErrorMessage: (message: string, ...buttons: string[]) => {
      errorMessagesShown.push({ message, buttons });
      return Promise.resolve(nextErrorResponse);
    },
    showQuickPick: (items: unknown[]) =>
      Promise.resolve(nextQuickPickItem ?? items[0]),
    showSaveDialog: () => Promise.resolve(nextSaveDialogUri),
    withProgress: async (_opts: unknown, task: () => Promise<unknown>) => task(),
  },
  commands: {
    registerCommand: (id: string, cb: (...args: unknown[]) => unknown) => {
      registeredCommands.set(id, cb);
      return { dispose: () => {} };
    },
    executeCommand: (command: string, ...args: unknown[]) => {
      executedCommands.push({ command, args });
      return Promise.resolve(undefined);
    },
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

import {
  formatBenchmarkSummaryToast,
  resolveBenchmarkWorkload,
  runBenchmarkOptimizationCommand,
} from '../../src/commands/benchmarkOptimization';
import { runCheckEnvironmentCommand } from '../../src/commands/checkEnvironment';
import { runExportReportPdfCommand } from '../../src/commands/generateReport';
import {
  buildTargetedWorkspaceEdit,
  CostLensCandidateContentProvider,
  runOptimizeFunctionCommand,
} from '../../src/commands/optimizeCode';
import {
  preserveOptimizationStateAcrossProfiling,
  runProfileProjectCommand,
} from '../../src/commands/profileProject';
import { runScanProjectCommand } from '../../src/commands/scanProject';
import { generateOptimizationSuggestions } from '../../src/core/optimizationEngine';
import { activate } from '../../src/extension';
import { CostLensCodeActionProvider } from '../../src/providers/codeActionProvider';
import { CostLensCodeLensProvider } from '../../src/providers/codeLensProvider';
import { CostLensDiagnosticsProvider } from '../../src/providers/diagnosticsProvider';
import { CostLensHoverProvider } from '../../src/providers/hoverProvider';
import { savePdfReportWithDialog } from '../../src/providers/reportWebview';
import { DashboardTreeProvider, FindingsTreeProvider } from '../../src/providers/treeViewProvider';
import { parseCliArgs } from '../../src/utils/cliArgs';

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

  it('activates extension and registers all Phase 1–7 commands including benchmarking and PDF export', () => {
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
    assert.ok(registeredCommands.has('costlens.optimizeFunction'));
    assert.ok(registeredCommands.has('costlens.editCandidate'));
    assert.ok(registeredCommands.has('costlens.benchmarkOptimization'));
    assert.ok(registeredCommands.has('costlens.generateComparisonReport'));
    assert.ok(registeredCommands.has('costlens.exportReportPdf'));
    assert.ok(registeredCommands.has('costlens.checkEnvironment'));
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

  it('surfaces Phase 4 optimizations in Dashboard, CodeLens, CodeActions, Hover, and safe Accept/Reject diff workflow', async () => {
    const store = new WorkspaceStateStore();
    const dashboard = new DashboardTreeProvider(store);
    const findingsProvider = new FindingsTreeProvider(store);
    const lensProvider = new CostLensCodeLensProvider(store);
    const hoverProvider = new CostLensHoverProvider(store);
    const actionProvider = new CostLensCodeActionProvider(store);
    const diagProvider = new CostLensDiagnosticsProvider(store);

    const filePath = require('path').resolve('/sample/opt_demo.py');
    const sourceText = [
      'def sum_squares(n):',
      '    return sum([i * i for i in range(n)])',
    ].join('\n');

    const baseFinding: CostFinding = {
      id: 'opt-1',
      language: 'python',
      filePath,
      relativePath: 'opt_demo.py',
      functionName: 'sum_squares',
      range: { start: { line: 2, column: 12 }, end: { line: 2, column: 41 } },
      category: 'memory-allocation',
      severity: 'low',
      sourceTool: 'python-ast',
      title: 'Unnecessary list allocation inside `sum([...])`',
      explanation: 'Allocates intermediate list.',
      rationale: 'O(n) extra memory.',
      suggestedImprovement: 'Use generator expression.',
      staticMetrics: {
        isEstimate: true,
        timeComplexity: 'O(n)',
        spaceComplexity: 'O(n) -> O(1)',
        confidence: 'high',
        confidenceReason: 'Direct AST match',
      },
    };

    const [enriched] = generateOptimizationSuggestions([baseFinding], {
      sourceByFile: new Map([[filePath, sourceText]]),
    });

    store.setAnalysisResult(
      {
        analyzedAt: '2026-12-05T00:00:00.000Z',
        durationMs: 10,
        filesAnalyzed: 1,
        functionsAnalyzed: 1,
        classesFound: 0,
        complexityDistribution: { 'O(n) / Linear': 1 },
        highPriorityCount: 0,
        cpuConcernsCount: 0,
        memoryConcernsCount: 1,
        optimizationOpportunitiesCount: 1,
        functions: [
          {
            language: 'python',
            filePath,
            relativePath: 'opt_demo.py',
            name: 'sum_squares',
            qualifiedName: 'sum_squares',
            range: { start: { line: 1, column: 1 }, end: { line: 2, column: 42 } },
            loopCount: 0,
            maxLoopDepth: 0,
            conditionalCount: 0,
            callCount: 1,
            isRecursive: false,
            estimatedTimeComplexity: 'O(n)',
            estimatedSpaceComplexity: 'O(n)',
            confidence: 'high',
            confidenceReason: 'Direct AST match',
          },
        ],
        parseErrors: [],
        limitations: [],
      },
      [enriched]
    );

    const dashItems = dashboard.getChildren();
    const prioGroup = dashItems.find((i) => i.label === 'Prioritized Optimizations');
    assert.ok(prioGroup);
    assert.strictEqual(prioGroup.children?.length, 1);

    const optGroup = findingsProvider.getChildren().find((g) => g.label === 'Optimization Opportunities');
    assert.ok(optGroup);
    assert.strictEqual(optGroup.children[0].contextValue, 'costlens.optimizableFinding');

    const mockDoc = { uri: { fsPath: filePath } } as unknown as Parameters<typeof lensProvider.provideCodeLenses>[0];
    const lenses = lensProvider.provideCodeLenses(mockDoc);
    assert.strictEqual(lenses.length, 2);
    assert.ok((lenses[1].command?.title ?? '').includes('Optimize This Function'));
    assert.ok((lenses[1].command?.title ?? '').includes('Code Transform'));
    assert.strictEqual(lenses[1].command?.command, 'costlens.optimizeFunction');

    const hover = hoverProvider.provideHover(mockDoc, new vscodeMock.Position(1, 15) as never);
    assert.ok(hover);
    const hoverMd = (hover.contents as unknown as { value: string }).value;
    assert.ok(hoverMd.includes('Optimization Recommendation'));
    assert.ok(hoverMd.includes('Code Transformation'));
    assert.ok(hoverMd.includes('Behavior Preservation'));
    assert.ok(hoverMd.includes('Caveats & Edge Cases'));

    const diags = diagnosticsByUri.get(filePath) as unknown[];
    const actions = actionProvider.provideCodeActions(
      mockDoc,
      new vscodeMock.Range(new vscodeMock.Position(1, 11), new vscodeMock.Position(1, 20)) as never,
      { diagnostics: diags as never } as never
    );
    assert.ok(actions.some((a) => a.kind === vscodeMock.CodeActionKind.QuickFix && a.title.includes('Optimize This Function')));
    assert.ok(actions.some((a) => a.kind === vscodeMock.CodeActionKind.RefactorRewrite && a.title.includes('Review Optimization Diff')));
    assert.ok(actions.some((a) => a.kind === vscodeMock.CodeActionKind.RefactorRewrite && a.title.includes('Edit Optimization Candidate')));
    assert.ok(actions.some((a) => a.kind === vscodeMock.CodeActionKind.RefactorRewrite && a.title.includes('Verify & Benchmark')));

    // Phase 5: recording benchmark updates Dashboard, CodeLens, and Hover
    const env = {
      os: 'test-os',
      runtimeOrCompilerVersion: 'Python 3.12',
      inputDescription: 'opt_demo.py',
      profilerTool: 'costlens-benchmark-runner',
      toolVersion: '1.0',
      limitations: [],
    };
    const bench = {
      runs: 5,
      warmupRuns: 2,
      originalMedianMs: 20,
      optimizedMedianMs: 4,
      speedupFactor: 5,
      memoryDeltaBytes: -4096,
      environment: env,
    };
    store.recordFindingBenchmark(
      'opt-1',
      {
        correctnessStatus: 'passed',
        correctnessDetails: 'Output matched',
        benchmark: bench,
      },
      {
        findingId: 'opt-1',
        filePath,
        relativePath: 'opt_demo.py',
        functionName: 'sum_squares',
        ruleId: 'py-opt-generator-expr',
        optimizationTitle: enriched.optimization!.title,
        category: 'memory',
        evidenceSource: 'static-estimate',
        correctnessStatus: 'passed',
        correctnessDetails: 'Output matched',
        benchmark: bench,
      },
      {
        durationMs: 120,
        entryRelativePath: 'opt_demo.py',
        runs: 5,
        warmupRuns: 2,
        environment: env,
        limitations: [],
      }
    );

    const benchDash = dashboard.getChildren();
    assert.ok(
      benchDash.some(
        (i) =>
          i.label === 'Verified Optimizations' &&
          typeof i.description === 'string' &&
          i.description.includes('1/1 passed')
      )
    );
    assert.ok(benchDash.some((i) => i.label === 'Best Verified Speedup' && i.description === '5.00x'));

    const benchLenses = lensProvider.provideCodeLenses(mockDoc);
    assert.ok((benchLenses[1].command?.title ?? '').includes('PASSED 5.00x'));

    const benchHover = hoverProvider.provideHover(mockDoc, new vscodeMock.Position(1, 15) as never);
    const benchHoverMd = (benchHover?.contents as unknown as { value: string }).value;
    assert.ok(benchHoverMd.includes('Correctness Verification'));
    assert.ok(benchHoverMd.includes('Controlled Benchmark (Report C)'));
    assert.ok(benchHoverMd.includes('5.00x'));

    // Safe Reject workflow: opens vscode.diff and leaves files untouched
    const lines = sourceText.split('\n');
    let savedCount = 0;
    mockOpenDocs = [
      {
        uri: { fsPath: filePath },
        lineCount: lines.length,
        getText: () => sourceText,
        lineAt: (idx: number) => ({ text: lines[idx] ?? '' }),
        save: async () => {
          savedCount++;
          return true;
        },
      },
    ];
    const candidateProvider = new CostLensCandidateContentProvider();
    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

    executedCommands.length = 0;
    applyEditCalls = [];
    nextInfoResponse = 'Reject';
    const rejectedOk = await runOptimizeFunctionCommand(store, silentLogger, candidateProvider, 'opt-1');
    assert.strictEqual(rejectedOk, false);
    assert.ok(executedCommands.some((c) => c.command === 'vscode.diff'));
    assert.strictEqual(applyEditCalls.length, 0);
    assert.strictEqual(savedCount, 0);

    // Explicit Accept & Apply workflow: opens vscode.diff then applies WorkspaceEdit and saves
    executedCommands.length = 0;
    applyEditCalls = [];
    nextInfoResponse = 'Accept & Apply';
    const acceptedOk = await runOptimizeFunctionCommand(store, silentLogger, candidateProvider, 'opt-1');
    assert.strictEqual(acceptedOk, true);
    assert.ok(executedCommands.some((c) => c.command === 'vscode.diff'));
    assert.strictEqual(applyEditCalls.length, 1);
    assert.strictEqual(savedCount, 1);

    // Phase 5 audit fix: block Accept & Apply whenever correctnessStatus === 'failed'
    store.recordFindingBenchmark(
      'opt-1',
      {
        correctnessStatus: 'failed',
        correctnessDetails: 'Output mismatch on test_case_1',
        benchmark: undefined,
      },
      {
        findingId: 'opt-1',
        filePath,
        relativePath: 'opt_demo.py',
        functionName: 'sum_squares',
        ruleId: 'py-opt-generator-expr',
        optimizationTitle: enriched.optimization!.title,
        category: 'memory',
        evidenceSource: 'static-estimate',
        correctnessStatus: 'failed',
        correctnessDetails: 'Output mismatch on test_case_1',
      },
      {
        durationMs: 50,
        entryRelativePath: 'opt_demo.py',
        runs: 3,
        warmupRuns: 1,
        environment: env,
        limitations: [],
      }
    );
    applyEditCalls = [];
    errorMessagesShown = [];
    nextInfoResponse = 'Accept & Apply';
    const blockedOk = await runOptimizeFunctionCommand(store, silentLogger, candidateProvider, 'opt-1');
    assert.strictEqual(blockedOk, false);
    assert.strictEqual(applyEditCalls.length, 0);
    assert.strictEqual(savedCount, 1);
    assert.strictEqual(errorMessagesShown.length, 1);
    assert.ok(errorMessagesShown[0].message.includes('FAILED'));
    assert.ok(!errorMessagesShown[0].buttons.includes('Accept & Apply'));

    // Failed/inconclusive speedup suppression across CodeLens, Dashboard, Findings, Hover, and toast
    const bogusBench = {
      runs: 3,
      warmupRuns: 1,
      originalMedianMs: 20,
      optimizedMedianMs: 2,
      speedupFactor: 10,
      environment: env,
    };
    store.recordFindingBenchmark(
      'opt-1',
      {
        correctnessStatus: 'inconclusive',
        correctnessDetails: 'No tests found',
        benchmark: bogusBench,
      },
      {
        findingId: 'opt-1',
        filePath,
        relativePath: 'opt_demo.py',
        functionName: 'sum_squares',
        ruleId: 'py-opt-generator-expr',
        optimizationTitle: enriched.optimization!.title,
        category: 'memory',
        evidenceSource: 'static-estimate',
        correctnessStatus: 'inconclusive',
        correctnessDetails: 'No tests found',
        benchmark: bogusBench,
      },
      {
        durationMs: 50,
        entryRelativePath: 'opt_demo.py',
        runs: 3,
        warmupRuns: 1,
        environment: env,
        limitations: [],
      }
    );

    const incLenses = lensProvider.provideCodeLenses(mockDoc);
    assert.ok(!(incLenses[1].command?.title ?? '').includes('10.00x'));
    assert.ok((incLenses[1].command?.title ?? '').includes('INCONCLUSIVE'));

    const incHover = hoverProvider.provideHover(mockDoc, new vscodeMock.Position(1, 15) as never);
    const incHoverMd = (incHover?.contents as unknown as { value: string }).value;
    assert.ok(!incHoverMd.includes('10.00x'));

    const incToast = formatBenchmarkSummaryToast(enriched, {
      findingId: 'opt-1',
      correctnessStatus: 'inconclusive',
      correctnessDetails: 'No tests found',
      benchmark: bogusBench,
      environment: env,
      entry: {
        findingId: 'opt-1',
        filePath,
        relativePath: 'opt_demo.py',
        ruleId: 'py-opt-generator-expr',
        optimizationTitle: enriched.optimization!.title,
        category: 'memory',
        evidenceSource: 'static-estimate',
        correctnessStatus: 'inconclusive',
        benchmark: bogusBench,
      },
      limitations: [],
      durationMs: 50,
    });
    assert.ok(!incToast.includes('10.00x'));
    assert.ok(incToast.includes('unverified'));

    // Re-profiling state preservation retains prior benchmark & custom candidateCode
    const priorWithCustom = [
      {
        ...store.getSnapshot().findings[0],
        optimization: {
          ...store.getSnapshot().findings[0].optimization!,
          candidateCode: '# custom user-edited candidate\ndef sum_squares(n):\n    return sum(i * i for i in range(n))\n',
          correctnessStatus: 'passed' as const,
          correctnessDetails: 'Verified before re-profile',
          benchmark: bogusBench,
        },
      },
    ];
    const regeneratedFindings = generateOptimizationSuggestions([baseFinding], {
      sourceByFile: new Map([[filePath, sourceText]]),
    });
    const preserved = preserveOptimizationStateAcrossProfiling(priorWithCustom, regeneratedFindings);
    assert.strictEqual(preserved[0].optimization?.correctnessStatus, 'passed');
    assert.strictEqual(preserved[0].optimization?.benchmark?.speedupFactor, 10);
    assert.ok(preserved[0].optimization?.candidateCode?.includes('# custom user-edited candidate'));

    // Shared parseCliArgs and folder-scoped getConfiguration
    assert.deepStrictEqual(
      parseCliArgs('--flag "path with spaces\\file.py" \'single quoted\''),
      ['--flag', 'path with spaces\\file.py', 'single quoted']
    );
    getConfigurationCalls = [];
    await resolveBenchmarkWorkload(
      '/demo-folder',
      [
        {
          filePath: '/demo-folder/app.py',
          relativePath: 'app.py',
          language: 'python',
          sizeBytes: 100,
          lineCount: 10,
        },
      ],
      enriched
    );
    assert.strictEqual(getConfigurationCalls.length, 1);
    assert.strictEqual(getConfigurationCalls[0].section, 'costlens');
    assert.strictEqual(getConfigurationCalls[0].scopePath, enriched.filePath);

    mockOpenDocs = [];
    candidateProvider.dispose();
    diagProvider.dispose();
  });

  it('distinguishes guidance-only suggestions and applies targeted WorkspaceEdits for imports & custom hunks', async () => {
    const store = new WorkspaceStateStore();
    const lensProvider = new CostLensCodeLensProvider(store);
    const actionProvider = new CostLensCodeActionProvider(store);
    const hoverProvider = new CostLensHoverProvider(store);

    const filePath = require('path').resolve('/sample/guidance_demo.py');
    const sourceText = [
      '"""Docstring."""',
      '',
      'def fib(n):',
      '    if n <= 1:',
      '        return n',
      '    return fib(n - 1) + fib(n - 2)',
      '',
      'def branchy(x):',
      '    if x > 0:',
      '        return x',
      '    return -x',
    ].join('\n');

    const rawFindings: CostFinding[] = [
      {
        id: 'g-fib',
        language: 'python',
        filePath,
        relativePath: 'guidance_demo.py',
        functionName: 'fib',
        range: { start: { line: 3, column: 1 }, end: { line: 6, column: 35 } },
        category: 'recursion',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Unmemoized branching recursion in `fib`',
        explanation: 'Exponential branching.',
        rationale: 'O(2^n).',
        suggestedImprovement: 'Use @lru_cache.',
      },
      {
        id: 'g-cc',
        language: 'python',
        filePath,
        relativePath: 'guidance_demo.py',
        functionName: 'branchy',
        range: { start: { line: 8, column: 1 }, end: { line: 11, column: 14 } },
        category: 'high-complexity',
        severity: 'medium',
        sourceTool: 'radon',
        title: 'High cyclomatic complexity (12, rank C)',
        explanation: 'High branching.',
        rationale: 'Hard to test.',
        suggestedImprovement: 'Use guard clauses.',
      },
    ];

    const enriched = generateOptimizationSuggestions(rawFindings, {
      sourceByFile: new Map([[filePath, sourceText]]),
    });

    store.setAnalysisResult(
      {
        analyzedAt: '2026-12-07T00:00:00.000Z',
        durationMs: 10,
        filesAnalyzed: 1,
        functionsAnalyzed: 2,
        classesFound: 0,
        complexityDistribution: {},
        highPriorityCount: 1,
        cpuConcernsCount: 1,
        memoryConcernsCount: 0,
        optimizationOpportunitiesCount: 2,
        functions: [
          {
            language: 'python',
            filePath,
            relativePath: 'guidance_demo.py',
            name: 'fib',
            qualifiedName: 'fib',
            range: { start: { line: 3, column: 1 }, end: { line: 6, column: 35 } },
            loopCount: 0,
            maxLoopDepth: 0,
            conditionalCount: 1,
            callCount: 2,
            isRecursive: true,
            estimatedTimeComplexity: 'O(2^n)',
            estimatedSpaceComplexity: 'O(n)',
            confidence: 'medium',
            confidenceReason: 'Branching recursion',
          },
          {
            language: 'python',
            filePath,
            relativePath: 'guidance_demo.py',
            name: 'branchy',
            qualifiedName: 'branchy',
            range: { start: { line: 8, column: 1 }, end: { line: 11, column: 14 } },
            loopCount: 0,
            maxLoopDepth: 0,
            conditionalCount: 1,
            callCount: 0,
            isRecursive: false,
            estimatedTimeComplexity: 'O(1)',
            estimatedSpaceComplexity: 'O(1)',
            cyclomaticComplexity: 12,
            confidence: 'high',
            confidenceReason: 'Radon',
          },
        ],
        parseErrors: [],
        limitations: [],
      },
      enriched
    );

    const mockDoc = { uri: { fsPath: filePath } } as unknown as Parameters<typeof lensProvider.provideCodeLenses>[0];
    const lenses = lensProvider.provideCodeLenses(mockDoc);
    assert.ok(lenses.some((l) => (l.command?.title ?? '').includes('Review Guidance') && (l.command?.title ?? '').includes('Guidance Only')));

    const ccHover = hoverProvider.provideHover(mockDoc, new vscodeMock.Position(8, 2) as never);
    const ccHoverMd = (ccHover?.contents as unknown as { value: string }).value;
    assert.ok(ccHoverMd.includes('Guidance Only'));

    const ccActions = actionProvider.provideCodeActions(
      mockDoc,
      new vscodeMock.Range(new vscodeMock.Position(8, 0), new vscodeMock.Position(9, 0)) as never,
      { diagnostics: [] } as never
    );
    assert.strictEqual(
      ccActions.some((a) => a.kind === vscodeMock.CodeActionKind.QuickFix),
      false,
      'Guidance-only suggestion should not offer a QuickFix auto-apply'
    );
    assert.ok(ccActions.some((a) => a.title.includes('Review Guidance')));
    assert.ok(ccActions.some((a) => a.title.includes('Edit Optimization Candidate')));

    // Guidance-only suggestion blocks blind Accept & Apply
    const lines = sourceText.split('\n');
    const fakeDoc = {
      uri: { fsPath: filePath },
      lineCount: lines.length,
      getText: () => sourceText,
      lineAt: (idx: number) => ({ text: lines[idx] ?? '' }),
      save: async () => true,
    };
    mockOpenDocs = [fakeDoc];
    const candidateProvider = new CostLensCandidateContentProvider();
    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
    applyEditCalls = [];
    nextInfoResponse = 'Reject';
    const guidanceRes = await runOptimizeFunctionCommand(store, silentLogger, candidateProvider, 'g-cc');
    assert.strictEqual(guidanceRes, false);
    assert.strictEqual(applyEditCalls.length, 0);

    // Targeted WorkspaceEdit for fib (@functools.lru_cache + import functools) inserts import + replaces def line without replacing whole file
    const fibFinding = store.getSnapshot().findings.find((f) => f.id === 'g-fib')!;
    const wsEdit = buildTargetedWorkspaceEdit(
      fakeDoc as never,
      vscodeMock.Uri.file(filePath) as never,
      sourceText,
      fibFinding.optimization!.editPreview!
    ) as unknown as {
      insertions: Array<{ pos: { line: number }; text: string }>;
      replacements: Array<{ range: { start: { line: number }; end: { line: number } }; text: string }>;
    };
    assert.strictEqual(wsEdit.insertions.length, 1);
    assert.strictEqual(wsEdit.insertions[0].pos.line, 1);
    assert.ok(wsEdit.insertions[0].text.startsWith('import functools'));
    assert.strictEqual(wsEdit.replacements.length, 1);
    assert.strictEqual(wsEdit.replacements[0].range.start.line, 2);
    assert.strictEqual(wsEdit.replacements[0].range.end.line, 2);

    mockOpenDocs = [];
    candidateProvider.dispose();
  });

  it('wires Dashboard PDF action and executes PDF export command with HTML fallback on renderer failure', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-pdf-cmd-'));
    try {
      const store = new WorkspaceStateStore();
      const dashboard = new DashboardTreeProvider(store);
      const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

      const rootItems = dashboard.getChildren();
      const actionsGroup = rootItems.find((i) => i.label === 'Actions');
      assert.ok(actionsGroup);
      const actionItems = dashboard.getChildren(actionsGroup);
      const pdfAction = actionItems.find((i) => i.command?.command === 'costlens.exportReportPdf');
      assert.ok(pdfAction, 'Dashboard Actions must include Export Report as PDF');

      store.setScanResult({
        projectName: 'DemoPdf',
        rootPath: tmpRoot,
        languageMode: 'python',
        scannedAt: '2026-12-11T00:00:00.000Z',
        durationMs: 10,
        totalFilesScanned: 1,
        totalLinesOfCode: 10,
        pythonFileCount: 1,
        cppFileCount: 0,
        files: [],
        detectedConfigs: [],
        dependencies: [],
        skippedFiles: [],
        excludedCount: 0,
        cancelled: false,
      });
      store.setAnalysisResult(
        {
          analyzedAt: '2026-12-11T00:00:01.000Z',
          durationMs: 12,
          filesAnalyzed: 1,
          functionsAnalyzed: 1,
          classesFound: 0,
          complexityDistribution: { 'O(n)': 1 },
          highPriorityCount: 0,
          cpuConcernsCount: 0,
          memoryConcernsCount: 0,
          optimizationOpportunitiesCount: 0,
          functions: [],
          parseErrors: [],
          limitations: [],
        },
        []
      );

      // 1. Cancelled save dialog returns false cleanly
      nextSaveDialogUri = undefined;
      const cancelledRes = await runExportReportPdfCommand(store, silentLogger, '/ext', async () => ({
        ok: true,
      }));
      assert.strictEqual(cancelledRes, false);

      // 2. Successful PDF export via mocked exporter
      const pdfTarget = path.join(tmpRoot, 'exported.pdf');
      nextSaveDialogUri = { fsPath: pdfTarget };
      const okRes = await runExportReportPdfCommand(store, silentLogger, '/ext', async (opts) => {
        assert.strictEqual(opts.outputPdfPath, pdfTarget);
        assert.ok(opts.htmlContent.includes('Pre-Execution Cost Report'));
        return { ok: true, outputPath: pdfTarget, renderer: 'Mock Renderer' };
      });
      assert.strictEqual(okRes, true);

      // 3. Failure prompts 'Export HTML Instead' and writes standalone HTML fallback
      const fallbackHtmlPath = path.join(tmpRoot, 'fallback.html');
      errorMessagesShown = [];
      nextErrorResponse = 'Export HTML Instead';
      let dialogCall = 0;
      vscodeMock.window.showSaveDialog = () => {
        dialogCall++;
        return Promise.resolve({ fsPath: dialogCall === 1 ? pdfTarget : fallbackHtmlPath });
      };
      const failFallbackRes = await savePdfReportWithDialog(
        tmpRoot,
        'report.pdf',
        '<html><body>Fallback HTML</body></html>',
        'Export PDF',
        async () => ({
          ok: false,
          reason: 'No headless browser installed',
          installHint: 'Install Edge or Chrome',
        })
      );
      assert.strictEqual(failFallbackRes, false);
      assert.ok(
        errorMessagesShown.some((e) => e.buttons.includes('Export HTML Instead')),
        'Error prompt should offer HTML fallback button'
      );
      const writtenHtml = await fs.promises.readFile(fallbackHtmlPath, 'utf8');
      assert.ok(writtenHtml.includes('Fallback HTML'));
    } finally {
      nextSaveDialogUri = undefined;
      nextErrorResponse = undefined;
      nextQuickPickItem = undefined;
      warningMessagesShown = [];
      errorMessagesShown = [];
      vscodeMock.window.showSaveDialog = () => Promise.resolve(nextSaveDialogUri);
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('wires Check Environment command and blocks profiling/benchmarking in Restricted Mode & concurrent runs', async () => {
    const store = new WorkspaceStateStore();
    const dashboard = new DashboardTreeProvider(store);
    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

    const actionsGroup = dashboard.getChildren().find((i) => i.label === 'Actions');
    const actionItems = dashboard.getChildren(actionsGroup);
    assert.ok(
      actionItems.some((i) => i.command?.command === 'costlens.checkEnvironment'),
      'Dashboard Actions should include Check Environment & Dependencies'
    );

    const depReport = await runCheckEnvironmentCommand(store, silentLogger, async (_command, args) => ({
      exitCode: args.includes('-c') ? 0 : 1,
      stdout: args.includes('-c')
        ? JSON.stringify({
            version: '3.12.0',
            executable: 'python',
            radon: { available: false },
            scalene: { available: false },
          })
        : '',
      stderr: '',
      timedOut: false,
      cancelled: false,
      truncated: false,
      durationMs: 0,
    }));
    assert.ok(depReport.items.some((i) => i.id === 'python-interpreter' && i.category === 'required'));

    // Concurrency guard prevents overlapping scan while an operation is active
    store.setAnalyzing();
    await runScanProjectCommand(store, silentLogger);
    assert.strictEqual(store.getSnapshot().scanStatus, 'idle');
    store.clear();

    // Restricted mode blocks runtime execution commands safely
    warningMessagesShown = [];
    vscodeMock.workspace.isTrusted = false;
    try {
      const profileBlocked = await runProfileProjectCommand(store, silentLogger, '/ext');
      const benchBlocked = await runBenchmarkOptimizationCommand(store, silentLogger, '/ext');
      assert.strictEqual(profileBlocked, false);
      assert.strictEqual(benchBlocked, false);
      assert.ok(
        warningMessagesShown.some((w) => w.includes('Restricted Mode')),
        'Restricted Mode should emit a clear warning explaining blocked execution'
      );
    } finally {
      vscodeMock.workspace.isTrusted = true;
      warningMessagesShown = [];
    }
  });
});
