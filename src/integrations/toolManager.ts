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

export interface CppCompilerSpec {
  kind: 'clang++' | 'g++' | 'cl';
  command: string;
  displayPath: string;
  version: string;
}

export interface CppToolStatus {
  available: boolean;
  command?: string;
  version?: string;
  useWsl?: boolean;
  includeDirs?: string[];
  libraryDirs?: string[];
  libraries?: string[];
  installHint?: string;
  reason?: string;
}

export interface CppToolchainStatus {
  compiler: CppCompilerSpec | null;
  clangAst: CppToolStatus;
  clangTidy: CppToolStatus;
  callgrind: CppToolStatus;
  googleBenchmark: CppToolStatus;
  compileCommandsPath?: string;
  limitations: string[];
}

async function probeBinaryVersion(
  command: string,
  args: readonly string[],
  timeoutMs: number
): Promise<{ ok: boolean; output: string }> {
  try {
    const res = await runProcess(command, args, {
      timeoutMs: Math.min(timeoutMs, 5000),
    });
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    return {
      ok: res.exitCode === 0 && !res.timedOut,
      output: combined,
    };
  } catch {
    return { ok: false, output: '' };
  }
}

function extractVersionString(output: string): string {
  const match = /\b(\d+\.\d+(?:\.\d+)?)\b/.exec(output);
  return match ? match[1] : 'unknown';
}

function discoverVisualStudioBinaries(): {
  clPaths: string[];
  clangTidyPaths: string[];
} {
  const clPaths: string[] = [];
  const clangTidyPaths: string[] = [];
  if (!isWindows()) {
    return { clPaths, clangTidyPaths };
  }

  const vsRoots = [
    'C:\\Program Files (x86)\\Microsoft Visual Studio',
    'C:\\Program Files\\Microsoft Visual Studio',
  ];
  const years = ['2022', '2019'];
  const editions = ['BuildTools', 'Community', 'Professional', 'Enterprise'];

  for (const root of vsRoots) {
    for (const year of years) {
      for (const ed of editions) {
        const vcTools = path.join(root, year, ed, 'VC', 'Tools');
        const msvcDir = path.join(vcTools, 'MSVC');
        if (fs.existsSync(msvcDir)) {
          try {
            const versions = fs.readdirSync(msvcDir).sort().reverse();
            for (const ver of versions) {
              const cl = path.join(msvcDir, ver, 'bin', 'Hostx64', 'x64', 'cl.exe');
              if (fs.existsSync(cl)) {
                clPaths.push(cl);
              }
            }
          } catch {
            // Ignore unreadable VS folder
          }
        }
        const llvmTidyX64 = path.join(vcTools, 'Llvm', 'x64', 'bin', 'clang-tidy.exe');
        if (fs.existsSync(llvmTidyX64)) {
          clangTidyPaths.push(llvmTidyX64);
        }
        const llvmTidy = path.join(vcTools, 'Llvm', 'bin', 'clang-tidy.exe');
        if (fs.existsSync(llvmTidy)) {
          clangTidyPaths.push(llvmTidy);
        }
      }
    }
  }

  return { clPaths, clangTidyPaths };
}

function getCompilerPathCandidates(configuredPath?: string): Array<{
  kind: CppCompilerSpec['kind'];
  command: string;
}> {
  const candidates: Array<{ kind: CppCompilerSpec['kind']; command: string }> = [];
  if (configuredPath && configuredPath.trim().length > 0) {
    const trimmed = configuredPath.trim();
    const lower = path.basename(trimmed).toLowerCase();
    const kind: CppCompilerSpec['kind'] = lower.includes('clang')
      ? 'clang++'
      : lower === 'cl' || lower === 'cl.exe'
        ? 'cl'
        : 'g++';
    candidates.push({ kind, command: trimmed });
  }

  candidates.push(
    { kind: 'clang++', command: 'clang++' },
    { kind: 'g++', command: 'g++' }
  );

  if (isWindows()) {
    const winClang = 'C:\\Program Files\\LLVM\\bin\\clang++.exe';
    if (fs.existsSync(winClang)) {
      candidates.push({ kind: 'clang++', command: winClang });
    }
    const msysGpp = 'C:\\msys64\\ucrt64\\bin\\g++.exe';
    if (fs.existsSync(msysGpp)) {
      candidates.push({ kind: 'g++', command: msysGpp });
    }
    const vsBins = discoverVisualStudioBinaries();
    for (const cl of vsBins.clPaths) {
      candidates.push({ kind: 'cl', command: cl });
    }
    candidates.push({ kind: 'cl', command: 'cl' });
  }

  return candidates;
}

export function discoverGoogleBenchmarkInstall(options: {
  rootPath: string;
  configuredPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  extraSearchRoots?: readonly string[];
  fileExists?: (p: string) => boolean;
}): {
  found: boolean;
  prefix?: string;
  includeDirs: string[];
  libraryDirs: string[];
  libraries: string[];
} {
  const plat = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.fileExists ?? fs.existsSync;
  const triplets =
    plat === 'win32'
      ? ['x64-windows', 'x64-windows-static', 'x86-windows']
      : plat === 'darwin'
        ? ['arm64-osx', 'x64-osx']
        : ['x64-linux', 'arm64-linux'];

  const candidatePrefixes: string[] = [];
  if (options.configuredPath?.trim()) {
    const trimmed = options.configuredPath.trim();
    candidatePrefixes.push(trimmed);
    if (path.basename(trimmed).toLowerCase() === 'include') {
      candidatePrefixes.push(path.dirname(trimmed));
    }
  }

  for (const t of triplets) {
    candidatePrefixes.push(path.join(options.rootPath, 'vcpkg_installed', t));
  }
  if (env.VCPKG_ROOT) {
    for (const t of triplets) {
      candidatePrefixes.push(path.join(env.VCPKG_ROOT, 'installed', t));
    }
  }
  if (env.BENCHMARK_DIR) {
    candidatePrefixes.push(env.BENCHMARK_DIR);
  }
  if (env.CMAKE_PREFIX_PATH) {
    const sep = plat === 'win32' ? ';' : ':';
    for (const p of env.CMAKE_PREFIX_PATH.split(sep)) {
      if (p.trim()) {
        candidatePrefixes.push(p.trim());
      }
    }
  }
  if (plat === 'win32') {
    candidatePrefixes.push(
      'C:\\vcpkg\\installed\\x64-windows',
      'C:\\msys64\\ucrt64',
      'C:\\msys64\\mingw64',
      'C:\\Program Files\\benchmark'
    );
  } else {
    candidatePrefixes.push('/usr/local', '/usr', '/opt/homebrew');
  }
  for (const extra of options.extraSearchRoots ?? []) {
    candidatePrefixes.push(extra);
  }

  for (const prefix of Array.from(new Set(candidatePrefixes))) {
    const header = path.join(prefix, 'include', 'benchmark', 'benchmark.h');
    if (exists(header)) {
      const includeDirs = [path.join(prefix, 'include')];
      const libraryDirs: string[] = [];
      const libCandidate = path.join(prefix, 'lib');
      if (exists(libCandidate)) {
        libraryDirs.push(libCandidate);
      }
      const libraries =
        plat === 'win32' ? ['benchmark', 'shlwapi'] : ['benchmark', 'pthread'];
      return {
        found: true,
        prefix,
        includeDirs,
        libraryDirs,
        libraries,
      };
    }
  }

  return {
    found: false,
    includeDirs: [],
    libraryDirs: [],
    libraries: [],
  };
}

/**
 * Discovers installed C++ compilers and analysis/profiling tools (clang++, g++, cl.exe,
 * clang-tidy, valgrind/callgrind or WSL Callgrind, Google Benchmark, compile_commands.json)
 * while degrading gracefully when optional native tools are absent.
 */
export async function detectCppToolchain(options: {
  rootPath: string;
  configuredCompilerPath?: string;
  configuredClangTidyPath?: string;
  configuredGoogleBenchmarkPath?: string;
  timeoutMs?: number;
}): Promise<CppToolchainStatus> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const limitations: string[] = [];

  let compiler: CppCompilerSpec | null = null;
  for (const cand of getCompilerPathCandidates(options.configuredCompilerPath)) {
    const probeArgs = cand.kind === 'cl' ? [] : ['--version'];
    const probe = await probeBinaryVersion(cand.command, probeArgs, timeoutMs);
    if (probe.ok) {
      compiler = {
        kind: cand.kind,
        command: cand.command,
        displayPath: cand.command,
        version: extractVersionString(probe.output),
      };
      break;
    }
  }

  const clangCmdCandidates = [
    ...(compiler?.kind === 'clang++' ? [compiler.command] : []),
    'clang++',
    'clang',
    ...(isWindows() && fs.existsSync('C:\\Program Files\\LLVM\\bin\\clang++.exe')
      ? ['C:\\Program Files\\LLVM\\bin\\clang++.exe']
      : []),
  ];

  let clangAst: CppToolStatus = {
    available: false,
    installHint: isWindows()
      ? 'Install LLVM/Clang (`winget install LLVM.LLVM`)'
      : 'Install Clang (`sudo apt install clang` or `brew install llvm`)',
    reason: 'Clang not detected on PATH; built-in C++ structural AST/pattern analyzer will be used.',
  };

  for (const cmd of Array.from(new Set(clangCmdCandidates))) {
    const probe = await probeBinaryVersion(cmd, ['--version'], timeoutMs);
    if (probe.ok && /clang/i.test(probe.output)) {
      clangAst = {
        available: true,
        command: cmd,
        version: extractVersionString(probe.output),
      };
      break;
    }
  }

  const vsBins = discoverVisualStudioBinaries();
  const tidyCmdCandidates = [
    ...(options.configuredClangTidyPath?.trim() ? [options.configuredClangTidyPath.trim()] : []),
    'clang-tidy',
    ...(isWindows() && fs.existsSync('C:\\Program Files\\LLVM\\bin\\clang-tidy.exe')
      ? ['C:\\Program Files\\LLVM\\bin\\clang-tidy.exe']
      : []),
    ...vsBins.clangTidyPaths,
  ];

  let clangTidy: CppToolStatus = {
    available: false,
    installHint: isWindows()
      ? 'Install LLVM/Clang (`winget install LLVM.LLVM`) or Visual Studio Clang tools'
      : 'Install clang-tidy (`sudo apt install clang-tidy`)',
    reason: 'clang-tidy not detected; built-in C++ performance linter rules will run instead.',
  };

  for (const cmd of Array.from(new Set(tidyCmdCandidates))) {
    const probe = await probeBinaryVersion(cmd, ['--version'], timeoutMs);
    if (probe.ok) {
      clangTidy = {
        available: true,
        command: cmd,
        version: extractVersionString(probe.output),
      };
      break;
    }
  }

  let callgrind: CppToolStatus = {
    available: false,
    installHint: isWindows()
      ? 'Install WSL with Valgrind (`wsl --install`, then `sudo apt install valgrind g++`) or import a `callgrind.out` file.'
      : 'Install Valgrind (`sudo apt install valgrind`)',
    reason: isWindows()
      ? 'Valgrind Callgrind is not natively available on Windows (and WSL Valgrind was not detected); CostLens uses isolated timed execution fallback when a compiler is available.'
      : 'Valgrind is not installed; CostLens will use isolated timed execution fallback when a compiler is available.',
  };

  if (!isWindows()) {
    const valProbe = await probeBinaryVersion('valgrind', ['--version'], timeoutMs);
    if (valProbe.ok) {
      callgrind = {
        available: true,
        command: 'valgrind',
        version: extractVersionString(valProbe.output),
      };
    }
  } else {
    const wslValProbe = await probeBinaryVersion('wsl', ['valgrind', '--version'], 3000);
    if (wslValProbe.ok && /valgrind/i.test(wslValProbe.output)) {
      const wslCompilerProbe = await probeBinaryVersion(
        'wsl',
        ['sh', '-c', 'command -v g++ || command -v clang++'],
        3000
      );
      if (wslCompilerProbe.ok && wslCompilerProbe.output.trim()) {
        callgrind = {
          available: true,
          command: 'wsl',
          useWsl: true,
          version: extractVersionString(wslValProbe.output),
          reason: 'Using Valgrind Callgrind via WSL.',
        };
      } else {
        callgrind.reason =
          'WSL Valgrind detected, but g++/clang++ inside WSL was not found (`sudo apt install g++`).';
      }
    }
  }

  let googleBenchmark: CppToolStatus = {
    available: false,
    installHint: isWindows()
      ? 'Install Google Benchmark (`vcpkg install benchmark` or `pacman -S mingw-w64-ucrt-x86_64-benchmark`)'
      : 'Install Google Benchmark (`vcpkg install benchmark` or `sudo apt install libbenchmark-dev`)',
    reason: 'Google Benchmark library not detected; CostLens uses its isolated C++ <chrono> benchmark harness.',
  };

  const gbenchInstall = discoverGoogleBenchmarkInstall({
    rootPath: options.rootPath,
    configuredPath: options.configuredGoogleBenchmarkPath,
  });
  if (gbenchInstall.found) {
    googleBenchmark = {
      available: true,
      command: gbenchInstall.prefix,
      version: 'header-detected',
      includeDirs: gbenchInstall.includeDirs,
      libraryDirs: gbenchInstall.libraryDirs,
      libraries: gbenchInstall.libraries,
    };
  } else {
    const gbenchProbe = await probeBinaryVersion('pkg-config', ['--modversion', 'benchmark'], timeoutMs);
    if (gbenchProbe.ok) {
      const cflagsRes = await probeBinaryVersion('pkg-config', ['--cflags', '--libs', 'benchmark'], timeoutMs);
      const includeDirs: string[] = [];
      const libraryDirs: string[] = [];
      const libraries: string[] = [];
      if (cflagsRes.ok) {
        for (const tok of cflagsRes.output.split(/\s+/)) {
          if (tok.startsWith('-I') && tok.length > 2) {
            includeDirs.push(tok.slice(2));
          } else if (tok.startsWith('-L') && tok.length > 2) {
            libraryDirs.push(tok.slice(2));
          } else if (tok.startsWith('-l') && tok.length > 2) {
            libraries.push(tok.slice(2));
          }
        }
      }
      googleBenchmark = {
        available: true,
        command: 'pkg-config',
        version: extractVersionString(gbenchProbe.output),
        includeDirs,
        libraryDirs,
        libraries: libraries.length > 0 ? libraries : isWindows() ? ['benchmark', 'shlwapi'] : ['benchmark', 'pthread'],
      };
    }
  }

  const ccCandidate = path.join(options.rootPath, 'compile_commands.json');
  const buildCcCandidate = path.join(options.rootPath, 'build', 'compile_commands.json');
  const compileCommandsPath = fs.existsSync(ccCandidate)
    ? ccCandidate
    : fs.existsSync(buildCcCandidate)
      ? buildCcCandidate
      : undefined;

  if (!compiler) {
    limitations.push(
      'No C++ compiler (clang++/g++) detected on PATH. C++ static analysis runs via built-in structural analysis, while C++ runtime profiling and benchmarking require an installed compiler.'
    );
  }
  if (!clangAst.available) {
    limitations.push(
      `Clang AST dump unavailable (${clangAst.installHint}). Falling back to CostLens built-in C++ structural AST/complexity analyzer.`
    );
  }
  if (!clangTidy.available) {
    limitations.push(
      `clang-tidy unavailable (${clangTidy.installHint}). Built-in C++ performance checks ran instead.`
    );
  }

  return {
    compiler,
    clangAst,
    clangTidy,
    callgrind,
    googleBenchmark,
    compileCommandsPath,
    limitations,
  };
}
