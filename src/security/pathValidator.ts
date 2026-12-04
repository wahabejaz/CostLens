import * as fs from 'fs';
import * as path from 'path';

/**
 * Normalizes a path for comparison, respecting case-insensitivity on Windows.
 */
function normalizeForComparison(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Checks lexically whether `candidatePath` resides inside `rootPath`.
 */
export function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const normalizedRoot = normalizeForComparison(rootPath);
  const normalizedCandidate = normalizeForComparison(candidatePath);

  const relative = path.relative(normalizedRoot, normalizedCandidate);
  if (relative === '') {
    return true;
  }
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Resolves `candidatePath` relative to `rootPath` and verifies via `realpath`
 * that symlink targets do not escape `rootPath`.
 * Throws an Error if validation fails.
 */
export async function resolveSafePath(rootPath: string, candidatePath: string): Promise<string> {
  const resolvedRoot = await fs.promises.realpath(path.resolve(rootPath));
  const absoluteCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(resolvedRoot, candidatePath);

  if (!isPathInsideRoot(resolvedRoot, absoluteCandidate)) {
    throw new Error(`Security violation: path "${candidatePath}" escapes project root "${rootPath}".`);
  }

  const resolvedCandidate = await fs.promises.realpath(absoluteCandidate);
  if (!isPathInsideRoot(resolvedRoot, resolvedCandidate)) {
    throw new Error(`Security violation: symlink target "${resolvedCandidate}" escapes project root "${rootPath}".`);
  }

  return resolvedCandidate;
}
