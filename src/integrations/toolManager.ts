import * as fs from 'fs';
import * as path from 'path';
import { runProcess } from '../security/processRunner';
import { isWindows } from '../utils/platform';

export interface PythonCommandSpec {
  command: string;
  prefixArgs: string[];
  displayPath: string;
  version: string;
}

export interface ToolProbeStatus {
  available: boolean;
  version?: string;
  installHint?: string;
  reason?: string;
}

export interface PythonToolchainStatus {
  python: PythonCommandSpec | null;
  radon: ToolProbeStatus;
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
      [...prefixArgs, '-c', 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")'],
      { timeoutMs: Math.min(timeoutMs, 5000) }
    );
    if (res.exitCode !== 0 || res.timedOut) {
      return null;
    }
    const version = res.stdout.trim();
    if (!/^\d+\.\d+\.\d+/.test(version)) {
      return null;
    }
    return {
      command,
      prefixArgs,
      displayPath: prefixArgs.length > 0 ? `${command} ${prefixArgs.join(' ')}` : command,
      version,
    };
  } catch {
    return null;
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

/**
 * Discovers an available Python 3 interpreter and checks optional static/profiling packages.
 */
export async function detectPythonToolchain(options: {
  rootPath: string;
  configuredPythonPath?: string;
  timeoutMs?: number;
}): Promise<PythonToolchainStatus> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const limitations: string[] = [];
  const candidates: Array<{ command: string; prefixArgs: string[] }> = [];

  if (options.configuredPythonPath && options.configuredPythonPath.trim().length > 0) {
    candidates.push({ command: options.configuredPythonPath.trim(), prefixArgs: [] });
  }

  for (const venvPython of getLocalVenvCandidates(options.rootPath)) {
    if (fs.existsSync(venvPython)) {
      candidates.push({ command: venvPython, prefixArgs: [] });
    }
  }

  if (isWindows()) {
    candidates.push({ command: 'python', prefixArgs: [] });
    candidates.push({ command: 'py', prefixArgs: ['-3'] });
    candidates.push({ command: 'python3', prefixArgs: [] });
  } else {
    candidates.push({ command: 'python3', prefixArgs: [] });
    candidates.push({ command: 'python', prefixArgs: [] });
  }

  let python: PythonCommandSpec | null = null;
  for (const candidate of candidates) {
    const found = await probePythonCandidate(candidate.command, candidate.prefixArgs, timeoutMs);
    if (found) {
      python = found;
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

  // Probe Radon
  let radonStatus: ToolProbeStatus;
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
      radonStatus = {
        available: true,
        version: parsed.version ?? 'unknown',
      };
    } else {
      radonStatus = {
        available: false,
        installHint: `${python.displayPath} -m pip install radon`,
        reason: 'Radon package is not installed in the active Python environment.',
      };
      limitations.push(
        `Radon is not installed (${radonStatus.installHint}). Cyclomatic complexity and Halstead metrics were skipped; AST static pattern analysis ran normally.`
      );
    }
  } catch (err) {
    radonStatus = {
      available: false,
      installHint: `${python.displayPath} -m pip install radon`,
      reason: err instanceof Error ? err.message : String(err),
    };
    limitations.push('Radon availability check failed; cyclomatic complexity and Halstead metrics were skipped.');
  }

  return {
    python,
    radon: radonStatus,
    limitations,
  };
}
