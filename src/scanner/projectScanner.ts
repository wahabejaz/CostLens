import * as fs from 'fs';
import * as path from 'path';
import {
  DetectedConfigFile,
  DetectedDependency,
  ProjectLanguageMode,
  ProjectScanSummary,
  ScannedFileInfo,
  SkippedFileNotice,
} from '../core/findings';
import { DEFAULT_EXCLUDE_PATTERNS, discoverProjectFiles } from './fileDiscovery';

export interface ProjectScanOptions {
  rootPath: string;
  projectName?: string;
  excludePatterns?: readonly string[];
  respectGitignore?: boolean;
  maxFileSizeKB?: number;
  isCancelled?: () => boolean;
  onProgress?: (message: string) => void;
}

function countLines(content: string): number {
  if (content.length === 0) {
    return 0;
  }
  // Treat a single trailing LF as a line terminator rather than an extra blank line
  const normalized = content.endsWith('\n') ? content.slice(0, -1) : content;
  if (normalized.length === 0) {
    return 1;
  }
  let lines = 1;
  for (let i = 0; i < normalized.length; i++) {
    if (normalized.charCodeAt(i) === 10) {
      lines++;
    }
  }
  return lines;
}

export function determineLanguageMode(pythonCount: number, cppCount: number): ProjectLanguageMode {
  if (pythonCount > 0 && cppCount > 0) {
    return 'mixed';
  }
  if (pythonCount > 0) {
    return 'python';
  }
  if (cppCount > 0) {
    return 'cpp';
  }
  return 'none';
}

async function extractDependencies(
  rootPath: string,
  configs: readonly DetectedConfigFile[]
): Promise<DetectedDependency[]> {
  const deps: DetectedDependency[] = [];
  const seen = new Set<string>();

  const addDep = (name: string, sourceFile: string, ecosystem: 'python' | 'cpp') => {
    const clean = name.trim();
    if (!clean) {
      return;
    }
    const key = `${ecosystem}:${sourceFile}:${clean.toLowerCase()}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    deps.push({ name: clean, sourceFile, ecosystem });
  };

  for (const cfg of configs) {
    const fullPath = path.join(rootPath, cfg.relativePath);
    let content: string;
    try {
      content = await fs.promises.readFile(fullPath, 'utf8');
    } catch {
      continue;
    }

    if (cfg.kind === 'python-requirements') {
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.split('#')[0].trim();
        if (!line || line.startsWith('-')) {
          continue;
        }
        const match = /^([A-Za-z0-9_.\-]+)/.exec(line);
        if (match) {
          addDep(match[1], cfg.relativePath, 'python');
        }
      }
    } else if (cfg.kind === 'python-pyproject') {
      // Matches dependencies = [ "pkg>=1.0", ... ] block without executing TOML/Python
      const blockMatch = /dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(content);
      if (blockMatch) {
        const pkgMatches = blockMatch[1].matchAll(/["']([A-Za-z0-9_.\-]+)/g);
        for (const m of pkgMatches) {
          addDep(m[1], cfg.relativePath, 'python');
        }
      }
    } else if (cfg.kind === 'cpp-cmake') {
      const findPkgMatches = content.matchAll(/find_package\s*\(\s*([A-Za-z0-9_.\-]+)/gi);
      for (const m of findPkgMatches) {
        addDep(m[1], cfg.relativePath, 'cpp');
      }
    } else if (cfg.kind === 'cpp-vcpkg') {
      try {
        const parsed = JSON.parse(content) as { dependencies?: unknown[] };
        if (Array.isArray(parsed.dependencies)) {
          for (const item of parsed.dependencies) {
            if (typeof item === 'string') {
              addDep(item, cfg.relativePath, 'cpp');
            } else if (item && typeof item === 'object' && 'name' in item && typeof (item as { name: unknown }).name === 'string') {
              addDep((item as { name: string }).name, cfg.relativePath, 'cpp');
            }
          }
        }
      } catch {
        // Ignore malformed vcpkg.json
      }
    }
  }

  return deps;
}

/**
 * Scans an entire project directory non-destructively to produce a ProjectScanSummary.
 */
export async function scanProject(options: ProjectScanOptions): Promise<ProjectScanSummary> {
  const startTime = Date.now();
  const rootPath = path.resolve(options.rootPath);
  const stat = await fs.promises.stat(rootPath);
  if (!stat.isDirectory()) {
    throw new Error(`Project root is not a directory: ${rootPath}`);
  }

  const projectName = options.projectName ?? path.basename(rootPath);
  const maxFileBytes = (options.maxFileSizeKB ?? 1024) * 1024;

  options.onProgress?.(`Discovering files in ${projectName}...`);
  const discovery = await discoverProjectFiles({
    rootPath,
    excludePatterns: options.excludePatterns ?? DEFAULT_EXCLUDE_PATTERNS,
    respectGitignore: options.respectGitignore ?? true,
    isCancelled: options.isCancelled,
    onDirectoryVisited: (relDir, count) => {
      options.onProgress?.(`Scanning ${relDir} (${count} files found)`);
    },
  });

  const scannedFiles: ScannedFileInfo[] = [];
  const skippedFiles: SkippedFileNotice[] = [];
  let totalLinesOfCode = 0;
  let pythonFileCount = 0;
  let cppFileCount = 0;

  for (const file of discovery.files) {
    if (options.isCancelled?.()) {
      discovery.cancelled = true;
      break;
    }

    if (file.sizeBytes > maxFileBytes) {
      skippedFiles.push({
        relativePath: file.relativePath,
        reason: 'size-limit',
        detail: `Exceeds ${options.maxFileSizeKB ?? 1024} KB limit`,
      });
      continue;
    }

    try {
      const content = await fs.promises.readFile(file.filePath, 'utf8');
      const lineCount = countLines(content);
      totalLinesOfCode += lineCount;
      if (file.language === 'python') {
        pythonFileCount++;
      } else {
        cppFileCount++;
      }
      scannedFiles.push({
        filePath: file.filePath,
        relativePath: file.relativePath,
        language: file.language,
        sizeBytes: file.sizeBytes,
        lineCount,
      });
    } catch (err) {
      skippedFiles.push({
        relativePath: file.relativePath,
        reason: 'read-error',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  options.onProgress?.('Inspecting project configuration and dependencies...');
  const dependencies = discovery.cancelled
    ? []
    : await extractDependencies(rootPath, discovery.configs);

  return {
    projectName,
    rootPath,
    languageMode: determineLanguageMode(pythonFileCount, cppFileCount),
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - startTime,
    totalFilesScanned: scannedFiles.length,
    totalLinesOfCode,
    pythonFileCount,
    cppFileCount,
    files: scannedFiles,
    detectedConfigs: discovery.configs,
    dependencies,
    skippedFiles,
    excludedCount: discovery.excludedCount,
    cancelled: discovery.cancelled,
  };
}
