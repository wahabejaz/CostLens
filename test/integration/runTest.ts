import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';

function findExistingExecutable(rootDir: string): string | undefined {
  if (!fs.existsSync(rootDir)) {
    return undefined;
  }
  const targetName = process.platform === 'win32' ? 'Code.exe' : 'code';
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) {
        return full;
      }
      if (entry.isDirectory() && !entry.name.startsWith('user-data') && !entry.name.startsWith('extensions')) {
        stack.push(full);
      }
    }
  }
  return undefined;
}

async function runWindowsSafeExtensionTests(options: {
  vscodeExecutablePath: string;
  extensionDevelopmentPath: string;
  extensionTestsPath: string;
}): Promise<number> {
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-vscode-test-'));
  const userDataDir = path.join(tempRoot, 'user-data');
  const extensionsDir = path.join(tempRoot, 'extensions');
  await fs.promises.mkdir(userDataDir, { recursive: true });
  await fs.promises.mkdir(extensionsDir, { recursive: true });

  const args = [
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--disable-updates',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-workspace-trust',
    `--user-data-dir=${userDataDir}`,
    `--extensions-dir=${extensionsDir}`,
    `--extensionTestsPath=${options.extensionTestsPath}`,
    `--extensionDevelopmentPath=${options.extensionDevelopmentPath}`,
  ];

  const spawnEnv = { ...process.env };
  delete spawnEnv.ELECTRON_RUN_AS_NODE;

  try {
    return await new Promise<number>((resolve, reject) => {
      // Spawn Electron directly with `shell: false` so Windows paths containing spaces stay intact.
      const child = cp.spawn(options.vscodeExecutablePath, args, {
        shell: false,
        stdio: 'inherit',
        env: spawnEnv,
      });
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    });
  } finally {
    await fs.promises.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main() {
  try {
    const extensionDevelopmentPath = path.resolve(__dirname, '../../../');
    const extensionTestsPath = path.resolve(__dirname, './suite/index');
    const configuredExe = process.env.VSCODE_EXECUTABLE_PATH?.trim() || undefined;
    const hasSpaces =
      extensionDevelopmentPath.includes(' ') || extensionTestsPath.includes(' ');

    if (process.platform === 'win32' && (hasSpaces || configuredExe)) {
      const localCacheDir = path.join(extensionDevelopmentPath, '.vscode-test');
      const exe =
        configuredExe ||
        findExistingExecutable(localCacheDir) ||
        (await downloadAndUnzipVSCode({ cachePath: localCacheDir }));

      const code = await runWindowsSafeExtensionTests({
        vscodeExecutablePath: exe,
        extensionDevelopmentPath,
        extensionTestsPath,
      });
      if (code !== 0) {
        process.exit(code);
      }
      return;
    }

    await runTests({
      extensionDevelopmentPath,
      extensionTestsPath,
      ...(configuredExe ? { vscodeExecutablePath: configuredExe } : {}),
    });
  } catch (err) {
    console.error('Failed to run VS Code extension integration tests:', err);
    process.exit(1);
  }
}

void main();
