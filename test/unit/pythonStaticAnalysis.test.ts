import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizePythonStaticAnalysis } from '../../src/core/costModel';
import { runPythonStaticAnalyzers } from '../../src/integrations/python/pythonStaticAnalyzer';
import { detectPythonToolchain } from '../../src/integrations/toolManager';
import { runProcess } from '../../src/security/processRunner';

describe('Python Static Analysis (Phase 2)', () => {
  const fixtureRoot = path.resolve(__dirname, '../../../test/fixtures/python_sample');
  const algorithmsPath = path.join(fixtureRoot, 'algorithms.py');
  const inefficienciesPath = path.join(fixtureRoot, 'inefficiencies.py');
  const brokenPath = path.join(fixtureRoot, 'broken_syntax.py');

  it('detects Python toolchain and reports Radon availability cleanly', async () => {
    const toolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    assert.ok(toolchain.python, 'Python 3 interpreter should be detected');
    assert.ok(/^\d+\.\d+\.\d+/.test(toolchain.python.version));
    if (!toolchain.radon.available) {
      assert.ok(toolchain.radon.installHint?.includes('radon'));
      assert.ok(toolchain.limitations.some((l) => l.toLowerCase().includes('radon')));
    }
  });

  it('analyzes representative algorithms, inefficiencies, and malformed syntax safely', async () => {
    const toolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    assert.ok(toolchain.python);

    const raw = await runPythonStaticAnalyzers({
      rootPath: fixtureRoot,
      filePaths: [algorithmsPath, inefficienciesPath, brokenPath],
      toolchain,
    });

    const normalized = normalizePythonStaticAnalysis({
      rootPath: fixtureRoot,
      raw,
      durationMs: 100,
    });

    const byName = new Map(normalized.summary.functions.map((f) => [f.qualifiedName, f]));

    assert.strictEqual(byName.get('linear_search')?.estimatedTimeComplexity, 'O(n)');
    assert.strictEqual(byName.get('binary_search')?.estimatedTimeComplexity, 'O(log n)');
    assert.strictEqual(byName.get('nested_matrix_sum')?.estimatedTimeComplexity, 'O(n^2)');
    assert.strictEqual(byName.get('nested_matrix_sum')?.maxLoopDepth, 2);
    assert.strictEqual(byName.get('merge_sort')?.estimatedTimeComplexity, 'O(n log n)');
    assert.strictEqual(byName.get('naive_fib')?.estimatedTimeComplexity, 'O(2^n)');

    // Bubble sort pattern
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'bubble_sort' && f.category === 'inefficient-algorithm'
      )
    );

    // Unmemoized vs memoized Fibonacci
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'naive_fib' && f.category === 'recursion'
      )
    );
    assert.strictEqual(
      normalized.findings.some(
        (f) => f.functionName === 'memoized_fib' && f.category === 'recursion'
      ),
      false
    );

    // Inefficiency patterns
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'find_common_items' && f.category === 'inefficient-lookup'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'build_csv_row' && f.category === 'memory-allocation'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'repeated_regex' && f.category === 'repeated-computation'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'memory_waste_sum' && f.category === 'memory-allocation'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'invariant_sum_in_loop' && f.category === 'repeated-computation'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'deepcopy_in_loop' && f.category === 'memory-allocation'
      )
    );

    // All static findings must be marked as estimates and unprofiled
    for (const finding of normalized.findings) {
      assert.strictEqual(finding.staticMetrics?.isEstimate, true);
      assert.strictEqual(finding.correlation?.status, 'not-profiled');
      assert.ok(finding.range.start.line >= 1);
    }

    // Broken syntax captured gracefully without crashing
    assert.strictEqual(normalized.summary.parseErrors.length, 1);
    assert.strictEqual(normalized.summary.parseErrors[0].relativePath, 'broken_syntax.py');
  });

  it('ignores files outside project root for security containment', async () => {
    const toolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    assert.ok(toolchain.python);

    const outsidePath = path.resolve(fixtureRoot, '..', 'outside_file.py');
    const raw = await runPythonStaticAnalyzers({
      rootPath: fixtureRoot,
      filePaths: [outsidePath],
      toolchain,
    });

    assert.strictEqual(raw.astResults.length, 0);
  });

  it('computes exact operation estimate for constant-bound nested loops', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-const-'));
    try {
      const sampleFile = path.join(tmpDir, 'const_loops.py');
      await fs.promises.writeFile(
        sampleFile,
        'def fixed_grid():\n    total = 0\n    for i in range(10):\n        for j in range(20):\n            total += i + j\n    return total\n',
        'utf8'
      );

      const toolchain = await detectPythonToolchain({ rootPath: tmpDir });
      const raw = await runPythonStaticAnalyzers({
        rootPath: tmpDir,
        filePaths: [sampleFile],
        toolchain,
      });

      const normalized = normalizePythonStaticAnalysis({
        rootPath: tmpDir,
        raw,
        durationMs: 20,
      });

      const nestedFinding = normalized.findings.find((f) => f.category === 'nested-loop');
      assert.ok(nestedFinding);
      assert.strictEqual(nestedFinding.staticMetrics?.estimatedOperations, '~200 iterations (constant bounds)');
      assert.strictEqual(nestedFinding.staticMetrics?.confidence, 'high');
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes Radon cyclomatic complexity and Halstead metrics without conflating with runtime cost', () => {
    const filePath = path.join(fixtureRoot, 'complex.py');
    const normalized = normalizePythonStaticAnalysis({
      rootPath: fixtureRoot,
      durationMs: 12,
      cyclomaticThreshold: 10,
      raw: {
        astResults: [
          {
            filePath,
            error: null,
            classes: [],
            functions: [
              {
                name: 'branchy',
                qualifiedName: 'branchy',
                range: { start: { line: 1, column: 1 }, end: { line: 30, column: 1 } },
                isAsync: false,
                paramCount: 1,
                loopCount: 0,
                maxLoopDepth: 0,
                conditionalCount: 12,
                callCount: 0,
                isRecursive: false,
                estimatedTimeComplexity: 'O(1)',
                estimatedSpaceComplexity: 'O(1)',
                confidence: 'medium',
                confidenceReason: 'No loops detected',
              },
            ],
            findings: [],
          },
        ],
        radonResults: [
          {
            filePath,
            error: null,
            functions: [
              {
                name: 'branchy',
                qualifiedName: 'branchy',
                lineno: 1,
                endline: 30,
                complexity: 14,
                rank: 'C',
              },
            ],
            halstead: {
              vocabulary: 18,
              length: 45,
              volume: 187.6,
              difficulty: 6.5,
              effort: 1219.4,
            },
          },
        ],
        parseErrors: [],
        limitations: [],
      },
    });

    const ccFinding = normalized.findings.find((f) => f.category === 'high-complexity');
    assert.ok(ccFinding);
    assert.strictEqual(ccFinding.sourceTool, 'radon');
    assert.strictEqual(ccFinding.staticMetrics?.cyclomaticComplexity, 14);
    assert.strictEqual(ccFinding.staticMetrics?.halstead?.vocabulary, 18);
    assert.ok(ccFinding.explanation.includes('NOT direct runtime cost'));
  });

  it('falls back to system Python for Radon when project .venv lacks Radon', async function () {
    this.timeout(15000);
    const baseToolchain = await detectPythonToolchain({ rootPath: fixtureRoot });
    if (!baseToolchain.python || !baseToolchain.radon.available) {
      this.skip();
      return;
    }

    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-venv-fallback-'));
    try {
      const venvDir = path.join(tmpDir, '.venv');
      const createRes = await runProcess(
        baseToolchain.python.command,
        [...baseToolchain.python.prefixArgs, '-m', 'venv', '--without-pip', venvDir],
        { timeoutMs: 10000 }
      );
      assert.strictEqual(createRes.exitCode, 0, `venv creation failed: ${createRes.stderr}`);

      const sampleFile = path.join(tmpDir, 'sample.py');
      await fs.promises.writeFile(
        sampleFile,
        'def check(x):\n    if x > 0:\n        return x\n    return -x\n',
        'utf8'
      );

      const toolchain = await detectPythonToolchain({ rootPath: tmpDir });
      assert.ok(toolchain.python);
      assert.ok(
        toolchain.python.executablePath.toLowerCase().includes('.venv'),
        `Expected project .venv as primary Python, got ${toolchain.python.executablePath}`
      );
      assert.strictEqual(toolchain.radon.available, true);
      assert.ok(toolchain.radon.python);
      assert.notStrictEqual(
        toolchain.radon.python.executablePath.toLowerCase(),
        toolchain.python.executablePath.toLowerCase()
      );
      assert.ok(toolchain.radon.reason?.includes('fallback Python'));

      const raw = await runPythonStaticAnalyzers({
        rootPath: tmpDir,
        filePaths: [sampleFile],
        toolchain,
      });
      const normalized = normalizePythonStaticAnalysis({
        rootPath: tmpDir,
        raw,
        durationMs: 10,
      });

      assert.strictEqual(normalized.summary.functions[0].cyclomaticComplexity, 2);
      assert.ok(normalized.summary.functions[0].halstead);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('never executes top-level code inside inspected Python files during static AST or Radon analysis', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-noexec-'));
    const sentinel = path.join(tmpDir, 'executed_side_effect.txt');
    const dangerousPy = path.join(tmpDir, 'dangerous.py');
    try {
      await fs.promises.writeFile(
        dangerousPy,
        [
          'import pathlib, sys',
          `pathlib.Path(${JSON.stringify(sentinel)}).write_text("pwned")`,
          'def sample(items):',
          '    return [x for x in items]',
        ].join('\n'),
        'utf8'
      );

      const toolchain = await detectPythonToolchain({ rootPath: tmpDir });
      assert.ok(toolchain.python);
      const raw = await runPythonStaticAnalyzers({
        rootPath: tmpDir,
        filePaths: [dangerousPy],
        toolchain,
      });
      assert.strictEqual(raw.astResults[0]?.functions.length, 1);
      assert.strictEqual(fs.existsSync(sentinel), false, 'Static analysis must NEVER execute inspected source code');
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
