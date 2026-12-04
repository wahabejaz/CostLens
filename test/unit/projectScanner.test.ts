import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scanProject } from '../../src/scanner/projectScanner';

async function writeFixtureFile(root: string, relPath: string, content: string): Promise<void> {
  const fullPath = path.join(root, relPath);
  await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.promises.writeFile(fullPath, content, 'utf8');
}

describe('projectScanner', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-scan-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  });

  it('detects mixed Python and C++ files, configs, dependencies, and excludes ignored folders', async () => {
    await writeFixtureFile(tempRoot, '.gitignore', 'ignored_dir/\n*.generated.py\n');
    await writeFixtureFile(tempRoot, 'requirements.txt', 'radon==6.0.1\n# comment\nnumpy>=1.26\n');
    await writeFixtureFile(tempRoot, 'CMakeLists.txt', 'cmake_minimum_required(VERSION 3.20)\nfind_package(benchmark REQUIRED)\n');
    await writeFixtureFile(tempRoot, 'src/app.py', 'def f(x):\n    return x * 2\n');
    await writeFixtureFile(tempRoot, 'src/algo.cpp', '#include <vector>\nint main() { return 0; }\n');
    await writeFixtureFile(tempRoot, 'src/algo.hpp', '#pragma once\nint helper();\n');
    await writeFixtureFile(tempRoot, '.venv/lib/site.py', 'ignored = True\n');
    await writeFixtureFile(tempRoot, 'build/temp.cpp', 'int ignored = 1;\n');
    await writeFixtureFile(tempRoot, 'ignored_dir/skip.py', 'x = 1\n');
    await writeFixtureFile(tempRoot, 'auto.generated.py', 'x = 2\n');

    const beforeContent = await fs.promises.readFile(path.join(tempRoot, 'src/app.py'), 'utf8');

    const summary = await scanProject({
      rootPath: tempRoot,
      projectName: 'SampleMixed',
    });

    assert.strictEqual(summary.projectName, 'SampleMixed');
    assert.strictEqual(summary.languageMode, 'mixed');
    assert.strictEqual(summary.pythonFileCount, 1);
    assert.strictEqual(summary.cppFileCount, 2);
    assert.strictEqual(summary.totalFilesScanned, 3);
    assert.strictEqual(summary.totalLinesOfCode, 6);
    assert.strictEqual(summary.cancelled, false);
    assert.ok(summary.excludedCount >= 4);

    assert.deepStrictEqual(
      summary.detectedConfigs.map((c) => c.relativePath),
      ['CMakeLists.txt', 'requirements.txt']
    );
    assert.deepStrictEqual(
      summary.dependencies.map((d) => `${d.ecosystem}:${d.name}`).sort(),
      ['cpp:benchmark', 'python:numpy', 'python:radon']
    );

    // Ensure scanner never modifies user source code
    const afterContent = await fs.promises.readFile(path.join(tempRoot, 'src/app.py'), 'utf8');
    assert.strictEqual(afterContent, beforeContent);
  });

  it('identifies python-only and empty projects accurately', async () => {
    await writeFixtureFile(tempRoot, 'main.py', 'print(1)\n');
    const pySummary = await scanProject({ rootPath: tempRoot });
    assert.strictEqual(pySummary.languageMode, 'python');

    const emptyRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-empty-'));
    try {
      const emptySummary = await scanProject({ rootPath: emptyRoot });
      assert.strictEqual(emptySummary.languageMode, 'none');
      assert.strictEqual(emptySummary.totalFilesScanned, 0);
    } finally {
      await fs.promises.rm(emptyRoot, { recursive: true, force: true });
    }
  });

  it('skips files exceeding maxFileSizeKB and records a notice', async () => {
    await writeFixtureFile(tempRoot, 'big.py', 'x = 1\n'.repeat(4000));
    await writeFixtureFile(tempRoot, 'small.py', 'x = 1\n');

    const summary = await scanProject({
      rootPath: tempRoot,
      maxFileSizeKB: 1,
    });

    assert.strictEqual(summary.totalFilesScanned, 1);
    assert.strictEqual(summary.skippedFiles.length, 1);
    assert.strictEqual(summary.skippedFiles[0].relativePath, 'big.py');
    assert.strictEqual(summary.skippedFiles[0].reason, 'size-limit');
  });

  it('respects custom exclude patterns', async () => {
    await writeFixtureFile(tempRoot, 'vendor/third_party.cpp', 'int a = 0;\n');
    await writeFixtureFile(tempRoot, 'src/main.cpp', 'int main() { return 0; }\n');

    const summary = await scanProject({
      rootPath: tempRoot,
      excludePatterns: ['**/vendor/**'],
    });

    assert.strictEqual(summary.totalFilesScanned, 1);
    assert.strictEqual(summary.files[0].relativePath, 'src/main.cpp');
  });

  it('extracts dependencies from pyproject.toml and vcpkg.json and supports cancellation', async () => {
    await writeFixtureFile(
      tempRoot,
      'pyproject.toml',
      '[project]\nname = "demo"\ndependencies = [\n  "numpy>=1.26",\n  "scipy"\n]\n'
    );
    await writeFixtureFile(
      tempRoot,
      'vcpkg.json',
      '{"dependencies": ["fmt", {"name": "nlohmann-json"}]}'
    );
    await writeFixtureFile(tempRoot, 'app.py', 'x = 1\n');

    const summary = await scanProject({ rootPath: tempRoot });
    assert.deepStrictEqual(
      summary.dependencies.map((d) => `${d.ecosystem}:${d.name}`).sort(),
      ['cpp:fmt', 'cpp:nlohmann-json', 'python:numpy', 'python:scipy']
    );

    const cancelledSummary = await scanProject({
      rootPath: tempRoot,
      isCancelled: () => true,
    });
    assert.strictEqual(cancelledSummary.cancelled, true);
  });
});
