import { EventEmitter } from 'events';
import {
  BenchmarkComparisonEntry,
  BenchmarkRunSummary,
  CostFinding,
  OptimizationEditPreview,
  OptimizationSuggestion,
  OptimizationTransformationKind,
  ProjectScanSummary,
  RuntimeProfilingSummary,
  StaticAnalysisSummary,
} from '../core/findings';
import { CppToolchainStatus, PythonToolchainStatus } from '../integrations/toolManager';

export type ScanStatus = 'idle' | 'scanning' | 'ready' | 'cancelled' | 'error';
export type AnalysisStatus = 'idle' | 'analyzing' | 'ready' | 'error';
export type ProfilingStatus = 'not_run' | 'running' | 'completed' | 'error';
export type BenchmarkStatus = 'not_run' | 'running' | 'completed' | 'error';

export interface WorkspaceSnapshot {
  scanStatus: ScanStatus;
  analysisStatus: AnalysisStatus;
  profilingStatus: ProfilingStatus;
  benchmarkStatus: BenchmarkStatus;
  lastError?: string;
  scanSummary?: ProjectScanSummary;
  analysisSummary?: StaticAnalysisSummary;
  profilingSummary?: RuntimeProfilingSummary;
  benchmarkSummary?: BenchmarkRunSummary;
  pythonToolchain?: PythonToolchainStatus;
  cppToolchain?: CppToolchainStatus;
  findings: CostFinding[];
}

/**
 * Holds session-level CostLens state and notifies UI providers on updates.
 */
export class WorkspaceStateStore extends EventEmitter {
  private state: WorkspaceSnapshot = {
    scanStatus: 'idle',
    analysisStatus: 'idle',
    profilingStatus: 'not_run',
    benchmarkStatus: 'not_run',
    findings: [],
  };

  public getSnapshot(): WorkspaceSnapshot {
    return this.state;
  }

  public isOperationInProgress(): string | undefined {
    if (this.state.scanStatus === 'scanning') {
      return 'project scan';
    }
    if (this.state.analysisStatus === 'analyzing') {
      return 'static analysis';
    }
    if (this.state.profilingStatus === 'running') {
      return 'runtime profiling run';
    }
    if (this.state.benchmarkStatus === 'running') {
      return 'benchmark verification';
    }
    return undefined;
  }

  public setScanning(): void {
    this.state = {
      ...this.state,
      scanStatus: 'scanning',
      lastError: undefined,
    };
    this.emit('change', this.state);
  }

  public setScanResult(summary: ProjectScanSummary): void {
    this.state = {
      ...this.state,
      scanStatus: summary.cancelled ? 'cancelled' : 'ready',
      lastError: undefined,
      scanSummary: summary,
    };
    this.emit('change', this.state);
  }

  public setScanError(message: string): void {
    this.state = {
      ...this.state,
      scanStatus: 'error',
      lastError: message,
    };
    this.emit('change', this.state);
  }

  public setAnalyzing(): void {
    this.state = {
      ...this.state,
      analysisStatus: 'analyzing',
      lastError: undefined,
    };
    this.emit('change', this.state);
  }

  public setAnalysisResult(
    analysisSummary: StaticAnalysisSummary,
    findings: CostFinding[],
    pythonToolchain?: PythonToolchainStatus,
    cppToolchain?: CppToolchainStatus
  ): void {
    this.state = {
      ...this.state,
      analysisStatus: 'ready',
      lastError: undefined,
      analysisSummary,
      findings,
      pythonToolchain: pythonToolchain ?? this.state.pythonToolchain,
      cppToolchain: cppToolchain ?? this.state.cppToolchain,
    };
    this.emit('change', this.state);
  }

  public setAnalysisError(message: string): void {
    this.state = {
      ...this.state,
      analysisStatus: 'error',
      lastError: message,
    };
    this.emit('change', this.state);
  }

  public setAnalysisCancelled(): void {
    this.state = {
      ...this.state,
      analysisStatus: this.state.analysisSummary ? 'ready' : 'idle',
      lastError: undefined,
    };
    this.emit('change', this.state);
  }

  public setToolchains(
    pythonToolchain: PythonToolchainStatus,
    cppToolchain: CppToolchainStatus
  ): void {
    this.state = {
      ...this.state,
      pythonToolchain,
      cppToolchain,
    };
    this.emit('change', this.state);
  }

  public setFindings(findings: CostFinding[]): void {
    this.state = {
      ...this.state,
      findings,
    };
    this.emit('change', this.state);
  }

  public setProfiling(): void {
    this.state = {
      ...this.state,
      profilingStatus: 'running',
      lastError: undefined,
    };
    this.emit('change', this.state);
  }

  public setProfilingResult(
    profilingSummary: RuntimeProfilingSummary,
    findings: CostFinding[],
    pythonToolchain?: PythonToolchainStatus,
    cppToolchain?: CppToolchainStatus
  ): void {
    this.state = {
      ...this.state,
      profilingStatus: 'completed',
      lastError: undefined,
      profilingSummary,
      findings,
      pythonToolchain: pythonToolchain ?? this.state.pythonToolchain,
      cppToolchain: cppToolchain ?? this.state.cppToolchain,
    };
    this.emit('change', this.state);
  }

  public setProfilingError(message: string): void {
    this.state = {
      ...this.state,
      profilingStatus: 'error',
      lastError: message,
    };
    this.emit('change', this.state);
  }

  public setBenchmarking(): void {
    this.state = {
      ...this.state,
      benchmarkStatus: 'running',
      lastError: undefined,
    };
    this.emit('change', this.state);
  }

  public setBenchmarkResult(
    benchmarkSummary: BenchmarkRunSummary,
    findings?: CostFinding[],
    pythonToolchain?: PythonToolchainStatus,
    cppToolchain?: CppToolchainStatus
  ): void {
    this.state = {
      ...this.state,
      benchmarkStatus: 'completed',
      lastError: undefined,
      benchmarkSummary,
      findings: findings ?? this.state.findings,
      pythonToolchain: pythonToolchain ?? this.state.pythonToolchain,
      cppToolchain: cppToolchain ?? this.state.cppToolchain,
    };
    this.emit('change', this.state);
  }

  public recordFindingBenchmark(
    findingId: string,
    patch: Pick<
      OptimizationSuggestion,
      'correctnessStatus' | 'correctnessDetails' | 'benchmark' | 'candidateCode'
    >,
    entry: BenchmarkComparisonEntry,
    summaryMeta: {
      durationMs: number;
      entryRelativePath?: string;
      runs: number;
      warmupRuns: number;
      environment: BenchmarkRunSummary['environment'];
      limitations: string[];
    }
  ): void {
    const updatedFindings = this.state.findings.map((f) => {
      if (f.id !== findingId || !f.optimization) {
        return f;
      }
      return {
        ...f,
        optimization: {
          ...f.optimization,
          correctnessStatus: patch.correctnessStatus,
          correctnessDetails: patch.correctnessDetails,
          benchmark: patch.benchmark,
          candidateCode: patch.candidateCode ?? f.optimization.candidateCode,
        },
      };
    });

    const prevEntries = this.state.benchmarkSummary?.entries ?? [];
    const entries = [
      ...prevEntries.filter((e) => e.findingId !== findingId),
      entry,
    ];
    const passedCount = entries.filter((e) => e.correctnessStatus === 'passed').length;
    const failedCount = entries.filter((e) => e.correctnessStatus === 'failed').length;
    const inconclusiveCount = entries.filter((e) => e.correctnessStatus === 'inconclusive').length;
    const improvedCount = entries.filter(
      (e) =>
        e.correctnessStatus === 'passed' &&
        typeof e.benchmark?.speedupFactor === 'number' &&
        Number.isFinite(e.benchmark.speedupFactor) &&
        e.benchmark.speedupFactor > 1.05
    ).length;
    const regressedCount = entries.filter(
      (e) =>
        e.correctnessStatus === 'passed' &&
        typeof e.benchmark?.speedupFactor === 'number' &&
        Number.isFinite(e.benchmark.speedupFactor) &&
        e.benchmark.speedupFactor < 0.95
    ).length;

    const mergedLimitations = Array.from(
      new Set([
        ...(this.state.benchmarkSummary?.limitations ?? []),
        ...summaryMeta.limitations,
      ])
    );

    const benchmarkSummary: BenchmarkRunSummary = {
      benchmarkedAt: new Date().toISOString(),
      durationMs: summaryMeta.durationMs,
      entryRelativePath: summaryMeta.entryRelativePath ?? this.state.benchmarkSummary?.entryRelativePath,
      runs: summaryMeta.runs,
      warmupRuns: summaryMeta.warmupRuns,
      totalEvaluated: entries.length,
      passedCount,
      failedCount,
      inconclusiveCount,
      improvedCount,
      regressedCount,
      entries,
      environment: summaryMeta.environment,
      limitations: mergedLimitations,
    };

    this.state = {
      ...this.state,
      benchmarkStatus: 'completed',
      lastError: undefined,
      benchmarkSummary,
      findings: updatedFindings,
    };
    this.emit('change', this.state);
  }

  public markOptimizationAccepted(findingId: string): void {
    const summary = this.state.benchmarkSummary;
    if (!summary) {
      return;
    }
    const entries = summary.entries.map((e) =>
      e.findingId === findingId ? { ...e, accepted: true } : e
    );
    this.state = {
      ...this.state,
      benchmarkSummary: {
        ...summary,
        entries,
      },
    };
    this.emit('change', this.state);
  }

  /**
   * Stores a developer-edited optimization candidate and resets stale
   * correctness/benchmark state so Phase 5 verification reflects the edited code.
   */
  public updateOptimizationCandidate(
    findingId: string,
    patch: {
      candidateCode: string;
      candidateFilePath?: string;
      editPreview: OptimizationEditPreview;
      transformationKind?: OptimizationTransformationKind;
    }
  ): void {
    const updatedFindings = this.state.findings.map((f) => {
      if (f.id !== findingId || !f.optimization) {
        return f;
      }
      return {
        ...f,
        optimization: {
          ...f.optimization,
          candidateCode: patch.candidateCode,
          candidateFilePath: patch.candidateFilePath ?? f.optimization.candidateFilePath,
          editPreview: patch.editPreview,
          transformationKind: patch.transformationKind ?? 'code-transformation',
          correctnessStatus: 'unverified' as const,
          correctnessDetails:
            'Candidate edited by developer; run Verify & Benchmark or inspect diff before applying.',
          benchmark: undefined,
        },
      };
    });

    this.state = {
      ...this.state,
      findings: updatedFindings,
    };
    this.emit('change', this.state);
  }

  public setBenchmarkError(message: string): void {
    this.state = {
      ...this.state,
      benchmarkStatus: 'error',
      lastError: message,
    };
    this.emit('change', this.state);
  }

  public clear(): void {
    this.state = {
      scanStatus: 'idle',
      analysisStatus: 'idle',
      profilingStatus: 'not_run',
      benchmarkStatus: 'not_run',
      findings: [],
      scanSummary: undefined,
      analysisSummary: undefined,
      profilingSummary: undefined,
      benchmarkSummary: undefined,
      pythonToolchain: undefined,
      cppToolchain: undefined,
      lastError: undefined,
    };
    this.emit('change', this.state);
  }
}
