import * as fs from 'fs';
import * as path from 'path';

type PathImpl = typeof path.posix | typeof path.win32;

function looksLikeWindowsPath(targetPath: string): boolean {
  return /^[A-Za-z]:/.test(targetPath) || /^\\\\/.test(targetPath) || /^\/\/[^/]/.test(targetPath);
}

function isDriveRelativeWindowsPath(targetPath: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(targetPath.trim());
}

function isUncOrDevicePath(targetPath: string): boolean {
  return /^\\\\/.test(targetPath) || /^\/\//.test(targetPath);
}

function getPathOps(rootPath: string, candidatePath?: string): { pathOps: PathImpl; isWin: boolean } {
  const isWin =
    process.platform === 'win32' ||
    looksLikeWindowsPath(rootPath) ||
    (candidatePath !== undefined && looksLikeWindowsPath(candidatePath));
  return { pathOps: isWin ? path.win32 : path.posix, isWin };
}

function stripExtendedWindowsPrefix(targetPath: string, isWin: boolean): string {
  if (!isWin) {
    return targetPath;
  }
  if (/^\\\\\?\\UNC\\/i.test(targetPath)) {
    return `\\\\${targetPath.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:/.test(targetPath)) {
    return targetPath.slice('\\\\?\\'.length);
  }
  return targetPath;
}

function resolveNormalized(targetPath: string, pathOps: PathImpl, isWin: boolean): string {
  const unwrapped = stripExtendedWindowsPrefix(targetPath, isWin);
  return stripExtendedWindowsPrefix(pathOps.resolve(unwrapped), isWin);
}

function resolveNativeRealpathSync(targetPath: string): string {
  const fn = fs.realpathSync.native ?? fs.realpathSync;
  return fn(targetPath);
}

function canonicalizeWithOps(targetPath: string, pathOps: PathImpl, isWin: boolean): string {
  const resolved = resolveNormalized(targetPath, pathOps, isWin);

  // Avoid filesystem probes when validating virtual Windows paths on non-Windows hosts
  // or arbitrary UNC/device namespaces that could trigger SMB lookups.
  if (isWin !== (process.platform === 'win32') || (isWin && isUncOrDevicePath(resolved))) {
    return resolved;
  }

  let cur = resolved;
  const remainder: string[] = [];
  while (true) {
    try {
      const real = resolveNativeRealpathSync(cur);
      const joined = remainder.length > 0 ? pathOps.join(real, ...remainder.reverse()) : real;
      return stripExtendedWindowsPrefix(joined, isWin);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        try {
          if (fs.lstatSync(cur).isSymbolicLink()) {
            // Resolve dangling symlink target relative to its parent rather than trusting its containing folder.
            try {
              const rawTarget = fs.readlinkSync(cur);
              const resolvedTarget = pathOps.isAbsolute(rawTarget)
                ? resolveNormalized(rawTarget, pathOps, isWin)
                : resolveNormalized(pathOps.resolve(pathOps.dirname(cur), rawTarget), pathOps, isWin);
              return remainder.length > 0
                ? stripExtendedWindowsPrefix(pathOps.join(resolvedTarget, ...remainder.reverse()), isWin)
                : resolvedTarget;
            } catch {
              return resolved;
            }
          }
        } catch {
          // Segment genuinely does not exist; walk up to parent.
        }
      }
      const parent = pathOps.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      remainder.push(pathOps.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Resolves existing filesystem prefixes (including Windows 8.3 short paths and symlinks)
 * and re-attaches any non-existent trailing path segments.
 */
export function canonicalizePathSync(targetPath: string): string {
  const { pathOps, isWin } = getPathOps(targetPath);
  return canonicalizeWithOps(targetPath, pathOps, isWin);
}

/**
 * Produces a stable path key, resolving existing filesystem aliases and applying
 * case-insensitive comparison only to Windows paths.
 */
export function normalizePathForComparison(targetPath: string): string {
  const { pathOps, isWin } = getPathOps(targetPath);
  const canonical = canonicalizeWithOps(targetPath, pathOps, isWin);
  return isWin ? canonical.toLowerCase() : canonical;
}

/**
 * Computes a relative path using canonicalized root and target paths so mixed
 * Windows 8.3 short paths (`RUNNER~1`) and long paths (`runneradmin`) align.
 */
export function getCanonicalRelativePath(rootPath: string, targetPath: string): string {
  const { pathOps, isWin } = getPathOps(rootPath, targetPath);
  const canRoot = canonicalizeWithOps(rootPath, pathOps, isWin);
  const canTarget = canonicalizeWithOps(targetPath, pathOps, isWin);
  return pathOps.relative(canRoot, canTarget);
}

function isTraversalOrOutsideRelative(relative: string, pathOps: PathImpl): boolean {
  if (relative === '') {
    return false;
  }
  if (pathOps.isAbsolute(relative)) {
    return true;
  }
  return (
    relative === '..' ||
    relative.startsWith(`..${pathOps.sep}`) ||
    relative.startsWith('../')
  );
}

/**
 * Checks whether `candidatePath` resides inside `rootPath`, normalizing separators,
 * Windows drive-letter case, 8.3 short paths, and existing filesystem symlinks.
 */
export function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  if (!rootPath || !candidatePath) {
    return false;
  }
  const { pathOps, isWin } = getPathOps(rootPath, candidatePath);
  if (isWin && (isDriveRelativeWindowsPath(rootPath) || isDriveRelativeWindowsPath(candidatePath))) {
    return false;
  }

  const canRoot = canonicalizeWithOps(rootPath, pathOps, isWin);
  const canCandidate = canonicalizeWithOps(candidatePath, pathOps, isWin);

  if (isWin && isUncOrDevicePath(canCandidate) && !isUncOrDevicePath(canRoot)) {
    return false;
  }

  const normalizedRoot = isWin ? canRoot.toLowerCase() : canRoot;
  const normalizedCandidate = isWin ? canCandidate.toLowerCase() : canCandidate;

  const relative = pathOps.relative(normalizedRoot, normalizedCandidate);
  return !isTraversalOrOutsideRelative(relative, pathOps);
}

/**
 * Verifies symlink-resolved realpaths stay contained inside `rootPath`.
 */
export async function resolveSafePathWithRealpath(
  rootPath: string,
  candidatePath: string,
  realpathFn: (targetPath: string) => Promise<string>
): Promise<string> {
  if (!rootPath || !candidatePath) {
    throw new Error(`Security violation: path "${candidatePath}" escapes project root "${rootPath}".`);
  }
  const { pathOps, isWin } = getPathOps(rootPath, candidatePath);
  if (isWin && (isDriveRelativeWindowsPath(rootPath) || isDriveRelativeWindowsPath(candidatePath))) {
    throw new Error(`Security violation: path "${candidatePath}" escapes project root "${rootPath}".`);
  }

  const resolvedRoot = stripExtendedWindowsPrefix(
    await realpathFn(resolveNormalized(rootPath, pathOps, isWin)),
    isWin
  );
  const unwrappedCandidate = stripExtendedWindowsPrefix(candidatePath, isWin);
  const absoluteCandidate = pathOps.isAbsolute(unwrappedCandidate)
    ? resolveNormalized(unwrappedCandidate, pathOps, isWin)
    : resolveNormalized(pathOps.resolve(resolvedRoot, unwrappedCandidate), pathOps, isWin);

  if (!isPathInsideRoot(resolvedRoot, absoluteCandidate)) {
    throw new Error(`Security violation: path "${candidatePath}" escapes project root "${rootPath}".`);
  }

  const resolvedCandidate = stripExtendedWindowsPrefix(await realpathFn(absoluteCandidate), isWin);
  if (!isPathInsideRoot(resolvedRoot, resolvedCandidate)) {
    throw new Error(`Security violation: symlink target "${resolvedCandidate}" escapes project root "${rootPath}".`);
  }

  return resolvedCandidate;
}

/**
 * Resolves `candidatePath` relative to `rootPath` and verifies via `realpath`
 * that canonicalized paths and symlink targets do not escape `rootPath`.
 * Throws an Error if validation fails.
 */
export async function resolveSafePath(rootPath: string, candidatePath: string): Promise<string> {
  return resolveSafePathWithRealpath(rootPath, candidatePath, (p) => fs.promises.realpath(p));
}
