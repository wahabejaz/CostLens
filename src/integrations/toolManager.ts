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
  /** Optional companion package version (e.g. jaxlib for jax). */
  jaxlibVersion?: string;
  installHint?: string;
  reason?: string;
}

export interface MisconfiguredToolNotice {
  settingKey: string;
  configuredValue: string;
  reason: string;
}

export interface PythonToolchainStatus {
  python: PythonCommandSpec | null;
  radon: ToolProbeStatus;
  scalene: ToolProbeStatus;
  /** Optional JAX numerical acceleration runtime (jax + jaxlib). */
  jax?: ToolProbeStatus;
  misconfiguredTools?: MisconfiguredToolNotice[];
  limitations: string[];
}

interface CombinedPythonProbeResult {
  spec: PythonCommandSpec;
  radon: { available: boolean; version?: string };
  scalene: { available: boolean; version?: string };
  jax: { available: boolean; version?: string; jaxlibVersion?: string };
}

const SINGLE_PROBE_SCRIPT = [
  'import importlib.metadata, importlib.util, json, sys',
  'radon_info = {"available": False, "version": None}',
  'try:',
  '    import radon',
  '    radon_info = {"available": True, "version": getattr(radon, "__version__", "unknown")}',
  'except Exception:',
  '    pass',
  'scalene_info = {"available": False, "version": None}',
  'try:',
  '    if importlib.util.find_spec("scalene") is not None:',
  '        ver = "unknown"',
  '        try:',
  '            ver = importlib.metadata.version("scalene")',
  '        except Exception:',
  '            pass',
  '        scalene_info = {"available": True, "version": ver}',
  'except Exception:',
  '    pass',
  'jax_info = {"available": False, "version": None, "jaxlibVersion": None}',
  'try:',
  '    if importlib.util.find_spec("jax") is not None:',
  '        jax_ver = "unknown"',
  '        jaxlib_ver = None',
  '        try:',
  '            jax_ver = importlib.metadata.version("jax")',
  '        except Exception:',
  '            pass',
  '        try:',
  '            jaxlib_ver = importlib.metadata.version("jaxlib")',
  '        except Exception:',
  '            pass',
  '        jax_info = {"available": True, "version": jax_ver, "jaxlibVersion": jaxlib_ver}',
  'except Exception:',
  '    pass',
  'print(json.dumps({"version": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}", "executable": sys.executable, "radon": radon_info, "scalene": scalene_info, "jax": jax_info}))',
].join('\n');

async function probePythonWithTools(
  command: string,
  prefixArgs: string[],
  timeoutMs: number,
  runProcessFn: typeof runProcess
): Promise<CombinedPythonProbeResult | null> {
  try {
    const res = await runProcessFn(command, [...prefixArgs, '-c', SINGLE_PROBE_SCRIPT], {
      timeoutMs: Math.min(timeoutMs, 5000),
    });
    if (res.exitCode !== 0 || res.timedOut) {
      return null;
    }
    const parsed = JSON.parse(res.stdout.trim()) as {
      version?: string;
      executable?: string;
      radon?: { available?: boolean; version?: string | null };
      scalene?: { available?: boolean; version?: string | null };
      jax?: { available?: boolean; version?: string | null; jaxlibVersion?: string | null };
    };
    const version = parsed.version ?? '';
    if (!/^\d+\.\d+\.\d+/.test(version)) {
      return null;
    }
    const executablePath = parsed.executable ? path.resolve(parsed.executable) : command;
    const spec: PythonCommandSpec = {
      command,
      prefixArgs,
      displayPath: prefixArgs.length > 0 ? `${command} ${prefixArgs.join(' ')}` : command,
      executablePath,
      version,
    };
    return {
      spec,
      radon: {
        available: Boolean(parsed.radon?.available),
        version: parsed.radon?.version ?? undefined,
      },
      scalene: {
        available: Boolean(parsed.scalene?.available),
        version: parsed.scalene?.version ?? undefined,
      },
      jax: {
        available: Boolean(parsed.jax?.available),
        version: parsed.jax?.version ?? undefined,
        jaxlibVersion: parsed.jax?.jaxlibVersion ?? undefined,
      },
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

function dedupeKeyForExecutable(executablePath: string): string {
  return isWindows() ? executablePath.toLowerCase() : executablePath;
}

function dedupeRawCandidates(
  candidates: ReadonlyArray<{ command: string; prefixArgs: string[] }>
): Array<{ command: string; prefixArgs: string[] }> {
  const seen = new Set<string>();
  const unique: Array<{ command: string; prefixArgs: string[] }> = [];
  for (const c of candidates) {
    const normCmd = isWindows() ? c.command.toLowerCase() : c.command;
    const key = `${normCmd}::${c.prefixArgs.join('\0')}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(c);
    }
  }
  return unique;
}

/**
 * Discovers the primary Python 3 interpreter (configured path -> project venv -> system Python)
 * and resolves optional static/profiling tools in a single subprocess probe per candidate,
 * falling back across remaining interpreters only when tools are missing from the primary.
 */
export async function detectPythonToolchain(options: {
  rootPath: string;
  configuredPythonPath?: string;
  timeoutMs?: number;
  untrustedWorkspace?: boolean;
  runProcessFn?: typeof runProcess;
}): Promise<PythonToolchainStatus> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const runProcessFn = options.runProcessFn ?? runProcess;
  const limitations: string[] = [];
  const misconfiguredTools: MisconfiguredToolNotice[] = [];
  const rawCandidates: Array<{ command: string; prefixArgs: string[] }> = [];
  const trimmedConfiguredPython = options.configuredPythonPath?.trim() ?? '';

  if (options.untrustedWorkspace) {
    if (trimmedConfiguredPython.length > 0) {
      limitations.push(
        'Restricted Mode: ignoring configured `costlens.pythonPath` to avoid executing untrusted binaries.'
      );
    }
    limitations.push(
      'Restricted Mode: skipping workspace `.venv`/`venv`/`env` Python interpreters; probing system Python for read-only AST analysis.'
    );
  } else {
    if (trimmedConfiguredPython.length > 0) {
      rawCandidates.push({ command: trimmedConfiguredPython, prefixArgs: [] });
    }

    for (const venvPython of getLocalVenvCandidates(options.rootPath)) {
      if (fs.existsSync(venvPython)) {
        rawCandidates.push({ command: venvPython, prefixArgs: [] });
      }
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

  const candidates = dedupeRawCandidates(rawCandidates);

  let primaryProbe: CombinedPythonProbeResult | null = null;
  let primaryCandidateIndex = -1;
  for (let i = 0; i < candidates.length; i++) {
    const found = await probePythonWithTools(
      candidates[i].command,
      candidates[i].prefixArgs,
      timeoutMs,
      runProcessFn
    );
    if (found) {
      primaryProbe = found;
      primaryCandidateIndex = i;
      break;
    }
    if (
      i === 0 &&
      !options.untrustedWorkspace &&
      trimmedConfiguredPython.length > 0 &&
      candidates[i].command === trimmedConfiguredPython
    ) {
      const msg = `Configured \`costlens.pythonPath\` ("${trimmedConfiguredPython}") is missing or not a runnable Python 3 interpreter.`;
      misconfiguredTools.push({
        settingKey: 'costlens.pythonPath',
        configuredValue: trimmedConfiguredPython,
        reason: msg,
      });
      limitations.push(msg);
    }
  }

  if (!primaryProbe) {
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
      jax: {
        available: false,
        installHint: 'Install Python 3.10+ and run: pip install jax',
        reason: 'Python interpreter unavailable.',
      },
      ...(misconfiguredTools.length > 0 ? { misconfiguredTools } : {}),
      limitations,
    };
  }

  const python = primaryProbe.spec;
  const [majorStr, minorStr] = python.version.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  if (major < 3 || (major === 3 && minor < 10)) {
    limitations.push(
      `Python ${python.version} detected; Python 3.10+ is recommended for complete AST end-position accuracy.`
    );
  }

  let radonStatus: ToolProbeStatus | undefined;
  let scaleneStatus: ToolProbeStatus | undefined;
  let jaxStatus: ToolProbeStatus | undefined;

  if (primaryProbe.radon.available) {
    radonStatus = {
      available: true,
      version: primaryProbe.radon.version,
      python,
    };
  }
  if (primaryProbe.scalene.available) {
    scaleneStatus = {
      available: true,
      version: primaryProbe.scalene.version,
      python,
      reason: isWindows()
        ? 'Scalene detected on Windows (runs in --cpu-only mode; CostLens falls back to cProfile + tracemalloc only when Scalene emits no samples).'
        : undefined,
    };
  }
  if (primaryProbe.jax.available) {
    jaxStatus = {
      available: true,
      version: primaryProbe.jax.version,
      jaxlibVersion: primaryProbe.jax.jaxlibVersion,
      python,
    };
  }

  if (!radonStatus || !scaleneStatus || !jaxStatus) {
    // Probe remaining interpreters once each in parallel only when primary lacks Radon or Scalene
    const remainingCandidates = candidates.slice(primaryCandidateIndex + 1);
    const probedFallbacks = await Promise.all(
      remainingCandidates.map((c) =>
        probePythonWithTools(c.command, c.prefixArgs, timeoutMs, runProcessFn)
      )
    );

    const seen = new Set<string>([dedupeKeyForExecutable(python.executablePath)]);
    for (const fb of probedFallbacks) {
      if (!fb) {
        continue;
      }
      const key = dedupeKeyForExecutable(fb.spec.executablePath);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      if (!radonStatus && fb.radon.available) {
        radonStatus = {
          available: true,
          version: fb.radon.version,
          python: fb.spec,
          reason: `Resolved from fallback Python (${fb.spec.executablePath}) since not installed in ${python.executablePath}.`,
        };
      }
      if (!scaleneStatus && fb.scalene.available) {
        scaleneStatus = {
          available: true,
          version: fb.scalene.version,
          python: fb.spec,
          reason: `Resolved from fallback Python (${fb.spec.executablePath}) since not installed in ${python.executablePath}.`,
        };
      }
      if (!jaxStatus && fb.jax.available) {
        jaxStatus = {
          available: true,
          version: fb.jax.version,
          jaxlibVersion: fb.jax.jaxlibVersion,
          python: fb.spec,
          reason: `Resolved from fallback Python (${fb.spec.executablePath}) since not installed in ${python.executablePath}.`,
        };
      }
      if (radonStatus && scaleneStatus && jaxStatus) {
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

  if (!jaxStatus) {
    const installHint = `${python.displayPath} -m pip install jax`;
    jaxStatus = {
      available: false,
      installHint,
      reason:
        'JAX is not installed; JAX acceleration previews remain available as static rewrites, while equivalence verification and benchmarking are disabled until JAX is installed.',
    };
    limitations.push(
      `JAX is not installed (${installHint}). JAX acceleration previews are still generated statically; JAX verification and benchmarking require JAX.`
    );
  }

  return {
    python,
    radon: radonStatus,
    scalene: scaleneStatus,
    jax: jaxStatus,
    ...(misconfiguredTools.length > 0 ? { misconfiguredTools } : {}),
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
  binDirs?: string[];
  libraries?: string[];
  cmakePrefixPath?: string;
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
  cmakeToolchainFile?: string;
  misconfiguredTools?: MisconfiguredToolNotice[];
  limitations: string[];
}

async function probeBinaryVersion(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  runProcessFn: typeof runProcess
): Promise<{ ok: boolean; output: string }> {
  try {
    const res = await runProcessFn(command, args, {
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

export function discoverCmakeToolchainFile(options: {
  rootPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fileExists?: (p: string) => boolean;
}): string | undefined {
  const plat = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.fileExists ?? fs.existsSync;

  const candidates: string[] = [];
  if (env.CMAKE_TOOLCHAIN_FILE?.trim()) {
    candidates.push(env.CMAKE_TOOLCHAIN_FILE.trim());
  }
  if (env.VCPKG_ROOT?.trim()) {
    candidates.push(path.join(env.VCPKG_ROOT.trim(), 'scripts', 'buildsystems', 'vcpkg.cmake'));
  }
  candidates.push(path.join(options.rootPath, 'vcpkg', 'scripts', 'buildsystems', 'vcpkg.cmake'));
  if (plat === 'win32') {
    candidates.push('C:\\vcpkg\\scripts\\buildsystems\\vcpkg.cmake');
  } else {
    candidates.push('/opt/vcpkg/scripts/buildsystems/vcpkg.cmake', '/usr/local/vcpkg/scripts/buildsystems/vcpkg.cmake');
  }

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return path.resolve(candidate);
    }
  }
  return undefined;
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
  binDirs: string[];
  libraries: string[];
  cmakeToolchainFile?: string;
} {
  const plat = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.fileExists ?? fs.existsSync;
  const cmakeToolchainFile = discoverCmakeToolchainFile({
    rootPath: options.rootPath,
    env,
    platform: plat,
    fileExists: exists,
  });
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
      const binDirs: string[] = [];
      const libCandidate = path.join(prefix, 'lib');
      if (exists(libCandidate)) {
        libraryDirs.push(libCandidate);
      }
      const binCandidate = path.join(prefix, 'bin');
      if (exists(binCandidate)) {
        binDirs.push(binCandidate);
      }
      const libraries =
        plat === 'win32' ? ['benchmark', 'shlwapi'] : ['benchmark', 'pthread'];
      return {
        found: true,
        prefix,
        includeDirs,
        libraryDirs,
        binDirs,
        libraries,
        cmakeToolchainFile,
      };
    }
  }

  return {
    found: false,
    includeDirs: [],
    libraryDirs: [],
    binDirs: [],
    libraries: [],
    cmakeToolchainFile,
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
  untrustedWorkspace?: boolean;
  runProcessFn?: typeof runProcess;
}): Promise<CppToolchainStatus> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const runProcessFn = options.runProcessFn ?? runProcess;
  const limitations: string[] = [];
  const misconfiguredTools: MisconfiguredToolNotice[] = [];

  if (options.untrustedWorkspace) {
    limitations.push(
      'Restricted Mode: external C++ compiler, clang-tidy, Google Benchmark, and compile_commands.json execution skipped; built-in structural C++ analysis ran safely.'
    );
    return {
      compiler: null,
      clangAst: {
        available: false,
        reason: 'Skipped in Restricted Mode; structural C++ analyzer used instead.',
      },
      clangTidy: {
        available: false,
        reason: 'Skipped in Restricted Mode; structural C++ analyzer used instead.',
      },
      callgrind: {
        available: false,
        reason: 'Runtime profiling requires a trusted workspace.',
      },
      googleBenchmark: {
        available: false,
        reason: 'Benchmarking requires a trusted workspace.',
      },
      limitations,
    };
  }

  let compiler: CppCompilerSpec | null = null;
  const trimmedConfiguredCompiler = options.configuredCompilerPath?.trim() ?? '';
  const compilerCandidates = getCompilerPathCandidates(options.configuredCompilerPath);
  for (let i = 0; i < compilerCandidates.length; i++) {
    const cand = compilerCandidates[i];
    const probeArgs = cand.kind === 'cl' ? [] : ['--version'];
    const probe = await probeBinaryVersion(cand.command, probeArgs, timeoutMs, runProcessFn);
    if (probe.ok) {
      compiler = {
        kind: cand.kind,
        command: cand.command,
        displayPath: cand.command,
        version: extractVersionString(probe.output),
      };
      break;
    }
    if (i === 0 && trimmedConfiguredCompiler.length > 0 && cand.command === trimmedConfiguredCompiler) {
      const msg = `Configured \`costlens.cppCompilerPath\` ("${trimmedConfiguredCompiler}") could not be executed or verified.`;
      misconfiguredTools.push({
        settingKey: 'costlens.cppCompilerPath',
        configuredValue: trimmedConfiguredCompiler,
        reason: msg,
      });
      limitations.push(msg);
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
    const probe = await probeBinaryVersion(cmd, ['--version'], timeoutMs, runProcessFn);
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
  const trimmedConfiguredTidy = options.configuredClangTidyPath?.trim() ?? '';
  const tidyCmdCandidates = [
    ...(trimmedConfiguredTidy ? [trimmedConfiguredTidy] : []),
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

  const dedupedTidy = Array.from(new Set(tidyCmdCandidates));
  for (let i = 0; i < dedupedTidy.length; i++) {
    const cmd = dedupedTidy[i];
    const probe = await probeBinaryVersion(cmd, ['--version'], timeoutMs, runProcessFn);
    if (probe.ok) {
      clangTidy = {
        available: true,
        command: cmd,
        version: extractVersionString(probe.output),
      };
      break;
    }
    if (i === 0 && trimmedConfiguredTidy.length > 0 && cmd === trimmedConfiguredTidy) {
      const msg = `Configured \`costlens.clangTidyPath\` ("${trimmedConfiguredTidy}") could not be executed.`;
      misconfiguredTools.push({
        settingKey: 'costlens.clangTidyPath',
        configuredValue: trimmedConfiguredTidy,
        reason: msg,
      });
      limitations.push(msg);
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
    const valProbe = await probeBinaryVersion('valgrind', ['--version'], timeoutMs, runProcessFn);
    if (valProbe.ok) {
      callgrind = {
        available: true,
        command: 'valgrind',
        version: extractVersionString(valProbe.output),
      };
    }
  } else {
    const wslValProbe = await probeBinaryVersion('wsl', ['valgrind', '--version'], 3000, runProcessFn);
    if (wslValProbe.ok && /valgrind/i.test(wslValProbe.output)) {
      const wslCompilerProbe = await probeBinaryVersion(
        'wsl',
        ['sh', '-c', 'command -v g++ || command -v clang++'],
        3000,
        runProcessFn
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
      binDirs: gbenchInstall.binDirs,
      libraries: gbenchInstall.libraries,
      cmakePrefixPath: gbenchInstall.prefix,
    };
  } else {
    const gbenchProbe = await probeBinaryVersion(
      'pkg-config',
      ['--modversion', 'benchmark'],
      timeoutMs,
      runProcessFn
    );
    if (gbenchProbe.ok) {
      const cflagsRes = await probeBinaryVersion(
        'pkg-config',
        ['--cflags', '--libs', 'benchmark'],
        timeoutMs,
        runProcessFn
      );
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

  const trimmedGb = options.configuredGoogleBenchmarkPath?.trim() ?? '';
  if (trimmedGb && !gbenchInstall.found) {
    const expectedHeader = path.join(trimmedGb, 'include', 'benchmark', 'benchmark.h');
    if (!fs.existsSync(expectedHeader)) {
      const msg = `Configured \`costlens.googleBenchmarkPath\` ("${trimmedGb}") does not contain include/benchmark/benchmark.h.`;
      misconfiguredTools.push({
        settingKey: 'costlens.googleBenchmarkPath',
        configuredValue: trimmedGb,
        reason: msg,
      });
      limitations.push(msg);
    }
  }

  return {
    compiler,
    clangAst,
    clangTidy,
    callgrind,
    googleBenchmark,
    compileCommandsPath,
    cmakeToolchainFile: gbenchInstall.cmakeToolchainFile,
    ...(misconfiguredTools.length > 0 ? { misconfiguredTools } : {}),
    limitations,
  };
}

export type DependencyCategory = 'required' | 'optional' | 'unsupported' | 'misconfigured';
export type DependencyStatus = 'available' | 'missing' | 'misconfigured' | 'unsupported' | 'restricted';

export interface DependencyHealthItem {
  id: string;
  name: string;
  category: DependencyCategory;
  status: DependencyStatus;
  version?: string;
  detail: string;
  installHint?: string;
  settingKey?: string;
}

export interface DependencyHealthReport {
  checkedAt: string;
  platform: NodeJS.Platform;
  trustedWorkspace: boolean;
  items: DependencyHealthItem[];
  counts: Record<DependencyCategory, number>;
  hasActionableIssues: boolean;
}

/**
 * Classifies CostLens toolchains and external settings into Required, Optional,
 * Misconfigured, and Platform-Unsupported dependencies for user diagnostics.
 */
export function buildDependencyHealthReport(options: {
  pythonToolchain: PythonToolchainStatus;
  cppToolchain: CppToolchainStatus;
  pdfRenderer?: { displayName: string; command: string } | null;
  trustedWorkspace: boolean;
  platform?: NodeJS.Platform;
}): DependencyHealthReport {
  const plat = options.platform ?? process.platform;
  const items: DependencyHealthItem[] = [];

  for (const mis of options.pythonToolchain.misconfiguredTools ?? []) {
    items.push({
      id: `misconfigured-${mis.settingKey}`,
      name: `Misconfigured Setting: ${mis.settingKey}`,
      category: 'misconfigured',
      status: 'misconfigured',
      detail: mis.reason,
      settingKey: mis.settingKey,
      installHint: `Update ${mis.settingKey} in VS Code Settings or clear it to use auto-discovery.`,
    });
  }

  for (const mis of options.cppToolchain.misconfiguredTools ?? []) {
    items.push({
      id: `misconfigured-${mis.settingKey}`,
      name: `Misconfigured Setting: ${mis.settingKey}`,
      category: 'misconfigured',
      status: 'misconfigured',
      detail: mis.reason,
      settingKey: mis.settingKey,
      installHint: `Update ${mis.settingKey} in VS Code Settings or clear it to use auto-discovery.`,
    });
  }

  // Required (for Python analysis/profiling)
  const py = options.pythonToolchain.python;
  items.push({
    id: 'python-interpreter',
    name: 'Python 3 Interpreter',
    category: 'required',
    status: py ? 'available' : 'missing',
    version: py?.version,
    detail: py
      ? `Resolved ${py.executablePath} (Python ${py.version})`
      : 'Python 3 interpreter not detected on PATH or configured costlens.pythonPath.',
    settingKey: 'costlens.pythonPath',
    installHint: py ? undefined : 'Install Python 3.10+ (https://www.python.org) or set costlens.pythonPath.',
  });

  // Optional Python tools
  items.push({
    id: 'radon',
    name: 'Radon (Cyclomatic & Halstead Metrics)',
    category: 'optional',
    status: options.pythonToolchain.radon.available ? 'available' : 'missing',
    version: options.pythonToolchain.radon.version,
    detail: options.pythonToolchain.radon.available
      ? `Radon v${options.pythonToolchain.radon.version ?? 'unknown'}${options.pythonToolchain.radon.reason ? ` (${options.pythonToolchain.radon.reason})` : ''}`
      : options.pythonToolchain.radon.reason ?? 'Not installed; AST pattern analysis still runs.',
    installHint: options.pythonToolchain.radon.installHint ?? 'pip install radon',
  });

  items.push({
    id: 'scalene',
    name: 'Scalene (Optional Python Profiler)',
    category: 'optional',
    status: !options.trustedWorkspace
      ? 'restricted'
      : options.pythonToolchain.scalene.available
        ? 'available'
        : 'missing',
    version: options.pythonToolchain.scalene.version,
    detail: !options.trustedWorkspace
      ? 'Runtime profiling disabled in Restricted Mode.'
      : options.pythonToolchain.scalene.available
        ? `Scalene v${options.pythonToolchain.scalene.version ?? 'unknown'} (${options.pythonToolchain.scalene.reason ?? 'ready'})`
        : options.pythonToolchain.scalene.reason ?? 'Not installed; stdlib cProfile + tracemalloc + timeit runs automatically.',
    installHint: options.pythonToolchain.scalene.installHint ?? 'pip install scalene',
  });

  const jax = options.pythonToolchain.jax ?? {
    available: false,
    installHint: 'pip install jax',
    reason: 'JAX package was not probed; JAX verification and benchmarking are unavailable.',
  };
  items.push({
    id: 'jax',
    name: 'JAX (Optional Numerical Acceleration Runtime)',
    category: 'optional',
    status: !options.trustedWorkspace
      ? 'restricted'
      : jax.available
        ? 'available'
        : 'missing',
    version: jax.version,
    detail: !options.trustedWorkspace
      ? 'JAX execution is disabled in Restricted Mode; JAX previews are static rewrites only.'
      : jax.available
        ? `JAX v${jax.version ?? 'unknown'}${jax.jaxlibVersion ? ` (jaxlib v${jax.jaxlibVersion})` : ''}${jax.reason ? ` — ${jax.reason}` : ''}`
        : jax.reason ?? 'Not installed; non-JAX Python and C++ analysis works normally.',
    installHint: jax.installHint ?? 'pip install jax',
  });

  // Optional C++ tools
  const comp = options.cppToolchain.compiler;
  items.push({
    id: 'cpp-compiler',
    name: 'C++ Compiler (g++ / clang++ / MSVC cl.exe)',
    category: 'optional',
    status: !options.trustedWorkspace ? 'restricted' : comp ? 'available' : 'missing',
    version: comp?.version,
    detail: !options.trustedWorkspace
      ? 'External C++ compiler execution disabled in Restricted Mode; structural analysis remains active.'
      : comp
        ? `${comp.kind} v${comp.version} (${comp.displayPath})`
        : 'Not detected; deterministic C++ structural analyzer works without a compiler, while C++ profiling/benchmarking need one.',
    settingKey: 'costlens.cppCompilerPath',
    installHint: comp
      ? undefined
      : plat === 'win32'
        ? 'Install Visual Studio C++ Build Tools, LLVM/Clang (winget install LLVM.LLVM), or MSYS2 g++.'
        : 'Install g++ or clang++.',
  });

  items.push({
    id: 'clang-ast-tidy',
    name: 'Clang AST & clang-tidy',
    category: 'optional',
    status: !options.trustedWorkspace
      ? 'restricted'
      : options.cppToolchain.clangAst.available || options.cppToolchain.clangTidy.available
        ? 'available'
        : 'missing',
    version: options.cppToolchain.clangAst.version ?? options.cppToolchain.clangTidy.version,
    detail: !options.trustedWorkspace
      ? 'External Clang execution disabled in Restricted Mode.'
      : `Clang AST: ${options.cppToolchain.clangAst.available ? `v${options.cppToolchain.clangAst.version}` : 'fallback structural'}; clang-tidy: ${options.cppToolchain.clangTidy.available ? `v${options.cppToolchain.clangTidy.version}` : 'fallback rules'}`,
    settingKey: 'costlens.clangTidyPath',
    installHint: options.cppToolchain.clangTidy.installHint ?? options.cppToolchain.clangAst.installHint,
  });

  items.push({
    id: 'google-benchmark',
    name: 'Google Benchmark',
    category: 'optional',
    status: !options.trustedWorkspace
      ? 'restricted'
      : options.cppToolchain.googleBenchmark.available
        ? 'available'
        : 'missing',
    version: options.cppToolchain.googleBenchmark.version,
    detail: !options.trustedWorkspace
      ? 'Benchmarking disabled in Restricted Mode.'
      : options.cppToolchain.googleBenchmark.available
        ? `Detected at ${options.cppToolchain.googleBenchmark.command ?? 'system prefix'}`
        : options.cppToolchain.googleBenchmark.reason ?? 'Not detected; CostLens uses its <chrono> timing harness.',
    settingKey: 'costlens.googleBenchmarkPath',
    installHint: options.cppToolchain.googleBenchmark.installHint,
  });

  // Unsupported / Platform-specific
  const cg = options.cppToolchain.callgrind;
  items.push({
    id: 'callgrind',
    name: 'Valgrind Callgrind',
    category: plat === 'win32' && !cg.available ? 'unsupported' : 'optional',
    status: !options.trustedWorkspace
      ? 'restricted'
      : cg.available
        ? 'available'
        : plat === 'win32'
          ? 'unsupported'
          : 'missing',
    version: cg.version,
    detail: cg.available
      ? `Available${cg.useWsl ? ' via WSL' : ''} (v${cg.version ?? 'unknown'})`
      : cg.reason ?? 'Native Valgrind is Linux-only; Windows uses WSL Callgrind when installed or <chrono> timing fallback.',
    installHint: cg.installHint,
  });

  if (options.pdfRenderer !== undefined) {
    items.push({
      id: 'pdf-renderer',
      name: 'Headless PDF Exporter (Edge / Chrome / WeasyPrint)',
      category: 'optional',
      status: options.pdfRenderer ? 'available' : 'missing',
      detail: options.pdfRenderer
        ? `Using ${options.pdfRenderer.displayName}`
        : 'No headless browser or WeasyPrint detected; HTML export with print CSS remains available.',
      installHint: options.pdfRenderer
        ? undefined
        : 'Install Microsoft Edge / Google Chrome or pip install weasyprint.',
    });
  }

  const counts: Record<DependencyCategory, number> = {
    required: 0,
    optional: 0,
    unsupported: 0,
    misconfigured: 0,
  };
  for (const item of items) {
    counts[item.category]++;
  }

  const hasActionableIssues = items.some(
    (item) =>
      item.category === 'misconfigured' ||
      (item.category === 'required' && item.status === 'missing')
  );

  return {
    checkedAt: new Date().toISOString(),
    platform: plat,
    trustedWorkspace: options.trustedWorkspace,
    items,
    counts,
    hasActionableIssues,
  };
}
