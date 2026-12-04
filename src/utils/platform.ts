import * as path from 'path';

export function isWindows(): boolean {
  return process.platform === 'win32';
}

/**
 * Converts OS-native paths into POSIX forward-slash paths for glob matching and reporting.
 */
export function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

/**
 * Converts a Windows drive path (e.g. `C:\foo\bar`) to its WSL mount path (`/mnt/c/foo/bar`).
 * Returns `undefined` if the path is not a standard Windows drive path.
 */
export function windowsToWslPath(winPath: string): string | undefined {
  const resolved = path.win32.resolve(winPath);
  const match = /^([A-Za-z]):\\(.*)$/.exec(resolved);
  if (!match) {
    return undefined;
  }
  const drive = match[1].toLowerCase();
  const rest = match[2].split('\\').join('/');
  return `/mnt/${drive}/${rest}`;
}
