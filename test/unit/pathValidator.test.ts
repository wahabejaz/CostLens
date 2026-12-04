import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPathInsideRoot, resolveSafePath } from '../../src/security/pathValidator';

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

  it('rejects parent directory traversal and sibling prefix collisions', () => {
    const parentEscape = path.join(tempRoot, '..', 'outside.py');
    const siblingCollision = `${tempRoot}-sibling`;
    assert.strictEqual(isPathInsideRoot(tempRoot, parentEscape), false);
    assert.strictEqual(isPathInsideRoot(tempRoot, path.join(siblingCollision, 'a.py')), false);
  });

  it('resolves valid relative paths safely', async () => {
    const filePath = path.join(tempRoot, 'main.py');
    await fs.promises.writeFile(filePath, 'print("ok")\n', 'utf8');

    const resolved = await resolveSafePath(tempRoot, 'main.py');
    assert.strictEqual(path.basename(resolved), 'main.py');
    assert.strictEqual(isPathInsideRoot(tempRoot, resolved), true);
  });

  it('throws when resolving a path escaping project root', async () => {
    await assert.rejects(
      () => resolveSafePath(tempRoot, path.join('..', 'escape.py')),
      /Security violation/
    );
  });
});
