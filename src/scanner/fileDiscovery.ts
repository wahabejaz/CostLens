import * as fs from 'fs';
import * as path from 'path';
import { DetectedConfigFile, SupportedLanguage } from '../core/findings';
import { isPathInsideRoot } from '../security/pathValidator';
import { toPosixPath } from '../utils/platform';

export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  '**/.git/**',
  '**/.venv/**',
  '**/venv/**',
  '**/env/**',
  '**/__pycache__/**',
  '**/node_modules/**',
  '**/build/**',
  '**/dist/**',
  '**/out/**',
  '**/out-test/**',
  '**/target/**',
  '**/.pytest_cache/**',
  '**/.mypy_cache/**',
  '**/.tox/**',
  '**/.vscode-test/**',
  '**/CMakeFiles/**',
];

const PYTHON_EXTENSIONS = new Set(['.py', '.pyw']);
const CPP_EXTENSIONS = new Set(['.cpp', '.cc', '.cxx', '.c++', '.hpp', '.hh', '.hxx', '.h++', '.h']);

const CONFIG_FILE_MAP = new Map<string, DetectedConfigFile['kind']>([
  ['pyproject.toml', 'python-pyproject'],
  ['requirements.txt', 'python-requirements'],
  ['setup.py', 'python-setup'],
  ['setup.cfg', 'python-setup'],
  ['pipfile', 'python-pipfile'],
  ['cmakelists.txt', 'cpp-cmake'],
  ['compile_commands.json', 'cpp-compile-commands'],
  ['makefile', 'cpp-makefile'],
  ['meson.build', 'cpp-meson'],
  ['.clang-tidy', 'cpp-clang-tidy'],
  ['vcpkg.json', 'cpp-vcpkg'],
  ['conanfile.txt', 'cpp-conan'],
]);

export function classifySourceLanguage(fileName: string): SupportedLanguage | undefined {
  const ext = path.extname(fileName).toLowerCase();
  if (PYTHON_EXTENSIONS.has(ext)) {
    return 'python';
  }
  if (CPP_EXTENSIONS.has(ext)) {
    return 'cpp';
  }
  return undefined;
}

export function classifyConfigFile(fileName: string): DetectedConfigFile['kind'] | undefined {
  return CONFIG_FILE_MAP.get(fileName.toLowerCase());
}

/**
 * Converts a glob or gitignore-style pattern into a RegExp operating on POSIX relative paths.
 */
export function globToRegExp(pattern: string): RegExp {
  let normalized = pattern.trim().replace(/\\/g, '/');
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }

  // Trailing slash in gitignore indicates a directory match anywhere in path
  if (normalized.endsWith('/')) {
    normalized = `${normalized}**`;
  }

  // Plain name without slash (e.g. ".venv" or "*.pyc") matches at any depth
  if (!normalized.includes('/')) {
    normalized = `**/${normalized}`;
  } else if (normalized.startsWith('/')) {
    normalized = normalized.slice(1);
  }

  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, process.platform === 'win32' ? 'i' : '');
}

export interface CompiledExcludeMatcher {
  isExcluded(relativePosixPath: string, isDirectory: boolean): boolean;
}

export function createExcludeMatcher(patterns: readonly string[]): CompiledExcludeMatcher {
  const compiled = patterns
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !p.startsWith('#') && !p.startsWith('!'))
    .map((p) => ({
      raw: p,
      regex: globToRegExp(p),
      dirPrefixRegex: p.endsWith('/**') ? globToRegExp(p.slice(0, -3)) : undefined,
    }));

  return {
    isExcluded(relativePosixPath: string, isDirectory: boolean): boolean {
      const clean = relativePosixPath.replace(/^\/+/, '');
      for (const entry of compiled) {
        if (entry.regex.test(clean)) {
          return true;
        }
        if (isDirectory && entry.dirPrefixRegex && entry.dirPrefixRegex.test(clean)) {
          return true;
        }
        if (isDirectory && entry.regex.test(`${clean}/`)) {
          return true;
        }
      }
      return false;
    },
  };
}

export async function loadGitignorePatterns(rootPath: string): Promise<string[]> {
  const gitignorePath = path.join(rootPath, '.gitignore');
  try {
    const content = await fs.promises.readFile(gitignorePath, 'utf8');
    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));
  } catch {
    return [];
  }
}

export interface DiscoveredFile {
  filePath: string;
  relativePath: string;
  language: SupportedLanguage;
  sizeBytes: number;
}

export interface DiscoveryResult {
  files: DiscoveredFile[];
  configs: DetectedConfigFile[];
  excludedCount: number;
  cancelled: boolean;
}

export interface DiscoveryOptions {
  rootPath: string;
  excludePatterns?: readonly string[];
  respectGitignore?: boolean;
  isCancelled?: () => boolean;
  onDirectoryVisited?: (relativeDir: string, discoveredCount: number) => void;
}

/**
 * Recursively discovers supported source files and project configuration files
 * without modifying any file or following symlinks outside `rootPath`.
 */
export async function discoverProjectFiles(options: DiscoveryOptions): Promise<DiscoveryResult> {
  const rootPath = path.resolve(options.rootPath);
  const patterns = [...(options.excludePatterns ?? DEFAULT_EXCLUDE_PATTERNS)];
  if (options.respectGitignore !== false) {
    const gitignorePatterns = await loadGitignorePatterns(rootPath);
    patterns.push(...gitignorePatterns);
  }

  const matcher = createExcludeMatcher(patterns);
  const files: DiscoveredFile[] = [];
  const configs: DetectedConfigFile[] = [];
  let excludedCount = 0;
  let cancelled = false;

  const stack: string[] = [rootPath];

  while (stack.length > 0) {
    if (options.isCancelled?.()) {
      cancelled = true;
      break;
    }

    const currentDir = stack.pop()!;
    const relDirPosix = toPosixPath(path.relative(rootPath, currentDir)) || '.';
    options.onDirectoryVisited?.(relDirPosix, files.length);

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Deterministic order
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (options.isCancelled?.()) {
        cancelled = true;
        break;
      }

      const fullPath = path.join(currentDir, entry.name);
      if (!isPathInsideRoot(rootPath, fullPath)) {
        excludedCount++;
        continue;
      }

      // Skip symlinks to prevent traversal cycles or escaping project root
      if (entry.isSymbolicLink()) {
        excludedCount++;
        continue;
      }

      const relativePosix = toPosixPath(path.relative(rootPath, fullPath));

      if (entry.isDirectory()) {
        if (matcher.isExcluded(relativePosix, true)) {
          excludedCount++;
          continue;
        }
        stack.push(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (matcher.isExcluded(relativePosix, false)) {
        excludedCount++;
        continue;
      }

      const configKind = classifyConfigFile(entry.name);
      if (configKind) {
        configs.push({ relativePath: relativePosix, kind: configKind });
      }

      const language = classifySourceLanguage(entry.name);
      if (language) {
        try {
          const stat = await fs.promises.stat(fullPath);
          files.push({
            filePath: fullPath,
            relativePath: relativePosix,
            language,
            sizeBytes: stat.size,
          });
        } catch {
          excludedCount++;
        }
      }
    }
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  configs.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  return { files, configs, excludedCount, cancelled };
}
