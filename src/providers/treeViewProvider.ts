import * as vscode from 'vscode';
import { CostFinding, ProjectScanSummary } from '../core/findings';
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
      new DashboardItem('Findings', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: `${snapshot.findings.length}`,
        iconId: 'warning',
      }),
      new DashboardItem('Profiling Status', 'metric', vscode.TreeItemCollapsibleState.None, {
        description: formatProfilingStatus(snapshot.profilingStatus),
        iconId: 'dashboard',
      }),
    ];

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

function formatProfilingStatus(status: WorkspaceSnapshot['profilingStatus']): string {
  switch (status) {
    case 'not_run':
      return 'Not run (Phase 3)';
    case 'running':
      return 'Running...';
    case 'completed':
      return 'Completed';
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
    }
  ) {
    super(label, collapsibleState);
    this.description = options?.description;
    this.tooltip = options?.tooltip;
    this.command = options?.command;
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
      const hint =
        snapshot.scanStatus === 'ready'
          ? 'Project scanned. Static cost analyzer will populate findings in Phase 2.'
          : 'Run "CostLens: Scan Entire Project" to inspect your project.';
      return [
        new FindingsTreeItem(hint, vscode.TreeItemCollapsibleState.None, [], {
          iconId: 'info',
        }),
      ];
    }

    const groups: Array<{ title: string; icon: string; items: CostFinding[] }> = [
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
        title: 'Runtime-Confirmed Bottlenecks',
        icon: 'flame',
        items: findings.filter((f) => f.runtimeMetrics?.confirmedBottleneck === true),
      },
      {
        title: 'Optimization Opportunities',
        icon: 'sparkle',
        items: findings.filter((f) => Boolean(f.suggestedImprovement || f.optimization)),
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
      ? ` [${finding.staticMetrics.timeComplexity}]`
      : '';
    return new FindingsTreeItem(
      finding.title,
      vscode.TreeItemCollapsibleState.None,
      [],
      {
        description: `${location}${complexity}`,
        tooltip: `${finding.explanation}\n\nLocation: ${location}\nTool: ${finding.sourceTool}`,
        iconId: finding.runtimeMetrics?.confirmedBottleneck ? 'flame' : 'symbol-method',
        command: {
          command: 'costlens.openFileLocation',
          title: 'Open Source Location',
          arguments: [finding.filePath, finding.range],
        },
      }
    );
  }
}
