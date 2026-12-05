import * as fs from 'fs';
import * as path from 'path';
import { runProcess } from '../security/processRunner';
import { isWindows } from '../utils/platform';

export interface PythonCommandSpec {
  command: string;
  prefixArgs: string[];
  displayPath: string;
  executablePath: string;
  version: string;
}

export interface ToolProbeStatus {
  available: boolean;
  version?: string;
  /** Interpreter that provides this tool (may differ from project venv). */
  python?: PythonCommandSpec;
  installHint?: string;
  reason?: string;
}

export interface PythonToolchainStatus {
  python: PythonCommandSpec | null;
  radon: ToolProbeStatus;
  scalene: ToolProbeStatus;
  limitations: string[];
}

async function probePythonCandidate(
  command: string,
  prefixArgs: string[],
  timeoutMs: number
): Promise<PythonCommandSpec | null> {
  try {
    const res = await runProcess(
      command,
      [
        ...prefixArgs,
        '-c',
        'import json, sys; print(json.dumps({"version": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}", "executable": sys.executable}))',
      ],
      { timeoutMs: Math.min(timeoutMs, 5000) }
    );
    if (res.exitCode !== 0 || res.timedOut) {
      return null;
    }
    const parsed = JSON.parse(res.stdout.trim()) as { version?: string; executable?: string };
    const version = parsed.version ?? '';
    if (!/^\d+\.\d+\.\d+/.test(version)) {
      return null;
    }
    const executablePath = parsed.executable ? path.resolve(parsed.executable) : command;
    return {
      command,
      prefixArgs,
      displayPath: prefixArgs.length > 0 ? `${command} ${prefixArgs.join(' ')}` : command,
      executablePath,
      version,
    };
  } catch {
    return null;
  }
}

async function probeRadonOnInterpreter(
  python: PythonCommandSpec,
  timeoutMs: number
): Promise<{ available: boolean; version?: string; reason?: string }> {
  try {
    const radonProbe = await runProcess(
      python.command,
      [
        ...python.prefixArgs,
        '-c',
        'import json, radon; print(json.dumps({"version": getattr(radon, "__version__", "unknown")}))',
      ],
      { timeoutMs: Math.min(timeoutMs, 5000) }
    );
    if (radonProbe.exitCode === 0) {
      const parsed = JSON.parse(radonProbe.stdout.trim()) as { version?: string };
      return {
        available: true,
        version: parsed.version ?? 'unknown',
      };
    }
    return {
      available: false,
      reason: 'Radon package is not installed in this Python environment.',
    };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probeScaleneOnInterpreter(
  python: PythonCommandSpec,
  timeoutMs: number
): Promise<{ available: boolean; version?: string; reason?: string }> {
  try {
    const scaleneProbe = await runProcess(
      python.command,
      [
        ...python.prefixArgs,
        '-c',
        'import importlib.metadata, importlib.util, json; spec = importlib.util.find_spec("scalene"); assert spec is not None; ver = "unknown";\ntry:\n ver = importlib.metadata.version("scalene")\nexcept Exception:\n pass\nprint(json.dumps({"version": ver}))',
      ],
      { timeoutMs: Math.min(timeoutMs, 5000) }
    );
    if (scaleneProbe.exitCode === 0 && scaleneProbe.stdout.trim()) {
      const parsed = JSON.parse(scaleneProbe.stdout.trim()) as { version?: string };
      return {
        available: true,
        version: parsed.version ?? 'unknown',
      };
    }
    return {
      available: false,
      reason: 'Scalene package is not installed in this Python environment.',
    };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function getLocalVenvCandidates(rootPath: string): string[] {
  const venvNames = ['.venv', 'venv', 'env'];
  const candidates: string[] = [];
  for (const name of venvNames) {
    const binPath = isWindows()
      ? path.join(rootPath, name, 'Scripts', 'python.exe')
      : path.join(rootPath, name, 'bin', 'python');
    candidates.push(binPath);
  }
  return candidates;
}

function dedupeKeyForExecutable(executablePath: string): string {
  return isWindows() ? executablePath.toLowerCase() : executablePath;
}

/**
 * Discovers the primary Python 3 interpreter (configured path -> project venv -> system Python)
 * and resolves optional static analysis tools across fallback interpreters if missing from the venv.
 */
export async function detectPythonToolchain(options: {
  rootPath: string;
  configuredPythonPath?: string;
  timeoutMs?: number;
}): Promise<PythonToolchainStatus> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const limitations: string[] = [];
  const rawCandidates: Array<{ command: string; prefixArgs: string[] }> = [];

  if (options.configuredPythonPath && options.configuredPythonPath.trim().length > 0) {
    rawCandidates.push({ command: options.configuredPythonPath.trim(), prefixArgs: [] });
  }

  for (const venvPython of getLocalVenvCandidates(options.rootPath)) {
    if (fs.existsSync(venvPython)) {
      rawCandidates.push({ command: venvPython, prefixArgs: [] });
    }
  }

  if (isWindows()) {
    rawCandidates.push({ command: 'python', prefixArgs: [] });
    rawCandidates.push({ command: 'py', prefixArgs: ['-3'] });
    rawCandidates.push({ command: 'python3', prefixArgs: [] });
  } else {
    rawCandidates.push({ command: 'python3', prefixArgs: [] });
    rawCandidates.push({ command: 'python', prefixArgs: [] });
  }

  let python: PythonCommandSpec | null = null;
  let primaryCandidateIndex = -1;
  for (let i = 0; i < rawCandidates.length; i++) {
    const found = await probePythonCandidate(
      rawCandidates[i].command,
      rawCandidates[i].prefixArgs,
      timeoutMs
    );
    if (found) {
      python = found;
      primaryCandidateIndex = i;
      break;
    }
  }

  if (!python) {
    limitations.push('Python interpreter was not found. Configure `costlens.pythonPath` or install Python 3.10+.');
    return {
      python: null,
      radon: {
        available: false,
        installHint: 'Install Python 3.10+ and run: pip install radon',
        reason: 'Python interpreter unavailable.',
      },
      scalene: {
        available: false,
        installHint: 'Install Python 3.10+ and run: pip install scalene',
        reason: 'Python interpreter unavailable.',
      },
      limitations,
    };
  }

  const [majorStr, minorStr] = python.version.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  if (major < 3 || (major === 3 && minor < 10)) {
    limitations.push(
      `Python ${python.version} detected; Python 3.10+ is recommended for complete AST end-position accuracy.`
    );
  }

  // Probe Radon and Scalene on primary Python first (fast path)
  const [primaryRadon, primaryScalene] = await Promise.all([
    probeRadonOnInterpreter(python, timeoutMs),
    probeScaleneOnInterpreter(python, timeoutMs),
  ]);

  let radonStatus: ToolProbeStatus | undefined;
  let scaleneStatus: ToolProbeStatus | undefined;

  if (primaryRadon.available) {
    radonStatus = {
      available: true,
      version: primaryRadon.version,
      python,
    };
  }
  if (primaryScalene.available) {
    scaleneStatus = {
      available: true,
      version: primaryScalene.version,
      python,
      reason: isWindows()
        ? 'Scalene detected on Windows (CPU/memory sampling may be partial; CostLens automatically supplements/falls back to cProfile + tracemalloc).'
        : undefined,
    };
  }

  if (!radonStatus || !scaleneStatus) {
    // Only probe remaining interpreters if primary Python lacks Radon or Scalene
    const remainingCandidates = rawCandidates.slice(primaryCandidateIndex + 1);
    const probedFallbacks = await Promise.all(
      remainingCandidates.map((c) => probePythonCandidate(c.command, c.prefixArgs, timeoutMs))
    );

    const seen = new Set<string>([dedupeKeyForExecutable(python.executablePath)]);
    const uniqueFallbacks: PythonCommandSpec[] = [];
    for (const fb of probedFallbacks) {
      if (!fb) {
        continue;
      }
      const key = dedupeKeyForExecutable(fb.executablePath);
      if (!seen.has(key)) {
        seen.add(key);
        uniqueFallbacks.push(fb);
      }
    }

    for (const fb of uniqueFallbacks) {
      if (!radonStatus) {
        const probe = await probeRadonOnInterpreter(fb, timeoutMs);
        if (probe.available) {
          radonStatus = {
            available: true,
            version: probe.version,
            python: fb,
            reason: `Resolved from fallback Python (${fb.executablePath}) since not installed in ${python.executablePath}.`,
          };
        }
      }
      if (!scaleneStatus) {
        const probe = await probeScaleneOnInterpreter(fb, timeoutMs);
        if (probe.available) {
          scaleneStatus = {
            available: true,
            version: probe.version,
            python: fb,
            reason: `Resolved from fallback Python (${fb.executablePath}) since not installed in ${python.executablePath}.`,
          };
        }
      }
      if (radonStatus && scaleneStatus) {
        break;
      }
    }
  }

  if (!radonStatus) {
    const installHint = `${python.displayPath} -m pip install radon`;
    radonStatus = {
      available: false,
      installHint,
      reason: 'Radon package is not installed in any detected Python environment.',
    };
    limitations.push(
      `Radon is not installed (${installHint}). Cyclomatic complexity and Halstead metrics were skipped; AST static pattern analysis ran normally.`
    );
  }

  if (!scaleneStatus) {
    const installHint = `${python.displayPath} -m pip install scalene`;
    scaleneStatus = {
      available: false,
      installHint,
      reason: 'Scalene is not installed; CostLens will use built-in cProfile + tracemalloc + timeit profiling.',
    };
  }

  return {
    python,
    radon: radonStatus,
    scalene: scaleneStatus,
    limitations,
  };
}
