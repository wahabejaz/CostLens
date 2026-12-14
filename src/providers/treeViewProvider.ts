import * as vscode from 'vscode';
import { CostFinding, ProjectScanSummary } from '../core/findings';
import { rankOptimizationFindings } from '../core/optimizationEngine';
import { WorkspaceSnapshot, WorkspaceStateStore } from '../utils/workspaceState';

type DashboardItemKind = 'metric' | 'action' | 'group' | 'detail';

export class DashboardItem extends vscode.TreeItem {
  constructor(
    public readonly label: string,
    public readonly kind: DashboardItemKind,
    collapsibleState: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.None,
    options?: {
      description?: string;
      tooltip?: string;
      iconId?: string;
      command?: vscode.Command;
      children?: DashboardItem[];
    }
  ) {
    super(label, collapsibleState);
    this.description = options?.description;
    this.tooltip = options?.tooltip;
    this.command = options?.command;
    this.children = options?.children;
    if (options?.iconId) {
      this.iconPath = new vscode.ThemeIcon(options.iconId);
    }
  }

  public readonly children?: DashboardItem[];
}

export class DashboardTreeProvider implements vscode.TreeDataProvider<DashboardItem> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<DashboardItem | undefined | void>();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  constructor(private readonly store: WorkspaceStateStore) {
    this.store.on('change', () => this.refresh());
  }

  public refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  public getTreeItem(element: DashboardItem): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: DashboardItem): DashboardItem[] {
    if (element) {
      return element.children ?? [];
    }

    const snapshot = this.store.getSnapshot();
    const summary = snapshot.scanSummary;
    const workspaceName =
      summary?.projectName ??
      vscode.workspace.workspaceFolders?.[0]?.name ??
      'No workspace open';

    const items: DashboardItem[] = [
      new DashboardItem('Project', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: workspaceName,
        iconId: 'folder',
      }),
      new DashboardItem('Language', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: summary ? formatLanguageMode(summary.languageMode) : 'Not scanned',
        iconId: 'code',
      }),
      new DashboardItem('Scan Status', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: formatScanStatus(snapshot),
        iconId: snapshot.scanStatus === 'error' ? 'error' : 'pulse',
        tooltip: snapshot.lastError,
      }),
      new DashboardItem('Files Scanned', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: summary
          ? `${summary.totalFilesScanned} (${summary.pythonFileCount} Py, ${summary.cppFileCount} C++)`
          : '0',
        iconId: 'files',
      }),
      new DashboardItem('Lines of Code', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: summary ? summary.totalLinesOfCode.toLocaleString() : '0',
        iconId: 'list-ordered',
      }),
      new DashboardItem('Functions Analyzed', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: snapshot.analysisSummary
          ? `${snapshot.analysisSummary.functionsAnalyzed} (${snapshot.analysisStatus})`
          : formatAnalysisStatus(snapshot.analysisStatus),
        iconId: 'symbol-function',
      }),
      new DashboardItem('Findings', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: `${snapshot.findings.length}`,
        iconId: 'warning',
      }),
      (() => {
        const rankedOpts = rankOptimizationFindings(snapshot.findings);
        const confirmedOpts = rankedOpts.filter(
          (f) => f.optimization?.evidenceSource === 'profiler-confirmed'
        ).length;
        const optDescription =
          rankedOpts.length > 0
            ? `${rankedOpts.length} (${confirmedOpts} profiler-confirmed)`
            : snapshot.analysisSummary
              ? `${snapshot.analysisSummary.optimizationOpportunitiesCount}`
              : '0';
        return new DashboardItem(
          'Optimization Opportunities',
          'metric',
          vscode.TreeItemCollapsibleState.None,
          {
            description: optDescription,
            iconId: 'sparkle',
          }
        );
      })(),
      new DashboardItem('Profiling Status', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: formatProfilingStatus(snapshot),
        iconId: snapshot.profilingStatus === 'error' ? 'error' : 'dashboard',
        tooltip: snapshot.profilingSummary
          ? `Profiler: ${snapshot.profilingSummary.environment.profilerTool} | Entry: ${snapshot.profilingSummary.entryRelativePath}`
          : snapshot.lastError,
      }),
      new DashboardItem('Benchmark Status', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: formatBenchmarkStatus(snapshot),
        iconId: snapshot.benchmarkStatus === 'error' ? 'error' : 'pulse',
        tooltip: snapshot.benchmarkSummary
          ? `${snapshot.benchmarkSummary.passedCount}/${snapshot.benchmarkSummary.totalEvaluated} passed correctness | ${snapshot.benchmarkSummary.improvedCount} measured faster`
          : 'Run "Verify & Benchmark Optimization" to measure before/after impact.',
      }),
    ];

    if (snapshot.profilingSummary) {
      const ps = snapshot.profilingSummary;
      items.push(
        new DashboardItem('Measured Run Time', 'metric', vscode.TreeItemCollapsibleState.None, {
          description: `${ps.totalRunTimeMs.toFixed(2)} ms (${ps.environment.profilerTool})`,
          iconId: 'watch',
        }),
        new DashboardItem('Confirmed Bottlenecks', 'metric', vscode.TreeItemCollapsibleState.None, {
          description: `${ps.confirmedBottlenecksCount} (${ps.runtimeOnlyCount} runtime-only)`,
          iconId: 'flame',
        })
      );
      if (ps.peakMemoryBytes !== undefined) {
        items.push(
          new DashboardItem('Peak Measured Memory', 'metric', vscode.TreeItemCollapsibleState.None, {
            description: formatBytesShort(ps.peakMemoryBytes),
            iconId: 'database',
          })
        );
      }
    }

    if (snapshot.benchmarkSummary) {
      const bs = snapshot.benchmarkSummary;
      const bestSpeedup = bs.entries
        .filter(
          (e) =>
            e.correctnessStatus === 'passed' &&
            typeof e.benchmark?.speedupFactor === 'number' &&
            Number.isFinite(e.benchmark.speedupFactor)
        )
        .reduce((max, e) => Math.max(max, e.benchmark!.speedupFactor!), 0);
      items.push(
        new DashboardItem('Verified Optimizations', 'metric', vscode.TreeItemCollapsibleState.None, {
          description: `${bs.passedCount}/${bs.totalEvaluated} passed (${bs.improvedCount} faster${bs.failedCount > 0 ? `, ${bs.failedCount} failed` : ''})`,
          iconId: bs.failedCount > 0 ? 'warning' : 'verified',
        })
      );
      if (bestSpeedup > 0) {
        items.push(
          new DashboardItem('Best Verified Speedup', 'metric', vscode.TreeItemCollapsibleState.None, {
            description: `${bestSpeedup.toFixed(2)}x`,
            iconId: 'rocket',
          })
        );
      }
    }

    if (snapshot.pythonToolchain) {
      const tc = snapshot.pythonToolchain;
      const scaleneLabel = tc.scalene.available
        ? `v${tc.scalene.version}`
        : 'fallback (cProfile+tracemalloc)';
      items.push(
        new DashboardItem('Python Toolchain', 'metric', vscode.TreeItemCollapsibleState.None, {
          description: tc.python
            ? `Python ${tc.python.version} | Radon: ${tc.radon.available ? `v${tc.radon.version}` : 'missing'} | Scalene: ${scaleneLabel}`
            : 'Python not found',
          tooltip: [
            tc.radon.installHint ? `Install Radon: ${tc.radon.installHint}` : tc.radon.reason,
            tc.scalene.installHint ? `Install Scalene: ${tc.scalene.installHint}` : tc.scalene.reason,
          ]
            .filter(Boolean)
            .join('\n'),
          iconId: tc.radon.available ? 'check' : 'info',
        })
      );
    }

    if (snapshot.cppToolchain) {
      const ctc = snapshot.cppToolchain;
      const compilerLabel = ctc.compiler ? `${ctc.compiler.kind} ${ctc.compiler.version}` : 'none';
      const astLabel = ctc.clangAst.available ? `Clang AST ${ctc.clangAst.version}` : 'structural fallback';
      const tidyLabel = ctc.clangTidy.available ? `clang-tidy ${ctc.clangTidy.version}` : 'fallback';
      const cgLabel = ctc.callgrind.available ? `Callgrind ${ctc.callgrind.version}` : 'fallback';
      items.push(
        new DashboardItem('C++ Toolchain', 'metric', vscode.TreeItemCollapsibleState.None, {
          description: `Compiler: ${compilerLabel} | AST: ${astLabel} | Tidy: ${tidyLabel} | Callgrind: ${cgLabel}`,
          tooltip: [
            ctc.clangAst.installHint ? `Clang AST: ${ctc.clangAst.installHint}` : ctc.clangAst.reason,
            ctc.clangTidy.installHint ? `clang-tidy: ${ctc.clangTidy.installHint}` : ctc.clangTidy.reason,
            ctc.callgrind.installHint ? `Callgrind: ${ctc.callgrind.installHint}` : ctc.callgrind.reason,
          ]
            .filter(Boolean)
            .join('\n'),
          iconId: ctc.compiler ? 'check' : 'info',
        })
      );
    }

    if (summary) {
      items.push(buildConfigsGroup(summary));
      items.push(buildDependenciesGroup(summary));
      if (summary.skippedFiles.length > 0) {
        items.push(
          new DashboardItem('Skipped Files', 'group', vscode.TreeItemCollapsibleState.Collapsed, {
            description: `${summary.skippedFiles.length}`,
            iconId: 'info',
            children: summary.skippedFiles.map(
              (s) =>
                new DashboardItem(s.relativePath, 'detail', vscode.TreeItemCollapsibleState.None, {
                  description: s.detail ?? s.reason,
                  iconId: 'circle-slash',
                })
            ),
          })
        );
      }
    }

    const rankedOpts = rankOptimizationFindings(snapshot.findings);
    if (rankedOpts.length > 0) {
      items.push(
        new DashboardItem('Prioritized Optimizations', 'group', vscode.TreeItemCollapsibleState.Expanded, {
          description: `${rankedOpts.length}`,
          iconId: 'wand',
          children: rankedOpts.slice(0, 10).map((f) => {
            const opt = f.optimization!;
            const tag =
              opt.evidenceSource === 'profiler-confirmed'
                ? 'Profiler-Confirmed'
                : 'Static Estimate';
            const hasVerifiedSpeedup =
              opt.correctnessStatus === 'passed' &&
              typeof opt.benchmark?.speedupFactor === 'number' &&
              Number.isFinite(opt.benchmark.speedupFactor);
            const kindTag =
              opt.transformationKind === 'guidance-only' ? 'Guidance Only' : 'Code Transform';
            const benchTag =
              opt.correctnessStatus !== 'unverified'
                ? hasVerifiedSpeedup
                  ? ` | ${opt.correctnessStatus.toUpperCase()} ${opt.benchmark!.speedupFactor!.toFixed(2)}x`
                  : ` | ${opt.correctnessStatus.toUpperCase()}`
                : '';
            const caveats = opt.edgeCaseWarnings.join(' ');
            return new DashboardItem(opt.title, 'detail', vscode.TreeItemCollapsibleState.None, {
              description: `[${tag} | ${kindTag} | P${opt.priorityScore}${benchTag}] ${f.relativePath}:${f.range.start.line}`,
              tooltip: [
                `${tag} | ${kindTag} (Priority ${opt.priorityScore}/100, Category: ${opt.category})`,
                `Rationale: ${opt.rationale}`,
                opt.expectedComplexityDelta ? `Expected Delta: ${opt.expectedComplexityDelta}` : '',
                opt.correctnessStatus !== 'unverified'
                  ? `Correctness: ${opt.correctnessStatus.toUpperCase()}${opt.correctnessDetails ? ` — ${opt.correctnessDetails}` : ''}`
                  : '',
                opt.benchmark && opt.correctnessStatus !== 'failed'
                  ? `Benchmark: ${opt.benchmark.originalMedianMs.toFixed(2)} ms -> ${opt.benchmark.optimizedMedianMs.toFixed(2)} ms${
                      hasVerifiedSpeedup ? ` (${opt.benchmark.speedupFactor!.toFixed(2)}x)` : ''
                    }`
                  : '',
                caveats ? `Caveats: ${caveats}` : '',
                'Click to open side-by-side optimization diff review.',
              ]
                .filter(Boolean)
                .join('\n'),
              iconId:
                opt.correctnessStatus === 'passed'
                  ? 'verified'
                  : opt.correctnessStatus === 'failed'
                    ? 'error'
                    : opt.evidenceSource === 'profiler-confirmed'
                      ? 'flame'
                      : 'sparkle',
              command: {
                command: 'costlens.optimizeFunction',
                title: 'Optimize This Function',
                arguments: [f.id],
              },
            });
          }),
        })
      );
    }

    items.push(
      new DashboardItem('Actions', 'group', vscode.TreeItemCollapsibleState.Expanded, {
        iconId: 'play',
        children: [
          new DashboardItem('Scan Entire Project', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'search',
            command: {
              command: 'costlens.scanProject',
              title: 'Scan Entire Project',
            },
          }),
          new DashboardItem('Analyze Code', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'beaker',
            command: {
              command: 'costlens.analyzeProject',
              title: 'Analyze Code',
            },
          }),
          new DashboardItem('Generate Pre-Execution Report', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'file-text',
            command: {
              command: 'costlens.generatePreReport',
              title: 'Generate Pre-Execution Report',
            },
          }),
          new DashboardItem('Profile Runtime Cost', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'flame',
            command: {
              command: 'costlens.profileProject',
              title: 'Profile Runtime Cost',
            },
          }),
          new DashboardItem('Generate Post-Execution Report', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'graph',
            command: {
              command: 'costlens.generatePostReport',
              title: 'Generate Post-Execution Report',
            },
          }),
          new DashboardItem('Optimize Function (Diff Review)', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'wand',
            command: {
              command: 'costlens.optimizeFunction',
              title: 'Optimize This Function',
            },
          }),
          new DashboardItem('Verify & Benchmark Optimization', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'pulse',
            command: {
              command: 'costlens.benchmarkOptimization',
              title: 'Verify & Benchmark Optimization',
            },
          }),
          new DashboardItem('Generate Optimization Comparison Report (Report C)', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'diff',
            command: {
              command: 'costlens.generateComparisonReport',
              title: 'Generate Optimization Comparison Report (Report C)',
            },
          }),
          new DashboardItem('Export Report as PDF', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'file-pdf',
            command: {
              command: 'costlens.exportReportPdf',
              title: 'Export Report as PDF',
            },
          }),
          new DashboardItem('Check Environment & Dependencies', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'checklist',
            command: {
              command: 'costlens.checkEnvironment',
              title: 'Check Environment & Dependencies',
            },
          }),
          new DashboardItem('Configure Ignore Patterns', 'action', vscode.TreeItemCollapsibleState.None, {
            iconId: 'settings-gear',
            command: {
              command: 'costlens.openSettings',
              title: 'Configure Ignore Patterns',
            },
          }),
        ],
      })
    );

    return items;
  }
}

function buildConfigsGroup(summary: ProjectScanSummary): DashboardItem {
  const children =
    summary.detectedConfigs.length > 0
      ? summary.detectedConfigs.map(
          (cfg) =>
            new DashboardItem(cfg.relativePath, 'detail', vscode.TreeItemCollapsibleState.None, {
              description: cfg.kind,
              iconId: 'file-code',
            })
        )
      : [
          new DashboardItem('None detected', 'detail', vscode.TreeItemCollapsibleState.None, {
            iconId: 'dash',
          }),
        ];

  return new DashboardItem('Detected Configs', 'group', vscode.TreeItemCollapsibleState.Collapsed, {
    description: `${summary.detectedConfigs.length}`,
    iconId: 'gear',
    children,
  });
}

function buildDependenciesGroup(summary: ProjectScanSummary): DashboardItem {
  const children =
    summary.dependencies.length > 0
      ? summary.dependencies.map(
          (dep) =>
            new DashboardItem(dep.name, 'detail', vscode.TreeItemCollapsibleState.None, {
              description: `${dep.ecosystem} (${dep.sourceFile})`,
              iconId: 'package',
            })
        )
      : [
          new DashboardItem('None detected', 'detail', vscode.TreeItemCollapsibleState.None, {
            iconId: 'dash',
          }),
        ];

  return new DashboardItem('Dependencies', 'group', vscode.TreeItemCollapsibleState.Collapsed, {
    description: `${summary.dependencies.length}`,
    iconId: 'library',
    children,
  });
}

function formatLanguageMode(mode: ProjectScanSummary['languageMode']): string {
  switch (mode) {
    case 'python':
      return 'Python';
    case 'cpp':
      return 'C++';
    case 'mixed':
      return 'Python + C++';
    case 'none':
      return 'No Python/C++ files found';
  }
}

function formatScanStatus(snapshot: WorkspaceSnapshot): string {
  switch (snapshot.scanStatus) {
    case 'idle':
      return 'Ready to scan';
    case 'scanning':
      return 'Scanning...';
    case 'ready':
      return snapshot.scanSummary ? `Completed (${snapshot.scanSummary.durationMs} ms)` : 'Completed';
    case 'cancelled':
      return 'Cancelled';
    case 'error':
      return 'Error';
  }
}

function formatAnalysisStatus(status: WorkspaceSnapshot['analysisStatus']): string {
  switch (status) {
    case 'idle':
      return 'Not analyzed';
    case 'analyzing':
      return 'Analyzing...';
    case 'ready':
      return 'Completed';
    case 'error':
      return 'Error';
  }
}

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function formatProfilingStatus(snapshot: WorkspaceSnapshot): string {
  switch (snapshot.profilingStatus) {
    case 'not_run':
      return 'Not run';
    case 'running':
      return 'Running...';
    case 'completed':
      return snapshot.profilingSummary
        ? `Completed (${snapshot.profilingSummary.totalRunTimeMs.toFixed(1)} ms)`
        : 'Completed';
    case 'error':
      return 'Error';
  }
}

function formatBenchmarkStatus(snapshot: WorkspaceSnapshot): string {
  switch (snapshot.benchmarkStatus) {
    case 'not_run':
      return 'Not run';
    case 'running':
      return 'Benchmarking...';
    case 'completed':
      return snapshot.benchmarkSummary
        ? `Completed (${snapshot.benchmarkSummary.passedCount}/${snapshot.benchmarkSummary.totalEvaluated} passed)`
        : 'Completed';
    case 'error':
      return 'Error';
  }
}

export class FindingsTreeItem extends vscode.TreeItem {
  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly children: FindingsTreeItem[] = [],
    options?: {
      description?: string;
      tooltip?: string;
      iconId?: string;
      command?: vscode.Command;
      contextValue?: string;
    }
  ) {
    super(label, collapsibleState);
    this.description = options?.description;
    this.tooltip = options?.tooltip;
    this.command = options?.command;
    if (options?.contextValue) {
      this.contextValue = options.contextValue;
    }
    if (options?.iconId) {
      this.iconPath = new vscode.ThemeIcon(options.iconId);
    }
  }
}

export class FindingsTreeProvider implements vscode.TreeDataProvider<FindingsTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<FindingsTreeItem | undefined | void>();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  constructor(private readonly store: WorkspaceStateStore) {
    this.store.on('change', () => this.refresh());
  }

  public refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  public getTreeItem(element: FindingsTreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: FindingsTreeItem): FindingsTreeItem[] {
    if (element) {
      return element.children;
    }

    const snapshot = this.store.getSnapshot();
    const findings = snapshot.findings;

    if (findings.length === 0) {
      let hint = 'Run "CostLens: Scan Entire Project" or "CostLens: Analyze Code" to inspect your project.';
      if (snapshot.analysisStatus === 'ready') {
        hint = 'Static analysis completed with 0 cost findings.';
      } else if (snapshot.scanStatus === 'ready') {
        hint = 'Project scanned. Click "Analyze Code" to run static cost analysis.';
      }
      return [
        new FindingsTreeItem(hint, vscode.TreeItemCollapsibleState.None, [], {
          iconId: 'info',
        }),
      ];
    }

    const groups: Array<{ title: string; icon: string; items: CostFinding[] }> = [
      {
        title: 'Runtime-Confirmed Bottlenecks',
        icon: 'flame',
        items: findings.filter((f) => f.runtimeMetrics?.confirmedBottleneck === true),
      },
      {
        title: 'Critical & High Priority',
        icon: 'error',
        items: findings.filter((f) => f.severity === 'critical' || f.severity === 'high'),
      },
      {
        title: 'Medium Priority',
        icon: 'warning',
        items: findings.filter((f) => f.severity === 'medium'),
      },
      {
        title: 'Low Priority',
        icon: 'info',
        items: findings.filter((f) => f.severity === 'low'),
      },
      {
        title: 'Low Runtime Impact (Profiled)',
        icon: 'pass',
        items: findings.filter((f) => f.correlation?.status === 'low-runtime-impact'),
      },
      {
        title: 'Optimization Opportunities',
        icon: 'sparkle',
        items: [
          ...rankOptimizationFindings(findings),
          ...findings.filter((f) => !f.optimization && Boolean(f.suggestedImprovement)),
        ],
      },
    ];

    return groups
      .filter((g) => g.items.length > 0)
      .map(
        (g) =>
          new FindingsTreeItem(
            g.title,
            vscode.TreeItemCollapsibleState.Expanded,
            g.items.map((finding) => this.toFindingItem(finding)),
            {
              description: `${g.items.length}`,
              iconId: g.icon,
            }
          )
      );
  }

  private toFindingItem(finding: CostFinding): FindingsTreeItem {
    const location = `${finding.relativePath}:${finding.range.start.line}`;
    const complexity = finding.staticMetrics?.timeComplexity
      ? ` [Est. ${finding.staticMetrics.timeComplexity}]`
      : '';
    const runtimeTag = finding.runtimeMetrics
      ? ` [Measured: ${finding.runtimeMetrics.totalTimeMs?.toFixed(1) ?? '?'} ms, ${finding.runtimeMetrics.cpuPercent ?? '?'}% CPU${
          finding.runtimeMetrics.confirmedBottleneck ? ', Confirmed' : ''
        }]`
      : '';
    const corrNote = finding.correlation ? `\nCorrelation: ${finding.correlation.status} — ${finding.correlation.explanation}` : '';
    const opt = finding.optimization;
    const hasVerifiedSpeedup =
      opt !== undefined &&
      opt.correctnessStatus === 'passed' &&
      typeof opt.benchmark?.speedupFactor === 'number' &&
      Number.isFinite(opt.benchmark.speedupFactor);
    const benchBadge =
      opt && opt.correctnessStatus !== 'unverified'
        ? hasVerifiedSpeedup
          ? ` | ${opt.correctnessStatus.toUpperCase()} ${opt.benchmark!.speedupFactor!.toFixed(2)}x`
          : ` | ${opt.correctnessStatus.toUpperCase()}`
        : '';
    const optTag = opt
      ? ` [${opt.evidenceSource === 'profiler-confirmed' ? 'Profiler-Confirmed' : 'Static Estimate'} | ${
          opt.transformationKind === 'guidance-only' ? 'Guidance Only' : 'Code Transform'
        } | P${opt.priorityScore}${benchBadge}]`
      : '';
    const optNote = opt
      ? [
          `\nOptimization: ${opt.title} (${opt.category})`,
          `Rationale: ${opt.rationale}`,
          opt.behaviorPreservationNotes[0] ? `Behavior: ${opt.behaviorPreservationNotes[0]}` : '',
          opt.edgeCaseWarnings[0] ? `Caveat: ${opt.edgeCaseWarnings[0]}` : '',
          opt.correctnessStatus !== 'unverified'
            ? `Correctness: ${opt.correctnessStatus.toUpperCase()}${opt.correctnessDetails ? ` — ${opt.correctnessDetails}` : ''}`
            : '',
          opt.benchmark && opt.correctnessStatus !== 'failed'
            ? `Benchmark: ${opt.benchmark.originalMedianMs.toFixed(2)} ms -> ${opt.benchmark.optimizedMedianMs.toFixed(2)} ms${
                hasVerifiedSpeedup ? ` (${opt.benchmark.speedupFactor!.toFixed(2)}x)` : ''
              }`
            : '',
        ]
          .filter(Boolean)
          .join('\n')
      : '';

    return new FindingsTreeItem(
      finding.title,
      vscode.TreeItemCollapsibleState.None,
      [],
      {
        description: `${location}${complexity}${runtimeTag}${optTag}`,
        tooltip: `${finding.explanation}${corrNote}${optNote}\n\nLocation: ${location}\nTool: ${finding.sourceTool}`,
        iconId: finding.runtimeMetrics?.confirmedBottleneck ? 'flame' : opt ? 'sparkle' : 'symbol-method',
        contextValue: opt ? 'costlens.optimizableFinding' : undefined,
        command: {
          command: 'costlens.openFileLocation',
          title: 'Open Source Location',
          arguments: [finding.filePath, finding.range],
        },
      }
    );
  }
}
