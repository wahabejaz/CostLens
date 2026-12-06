import * as fs from 'fs';
import * as path from 'path';
import { isPathInsideRoot } from '../../security/pathValidator';
import { CppCompilerSpec } from '../toolManager';

export interface CompileCommandInfo {
  filePath: string;
  directory: string;
  flags: string[];
  includeFlags: string[];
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

function splitCommandLineArgs(command: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (const ch of command.trim()) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

function extractCompilerFlagsFromTokens(
  tokens: readonly string[],
  baseDir: string
): { flags: string[]; includeFlags: string[] } {
  const flags: string[] = [];
  const includeFlags: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (
      tok === '-I' ||
      tok === '/I' ||
      tok === '-isystem'
    ) {
      const next = tokens[i + 1];
      if (next) {
        const resolved = path.isAbsolute(next) ? next : path.resolve(baseDir, next);
        const flag = tok === '-isystem' ? `-isystem` : `${tok}${resolved}`;
        if (tok === '-isystem') {
          flags.push('-isystem', resolved);
          includeFlags.push('-isystem', resolved);
        } else {
          flags.push(flag);
          includeFlags.push(flag);
        }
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

    if (tok.startsWith('/I') && tok.length > 2) {
      const rawDir = tok.slice(2);
      const resolved = path.isAbsolute(rawDir) ? rawDir : path.resolve(baseDir, rawDir);
      const f = `/I${resolved}`;
      flags.push(f);
      includeFlags.push(f);
      continue;
    }

    if (
      tok.startsWith('-std=') ||
      tok.startsWith('/std:') ||
      tok.startsWith('-D') ||
      tok.startsWith('/D') ||
      /^-O[0-3s]$/.test(tok) ||
      /^\/O[12dxt]$/.test(tok)
    ) {
      flags.push(tok);
    }
  }

  return { flags, includeFlags };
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
        ? splitCommandLineArgs(rec.command)
        : [];

    const { flags, includeFlags } = extractCompilerFlagsFromTokens(tokens, baseDir);
    results.push({
      filePath: resolvedFile,
      directory: baseDir,
      flags,
      includeFlags,
    });
  }

  return results;
}

export function normalizeComparePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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
  const entryNorm = normalizeComparePath(entryFile);
  const candidates = new Set<string>();

  if (compileCommands && compileCommands.length > 0) {
    for (const cc of compileCommands) {
      const ext = path.extname(cc.filePath).toLowerCase();
      if (CPP_SOURCE_EXTS.has(ext) && normalizeComparePath(cc.filePath) !== entryNorm) {
        candidates.add(path.resolve(cc.filePath));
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
          if (!SKIP_DIRS.has(ent.name)) {
            await walk(path.join(dir, ent.name));
          }
          continue;
        }
        if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (CPP_SOURCE_EXTS.has(ext)) {
            const full = path.resolve(dir, ent.name);
            if (normalizeComparePath(full) !== entryNorm) {
              candidates.add(full);
            }
          }
        }
      }
    };
    await walk(path.resolve(rootPath));
  }

  const companions: string[] = [];
  for (const filePath of candidates) {
    try {
      const text = await fs.promises.readFile(filePath, 'utf8');
      if (!/\b(?:int|void)\s+main\s*\(/.test(text)) {
        companions.push(filePath);
      }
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
  const rootResolved = path.resolve(rootPath);
  const targetResolved = path.resolve(targetFile);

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
        if (CPP_STAGE_EXTS.has(ext)) {
          const rel = path.relative(rootResolved, srcPath);
          const dst = path.join(tmpDir, rel);
          await fs.promises.mkdir(path.dirname(dst), { recursive: true });
          await fs.promises.copyFile(srcPath, dst);
        }
      }
    }
  };

  await walkCopy(rootResolved);

  const targetRel = path.relative(rootResolved, targetResolved);
  const stagedTarget = path.join(tmpDir, targetRel);
  await fs.promises.mkdir(path.dirname(stagedTarget), { recursive: true });
  await fs.promises.writeFile(stagedTarget, candidateCode, 'utf8');

  const toStagedPath = (absPath: string): string => {
    const resolved = path.resolve(absPath);
    if (isPathInsideRoot(rootResolved, resolved)) {
      return path.join(tmpDir, path.relative(rootResolved, resolved));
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
  const msvcRoot = path.resolve(binDir, '..', '..', '..');
  const vcInclude = path.join(msvcRoot, 'include');
  const vcLibX64 = path.join(msvcRoot, 'lib', 'x64');

  const includeDirs: string[] = [];
  const libDirs: string[] = [];

  if (fs.existsSync(vcInclude)) {
    includeDirs.push(vcInclude);
  }
  if (fs.existsSync(vcLibX64)) {
    libDirs.push(vcLibX64);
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
      const p = path.join(sdkLibVer, sub, 'x64');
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
  env.PATH = `${binDir};${env.PATH ?? ''}`;

  return env;
}

function translateFlagForMsvc(flag: string): string | undefined {
  if (flag === '-O2' || flag === '-O3') {
    return '/O2';
  }
  if (flag === '-O0') {
    return '/Od';
  }
  if (flag === '-g') {
    return '/Zi';
  }
  if (flag === '-std=c++14') {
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
 * Formats compiler arguments cleanly for `clang++`, `g++`, or MSVC `cl.exe`.
 */
export function buildCppCompileArgs(options: {
  compiler: CppCompilerSpec;
  compileFlags: readonly string[];
  sources: readonly string[];
  includeDirs: readonly string[];
  outputExe: string;
  objDir?: string;
  extraFlags?: readonly string[];
}): string[] {
  const { compiler, compileFlags, sources, includeDirs, outputExe, objDir, extraFlags } = options;

  if (compiler.kind === 'cl') {
    const translated = [...compileFlags, ...(extraFlags ?? [])]
      .map(translateFlagForMsvc)
      .filter((f): f is string => Boolean(f));
    const args = ['/nologo', '/EHsc', ...translated];
    if (!args.some((a) => a.startsWith('/std:'))) {
      args.push('/std:c++17');
    }
    if (!args.some((a) => a.startsWith('/O'))) {
      args.push('/O2');
    }
    for (const dir of includeDirs) {
      args.push(`/I${dir}`);
    }
    if (objDir) {
      const normalizedObj = objDir.endsWith('\\') || objDir.endsWith('/') ? objDir : `${objDir}\\`;
      args.push(`/Fo${normalizedObj}`);
    }
    args.push(`/Fe${outputExe}`, ...sources);
    return args;
  }

  const args = [...compileFlags, ...(extraFlags ?? [])];
  for (const dir of includeDirs) {
    args.push('-I', dir);
  }
  args.push(...sources, '-o', outputExe);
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
