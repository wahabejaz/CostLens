import * as fs from 'fs';
import * as path from 'path';
import {
  canonicalizePathSync,
  getCanonicalRelativePath,
  isPathInsideRoot,
} from '../../security/pathValidator';
import { parseCliArgs } from '../../utils/cliArgs';
import { CppCompilerSpec } from '../toolManager';

export interface CompileCommandInfo {
  filePath: string;
  directory: string;
  flags: string[];
  includeFlags: string[];
  libraryDirs: string[];
  libraries: string[];
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'build',
  'dist',
  'out',
  'out-test',
  'CMakeFiles',
  '.venv',
  'venv',
  '.vscode-test',
]);

const CPP_SOURCE_EXTS = new Set(['.cpp', '.cc', '.cxx', '.c++']);
const CPP_STAGE_EXTS = new Set([
  '.cpp',
  '.cc',
  '.cxx',
  '.c++',
  '.c',
  '.h',
  '.hpp',
  '.hh',
  '.hxx',
  '.h++',
]);

function extractCompilerFlagsFromTokens(
  tokens: readonly string[],
  baseDir: string
): { flags: string[]; includeFlags: string[]; libraryDirs: string[]; libraries: string[] } {
  const flags: string[] = [];
  const includeFlags: string[] = [];
  const libraryDirs: string[] = [];
  const libraries: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '-I' || tok === '/I' || tok === '-isystem') {
      const next = tokens[i + 1];
      if (next) {
        const resolved = path.isAbsolute(next) ? next : path.resolve(baseDir, next);
        const flag = tok === '/I' ? `/I${resolved}` : `-I${resolved}`;
        flags.push(flag);
        includeFlags.push(flag);
        i++;
      }
      continue;
    }

    if (tok.startsWith('-I') && tok.length > 2) {
      const rawDir = tok.slice(2);
      const resolved = path.isAbsolute(rawDir) ? rawDir : path.resolve(baseDir, rawDir);
      const f = `-I${resolved}`;
      flags.push(f);
      includeFlags.push(f);
      continue;
    }

    if (tok.startsWith('-isystem') && tok.length > 8) {
      const rawDir = tok.slice(8);
      const resolved = path.isAbsolute(rawDir) ? rawDir : path.resolve(baseDir, rawDir);
      const f = `-I${resolved}`;
      flags.push(f);
      includeFlags.push(f);
      continue;
    }

    if (tok.startsWith('/I') && tok.length > 2) {
      const rawDir = tok.slice(2);
      const resolved = path.isAbsolute(rawDir) ? rawDir : path.resolve(baseDir, rawDir);
      const f = `/I${resolved}`;
      flags.push(f);
      includeFlags.push(f);
      continue;
    }

    if (tok === '-L') {
      const next = tokens[i + 1];
      if (next) {
        libraryDirs.push(path.isAbsolute(next) ? next : path.resolve(baseDir, next));
        i++;
      }
      continue;
    }

    if (tok.startsWith('-L') && tok.length > 2) {
      const rawDir = tok.slice(2);
      libraryDirs.push(path.isAbsolute(rawDir) ? rawDir : path.resolve(baseDir, rawDir));
      continue;
    }

    if (tok.startsWith('/LIBPATH:') && tok.length > 9) {
      const rawDir = tok.slice(9);
      libraryDirs.push(path.isAbsolute(rawDir) ? rawDir : path.resolve(baseDir, rawDir));
      continue;
    }

    if (tok === '-l') {
      const next = tokens[i + 1];
      if (next) {
        libraries.push(next);
        i++;
      }
      continue;
    }

    if (tok.startsWith('-l') && tok.length > 2) {
      libraries.push(tok.slice(2));
      continue;
    }

    if (tok.toLowerCase().endsWith('.lib') && !tok.startsWith('-')) {
      libraries.push(tok);
      continue;
    }

    if (
      tok.startsWith('-std=') ||
      tok.startsWith('/std:') ||
      tok.startsWith('-D') ||
      tok.startsWith('/D') ||
      /^-O[0-3s]$/.test(tok) ||
      /^\/O[12dxt]$/.test(tok) ||
      tok === '-pthread' ||
      tok === '-Wall' ||
      tok === '-Wextra' ||
      tok === '-Werror'
    ) {
      flags.push(tok);
    }
  }

  return { flags, includeFlags, libraryDirs, libraries };
}

/**
 * Parses `compile_commands.json` entries scoped inside `rootPath` and extracts
 * compiler flags, C++ standard flags, and include directories per translation unit.
 */
export async function parseCompileCommandsJson(
  compileCommandsPath: string,
  rootPath: string
): Promise<CompileCommandInfo[]> {
  let rawText: string;
  try {
    rawText = await fs.promises.readFile(compileCommandsPath, 'utf8');
  } catch {
    return [];
  }

  let entries: unknown;
  try {
    entries = JSON.parse(rawText);
  } catch {
    return [];
  }

  if (!Array.isArray(entries)) {
    return [];
  }

  const results: CompileCommandInfo[] = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as {
      directory?: unknown;
      file?: unknown;
      arguments?: unknown;
      command?: unknown;
    };
    if (typeof rec.file !== 'string') {
      continue;
    }
    const baseDir =
      typeof rec.directory === 'string' && rec.directory.trim()
        ? path.resolve(rec.directory)
        : path.dirname(compileCommandsPath);
    const resolvedFile = path.isAbsolute(rec.file)
      ? path.resolve(rec.file)
      : path.resolve(baseDir, rec.file);

    if (!isPathInsideRoot(rootPath, resolvedFile)) {
      continue;
    }

    const tokens: string[] = Array.isArray(rec.arguments)
      ? rec.arguments.filter((t): t is string => typeof t === 'string')
      : typeof rec.command === 'string'
        ? parseCliArgs(rec.command)
        : [];

    const { flags, includeFlags, libraryDirs, libraries } = extractCompilerFlagsFromTokens(tokens, baseDir);
    results.push({
      filePath: resolvedFile,
      directory: baseDir,
      flags,
      includeFlags,
      libraryDirs,
      libraries,
    });
  }

  return results;
}

export function normalizeComparePath(p: string): string {
  const resolved = canonicalizePathSync(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function stripCppCommentsAndStringsForScan(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\r\n]*/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

/**
 * Returns true if the translation unit defines an executable program or
 * test/benchmark framework entry point (`main`, `wmain`, `_tmain`, `WinMain`,
 * `wWinMain`, `BENCHMARK_MAIN`, `CATCH_CONFIG_MAIN`, `DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN`,
 * `BOOST_TEST_MAIN`, or `TEST_MAIN`).
 */
export function hasMainEntrypoint(text: string): boolean {
  const stripped = stripCppCommentsAndStringsForScan(text);
  return (
    /\b(?:int|void|auto)\s+(?:main|wmain|_tmain|WinMain|wWinMain)\s*\(/.test(stripped) ||
    /\b(?:BENCHMARK_MAIN|TEST_MAIN)\s*\(/.test(stripped) ||
    /^\s*#\s*define\s+(?:CATCH_CONFIG_MAIN|DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN|BOOST_TEST_MAIN)\b/m.test(
      stripped
    )
  );
}

/**
 * Returns true if a C++ source contains unit-test or benchmark framework macros
 * / headers (i.e., an actual test/benchmark translation unit rather than a shared
 * helper or utility implementation).
 */
export function isTestSourceOrFrameworkTu(_filePath: string, text: string): boolean {
  const stripped = stripCppCommentsAndStringsForScan(text);
  return (
    /\b(?:TEST|TEST_F|TEST_P|TYPED_TEST|TEST_CASE|SCENARIO|BOOST_AUTO_TEST_CASE|BENCHMARK)\s*\(/.test(
      stripped
    ) ||
    /#\s*include\s*[<"](?:gtest\/gtest\.h|gmock\/gmock\.h|boost\/test\/|catch2\/|doctest\/)/.test(
      text
    )
  );
}

/**
 * Rebases workspace-local `-I` / `/I` flags from `rootPath` to `stageDir`
 * so staged candidate builds resolve edited headers in `stageDir` first.
 */
export function rebaseFlagsForStagedWorkspace(
  flags: readonly string[],
  rootPath: string,
  stageDir: string
): string[] {
  const rootResolved = canonicalizePathSync(rootPath);
  const stageResolved = canonicalizePathSync(stageDir);
  return flags.map((flag) => {
    const prefix = flag.startsWith('/I') ? '/I' : flag.startsWith('-I') ? '-I' : undefined;
    if (!prefix || flag.length <= 2) {
      return flag;
    }
    const dirPath = flag.slice(2);
    if (path.isAbsolute(dirPath) && isPathInsideRoot(rootResolved, dirPath)) {
      const rel = getCanonicalRelativePath(rootResolved, dirPath);
      const rebased = rel ? path.resolve(stageDir, rel) : path.resolve(stageDir);
      if (isPathInsideRoot(stageResolved, rebased)) {
        return `${prefix}${rebased}`;
      }
    }
    return flag;
  });
}

/**
 * Collects merged compile flags, library directories, and libraries from
 * `compile_commands.json` across one or more target source files.
 */
export function mergeCompileCommandFlags(
  compileCommands: readonly CompileCommandInfo[],
  targetFiles: readonly string[],
  fallbackFlags: readonly string[]
): { flags: string[]; libraryDirs: string[]; libraries: string[] } {
  const byFile = new Map(compileCommands.map((cc) => [normalizeComparePath(cc.filePath), cc]));
  const flagSet = new Set<string>();
  const libDirSet = new Set<string>();
  const libSet = new Set<string>();
  let matchedAny = false;

  for (const fp of targetFiles) {
    const entry = byFile.get(normalizeComparePath(fp));
    if (!entry) {
      continue;
    }
    matchedAny = true;
    for (const f of entry.flags) {
      flagSet.add(f);
    }
    for (const d of entry.libraryDirs) {
      libDirSet.add(d);
    }
    for (const l of entry.libraries) {
      libSet.add(l);
    }
  }

  return {
    flags: matchedAny && flagSet.size > 0 ? Array.from(flagSet) : [...fallbackFlags],
    libraryDirs: Array.from(libDirSet),
    libraries: Array.from(libSet),
  };
}

function prependEnvSearchDirs(
  env: NodeJS.ProcessEnv,
  dirs: readonly string[],
  platform: NodeJS.Platform
): void {
  const sep = platform === 'win32' ? ';' : ':';
  if (platform === 'win32') {
    const pathKeys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH');
    const primaryKey = pathKeys.find((k) => k === 'Path') ?? pathKeys[0] ?? 'PATH';
    const existingValues = pathKeys
      .map((k) => env[k])
      .filter((v): v is string => Boolean(v && v.trim()));
    for (const k of pathKeys) {
      if (k !== primaryKey) {
        delete env[k];
      }
    }
    const existing = existingValues.join(sep);
    env[primaryKey] = existing ? `${dirs.join(sep)}${sep}${existing}` : dirs.join(sep);
    return;
  }

  const existingPath = env.PATH;
  env.PATH = existingPath ? `${dirs.join(sep)}${sep}${existingPath}` : dirs.join(sep);
  const existingLd = env.LD_LIBRARY_PATH;
  env.LD_LIBRARY_PATH = existingLd ? `${dirs.join(':')}:${existingLd}` : dirs.join(':');
}

/**
 * Builds an environment with dynamic library `binDirs` prepended to `PATH`
 * without creating duplicate `Path`/`PATH` keys on Windows, while preserving
 * `LD_LIBRARY_PATH` and unrelated variables on POSIX.
 */
export function buildRuntimeExecutionEnv(
  binDirs?: readonly string[],
  baseEnv?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv | undefined {
  const cleanDirs = Array.from(new Set((binDirs ?? []).map((d) => d.trim()).filter(Boolean)));
  if (cleanDirs.length === 0) {
    return baseEnv;
  }
  const env: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
  prependEnvSearchDirs(env, cleanDirs, platform);
  return env;
}

/**
 * Discovers companion `.cpp`/`.cc`/`.cxx` translation units in `rootPath` (or
 * `compile_commands.json`) that do not define `main(`, so multi-source C++ projects
 * compile and link cleanly without duplicate `main` symbol errors.
 */
export async function resolveCompanionCppSources(
  rootPath: string,
  entryFile: string,
  compileCommands?: readonly CompileCommandInfo[]
): Promise<string[]> {
  const rootResolved = canonicalizePathSync(rootPath);
  const entryNorm = normalizeComparePath(entryFile);
  const entryRel = getCanonicalRelativePath(rootResolved, entryFile).replace(/\\/g, '/').toLowerCase();
  const entryInTestDir = /(?:^|\/)(?:test|tests)\//.test(entryRel);
  const candidates = new Set<string>();

  if (compileCommands && compileCommands.length > 0) {
    for (const cc of compileCommands) {
      const ext = path.extname(cc.filePath).toLowerCase();
      if (CPP_SOURCE_EXTS.has(ext) && normalizeComparePath(cc.filePath) !== entryNorm) {
        candidates.add(canonicalizePathSync(cc.filePath));
      }
    }
  } else {
    const walk = async (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.isDirectory()) {
          const isTestSubdir = ent.name.toLowerCase() === 'test' || ent.name.toLowerCase() === 'tests';
          if (!SKIP_DIRS.has(ent.name) && (!isTestSubdir || entryInTestDir)) {
            await walk(path.join(dir, ent.name));
          }
          continue;
        }
        if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (CPP_SOURCE_EXTS.has(ext)) {
            const full = canonicalizePathSync(path.join(dir, ent.name));
            if (normalizeComparePath(full) !== entryNorm) {
              candidates.add(full);
            }
          }
        }
      }
    };
    await walk(rootResolved);
  }

  const companions: string[] = [];
  for (const filePath of candidates) {
    try {
      const text = await fs.promises.readFile(filePath, 'utf8');
      if (hasMainEntrypoint(text)) {
        continue;
      }
      const rel = getCanonicalRelativePath(rootResolved, filePath).replace(/\\/g, '/').toLowerCase();
      const inTestDir = /(?:^|\/)(?:test|tests)\//.test(rel);
      if (!entryInTestDir && inTestDir) {
        continue;
      }
      // Exclude test executables & framework test files, while keeping shared non-main helpers in test/
      if (isTestSourceOrFrameworkTu(filePath, text)) {
        continue;
      }
      const relativePath = getCanonicalRelativePath(rootResolved, filePath);
      const rootRelativePath = path.resolve(rootPath, relativePath);
      if (!isPathInsideRoot(rootResolved, rootRelativePath)) {
        continue;
      }
      companions.push(rootRelativePath);
    } catch {
      // Ignore unreadable companion source
    }
  }

  return companions.sort();
}

/**
 * Copies C++ sources and headers from `rootPath` into `tmpDir` preserving relative
 * paths, then overlays `candidateCode` onto `targetFile`'s staged path. Compiling
 * inside `tmpDir` ensures `#include "header.h"` resolves to the candidate header.
 */
export async function stageCppWorkspaceCopy(
  rootPath: string,
  tmpDir: string,
  targetFile: string,
  candidateCode: string
): Promise<{
  stagedTarget: string;
  toStagedPath: (absPath: string) => string;
}> {
  const rootResolved = canonicalizePathSync(rootPath);
  const tmpResolved = canonicalizePathSync(tmpDir);
  const targetResolved = canonicalizePathSync(targetFile);

  if (!isPathInsideRoot(rootResolved, targetResolved)) {
    throw new Error(`Security violation: target "${targetFile}" escapes project root "${rootPath}".`);
  }

  const walkCopy = async (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const srcPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          await walkCopy(srcPath);
        }
        continue;
      }
      if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (
          CPP_STAGE_EXTS.has(ext) ||
          ext === '.cmake' ||
          ent.name.toLowerCase() === 'cmakelists.txt'
        ) {
          const rel = getCanonicalRelativePath(rootResolved, srcPath);
          const dst = path.resolve(tmpResolved, rel);
          if (!isPathInsideRoot(tmpResolved, dst)) {
            throw new Error(`Security violation: staged file "${dst}" escapes staging directory "${tmpDir}".`);
          }
          await fs.promises.mkdir(path.dirname(dst), { recursive: true });
          await fs.promises.copyFile(srcPath, dst);
        }
      }
    }
  };

  await walkCopy(rootResolved);

  const targetRel = getCanonicalRelativePath(rootResolved, targetResolved);
  const stagedTarget = path.resolve(tmpResolved, targetRel);
  if (!isPathInsideRoot(tmpResolved, stagedTarget)) {
    throw new Error(`Security violation: staged target "${stagedTarget}" escapes staging directory "${tmpDir}".`);
  }
  await fs.promises.mkdir(path.dirname(stagedTarget), { recursive: true });
  await fs.promises.writeFile(stagedTarget, candidateCode, 'utf8');

  const toStagedPath = (absPath: string): string => {
    const resolved = canonicalizePathSync(absPath);
    if (isPathInsideRoot(rootResolved, resolved)) {
      const rel = getCanonicalRelativePath(rootResolved, resolved);
      const staged = rel ? path.resolve(tmpResolved, rel) : tmpResolved;
      if (isPathInsideRoot(tmpResolved, staged)) {
        return staged;
      }
    }
    return resolved;
  };

  return { stagedTarget, toStagedPath };
}

function pickLatestVersionDir(parentDir: string): string | undefined {
  if (!fs.existsSync(parentDir)) {
    return undefined;
  }
  try {
    const dirs = fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    return dirs[0] ? path.join(parentDir, dirs[0]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds an environment with MSVC `INCLUDE` and `LIB` paths when invoking `cl.exe`
 * outside a Visual Studio Developer Command Prompt while keeping `shell: false`.
 */
export function resolveMsvcEnv(clCommand: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const binDir = path.dirname(path.resolve(clCommand));
  const targetArchFolder = path.basename(binDir).toLowerCase();
  const archSubdir =
    targetArchFolder === 'x86' || targetArchFolder === 'arm64' ? targetArchFolder : 'x64';
  const msvcRoot = path.resolve(binDir, '..', '..', '..');
  const vcInclude = path.join(msvcRoot, 'include');
  const vcLibArch = path.join(msvcRoot, 'lib', archSubdir);

  const includeDirs: string[] = [];
  const libDirs: string[] = [];

  if (fs.existsSync(vcInclude)) {
    includeDirs.push(vcInclude);
  }
  if (fs.existsSync(vcLibArch)) {
    libDirs.push(vcLibArch);
  }

  const sdkIncludeBase = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include';
  const sdkLibBase = 'C:\\Program Files (x86)\\Windows Kits\\10\\Lib';
  const sdkIncludeVer = pickLatestVersionDir(sdkIncludeBase);
  const sdkLibVer = pickLatestVersionDir(sdkLibBase);

  if (sdkIncludeVer) {
    for (const sub of ['ucrt', 'um', 'shared', 'winrt', 'cppwinrt']) {
      const p = path.join(sdkIncludeVer, sub);
      if (fs.existsSync(p)) {
        includeDirs.push(p);
      }
    }
  }
  if (sdkLibVer) {
    for (const sub of ['ucrt', 'um']) {
      const p = path.join(sdkLibVer, sub, archSubdir);
      if (fs.existsSync(p)) {
        libDirs.push(p);
      }
    }
  }

  if (includeDirs.length > 0) {
    env.INCLUDE = env.INCLUDE
      ? `${includeDirs.join(';')};${env.INCLUDE}`
      : includeDirs.join(';');
  }
  if (libDirs.length > 0) {
    env.LIB = env.LIB ? `${libDirs.join(';')};${env.LIB}` : libDirs.join(';');
  }
  prependEnvSearchDirs(env, [binDir], 'win32');

  return env;
}

export function translateFlagForMsvc(flag: string): string | undefined {
  if (flag === '-O2' || flag === '-O3') {
    return '/O2';
  }
  if (flag === '-O1' || flag === '-Os') {
    return '/O1';
  }
  if (flag === '-O0') {
    return '/Od';
  }
  if (flag === '-g') {
    return '/Zi';
  }
  if (flag === '-Wall' || flag === '-Wextra') {
    return '/W4';
  }
  if (flag === '-Werror') {
    return '/WX';
  }
  if (flag === '-std=c++11' || flag === '-std=c++14') {
    return '/std:c++14';
  }
  if (flag === '-std=c++17') {
    return '/std:c++17';
  }
  if (flag === '-std=c++20') {
    return '/std:c++20';
  }
  if (flag === '-std=c++23') {
    return '/std:c++latest';
  }
  if (flag.startsWith('-I')) {
    return `/I${flag.slice(2)}`;
  }
  if (flag.startsWith('-D')) {
    return `/D${flag.slice(2)}`;
  }
  if (flag.startsWith('/')) {
    return flag;
  }
  return undefined;
}

/**
 * Formats compiler arguments cleanly for `clang++`, `g++`, or MSVC `cl.exe`,
 * translating library search paths (`/LIBPATH:` vs `-L`) and `.lib` vs `-l` flags.
 */
export function buildCppCompileArgs(options: {
  compiler: CppCompilerSpec;
  compileFlags: readonly string[];
  sources: readonly string[];
  includeDirs: readonly string[];
  outputExe: string;
  objDir?: string;
  extraFlags?: readonly string[];
  libraryDirs?: readonly string[];
  libraries?: readonly string[];
}): string[] {
  const {
    compiler,
    compileFlags,
    sources,
    includeDirs,
    outputExe,
    objDir,
    extraFlags,
    libraryDirs,
    libraries,
  } = options;
  const uniqueIncludes = Array.from(new Set(includeDirs.map((d) => path.resolve(d))));
  const uniqueLibDirs = Array.from(new Set((libraryDirs ?? []).map((d) => path.resolve(d))));
  const libList = [...(libraries ?? [])];

  if (compiler.kind === 'cl') {
    const msvcLinkArgs: string[] = [];
    const translated: string[] = [];
    for (const flag of [...compileFlags, ...(extraFlags ?? [])]) {
      if (flag === '-lpthread' || flag === '-pthread') {
        continue;
      }
      if (flag.startsWith('-L') && flag.length > 2) {
        uniqueLibDirs.push(path.resolve(flag.slice(2)));
        continue;
      }
      if (flag.startsWith('/LIBPATH:')) {
        uniqueLibDirs.push(path.resolve(flag.slice(9)));
        continue;
      }
      if (flag.startsWith('-l') && flag.length > 2) {
        const lib = flag.slice(2);
        libList.push(lib.endsWith('.lib') ? lib : `${lib}.lib`);
        continue;
      }
      if (flag.toLowerCase().endsWith('.lib')) {
        libList.push(flag);
        continue;
      }
      const mapped = translateFlagForMsvc(flag);
      if (mapped) {
        translated.push(mapped);
      }
    }

    const args = ['/nologo', '/EHsc', ...translated];
    if (!args.some((a) => a.startsWith('/std:'))) {
      args.push('/std:c++17');
    }
    if (!args.some((a) => /^\/O[12dxt]$/.test(a))) {
      args.push('/O2');
    }
    for (const dir of uniqueIncludes) {
      args.push(`/I${dir}`);
    }
    if (objDir) {
      const normalizedObj = objDir.endsWith('\\') || objDir.endsWith('/') ? objDir : `${objDir}\\`;
      args.push(`/Fo${normalizedObj}`);
      if (args.includes('/Zi')) {
        args.push(`/Fd${path.join(objDir, 'costlens.pdb')}`);
      }
    }
    args.push(`/Fe${outputExe}`, ...sources);

    for (const libDir of Array.from(new Set(uniqueLibDirs))) {
      msvcLinkArgs.push(`/LIBPATH:${libDir}`);
    }
    for (const lib of Array.from(new Set(libList))) {
      msvcLinkArgs.push(lib.endsWith('.lib') ? lib : `${lib}.lib`);
    }
    if (msvcLinkArgs.length > 0) {
      args.push('/link', ...msvcLinkArgs);
    }
    return args;
  }

  const args = [...compileFlags, ...(extraFlags ?? [])];
  for (const dir of uniqueIncludes) {
    args.push('-I', dir);
  }
  args.push(...sources, '-o', outputExe);
  for (const libDir of uniqueLibDirs) {
    args.push(`-L${libDir}`);
  }
  for (const lib of Array.from(new Set(libList))) {
    const clean = lib.endsWith('.lib') ? lib.slice(0, -4) : lib;
    args.push(`-l${clean}`);
  }
  return args;
}

export function toWslPath(winPath: string): string {
  const resolved = path.resolve(winPath).replace(/\\/g, '/');
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(resolved);
  if (driveMatch) {
    return `/mnt/${driveMatch[1].toLowerCase()}/${driveMatch[2]}`;
  }
  return resolved;
}

export function fromWslPath(wslPath: string): string {
  const mntMatch = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(wslPath.trim());
  if (mntMatch) {
    return path.resolve(`${mntMatch[1].toUpperCase()}:/${mntMatch[2]}`);
  }
  return wslPath;
}
