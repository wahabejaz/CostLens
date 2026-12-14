import { ChildProcess, spawn } from 'child_process';

export interface ProcessRunOptions {
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  stdinData?: string;
}

export interface ProcessRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  durationMs: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 5 * 1024 * 1024; // 5 MiB

/**
 * Terminates a child process and, on Windows, attempts a recursive process-tree
 * kill using `taskkill /T /F` (`shell: false`) with safe async error fallback.
 */
export function terminateChildProcess(
  child: Pick<ChildProcess, 'pid' | 'killed' | 'kill'> & { exitCode?: number | null },
  options?: {
    platform?: NodeJS.Platform;
    spawnFn?: typeof spawn;
  }
): void {
  if (child.killed || child.exitCode != null) {
    return;
  }

  const platform = options?.platform ?? process.platform;
  const spawnFn = options?.spawnFn ?? spawn;

  const fallbackKill = () => {
    if (!child.killed && child.exitCode == null) {
      try {
        child.kill();
      } catch {
        // Ignore already-exited child
      }
    }
  };

  if (platform === 'win32' && child.pid) {
    try {
      const killer = spawnFn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', fallbackKill);
      killer.on('exit', (code) => {
        if (code !== null && code !== 0) {
          fallbackKill();
        }
      });
      killer.unref();
    } catch {
      fallbackKill();
    }
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already-exited child
    }
  }

  setTimeout(() => {
    if (!child.killed && child.exitCode == null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child
      }
    }
  }, 1000).unref();
}

/**
 * Executes an external command safely without invoking a shell (`shell: false`),
 * enforcing timeouts, output bounds, and cancellation signals.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: ProcessRunOptions = {}
): Promise<ProcessRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const startTime = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let truncated = false;
    let totalBytes = 0;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      windowsHide: true,
    });

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const terminateChild = () => {
      terminateChildProcess(child);
    };

    const onAbort = () => {
      cancelled = true;
      terminateChild();
    };

    if (options.signal) {
      if (options.signal.aborted) {
        cancelled = true;
        terminateChild();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          terminateChild();
        }, timeoutMs)
      : undefined;

    const appendChunk = (target: Buffer[], chunk: Buffer) => {
      if (truncated) {
        return;
      }
      if (totalBytes + chunk.length > maxOutputBytes) {
        const remaining = Math.max(0, maxOutputBytes - totalBytes);
        if (remaining > 0) {
          target.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        terminateChild();
        return;
      }
      target.push(chunk);
      totalBytes += chunk.length;
    };

    child.stdout.on('data', (chunk: Buffer) => appendChunk(stdoutChunks, chunk));
    child.stderr.on('data', (chunk: Buffer) => appendChunk(stderrChunks, chunk));

    child.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        cancelled,
        truncated,
        durationMs: Date.now() - startTime,
      });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if child process exits before consuming stdin
    });

    if (options.stdinData !== undefined) {
      child.stdin.write(options.stdinData);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}
