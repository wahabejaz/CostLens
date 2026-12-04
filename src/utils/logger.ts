export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, err?: unknown): void;
}

export class MemoryLogger implements Logger {
  public readonly entries: Array<{ level: 'info' | 'warn' | 'error'; message: string }> = [];

  info(message: string): void {
    this.entries.push({ level: 'info', message });
  }

  warn(message: string): void {
    this.entries.push({ level: 'warn', message });
  }

  error(message: string, err?: unknown): void {
    const suffix = err instanceof Error ? `: ${err.message}` : err ? `: ${String(err)}` : '';
    this.entries.push({ level: 'error', message: `${message}${suffix}` });
  }
}
