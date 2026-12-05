import { EventEmitter } from 'events';
import {
  CostFinding,
  ProjectScanSummary,
  RuntimeProfilingSummary,
  StaticAnalysisSummary,
} from '../core/findings';
import { PythonToolchainStatus } from '../integrations/toolManager';

export type ScanStatus = 'idle' | 'scanning' | 'ready' | 'cancelled' | 'error';
export type AnalysisStatus = 'idle' | 'analyzing' | 'ready' | 'error';
export type ProfilingStatus = 'not_run' | 'running' | 'completed' | 'error';

export interface WorkspaceSnapshot {
  scanStatus: ScanStatus;
  analysisStatus: AnalysisStatus;
  profilingStatus: ProfilingStatus;
  lastError?: string;
  scanSummary?: ProjectScanSummary;
  analysisSummary?: StaticAnalysisSummary;
  profilingSummary?: RuntimeProfilingSummary;
  pythonToolchain?: PythonToolchainStatus;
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
    findings: [],
  };

  public getSnapshot(): WorkspaceSnapshot {
    return this.state;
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
    pythonToolchain?: PythonToolchainStatus
  ): void {
    this.state = {
      ...this.state,
      analysisStatus: 'ready',
      lastError: undefined,
      analysisSummary,
      findings,
      pythonToolchain: pythonToolchain ?? this.state.pythonToolchain,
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
    pythonToolchain?: PythonToolchainStatus
  ): void {
    this.state = {
      ...this.state,
      profilingStatus: 'completed',
      lastError: undefined,
      profilingSummary,
      findings,
      pythonToolchain: pythonToolchain ?? this.state.pythonToolchain,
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

  public clear(): void {
    this.state = {
      scanStatus: 'idle',
      analysisStatus: 'idle',
      profilingStatus: 'not_run',
      findings: [],
      scanSummary: undefined,
      analysisSummary: undefined,
      profilingSummary: undefined,
      pythonToolchain: undefined,
      lastError: undefined,
    };
    this.emit('change', this.state);
  }
}
