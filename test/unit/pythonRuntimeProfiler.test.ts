import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildScaleneCliArgs,
  parseScaleneJson,
  runPythonRuntimeProfiler,
} from '../../src/integrations/python/pythonRuntimeProfiler';
import { detectPythonToolchain } from '../../src/integrations/toolManager';

describe('Python Runtime Profiling (Phase 3)', () => {
  const fixtureRoot = path.resolve(__dirname, '../../../test/fixtures/python_sample');
  const targetPath = path.join(fixtureRoot, 'profile_target.py');

  it('detects Python toolchain and reports Scalene availability cleanly', async () => {
    const toolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    assert.ok(toolchain.python);
    assert.strictEqual(typeof toolchain.scalene.available, 'boolean');
    if (!toolchain.scalene.available) {
      assert.ok(toolchain.scalene.installHint?.includes('scalene'));
      assert.ok(toolchain.scalene.reason?.includes('cProfile'));
    }
  });

  it('parses Scalene JSON payload and filters paths outside project root', () => {
    const insideFile = path.join(fixtureRoot, 'algorithms.py');
    const outsideFile = path.resolve(fixtureRoot, '..', 'outside.py');

    const parsed = parseScaleneJson(
      {
        elapsed_time_sec: 1.5,
        max_footprint_mb: 12.5,
        files: {
          [insideFile]: {
            functions: [
              {
                line: 'def nested_matrix_sum(matrix):',
                lineno: 58,
                n_cpu_percent_python: 62.5,
                n_cpu_percent_c: 5.0,
                n_sys_percent: 2.5,
                n_peak_mb: 4.0,
                n_malloc_mb: 2.0,
              },
              {
                line: 'def linear_search(items, target):',
                lineno: 4,
                n_cpu_percent_python: 3.0,
                n_cpu_percent_c: 0,
                n_sys_percent: 0,
              },
            ],
          },
          [outsideFile]: {
            functions: [
              {
                line: 'def external_fn():',
                lineno: 1,
                n_cpu_percent_python: 90.0,
              },
            ],
          },
        },
      },
      { rootPath: fixtureRoot, bottleneckCpuThresholdPercent: 15 }
    );

    assert.strictEqual(parsed.totalRunTimeMs, 1500);
    assert.strictEqual(parsed.peakMemoryBytes, Math.round(12.5 * 1024 * 1024));
    assert.strictEqual(parsed.functions.length, 2);
    assert.strictEqual(parsed.functions[0].name, 'nested_matrix_sum');
    assert.strictEqual(parsed.functions[0].cpuPercent, 70);
    assert.strictEqual(parsed.functions[0].confirmedBottleneck, true);
    assert.strictEqual(parsed.functions[1].name, 'linear_search');
    assert.strictEqual(parsed.functions[1].confirmedBottleneck, false);
  });

  it('profiles a Python script in an isolated child process without modifying source files', async function () {
    this.timeout(20000);
    const toolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    assert.ok(toolchain.python);

    const beforeContent = await fs.promises.readFile(targetPath, 'utf8');

    const summary = await runPythonRuntimeProfiler({
      rootPath: fixtureRoot,
      entryFile: targetPath,
      args: ['--size', '45'],
      toolchain,
      mode: 'builtin',
      bottleneckCpuThresholdPercent: 15,
      targetFunction: 'fast_helper',
      timeitIterations: 2,
    });

    const afterContent = await fs.promises.readFile(targetPath, 'utf8');
    assert.strictEqual(afterContent, beforeContent, 'User source file must never be modified');

    assert.ok(summary.totalRunTimeMs >= 0);
    assert.ok(summary.peakMemoryBytes !== undefined && summary.peakMemoryBytes > 0);
    assert.strictEqual(summary.entryRelativePath, 'profile_target.py');
    assert.ok(summary.environment.inputDescription.includes('--size 45'));
    assert.ok(summary.environment.profilerTool.includes('cProfile'));
    assert.ok(summary.environment.profilerTool.includes('tracemalloc'));
    assert.ok(summary.environment.limitations.length > 0);

    const names = summary.functions.map((f) => f.qualifiedName);
    assert.ok(names.includes('nested_matrix_sum'), 'Should capture imported project function');
    assert.ok(names.includes('run_workload'));
    assert.ok(names.includes('allocate_and_sum'));

    const allocFn = summary.functions.find((f) => f.qualifiedName === 'allocate_and_sum');
    assert.ok(allocFn);
    assert.ok((allocFn.callCount ?? 0) >= 1);
  });

  it('falls back gracefully to cProfile+tracemalloc in auto mode when Scalene is unavailable', async function () {
    this.timeout(20000);
    const base = await detectPythonToolchain({ rootPath: fixtureRoot });
    assert.ok(base.python);

    const summary = await runPythonRuntimeProfiler({
      rootPath: fixtureRoot,
      entryFile: targetPath,
      args: ['--size', '25'],
      toolchain: {
        ...base,
        scalene: {
          available: false,
          installHint: 'python -m pip install scalene',
          reason: 'Simulated missing Scalene',
        },
      },
      mode: 'auto',
    });

    assert.ok(summary.environment.profilerTool.includes('cProfile'));
    assert.ok(summary.limitations.some((l) => l.toLowerCase().includes('scalene')));
    assert.ok(summary.functions.length > 0);
  });

  it('rejects entrypoints outside project root for security containment', async () => {
    const toolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-outside-'));
    const outsideScript = path.join(tmpDir, 'evil.py');
    await fs.promises.writeFile(outsideScript, 'print(1)\n', 'utf8');

    try {
      await assert.rejects(
        () =>
          runPythonRuntimeProfiler({
            rootPath: fixtureRoot,
            entryFile: outsideScript,
            toolchain,
            mode: 'builtin',
          }),
        /Security violation/
      );
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('constructs Scalene 2.x and 1.x CLI args cleanly without truncating long or spaced paths', () => {
    const longSpacedRoot =
      'C:\\Users\\abuza\\OneDrive\\Desktop\\CostLens Workspace With Spaces\\nested_project_folder_long_name';
    const longSpacedEntry = path.win32.join(
      longSpacedRoot,
      'sub module with spaces',
      'very_long_entrypoint_script_name.py'
    );
    const outfile = 'C:\\Temp\\costlens profile output.json';
    const pySpec = {
      command: 'py',
      prefixArgs: ['-3'],
      displayPath: 'py -3',
      executablePath: 'C:\\Python312\\python.exe',
      version: '3.12.0',
    };

    const argsV2Win = buildScaleneCliArgs({
      scalenePython: pySpec,
      scaleneVersion: '2.4.0',
      outfile,
      rootPath: longSpacedRoot,
      entryFile: longSpacedEntry,
      args: ['--size', '100', '--label', 'two words'],
      windows: true,
    });

    assert.deepStrictEqual(argsV2Win, [
      '-3',
      '-m',
      'scalene',
      'run',
      '--outfile',
      outfile,
      '--cpu-only',
      '--program-path',
      longSpacedRoot,
      longSpacedEntry,
      '---',
      '--size',
      '100',
      '--label',
      'two words',
    ]);
    assert.strictEqual(argsV2Win.includes('--cli'), false);
    assert.strictEqual(argsV2Win.includes('--json'), false);
    assert.strictEqual(argsV2Win.includes('--'), false);

    const argsV2LinuxNoArgs = buildScaleneCliArgs({
      scalenePython: { ...pySpec, prefixArgs: [] },
      scaleneVersion: '2.4.0',
      outfile: '/tmp/out.json',
      rootPath: '/workspace/my project',
      entryFile: '/workspace/my project/app main.py',
      args: [],
      windows: false,
    });

    assert.deepStrictEqual(argsV2LinuxNoArgs, [
      '-m',
      'scalene',
      'run',
      '--outfile',
      '/tmp/out.json',
      '--program-path',
      '/workspace/my project',
      '/workspace/my project/app main.py',
    ]);

    const argsV1 = buildScaleneCliArgs({
      scalenePython: { ...pySpec, prefixArgs: [] },
      scaleneVersion: '1.5.44',
      outfile,
      rootPath: longSpacedRoot,
      entryFile: longSpacedEntry,
      args: ['--n', '50'],
      windows: true,
    });

    assert.deepStrictEqual(argsV1, [
      '-m',
      'scalene',
      '--cli',
      '--json',
      '--outfile',
      outfile,
      '--cpu-only',
      longSpacedEntry,
      '---',
      '--n',
      '50',
    ]);
  });

  it('invokes Scalene in auto mode on a spaced path without command-parse errors when Scalene is installed', async function () {
    this.timeout(20000);
    const toolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    if (!toolchain.python || !toolchain.scalene.available) {
      this.skip();
      return;
    }

    const tmpRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'costlens spaced workspace ')
    );
    try {
      const subDir = path.join(tmpRoot, 'sub dir with spaces');
      await fs.promises.mkdir(subDir, { recursive: true });
      const scriptPath = path.join(subDir, 'long spaced profiling script.py');
      await fs.promises.writeFile(
        scriptPath,
        [
          'import sys',
          'def compute_sum(limit: int) -> int:',
          '    return sum(i * i for i in range(limit))',
          'if __name__ == "__main__":',
          '    n = int(sys.argv[2]) if len(sys.argv) >= 3 and sys.argv[1] == "--n" else 100',
          '    print(compute_sum(n))',
        ].join('\n'),
        'utf8'
      );

      const summary = await runPythonRuntimeProfiler({
        rootPath: tmpRoot,
        entryFile: scriptPath,
        args: ['--n', '500'],
        toolchain,
        mode: 'auto',
      });

      assert.strictEqual(
        summary.limitations.some((l) => l.includes('is not a valid command')),
        false,
        `Unexpected Scalene CLI error: ${summary.limitations.join('; ')}`
      );
      assert.strictEqual(
        summary.limitations.some((l) => l.includes('Scalene unavailable/failed')),
        false,
        `Scalene should not fail command parsing: ${summary.limitations.join('; ')}`
      );
      assert.ok(summary.functions.some((f) => f.qualifiedName === 'compute_sum'));
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
