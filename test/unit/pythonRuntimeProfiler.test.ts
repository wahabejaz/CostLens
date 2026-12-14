import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildScaleneCliArgs,
  mergeScaleneAndBuiltin,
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
    // Global peakMemoryBytes must stay at summary level and not leak onto individual builtin functions
    assert.strictEqual(allocFn.peakMemoryBytes, undefined);

    // timeit measurement must be preserved on summary and matching function even with sibling imports
    assert.ok(summary.timeit, 'Expected timeit measurement on RuntimeProfilingSummary');
    assert.strictEqual(summary.timeit.error, undefined);
    assert.strictEqual(summary.timeit.targetFunction, 'fast_helper');
    assert.strictEqual(summary.timeit.iterations, 2);
    assert.strictEqual(summary.timeit.samplesMs.length, 3);
    assert.ok(summary.timeit.medianPerIterMs >= 0);

    const fastFn = summary.functions.find((f) => f.qualifiedName === 'fast_helper');
    assert.ok(fastFn?.timeit);
    assert.strictEqual(fastFn.timeit.targetFunction, 'fast_helper');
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

  it('does not double-execute scripts when Scalene succeeds with samples', async function () {
    this.timeout(25000);
    const toolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    if (!toolchain.python || !toolchain.scalene.available) {
      this.skip();
      return;
    }

    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-no-double-exec-'));
    try {
      const counterFile = path.join(tmpRoot, 'exec_log.txt');
      const scriptPath = path.join(tmpRoot, 'single_exec_target.py');
      await fs.promises.writeFile(
        scriptPath,
        [
          'from pathlib import Path',
          `LOG = Path(r"${counterFile}")`,
          'def heavy_loop():',
          '    total = 0',
          '    for i in range(600000):',
          '        total += (i * 7) % 13',
          '    return total',
          'if __name__ == "__main__":',
          '    with LOG.open("a", encoding="utf-8") as fh:',
          '        fh.write("run\\n")',
          '    print(heavy_loop())',
        ].join('\n'),
        'utf8'
      );

      const summary = await runPythonRuntimeProfiler({
        rootPath: tmpRoot,
        entryFile: scriptPath,
        toolchain,
        mode: 'auto',
      });

      const logLines = (await fs.promises.readFile(counterFile, 'utf8'))
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);

      if (summary.functions.some((f) => f.sourceProfiler === 'scalene')) {
        assert.strictEqual(
          logLines.length,
          1,
          `Expected script to execute once under Scalene, ran ${logLines.length} times`
        );
      }
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('attributes CPU by self-time rather than cumulative time so thin wrappers are not false bottlenecks', async function () {
    this.timeout(20000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-self-cpu-'));
    try {
      const scriptPath = path.join(tmpRoot, 'wrapper_vs_worker.py');
      await fs.promises.writeFile(
        scriptPath,
        [
          'def heavy_worker():',
          '    acc = 0',
          '    for i in range(400000):',
          '        acc += (i * 3) % 19',
          '    return acc',
          '',
          'def thin_wrapper():',
          '    return heavy_worker()',
          '',
          'if __name__ == "__main__":',
          '    print(thin_wrapper())',
        ].join('\n'),
        'utf8'
      );

      const toolchain = await detectPythonToolchain({ rootPath: tmpRoot });
      assert.ok(toolchain.python);

      const summary = await runPythonRuntimeProfiler({
        rootPath: tmpRoot,
        entryFile: scriptPath,
        toolchain,
        mode: 'builtin',
        bottleneckCpuThresholdPercent: 15,
      });

      const wrapper = summary.functions.find((f) => f.qualifiedName === 'thin_wrapper');
      const worker = summary.functions.find((f) => f.qualifiedName === 'heavy_worker');
      assert.ok(wrapper && worker);
      assert.ok((wrapper.selfCpuPercent ?? wrapper.cpuPercent) < 15, `Wrapper self CPU should be low, got ${wrapper.cpuPercent}%`);
      assert.strictEqual(wrapper.confirmedBottleneck, false, 'Thin wrapper should not be confirmed bottleneck');
      assert.ok((wrapper.cumulativeCpuPercent ?? 0) > (wrapper.selfCpuPercent ?? 0));
      assert.ok(worker.cpuPercent >= 15, `Worker self CPU should dominate, got ${worker.cpuPercent}%`);
      assert.strictEqual(worker.confirmedBottleneck, true);
      assert.strictEqual(wrapper.peakMemoryBytes, undefined);
      assert.strictEqual(worker.peakMemoryBytes, undefined);
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('merges Scalene and builtin metrics without colliding on identical short method names', () => {
    const filePath = path.join(fixtureRoot, 'classes.py');
    const scaleneData = parseScaleneJson(
      {
        elapsed_time_sec: 1.0,
        max_footprint_mb: 16,
        files: {
          [filePath]: {
            functions: [
              {
                line: 'def process(self):',
                lineno: 12,
                n_cpu_percent_python: 4.0,
                n_peak_mb: 1.0,
              },
              {
                line: 'def process(self):',
                lineno: 34,
                n_cpu_percent_python: 62.0,
                n_peak_mb: 8.0,
              },
            ],
          },
        },
      },
      { rootPath: fixtureRoot, bottleneckCpuThresholdPercent: 15 }
    );

    const merged = mergeScaleneAndBuiltin(
      fixtureRoot,
      scaleneData,
      {
        error: null,
        entryFile: filePath,
        totalRunTimeMs: 1000,
        peakMemoryBytes: 16 * 1024 * 1024,
        functions: [
          {
            filePath,
            name: 'process',
            qualifiedName: 'Alpha.process',
            range: { start: { line: 10, column: 5 }, end: { line: 18, column: 20 } },
            selfTimeMs: 40,
            totalTimeMs: 40,
            cpuPercent: 4,
            selfCpuPercent: 4,
            cumulativeCpuPercent: 4,
            allocatedBytes: 1024,
            peakMemoryBytes: null,
            callCount: 1,
          },
          {
            filePath,
            name: 'process',
            qualifiedName: 'Beta.process',
            range: { start: { line: 30, column: 5 }, end: { line: 42, column: 20 } },
            selfTimeMs: 620,
            totalTimeMs: 620,
            cpuPercent: 62,
            selfCpuPercent: 62,
            cumulativeCpuPercent: 62,
            allocatedBytes: 4096,
            peakMemoryBytes: null,
            callCount: 1,
          },
        ],
      },
      15
    );

    const alpha = merged.functions.find((f) => f.qualifiedName === 'Alpha.process');
    const beta = merged.functions.find((f) => f.qualifiedName === 'Beta.process');
    assert.ok(alpha && beta);
    assert.strictEqual(alpha.cpuPercent, 4);
    assert.strictEqual(alpha.confirmedBottleneck, false);
    assert.strictEqual(alpha.peakMemoryBytes, 1024 * 1024);
    assert.strictEqual(beta.cpuPercent, 62);
    assert.strictEqual(beta.confirmedBottleneck, true);
    assert.strictEqual(beta.peakMemoryBytes, 8 * 1024 * 1024);
  });

  it('filters cProfile "~" built-in paths even when cwd equals rootPath and resolves relative Scalene paths', async function () {
    this.timeout(15000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-tilde-'));
    try {
      const scriptPath = path.join(tmpRoot, 'builtins_work.py');
      await fs.promises.writeFile(
        scriptPath,
        [
          'def work():',
          '    acc = 0',
          '    for _ in range(20000):',
          '        acc += len([1, 2, 3])',
          '    return acc',
          'if __name__ == "__main__":',
          '    print(work())',
        ].join('\n'),
        'utf8'
      );

      const toolchain = await detectPythonToolchain({ rootPath: tmpRoot });
      assert.ok(toolchain.python);

      const summary = await runPythonRuntimeProfiler({
        rootPath: tmpRoot,
        entryFile: scriptPath,
        toolchain,
        mode: 'builtin',
      });

      assert.strictEqual(
        summary.functions.some((f) => f.filePath.endsWith('~') || f.name.includes('<built-in')),
        false,
        'Synthetic cProfile "~" built-in entries must never leak into project functions'
      );
      assert.ok(summary.functions.some((f) => f.qualifiedName === 'work'));

      const relScalene = parseScaleneJson(
        {
          elapsed_time_sec: 0.5,
          files: {
            'builtins_work.py': {
              functions: [{ line: 'def work():', lineno: 1, n_cpu_percent_python: 42.0 }],
            },
          },
        },
        { rootPath: tmpRoot }
      );
      assert.strictEqual(relScalene.functions.length, 1);
      assert.strictEqual(relScalene.functions[0].relativePath, 'builtins_work.py');
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('handles unusual tilde directory names and Windows 8.3 short-path root/entry pairs cleanly', async function () {
    this.timeout(15000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-shortpath-proj ~1-'));
    try {
      const subDir = path.join(tmpRoot, 'mod~1');
      await fs.promises.mkdir(subDir, { recursive: true });
      const scriptPath = path.join(subDir, 'app_work.py');
      await fs.promises.writeFile(
        scriptPath,
        [
          'def compute_value():',
          '    return sum(i * i for i in range(15000))',
          'if __name__ == "__main__":',
          '    print(compute_value())',
        ].join('\n'),
        'utf8'
      );

      let testRoot = tmpRoot;
      if (process.platform === 'win32') {
        const shortRoot = cp
          .spawnSync('cmd.exe', ['/d', '/c', 'for %I in ("%COSTLENS_TMP%") do @echo %~sI'], {
            env: { ...process.env, COSTLENS_TMP: tmpRoot },
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
          })
          .stdout?.trim()
          .replace(/^"+|"+$/g, '');
        if (shortRoot && shortRoot.includes('~') && fs.existsSync(shortRoot)) {
          testRoot = shortRoot;
        }
      }

      const toolchain = await detectPythonToolchain({ rootPath: testRoot });
      assert.ok(toolchain.python);

      const summary = await runPythonRuntimeProfiler({
        rootPath: testRoot,
        entryFile: scriptPath,
        toolchain,
        mode: 'builtin',
      });

      assert.strictEqual(summary.entryRelativePath, 'mod~1/app_work.py');
      const fn = summary.functions.find((f) => f.qualifiedName === 'compute_value');
      assert.ok(fn);
      assert.strictEqual(fn.relativePath, 'mod~1/app_work.py');
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
