import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  isPathInsideRoot,
  normalizePathForComparison,
  resolveSafePath,
  resolveSafePathWithRealpath,
} from '../../src/security/pathValidator';

describe('pathValidator', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-path-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  });

  it('accepts paths inside the root and the root itself', () => {
    assert.strictEqual(isPathInsideRoot(tempRoot, tempRoot), true);
    assert.strictEqual(isPathInsideRoot(tempRoot, path.join(tempRoot, 'src', 'app.py')), true);
  });

  it('accepts filenames starting with .. while rejecting actual .. traversal and sibling prefixes', async () => {
    const dotdotFile = path.join(tempRoot, '..config.py');
    await fs.promises.writeFile(dotdotFile, 'SECRET = False\n', 'utf8');
    const dotdotSub = path.join(tempRoot, '..cache', 'item.py');
    await fs.promises.mkdir(path.dirname(dotdotSub), { recursive: true });
    await fs.promises.writeFile(dotdotSub, 'x = 1\n', 'utf8');

    assert.strictEqual(isPathInsideRoot(tempRoot, dotdotFile), true);
    assert.strictEqual(isPathInsideRoot(tempRoot, dotdotSub), true);
    assert.strictEqual(isPathInsideRoot(tempRoot, path.join(tempRoot, 'future', 'nested', 'out.py')), true);
    assert.strictEqual(isPathInsideRoot(tempRoot, '..'), false);

    const resolvedDotDot = await resolveSafePath(tempRoot, '..config.py');
    assert.strictEqual(path.basename(resolvedDotDot), '..config.py');

    const parentEscape = path.join(tempRoot, '..', 'outside.py');
    const siblingCollision = `${tempRoot}-sibling`;
    assert.strictEqual(isPathInsideRoot(tempRoot, parentEscape), false);
    assert.strictEqual(isPathInsideRoot(tempRoot, path.join(siblingCollision, 'a.py')), false);

    // POSIX containment semantics
    assert.strictEqual(isPathInsideRoot('/workspace/project', '/workspace/project/..config.py'), true);
    assert.strictEqual(isPathInsideRoot('/workspace/project', '/workspace/project/../outside.py'), false);
    assert.strictEqual(isPathInsideRoot('/workspace/project', '/workspace/project-sibling/a.py'), false);
    if (process.platform !== 'win32') {
      assert.strictEqual(isPathInsideRoot('/workspace/project', '/workspace/Project/src/app.py'), false);
    }
  });

  it('resolves valid relative paths safely', async () => {
    const filePath = path.join(tempRoot, 'main.py');
    await fs.promises.writeFile(filePath, 'print("ok")\n', 'utf8');

    const resolved = await resolveSafePath(tempRoot, 'main.py');
    assert.strictEqual(path.basename(resolved), 'main.py');
    assert.strictEqual(isPathInsideRoot(tempRoot, resolved), true);
  });

  it('normalizes absolute, relative, and Windows path aliases for comparison', async () => {
    const filePath = path.join(tempRoot, 'Source', 'Module.cpp');
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, 'int value() { return 1; }\n', 'utf8');

    assert.strictEqual(normalizePathForComparison(filePath), normalizePathForComparison(filePath));
    assert.strictEqual(
      normalizePathForComparison(path.relative(process.cwd(), filePath)),
      normalizePathForComparison(filePath)
    );

    assert.strictEqual(
      normalizePathForComparison('C:\\Workspace\\Source\\Module.cpp'),
      normalizePathForComparison('c:/workspace/source/module.cpp')
    );

    if (process.platform !== 'win32') {
      assert.notStrictEqual(
        normalizePathForComparison('/workspace/Source/Module.cpp'),
        normalizePathForComparison('/workspace/source/module.cpp')
      );
    } else {
      const shortRoot = cp
        .spawnSync('cmd.exe', ['/d', '/c', 'for %I in ("%COSTLENS_TMP%") do @echo %~sI'], {
          env: { ...process.env, COSTLENS_TMP: tempRoot },
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
        })
        .stdout?.trim()
        .replace(/^"+|"+$/g, '');
      if (shortRoot && shortRoot.includes('~') && fs.existsSync(shortRoot)) {
        assert.strictEqual(
          normalizePathForComparison(path.join(shortRoot, 'Source', 'Module.cpp')),
          normalizePathForComparison(filePath)
        );
      }
    }
  });

  it('throws when resolving a path escaping project root', async () => {
    await assert.rejects(
      () => resolveSafePath(tempRoot, path.join('..', 'escape.py')),
      /Security violation/
    );
  });

  it('accepts valid Windows child paths, mixed separators, and drive-letter casing differences', () => {
    assert.strictEqual(isPathInsideRoot('C:\\Workspace\\Project', 'c:/workspace/project/src/app.py'), true);
    assert.strictEqual(isPathInsideRoot('d:\\Repo', 'D:\\REPO\\nested\\module.hpp'), true);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', '\\\\?\\C:\\Repo\\src\\main.cpp'), true);
  });

  it('handles Windows 8.3 short paths and unusual tilde or spaced directory names consistently', async () => {
    const unusualDir = path.join(tempRoot, 'dir with spaces', 'costlens-tilde-~1', '@scope (v1)');
    await fs.promises.mkdir(unusualDir, { recursive: true });
    const targetFile = path.join(unusualDir, 'worker~1.py');
    await fs.promises.writeFile(targetFile, 'print("ok")\n', 'utf8');

    const resolvedRel = await resolveSafePath(
      tempRoot,
      path.join('dir with spaces', 'costlens-tilde-~1', '@scope (v1)', 'worker~1.py')
    );
    const resolvedAbs = await resolveSafePath(tempRoot, targetFile);
    assert.strictEqual(resolvedRel, resolvedAbs);
    assert.strictEqual(isPathInsideRoot(tempRoot, resolvedAbs), true);

    if (process.platform === 'win32') {
      // Live Windows 8.3 short-path check against C:\PROGRA~1 vs C:\Program Files
      if (fs.existsSync('C:\\PROGRA~1') && fs.existsSync('C:\\Program Files')) {
        assert.strictEqual(isPathInsideRoot('C:\\PROGRA~1', 'C:\\Program Files\\sub\\app.exe'), true);
        assert.strictEqual(isPathInsideRoot('C:\\Program Files', 'C:\\PROGRA~1\\sub\\app.exe'), true);
        assert.strictEqual(isPathInsideRoot('C:\\PROGRA~1', 'C:\\Program Files-evil\\app.exe'), false);
      }

      // If 8.3 short names are enabled on the temp volume, verify short root + long child and vice versa
      const shortRoot = cp
        .spawnSync('cmd.exe', ['/d', '/c', 'for %I in ("%COSTLENS_TMP%") do @echo %~sI'], {
          env: { ...process.env, COSTLENS_TMP: tempRoot },
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
        })
        .stdout?.trim()
        .replace(/^"+|"+$/g, '');
      if (shortRoot && shortRoot.includes('~') && fs.existsSync(shortRoot)) {
        const longRoot = await fs.promises.realpath(tempRoot);
        assert.strictEqual(isPathInsideRoot(shortRoot, path.join(longRoot, 'dir with spaces', 'costlens-tilde-~1', '@scope (v1)', 'worker~1.py')), true);
        assert.strictEqual(isPathInsideRoot(longRoot, path.join(shortRoot, 'dir with spaces', 'costlens-tilde-~1', '@scope (v1)', 'worker~1.py')), true);
        const viaShortRoot = await resolveSafePath(shortRoot, targetFile);
        assert.strictEqual(isPathInsideRoot(shortRoot, viaShortRoot), true);
      }
    }
  });

  it('rejects paths outside root, parent traversal, different drives, drive-relative paths, and UNC paths', async () => {
    assert.strictEqual(isPathInsideRoot('C:\\Repo', 'C:\\Outside\\secret.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', 'C:\\Repo\\..\\Outside\\secret.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', '\\\\?\\C:\\Repo\\..\\Outside\\secret.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', 'D:\\Repo\\secret.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', 'C:relative_escape.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', 'D:relative_escape.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', '\\\\server\\share\\secret.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', '//server/share/secret.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', '\\\\?\\UNC\\server\\share\\secret.py'), false);
    assert.strictEqual(isPathInsideRoot('C:\\Repo', '\\\\.\\C:\\Repo\\secret.py'), false);

    await assert.rejects(() => resolveSafePath(tempRoot, 'D:\\other\\escape.py'), /Security violation/);
    await assert.rejects(() => resolveSafePath(tempRoot, '\\\\server\\share\\escape.py'), /Security violation/);
    await assert.rejects(() => resolveSafePath(tempRoot, 'C:escape.py'), /Security violation/);
    await assert.rejects(
      () => resolveSafePath(tempRoot, path.join('nested', '..', '..', 'outside.py')),
      /Security violation/
    );
  });

  it('rejects symlink escapes deterministically and via OS symlinks/junctions where supported', async () => {
    // Deterministic symlink-escape test independent of Windows OS elevation
    await assert.rejects(
      () =>
        resolveSafePathWithRealpath('C:\\Workspace\\Project', 'sub\\link.py', async (p) => {
          if (p.toLowerCase() === 'c:\\workspace\\project') {
            return 'C:\\Workspace\\Project';
          }
          return 'C:\\Sensitive\\outside.py';
        }),
      /Security violation: symlink target/
    );

    const outsideDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-outside-'));
    try {
      const secretFile = path.join(outsideDir, 'secret.py');
      await fs.promises.writeFile(secretFile, 'x = 1\n', 'utf8');
      const linkDir = path.join(tempRoot, 'escape_junction');
      try {
        await fs.promises.symlink(
          outsideDir,
          linkDir,
          process.platform === 'win32' ? 'junction' : 'dir'
        );
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
          return;
        }
        throw err;
      }

      const linkedFile = path.join(linkDir, 'secret.py');
      assert.strictEqual(isPathInsideRoot(tempRoot, linkedFile), false);
      assert.strictEqual(
        normalizePathForComparison(linkedFile),
        normalizePathForComparison(secretFile)
      );
      await assert.rejects(() => resolveSafePath(tempRoot, path.join('escape_junction', 'secret.py')), /Security violation/);
    } finally {
      await fs.promises.rm(outsideDir, { recursive: true, force: true });
    }
  });
});
