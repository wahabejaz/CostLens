import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ProfiledFunctionSummary,
  RuntimeEnvironment,
  RuntimeProfilingSummary,
} from '../../core/findings';
import { isPathInsideRoot, resolveSafePath } from '../../security/pathValidator';
import { runProcess } from '../../security/processRunner';
import { toPosixPath } from '../../utils/platform';
import { CppToolchainStatus } from '../toolManager';
import {
  buildCppCompileArgs,
  fromWslPath,
  normalizeComparePath,
  parseCompileCommandsJson,
  resolveCompanionCppSources,
  resolveMsvcEnv,
  toWslPath,
} from './cppBuildHelper';

export interface CppRuntimeProfilingOptions {
  rootPath: string;
  entryFile: string;
  args?: readonly string[];
  compileFlags?: readonly string[];
  toolchain: CppToolchainStatus;
  bottleneckCpuThresholdPercent?: number;
  callgrindFile?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function stripCppSignature(rawFnName: string): string {
  const withoutArgs = rawFnName.split('(')[0]?.trim() ?? rawFnName.trim();
  const parts = withoutArgs.split(/\s+/);
  return parts[parts.length - 1] || withoutArgs;
}

/**
 * Parses `valgrind --tool=callgrind` output text into a C++ RuntimeProfilingSummary,
 * resolving source locations strictly inside `rootPath`.
 */
export function parseCallgrindOutput(
  callgrindText: string,
  options: {
    rootPath: string;
    entryFile: string;
    compilerFlags?: readonly string[];
    bottleneckCpuThresholdPercent?: number;
    measuredWallMs?: number;
    toolVersion?: string;
    limitations?: readonly string[];
  }
): RuntimeProfilingSummary {
  const rootPath = path.resolve(options.rootPath);
  const threshold = options.bottleneckCpuThresholdPercent ?? 15;

  const fileIds = new Map<string, string>();
  const fnIds = new Map<string, string>();

  const resolveIndexed = (
    rawValue: string,
    table: Map<string, string>
  ): string => {
    const trimmed = rawValue.trim();
    const idAndName = /^\((\d+)\)\s+(.+)$/.exec(trimmed);
    if (idAndName) {
      table.set(idAndName[1], idAndName[2].trim());
      return idAndName[2].trim();
    }
    const idOnly = /^\((\d+)\)$/.exec(trimmed);
    if (idOnly) {
      return table.get(idOnly[1]) ?? trimmed;
    }
    return trimmed;
  };

  let currentFile = '';
  let currentFn = '';
  let pendingCallCount = 0;
  let pendingCalleeFile = '';
  let pendingCalleeFn = '';
  let expectingCallCost = false;
  let totalIr = 0;
  let commandDesc = path.basename(options.entryFile);

  const fnStats = new Map<
    string,
    {
      filePath: string;
      qualifiedName: string;
      selfIr: number;
      totalIr: number;
      minLine: number;
      calls: number;
    }
  >();

  const ensureStat = (filePath: string, qualifiedName: string, line = 1) => {
    const key = `${path.resolve(filePath)}::${qualifiedName}`;
    let entry = fnStats.get(key);
    if (!entry) {
      entry = {
        filePath: path.resolve(filePath),
        qualifiedName,
        selfIr: 0,
        totalIr: 0,
        minLine: line,
        calls: 0,
      };
      fnStats.set(key, entry);
    } else if (line > 0 && (entry.minLine <= 0 || line < entry.minLine)) {
      entry.minLine = line;
    }
    return entry;
  };

  for (const rawLine of callgrindText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('cmd:')) {
      commandDesc = line.slice(4).trim() || commandDesc;
      continue;
    }
    if (line.startsWith('totals:')) {
      const val = Number(line.slice(7).trim().split(/\s+/)[0]);
      if (Number.isFinite(val) && val > 0) {
        totalIr = val;
      }
      continue;
    }
    if (line.startsWith('fl=')) {
      const raw = resolveIndexed(line.slice(3), fileIds);
      currentFile = fromWslPath(raw);
      continue;
    }
    if (line.startsWith('fi=') || line.startsWith('fe=')) {
      const raw = resolveIndexed(line.slice(3), fileIds);
      currentFile = (raw ? fromWslPath(raw) : '') || currentFile;
      continue;
    }
    if (line.startsWith('fn=')) {
      currentFn = resolveIndexed(line.slice(3), fnIds);
      expectingCallCost = false;
      continue;
    }
    if (line.startsWith('cfi=')) {
      const raw = resolveIndexed(line.slice(4), fileIds);
      pendingCalleeFile = raw ? fromWslPath(raw) : '';
      continue;
    }
    if (line.startsWith('cfn=')) {
      pendingCalleeFn = resolveIndexed(line.slice(4), fnIds);
      continue;
    }
    if (line.startsWith('calls=')) {
      const countPart = Number(line.slice(6).trim().split(/\s+/)[0]);
      pendingCallCount = Number.isFinite(countPart) ? countPart : 0;
      expectingCallCost = true;
      continue;
    }

    const costMatch = /^(\d+|\*\+\d+|\*-\d+|\*)\s+(\d+)/.exec(line);
    if (costMatch) {
      const lineNum = /^\d+$/.test(costMatch[1]) ? Number(costMatch[1]) : 1;
      const irCost = Number(costMatch[2]);
      if (!Number.isFinite(irCost)) {
        continue;
      }

      if (expectingCallCost) {
        expectingCallCost = false;
        if (currentFile && currentFn && isPathInsideRoot(rootPath, currentFile)) {
          const caller = ensureStat(currentFile, stripCppSignature(currentFn), lineNum);
          caller.totalIr += irCost;
        }
        const calleeFile = pendingCalleeFile || currentFile;
        if (calleeFile && pendingCalleeFn && isPathInsideRoot(rootPath, calleeFile)) {
          const callee = ensureStat(calleeFile, stripCppSignature(pendingCalleeFn), 1);
          callee.calls += pendingCallCount;
        }
        pendingCallCount = 0;
        pendingCalleeFile = '';
        pendingCalleeFn = '';
      } else if (currentFile && currentFn && isPathInsideRoot(rootPath, currentFile)) {
        const stat = ensureStat(currentFile, stripCppSignature(currentFn), lineNum);
        stat.selfIr += irCost;
        stat.totalIr += irCost;
      }
    }
  }

  if (totalIr <= 0) {
    for (const s of fnStats.values()) {
      totalIr += s.selfIr;
    }
  }

  const totalRunTimeMs = options.measuredWallMs ?? 0;
  const functions: ProfiledFunctionSummary[] = [];
  for (const stat of fnStats.values()) {
    const cpuPercent =
      totalIr > 0 ? Number(((stat.totalIr / totalIr) * 100).toFixed(2)) : 0;
    const selfPercent = totalIr > 0 ? stat.selfIr / totalIr : 0;
    const totalShare = totalIr > 0 ? stat.totalIr / totalIr : 0;
    const qname = stat.qualifiedName;
    const shortName = qname.includes('::') ? qname.split('::').pop()! : qname;

    functions.push({
      language: 'cpp',
      filePath: stat.filePath,
      relativePath: toPosixPath(path.relative(rootPath, stat.filePath)),
      name: shortName,
      qualifiedName: qname,
      range: {
        start: { line: Math.max(1, stat.minLine), column: 1 },
        end: { line: Math.max(1, stat.minLine), column: 2 },
      },
      selfTimeMs: Number((totalRunTimeMs * selfPercent).toFixed(3)),
      totalTimeMs: Number((totalRunTimeMs * totalShare).toFixed(3)),
      cpuPercent,
      callCount: stat.calls > 0 ? stat.calls : undefined,
      confirmedBottleneck: cpuPercent >= threshold,
      sourceProfiler: 'callgrind',
    });
  }

  functions.sort((a, b) => b.cpuPercent - a.cpuPercent || b.totalTimeMs - a.totalTimeMs);

  const limitations = [...(options.limitations ?? [])];
  limitations.push(
    'Callgrind reports instruction-fetch counts (Ir) rather than wall-clock CPU cycles or cache misses unless `--cache-sim=yes` is enabled.'
  );

  const environment: RuntimeEnvironment = {
    os: `${os.platform()} ${os.release()}`,
    runtimeOrCompilerVersion: 'C++ (Callgrind)',
    compilerFlags: options.compilerFlags ? [...options.compilerFlags] : ['-O2', '-g'],
    inputDescription: commandDesc,
    profilerTool: 'callgrind',
    toolVersion: options.toolVersion ?? 'unknown',
    limitations,
  };

  return {
    profiledAt: new Date().toISOString(),
    durationMs: Math.round(totalRunTimeMs),
    entryFile: path.resolve(options.entryFile),
    entryRelativePath: toPosixPath(path.relative(rootPath, options.entryFile)),
    profilerMode: 'builtin',
    totalRunTimeMs,
    confirmedBottlenecksCount: functions.filter((f) => f.confirmedBottleneck).length,
    runtimeOnlyCount: 0,
    functions,
    environment,
    limitations,
  };
}

/**
 * Compiles and profiles a C++ entrypoint in an isolated temporary directory without
 * modifying any user source files. Uses Callgrind when available, or timed execution
 * fallback when Valgrind is absent.
 */
export async function runCppRuntimeProfiler(
  options: CppRuntimeProfilingOptions
): Promise<RuntimeProfilingSummary> {
  const rootPath = path.resolve(options.rootPath);
  const timeoutMs = options.timeoutMs ?? 30000;
  const entrySafe = await resolveSafePath(rootPath, options.entryFile);
  if (!isPathInsideRoot(rootPath, entrySafe)) {
    throw new Error(`Security violation: entrypoint "${options.entryFile}" escapes project root.`);
  }

  const compileFlags = options.compileFlags?.length
    ? [...options.compileFlags]
    : ['-O2', '-std=c++17'];
  const args = options.args ? [...options.args] : [];

  if (options.callgrindFile) {
    const cgSafe = await resolveSafePath(rootPath, options.callgrindFile);
    const text = await fs.promises.readFile(cgSafe, 'utf8');
    return parseCallgrindOutput(text, {
      rootPath,
      entryFile: entrySafe,
      compilerFlags: compileFlags,
      bottleneckCpuThresholdPercent: options.bottleneckCpuThresholdPercent,
      toolVersion: options.toolchain.callgrind.version,
      limitations: options.toolchain.limitations,
    });
  }

  if (!options.toolchain.compiler && !options.toolchain.callgrind.useWsl) {
    throw new Error(
      'No C++ compiler (clang++, g++, or MSVC cl.exe) was found to compile and profile C++ code.'
    );
  }

  const compileCommands = options.toolchain.compileCommandsPath
    ? await parseCompileCommandsJson(options.toolchain.compileCommandsPath, rootPath)
    : [];
  const ccEntry = compileCommands.find(
    (cc) => normalizeComparePath(cc.filePath) === normalizeComparePath(entrySafe)
  );
  const effectiveFlags =
    ccEntry && ccEntry.flags.length > 0 ? ccEntry.flags : compileFlags;
  const companionSources = await resolveCompanionCppSources(
    rootPath,
    entrySafe,
    compileCommands
  );
  const allSources = [entrySafe, ...companionSources];

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-cpp-prof-'));
  try {
    // WSL Callgrind path on Windows when WSL + valgrind + g++ are installed
    if (options.toolchain.callgrind.available && options.toolchain.callgrind.useWsl) {
      const wslExe = toWslPath(path.join(tmpDir, 'costlens_target_wsl'));
      const wslCgOut = toWslPath(path.join(tmpDir, 'callgrind.out'));
      const wslSources = allSources.map(toWslPath);
      const wslFlags = effectiveFlags.filter((f) => !f.startsWith('/'));
      const wslCompile = await runProcess(
        'wsl',
        [
          'g++',
          ...wslFlags,
          '-g',
          '-I',
          toWslPath(path.dirname(entrySafe)),
          '-I',
          toWslPath(rootPath),
          ...wslSources,
          '-o',
          wslExe,
        ],
        { cwd: rootPath, timeoutMs, signal: options.signal }
      );
      if (wslCompile.exitCode === 0) {
        const started = process.hrtime.bigint();
        const valRes = await runProcess(
          'wsl',
          ['valgrind', '--tool=callgrind', `--callgrind-out-file=${wslCgOut}`, wslExe, ...args],
          { cwd: rootPath, timeoutMs, signal: options.signal }
        );
        const wallMs = Number(process.hrtime.bigint() - started) / 1_000_000;
        const winCgOut = path.join(tmpDir, 'callgrind.out');
        if (valRes.exitCode === 0 && fs.existsSync(winCgOut)) {
          const cgText = await fs.promises.readFile(winCgOut, 'utf8');
          return parseCallgrindOutput(cgText, {
            rootPath,
            entryFile: entrySafe,
            compilerFlags: [...wslFlags, '-g'],
            bottleneckCpuThresholdPercent: options.bottleneckCpuThresholdPercent,
            measuredWallMs: wallMs,
            toolVersion: `${options.toolchain.callgrind.version} (WSL)`,
            limitations: options.toolchain.limitations,
          });
        }
      }
    }

    if (!options.toolchain.compiler) {
      throw new Error(
        'No native C++ compiler (clang++, g++, or MSVC cl.exe) was found to compile and profile C++ code.'
      );
    }

    const exeName = process.platform === 'win32' ? 'costlens_target.exe' : 'costlens_target';
    const exePath = path.join(tmpDir, exeName);
    const compilerEnv =
      options.toolchain.compiler.kind === 'cl'
        ? resolveMsvcEnv(options.toolchain.compiler.command)
        : undefined;
    const compileArgs = buildCppCompileArgs({
      compiler: options.toolchain.compiler,
      compileFlags: effectiveFlags,
      sources: allSources,
      includeDirs: [path.dirname(entrySafe), rootPath],
      outputExe: exePath,
      objDir: tmpDir,
      extraFlags: ['-g'],
    });

    const compileRes = await runProcess(options.toolchain.compiler.command, compileArgs, {
      cwd: rootPath,
      env: compilerEnv,
      timeoutMs,
      signal: options.signal,
    });

    if (compileRes.exitCode !== 0) {
      throw new Error(
        `C++ compilation failed (exit ${compileRes.exitCode}): ${compileRes.stderr.trim() || compileRes.stdout.trim()}`
      );
    }

    if (
      options.toolchain.callgrind.available &&
      options.toolchain.callgrind.command &&
      !options.toolchain.callgrind.useWsl
    ) {
      const cgOutPath = path.join(tmpDir, 'callgrind.out');
      const started = process.hrtime.bigint();
      const valRes = await runProcess(
        options.toolchain.callgrind.command,
        ['--tool=callgrind', `--callgrind-out-file=${cgOutPath}`, exePath, ...args],
        {
          cwd: rootPath,
          timeoutMs,
          signal: options.signal,
        }
      );
      const wallMs = Number(process.hrtime.bigint() - started) / 1_000_000;
      if (valRes.exitCode === 0 && fs.existsSync(cgOutPath)) {
        const cgText = await fs.promises.readFile(cgOutPath, 'utf8');
        return parseCallgrindOutput(cgText, {
          rootPath,
          entryFile: entrySafe,
          compilerFlags: [...effectiveFlags, '-g'],
          bottleneckCpuThresholdPercent: options.bottleneckCpuThresholdPercent,
          measuredWallMs: wallMs,
          toolVersion: options.toolchain.callgrind.version,
          limitations: options.toolchain.limitations,
        });
      }
    }

    // Fallback: isolated native binary execution timing
    const started = process.hrtime.bigint();
    const runRes = await runProcess(exePath, args, {
      cwd: rootPath,
      timeoutMs,
      signal: options.signal,
    });
    const wallMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    if (runRes.exitCode !== 0) {
      throw new Error(
        `C++ target exited with code ${runRes.exitCode}: ${runRes.stderr.trim() || runRes.stdout.trim()}`
      );
    }

    const limitations = [
      ...options.toolchain.limitations,
      options.toolchain.callgrind.reason ??
        'Callgrind unavailable; measured total executable wall-clock time without per-function instruction sampling.',
    ];

    const environment: RuntimeEnvironment = {
      os: `${os.platform()} ${os.release()}`,
      runtimeOrCompilerVersion: `${options.toolchain.compiler.kind} ${options.toolchain.compiler.version}`,
      compilerFlags: effectiveFlags,
      inputDescription: `${toPosixPath(path.relative(rootPath, entrySafe))} ${args.join(' ')}`.trim(),
      profilerTool: `${options.toolchain.compiler.kind}-wallclock`,
      toolVersion: options.toolchain.compiler.version,
      limitations,
    };

    return {
      profiledAt: new Date().toISOString(),
      durationMs: Math.round(wallMs),
      entryFile: entrySafe,
      entryRelativePath: toPosixPath(path.relative(rootPath, entrySafe)),
      profilerMode: 'builtin',
      totalRunTimeMs: Number(wallMs.toFixed(3)),
      confirmedBottlenecksCount: 0,
      runtimeOnlyCount: 0,
      functions: [],
      environment,
      limitations,
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
}
