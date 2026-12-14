import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ProfiledFunctionSummary,
  RuntimeEnvironment,
  RuntimeProfilingSummary,
  SourceRange,
  TimeitMeasurement,
} from '../../core/findings';
import {
  canonicalizePathSync,
  getCanonicalRelativePath,
  isPathInsideRoot,
  resolveSafePath,
} from '../../security/pathValidator';
import { runProcess } from '../../security/processRunner';
import { isWindows, toPosixPath } from '../../utils/platform';
import { PythonCommandSpec, PythonToolchainStatus } from '../toolManager';
import { resolvePythonScriptsDir } from './pythonStaticAnalyzer';

export type ProfilerMode = 'auto' | 'scalene' | 'builtin';

export interface PythonRuntimeProfilingOptions {
  rootPath: string;
  entryFile: string;
  args?: readonly string[];
  toolchain: PythonToolchainStatus;
  mode?: ProfilerMode;
  bottleneckCpuThresholdPercent?: number;
  extensionPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  targetFunction?: string;
  timeitIterations?: number;
}

export interface RawBuiltinProfilerOutput {
  error: string | null;
  scriptError?: string | null;
  exitCode?: number;
  entryFile: string;
  totalRunTimeMs: number;
  totalCpuTimeMs?: number;
  peakMemoryBytes?: number | null;
  currentMemoryBytes?: number | null;
  functions: Array<{
    filePath: string;
    name: string;
    qualifiedName: string;
    range: SourceRange;
    selfTimeMs: number;
    totalTimeMs: number;
    cpuPercent: number;
    selfCpuPercent?: number;
    cumulativeCpuPercent?: number;
    allocatedBytes?: number | null;
    peakMemoryBytes?: number | null;
    callCount?: number;
  }>;
  timeit?: TimeitMeasurement | null;
  stdoutPreview?: string;
  stderrPreview?: string;
  environment?: {
    os?: string;
    pythonVersion?: string;
    profilerTool?: string;
    toolVersion?: string;
    limitations?: string[];
  };
}

interface ScaleneLineEntry {
  lineno?: number;
  n_cpu_percent_python?: number;
  n_cpu_percent_c?: number;
  n_sys_percent?: number;
  n_peak_mb?: number;
  n_malloc_mb?: number;
  n_growth_mb?: number;
}

interface ScaleneFunctionEntry {
  line?: string;
  lineno?: number;
  n_cpu_percent_python?: number;
  n_cpu_percent_c?: number;
  n_sys_percent?: number;
  n_peak_mb?: number;
  n_malloc_mb?: number;
  n_growth_mb?: number;
}

interface ScaleneFileEntry {
  lines?: ScaleneLineEntry[];
  functions?: ScaleneFunctionEntry[];
}

export interface ScaleneJsonPayload {
  elapsed_time_sec?: number;
  max_footprint_mb?: number;
  files?: Record<string, ScaleneFileEntry>;
}

export interface ParsedScaleneData {
  totalRunTimeMs: number;
  peakMemoryBytes?: number;
  functions: ProfiledFunctionSummary[];
  limitations: string[];
}

const MB_TO_BYTES = 1024 * 1024;

function makeRelative(rootPath: string, filePath: string): string {
  const rel = getCanonicalRelativePath(rootPath, filePath);
  return toPosixPath(rel || path.basename(canonicalizePathSync(filePath)));
}

function normalizeFileLookupKey(targetPath: string): string {
  const canonical = canonicalizePathSync(targetPath);
  return isWindows() ? canonical.toLowerCase() : canonical;
}

function formatInputDescription(entryRelativePath: string, args: readonly string[]): string {
  if (args.length === 0) {
    return `${entryRelativePath} (no CLI args)`;
  }
  return `${entryRelativePath} ${args.join(' ')}`;
}

function cleanFunctionName(rawName: string): string {
  const trimmed = rawName.trim();
  const defMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
  if (defMatch) {
    return defMatch[1];
  }
  return trimmed.replace(/\(.*\)$/, '').trim() || trimmed;
}

/**
 * Parses Scalene JSON output into normalized function metrics, filtering strictly
 * to source files residing inside `rootPath`.
 */
export function parseScaleneJson(
  payload: ScaleneJsonPayload,
  options: {
    rootPath: string;
    bottleneckCpuThresholdPercent?: number;
  }
): ParsedScaleneData {
  const threshold = options.bottleneckCpuThresholdPercent ?? 15;
  const totalRunTimeMs = Math.max(0, Number(payload.elapsed_time_sec ?? 0) * 1000);
  const peakMemoryBytes =
    typeof payload.max_footprint_mb === 'number' && payload.max_footprint_mb > 0
      ? Math.round(payload.max_footprint_mb * MB_TO_BYTES)
      : undefined;

  const functions: ProfiledFunctionSummary[] = [];
  const limitations: string[] = [];
  const files = payload.files ?? {};

  for (const [rawFilePath, fileData] of Object.entries(files)) {
    const resolvedFile = path.isAbsolute(rawFilePath)
      ? path.resolve(rawFilePath)
      : path.resolve(options.rootPath, rawFilePath);
    if (!isPathInsideRoot(options.rootPath, resolvedFile)) {
      continue;
    }
    const relativePath = makeRelative(options.rootPath, resolvedFile);

    const fnEntries = fileData.functions ?? [];
    for (const fn of fnEntries) {
      const name = cleanFunctionName(fn.line ?? '<unknown>');
      const lineno = Math.max(1, Number(fn.lineno ?? 1));
      const pyCpu = Number(fn.n_cpu_percent_python ?? 0);
      const cCpu = Number(fn.n_cpu_percent_c ?? 0);
      const sysCpu = Number(fn.n_sys_percent ?? 0);
      const cpuPercent = Number((pyCpu + cCpu + sysCpu).toFixed(2));
      const estTotalMs = Number(((cpuPercent / 100) * totalRunTimeMs).toFixed(4));
      const fnPeakBytes =
        typeof fn.n_peak_mb === 'number' && fn.n_peak_mb > 0
          ? Math.round(fn.n_peak_mb * MB_TO_BYTES)
          : undefined;
      const fnAllocBytes =
        typeof fn.n_malloc_mb === 'number' && fn.n_malloc_mb > 0
          ? Math.round(fn.n_malloc_mb * MB_TO_BYTES)
          : undefined;

      functions.push({
        language: 'python',
        filePath: resolvedFile,
        relativePath,
        name,
        qualifiedName: name,
        range: {
          start: { line: lineno, column: 1 },
          end: { line: lineno, column: 1 },
        },
        selfTimeMs: estTotalMs,
        totalTimeMs: estTotalMs,
        cpuPercent,
        selfCpuPercent: cpuPercent,
        pythonCpuPercent: Number(pyCpu.toFixed(2)),
        cCpuPercent: Number(cCpu.toFixed(2)),
        peakMemoryBytes: fnPeakBytes,
        allocatedBytes: fnAllocBytes,
        confirmedBottleneck: cpuPercent >= threshold,
        sourceProfiler: 'scalene',
      });
    }
  }

  if (functions.length === 0) {
    limitations.push(
      'Scalene produced 0 function-level samples (scripts shorter than Scalene’s sampling interval may emit empty function tables).'
    );
  }

  functions.sort((a, b) => b.cpuPercent - a.cpuPercent || b.totalTimeMs - a.totalTimeMs);

  return {
    totalRunTimeMs: Number(totalRunTimeMs.toFixed(4)),
    peakMemoryBytes,
    functions,
    limitations,
  };
}

async function runBuiltinProfiler(options: {
  python: PythonCommandSpec;
  rootPath: string;
  entryFile: string;
  args: readonly string[];
  scriptsDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
  targetFunction?: string;
  timeitIterations?: number;
}): Promise<RawBuiltinProfilerOutput> {
  const tmpFile = path.join(
    os.tmpdir(),
    `costlens-builtin-profile-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
  );
  const profilerScript = path.join(options.scriptsDir, 'runtime_profiler.py');

  try {
    const res = await runProcess(options.python.command, [...options.python.prefixArgs, '-B', profilerScript], {
      cwd: options.rootPath,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      stdinData: JSON.stringify({
        entryFile: options.entryFile,
        rootPath: options.rootPath,
        args: [...options.args],
        outputFile: tmpFile,
        enableTracemalloc: true,
        enableCProfile: true,
        targetFunction: options.targetFunction,
        timeitIterations: options.timeitIterations,
      }),
      maxOutputBytes: 4 * 1024 * 1024,
    });

    if (res.timedOut) {
      throw new Error(`Python runtime profiler timed out after ${options.timeoutMs} ms.`);
    }
    if (res.cancelled) {
      throw new Error('Python runtime profiling was cancelled.');
    }
    if (!fs.existsSync(tmpFile)) {
      throw new Error(
        `Runtime profiler failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim() || 'no output generated'}`
      );
    }

    const rawText = await fs.promises.readFile(tmpFile, 'utf8');
    const parsed = JSON.parse(rawText) as RawBuiltinProfilerOutput;
    if (parsed.error) {
      throw new Error(parsed.error);
    }
    return parsed;
  } finally {
    await fs.promises.rm(tmpFile, { force: true }).catch(() => undefined);
  }
}

function cleanCliDetail(raw: string): string {
  // Strip ANSI CSI sequences emitted by Rich/click before recording diagnostic text
  return raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
}

export function isScaleneV1(version?: string): boolean {
  if (!version) {
    return false;
  }
  const major = Number.parseInt(version.trim().split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major > 0 && major < 2;
}

/**
 * Builds the argv array for invoking Scalene via `python -m scalene` without
 * shell interpolation, preserving spaces/long paths in `entryFile` and `args`.
 */
export function buildScaleneCliArgs(options: {
  scalenePython: PythonCommandSpec;
  scaleneVersion?: string;
  outfile: string;
  rootPath: string;
  entryFile: string;
  args: readonly string[];
  windows?: boolean;
}): string[] {
  const win = options.windows ?? isWindows();
  const baseArgs = [...options.scalenePython.prefixArgs, '-m', 'scalene'];

  if (isScaleneV1(options.scaleneVersion)) {
    return [
      ...baseArgs,
      '--cli',
      '--json',
      '--outfile',
      options.outfile,
      ...(win ? ['--cpu-only'] : []),
      options.entryFile,
      ...(options.args.length > 0 ? ['---', ...options.args] : []),
    ];
  }

  // Scalene 2.x+ requires the `run` subcommand and `---` after the script path for target args
  return [
    ...baseArgs,
    'run',
    '--outfile',
    options.outfile,
    ...(win ? ['--cpu-only'] : []),
    '--program-path',
    options.rootPath,
    options.entryFile,
    ...(options.args.length > 0 ? ['---', ...options.args] : []),
  ];
}

async function tryRunScalene(options: {
  scalenePython: PythonCommandSpec;
  scaleneVersion?: string;
  rootPath: string;
  entryFile: string;
  args: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
  bottleneckCpuThresholdPercent: number;
}): Promise<{ ok: true; data: ParsedScaleneData } | { ok: false; reason: string }> {
  const tmpFile = path.join(
    os.tmpdir(),
    `costlens-scalene-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
  );

  try {
    const cliArgs = buildScaleneCliArgs({
      scalenePython: options.scalenePython,
      scaleneVersion: options.scaleneVersion,
      outfile: tmpFile,
      rootPath: options.rootPath,
      entryFile: options.entryFile,
      args: options.args,
    });

    const res = await runProcess(options.scalenePython.command, cliArgs, {
      cwd: options.rootPath,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      maxOutputBytes: 4 * 1024 * 1024,
    });

    if (res.timedOut) {
      return { ok: false, reason: `Scalene timed out after ${options.timeoutMs} ms.` };
    }
    if (res.cancelled) {
      throw new Error('Python runtime profiling was cancelled.');
    }
    if (!fs.existsSync(tmpFile)) {
      const detail =
        cleanCliDetail(res.stderr) ||
        cleanCliDetail(res.stdout) ||
        `exit code ${res.exitCode}`;
      return { ok: false, reason: `Scalene did not produce JSON output (${detail}).` };
    }

    const text = await fs.promises.readFile(tmpFile, 'utf8');
    const json = JSON.parse(text) as ScaleneJsonPayload;
    const data = parseScaleneJson(json, {
      rootPath: options.rootPath,
      bottleneckCpuThresholdPercent: options.bottleneckCpuThresholdPercent,
    });
    if (isWindows()) {
      data.limitations.push(
        'Scalene executed with --cpu-only on Windows; Python heap peak memory is collected via tracemalloc.'
      );
    }
    return { ok: true, data };
  } catch (err) {
    if (err instanceof Error && err.message.includes('cancelled')) {
      throw err;
    }
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fs.promises.rm(tmpFile, { force: true }).catch(() => undefined);
  }
}

export function mergeScaleneAndBuiltin(
  rootPath: string,
  scalene: ParsedScaleneData,
  builtin: RawBuiltinProfilerOutput,
  thresholdPercent: number
): { functions: ProfiledFunctionSummary[]; totalRunTimeMs: number; peakMemoryBytes?: number } {
  const scaleneByFile = new Map<string, ProfiledFunctionSummary[]>();
  for (const sf of scalene.functions) {
    const fileKey = normalizeFileLookupKey(sf.filePath);
    const list = scaleneByFile.get(fileKey) ?? [];
    list.push(sf);
    scaleneByFile.set(fileKey, list);
  }

  const builtinNameCountsByFile = new Map<string, Map<string, number>>();
  for (const bf of builtin.functions) {
    const fileKey = normalizeFileLookupKey(bf.filePath);
    const counts = builtinNameCountsByFile.get(fileKey) ?? new Map<string, number>();
    counts.set(bf.name, (counts.get(bf.name) ?? 0) + 1);
    builtinNameCountsByFile.set(fileKey, counts);
  }

  const merged: ProfiledFunctionSummary[] = [];
  const usedScalene = new Set<ProfiledFunctionSummary>();

  const findBestScaleneMatch = (
    resolvedFile: string,
    bf: RawBuiltinProfilerOutput['functions'][number]
  ): ProfiledFunctionSummary | undefined => {
    const fileCandidates = (scaleneByFile.get(resolvedFile) ?? []).filter(
      (sf) => !usedScalene.has(sf)
    );
    if (fileCandidates.length === 0) {
      return undefined;
    }

    // 1. Exact qualifiedName match (e.g. when Scalene or caller provides Class.method)
    const exactQ = fileCandidates.find(
      (sf) => sf.qualifiedName === bf.qualifiedName && bf.qualifiedName !== '<module>'
    );
    if (exactQ) {
      return exactQ;
    }

    // 2. Match same short name whose Scalene line falls inside the builtin AST range
    const inRange = fileCandidates
      .filter(
        (sf) =>
          sf.name === bf.name &&
          sf.range.start.line >= bf.range.start.line &&
          sf.range.start.line <= bf.range.end.line
      )
      .sort(
        (a, b) =>
          Math.abs(a.range.start.line - bf.range.start.line) -
          Math.abs(b.range.start.line - bf.range.start.line)
      );
    if (inRange.length > 0) {
      return inRange[0];
    }

    // 3. Fallback to short name ONLY when unambiguous on both sides in this file
    const builtinCount = builtinNameCountsByFile.get(resolvedFile)?.get(bf.name) ?? 0;
    const sameNameUnused = fileCandidates.filter((sf) => sf.name === bf.name);
    if (builtinCount === 1 && sameNameUnused.length === 1) {
      return sameNameUnused[0];
    }

    return undefined;
  };

  for (const bf of builtin.functions) {
    const resolvedFile = canonicalizePathSync(bf.filePath);
    const fileKey = normalizeFileLookupKey(resolvedFile);
    const relativePath = makeRelative(rootPath, resolvedFile);
    const sc = findBestScaleneMatch(fileKey, bf);
    if (sc) {
      usedScalene.add(sc);
    }

    const selfCpu = bf.selfCpuPercent ?? bf.cpuPercent;
    const cpuPercent = sc && sc.cpuPercent > 0 ? sc.cpuPercent : selfCpu;
    // Per-function peakMemoryBytes comes only from Scalene's per-function peak, never global process peak
    const peakMem = sc?.peakMemoryBytes ?? undefined;
    const allocBytes = sc?.allocatedBytes ?? bf.allocatedBytes ?? undefined;

    merged.push({
      language: 'python',
      filePath: resolvedFile,
      relativePath,
      name: bf.name,
      qualifiedName: bf.qualifiedName,
      range: bf.range,
      selfTimeMs: bf.selfTimeMs,
      totalTimeMs: bf.totalTimeMs,
      cpuPercent,
      selfCpuPercent: selfCpu,
      cumulativeCpuPercent: bf.cumulativeCpuPercent,
      pythonCpuPercent: sc?.pythonCpuPercent,
      cCpuPercent: sc?.cCpuPercent,
      peakMemoryBytes: peakMem,
      allocatedBytes: allocBytes,
      callCount: bf.callCount,
      confirmedBottleneck: cpuPercent >= thresholdPercent || selfCpu >= thresholdPercent,
      sourceProfiler: sc ? 'scalene+cProfile+tracemalloc' : 'cProfile+tracemalloc',
    });
  }

  for (const list of scaleneByFile.values()) {
    for (const sf of list) {
      if (!usedScalene.has(sf)) {
        merged.push(sf);
      }
    }
  }

  merged.sort((a, b) => b.selfTimeMs - a.selfTimeMs || b.totalTimeMs - a.totalTimeMs || b.cpuPercent - a.cpuPercent);

  return {
    functions: merged,
    totalRunTimeMs: Math.max(scalene.totalRunTimeMs, builtin.totalRunTimeMs),
    peakMemoryBytes: scalene.peakMemoryBytes ?? builtin.peakMemoryBytes ?? undefined,
  };
}

/**
 * Executes Python runtime profiling safely in isolated child processes without
 * modifying user source files, supporting Scalene with stdlib cProfile + tracemalloc
 * fallback and hybrid supplementation.
 */
export async function runPythonRuntimeProfiler(
  options: PythonRuntimeProfilingOptions
): Promise<RuntimeProfilingSummary> {
  const python = options.toolchain.python;
  if (!python) {
    throw new Error('Python 3 interpreter is not available.');
  }

  const safeEntry = await resolveSafePath(options.rootPath, options.entryFile);
  const entryRelativePath = makeRelative(options.rootPath, safeEntry);
  const args = options.args ?? [];
  const mode: ProfilerMode = options.mode ?? 'auto';
  const thresholdPercent = options.bottleneckCpuThresholdPercent ?? 15;
  const timeoutMs = options.timeoutMs ?? 30000;
  const scriptsDir = resolvePythonScriptsDir(options.extensionPath);
  const startedAt = Date.now();

  if (mode === 'scalene' && !options.toolchain.scalene.available) {
    throw new Error(
      `Scalene mode selected, but Scalene is not installed (${options.toolchain.scalene.installHint ?? 'pip install scalene'}).`
    );
  }

  const limitations: string[] = [];
  let scaleneResult: ParsedScaleneData | undefined;
  let usedProfilerTool = 'cProfile+tracemalloc';
  let toolVersion = `Python ${python.version} stdlib`;

  if (mode !== 'builtin' && options.toolchain.scalene.available) {
    const scalenePython = options.toolchain.scalene.python ?? python;
    const resolvedRoot = await fs.promises.realpath(path.resolve(options.rootPath));
    const attempt = await tryRunScalene({
      scalenePython,
      scaleneVersion: options.toolchain.scalene.version,
      rootPath: resolvedRoot,
      entryFile: safeEntry,
      args,
      timeoutMs,
      signal: options.signal,
      bottleneckCpuThresholdPercent: thresholdPercent,
    });

    if (attempt.ok) {
      scaleneResult = attempt.data;
      limitations.push(...attempt.data.limitations);
      usedProfilerTool = 'scalene';
      toolVersion = `Scalene ${options.toolchain.scalene.version ?? 'unknown'}`;
    } else {
      if (mode === 'scalene') {
        throw new Error(`Scalene profiling failed: ${attempt.reason}`);
      }
      limitations.push(
        `Scalene unavailable/failed (${attempt.reason}); fell back to built-in cProfile + tracemalloc.`
      );
    }
  } else if (mode === 'auto' && !options.toolchain.scalene.available) {
    limitations.push(
      `Scalene is not installed (${options.toolchain.scalene.installHint ?? 'pip install scalene'}); profiled with built-in cProfile + tracemalloc.`
    );
  }

  // Run stdlib profiler only when Scalene did not run/failed, produced 0 samples in auto mode, or timeit was explicitly requested
  let builtinResult: RawBuiltinProfilerOutput | undefined;
  const needsBuiltin =
    !scaleneResult ||
    (mode === 'auto' && scaleneResult.functions.length === 0) ||
    Boolean(options.targetFunction);

  if (!needsBuiltin && isWindows() && scaleneResult) {
    limitations.push(
      'Executed once under Scalene (--cpu-only on Windows) without double-running the script; use builtin mode for tracemalloc memory and exact call counts.'
    );
  }

  if (needsBuiltin) {
    builtinResult = await runBuiltinProfiler({
      python,
      rootPath: options.rootPath,
      entryFile: safeEntry,
      args,
      scriptsDir,
      timeoutMs,
      signal: options.signal,
      targetFunction: options.targetFunction,
      timeitIterations: options.timeitIterations,
    });
    if (builtinResult.scriptError) {
      limitations.push(`Target script reported runtime error: ${builtinResult.scriptError}`);
    }
    if (builtinResult.environment?.limitations) {
      limitations.push(...builtinResult.environment.limitations);
    }
    if (builtinResult.timeit?.error) {
      limitations.push(`timeit measurement failed for '${builtinResult.timeit.targetFunction}': ${builtinResult.timeit.error}`);
    }
  }

  let functions: ProfiledFunctionSummary[];
  let totalRunTimeMs: number;
  let peakMemoryBytes: number | undefined;
  const timeitMeasurement = builtinResult?.timeit ?? undefined;

  if (scaleneResult && builtinResult) {
    const merged = mergeScaleneAndBuiltin(
      options.rootPath,
      scaleneResult,
      builtinResult,
      thresholdPercent
    );
    functions = merged.functions;
    totalRunTimeMs = merged.totalRunTimeMs;
    peakMemoryBytes = merged.peakMemoryBytes;
    usedProfilerTool = timeitMeasurement && !timeitMeasurement.error
      ? 'scalene+cProfile+tracemalloc+timeit'
      : 'scalene+cProfile+tracemalloc';
    toolVersion = `Scalene ${options.toolchain.scalene.version ?? 'unknown'} + Python ${python.version}`;
  } else if (scaleneResult) {
    functions = scaleneResult.functions;
    totalRunTimeMs = scaleneResult.totalRunTimeMs;
    peakMemoryBytes = scaleneResult.peakMemoryBytes;
  } else if (builtinResult) {
    totalRunTimeMs = builtinResult.totalRunTimeMs;
    peakMemoryBytes = builtinResult.peakMemoryBytes ?? undefined;
    functions = builtinResult.functions.map((bf) => {
      const resolvedFile = path.resolve(bf.filePath);
      const selfCpu = bf.selfCpuPercent ?? bf.cpuPercent;
      return {
        language: 'python',
        filePath: resolvedFile,
        relativePath: makeRelative(options.rootPath, resolvedFile),
        name: bf.name,
        qualifiedName: bf.qualifiedName,
        range: bf.range,
        selfTimeMs: bf.selfTimeMs,
        totalTimeMs: bf.totalTimeMs,
        cpuPercent: selfCpu,
        selfCpuPercent: selfCpu,
        cumulativeCpuPercent: bf.cumulativeCpuPercent,
        // Global process peak memory must not be attributed to individual functions
        peakMemoryBytes: undefined,
        allocatedBytes: bf.allocatedBytes ?? undefined,
        callCount: bf.callCount,
        confirmedBottleneck: selfCpu >= thresholdPercent,
        sourceProfiler: builtinResult.environment?.profilerTool ?? 'cProfile+tracemalloc',
      };
    });
    usedProfilerTool = builtinResult.environment?.profilerTool ?? 'cProfile+tracemalloc';
    toolVersion = builtinResult.environment?.toolVersion ?? `Python ${python.version} stdlib`;
  } else {
    functions = [];
    totalRunTimeMs = 0;
  }

  if (timeitMeasurement) {
    functions = functions.map((fn) =>
      fn.qualifiedName === timeitMeasurement.targetFunction ||
      fn.name === timeitMeasurement.targetFunction
        ? { ...fn, timeit: timeitMeasurement }
        : fn
    );
  }

  const dedupedLimitations = Array.from(new Set(limitations));
  const environment: RuntimeEnvironment = {
    os:
      builtinResult?.environment?.os ??
      `${os.platform()} ${os.release()} (${os.arch()})`,
    runtimeOrCompilerVersion: `Python ${python.version}`,
    inputDescription: formatInputDescription(entryRelativePath, args),
    profilerTool: usedProfilerTool,
    toolVersion,
    limitations: dedupedLimitations,
  };

  return {
    profiledAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    entryFile: safeEntry,
    entryRelativePath,
    profilerMode: mode,
    totalRunTimeMs,
    peakMemoryBytes,
    confirmedBottlenecksCount: functions.filter((f) => f.confirmedBottleneck).length,
    runtimeOnlyCount: 0,
    functions,
    ...(timeitMeasurement ? { timeit: timeitMeasurement } : {}),
    environment,
    limitations: dedupedLimitations,
  };
}
