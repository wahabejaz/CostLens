import { EventEmitter } from 'events';
import { CostFinding, ProjectScanSummary } from '../core/findings';

export type ScanStatus = 'idle' | 'scanning' | 'ready' | 'cancelled' | 'error';
export type ProfilingStatus = 'not_run' | 'running' | 'completed' | 'error';

export interface WorkspaceSnapshot {
  scanStatus: ScanStatus;
  profilingStatus: ProfilingStatus;
  lastError?: string;
  scanSummary?: ProjectScanSummary;
  findings: CostFinding[];
}

/**
 * Holds session-level CostLens state and notifies UI providers on updates.
 */
export class WorkspaceStateStore extends EventEmitter {
  private state: WorkspaceSnapshot = {
    scanStatus: 'idle',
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

  public setFindings(findings: CostFinding[]): void {
    this.state = {
      ...this.state,
      findings,
    };
    this.emit('change', this.state);
  }

  public clear(): void {
    this.state = {
      scanStatus: 'idle',
      profilingStatus: 'not_run',
      findings: [],
      scanSummary: undefined,
      lastError: undefined,
    };
    this.emit('change', this.state);
  }
}
