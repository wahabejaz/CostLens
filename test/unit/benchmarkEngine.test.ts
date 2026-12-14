import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  benchmarkOptimizationBatch,
  buildBenchmarkMetricsFromSamples,
  computeMedian,
  computeStdDev,
  isAdvisoryOnlyEditPreview,
  runPythonOptimizationBenchmark,
  summarizeBenchmarkEntries,
} from '../../src/benchmarking/benchmarkRunner';
import { CostFinding, ProjectScanSummary } from '../../src/core/findings';
import { generateOptimizationSuggestions } from '../../src/core/optimizationEngine';
import { detectPythonToolchain } from '../../src/integrations/toolManager';
import { renderOptimizationComparisonReportHtml } from '../../src/reporting/htmlExporter';
import { buildOptimizationComparisonReport } from '../../src/reporting/reportBuilder';
import { runProcess } from '../../src/security/processRunner';
import { WorkspaceStateStore } from '../../src/utils/workspaceState';

describe('Phase 5 — Benchmarking Engine & Report C', () => {
  it('computes median, sample std dev, speedup, and memory delta accurately', () => {
    assert.strictEqual(computeMedian([]), 0);
    assert.strictEqual(computeMedian([10]), 10);
    assert.strictEqual(computeMedian([30, 10, 20]), 20);
    assert.strictEqual(computeMedian([40, 10, 20, 30]), 25);

    assert.strictEqual(computeStdDev([5]), 0);
    assert.ok(Math.abs(computeStdDev([10, 12, 14]) - 2) < 1e-9);

    const metrics = buildBenchmarkMetricsFromSamples({
      runs: 5,
      warmupRuns: 2,
      originalSamplesMs: [20, 22, 21, 19, 23],
      optimizedSamplesMs: [4, 5, 4.5, 4.2, 4.8],
      originalPeakMemorySamplesBytes: [20480, 20480, 20480],
      optimizedPeakMemorySamplesBytes: [10240, 10240, 10240],
      environment: {
        os: 'test-os',
        runtimeOrCompilerVersion: 'Python 3.12',
        inputDescription: 'fn()',
        profilerTool: 'costlens-benchmark-runner',
        toolVersion: '1.0',
        limitations: [],
      },
    });

    assert.strictEqual(metrics.originalMedianMs, 21);
    assert.strictEqual(metrics.optimizedMedianMs, 4.5);
    assert.ok(typeof metrics.speedupFactor === 'number');
    assert.ok(Math.abs(metrics.speedupFactor - 21 / 4.5) < 0.01);
    assert.strictEqual(metrics.memoryDeltaBytes, -10240);
  });

  it('verifies correctness via unittest and benchmarks naive_fib + set conversion without mutating files', async function () {
    this.timeout(30000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-p5-'));
    try {
      const targetFile = path.join(tmpRoot, 'work.py');
      const testFile = path.join(tmpRoot, 'test_work.py');
      const entryFile = path.join(tmpRoot, 'driver.py');

      const originalSource = [
        'def find_common(items_a, items_b):',
        '    matches = []',
        '    for item in items_a:',
        '        if item in items_b:',
        '            matches.append(item)',
        '    return matches',
        '',
        'def naive_fib(n):',
        '    if n <= 1:',
        '        return n',
        '    return naive_fib(n - 1) + naive_fib(n - 2)',
        '',
      ].join('\n');

      const testSource = [
        'import unittest',
        'from work import find_common, naive_fib',
        '',
        'class TestWork(unittest.TestCase):',
        '    def test_find_common(self):',
        '        self.assertEqual(find_common([1, 2, 3, 4], [2, 4, 6]), [2, 4])',
        '    def test_fib(self):',
        '        self.assertEqual(naive_fib(10), 55)',
        '',
      ].join('\n');

      const driverSource = [
        'from work import find_common, naive_fib',
        'a = list(range(200))',
        'b = list(range(100, 300))',
        'res = len(find_common(a, b)) + naive_fib(27)',
        'print(res)',
        '',
      ].join('\n');

      await fs.promises.writeFile(targetFile, originalSource, 'utf8');
      await fs.promises.writeFile(testFile, testSource, 'utf8');
      await fs.promises.writeFile(entryFile, driverSource, 'utf8');

      const rawFindings: CostFinding[] = [
        {
          id: 'p5-lookup',
          language: 'python',
          filePath: targetFile,
          relativePath: 'work.py',
          functionName: 'find_common',
          range: { start: { line: 4, column: 9 }, end: { line: 4, column: 28 } },
          category: 'inefficient-lookup',
          severity: 'high',
          sourceTool: 'python-ast',
          title: 'Linear membership test on list inside loop',
          explanation: 'Linear scan in loop.',
          rationale: 'O(n*m) membership check.',
          suggestedImprovement: 'Convert items_b to set.',
          staticMetrics: {
            isEstimate: true,
            timeComplexity: 'O(n^2)',
            confidence: 'high',
            confidenceReason: 'Loop + in list',
          },
        },
        {
          id: 'p5-fib',
          language: 'python',
          filePath: targetFile,
          relativePath: 'work.py',
          functionName: 'naive_fib',
          range: { start: { line: 8, column: 1 }, end: { line: 11, column: 45 } },
          category: 'recursion',
          severity: 'critical',
          sourceTool: 'python-ast',
          title: 'Unmemoized branching recursion in naive_fib',
          explanation: 'Exponential branching recursion.',
          rationale: 'Recomputes subproblems.',
          suggestedImprovement: 'Add @functools.lru_cache(maxsize=None).',
          staticMetrics: {
            isEstimate: true,
            timeComplexity: 'O(2^n)',
            confidence: 'high',
            confidenceReason: 'Two recursive calls',
          },
        },
      ];

      const enriched = generateOptimizationSuggestions(rawFindings, { rootPath: tmpRoot });
      const toolchain = await detectPythonToolchain({ rootPath: tmpRoot });
      assert.ok(toolchain.python, 'Expected Python 3 interpreter');

      const { summary, updatedFindings } = await benchmarkOptimizationBatch({
        rootPath: tmpRoot,
        findings: enriched,
        toolchain,
        entryFile,
        runs: 3,
        warmupRuns: 1,
        testMode: 'unittest',
      });

      // Verify zero source file mutations on disk
      const diskAfter = await fs.promises.readFile(targetFile, 'utf8');
      assert.strictEqual(diskAfter, originalSource);

      assert.strictEqual(summary.totalEvaluated, 2);
      assert.strictEqual(summary.passedCount, 2);
      assert.strictEqual(summary.failedCount, 0);

      const fibFinding = updatedFindings.find((f) => f.id === 'p5-fib');
      assert.ok(fibFinding?.optimization?.benchmark);
      assert.strictEqual(fibFinding.optimization.correctnessStatus, 'passed');
      assert.ok(typeof fibFinding.optimization.benchmark.speedupFactor === 'number');
      assert.ok(
        fibFinding.optimization.benchmark.speedupFactor > 2,
        `Expected lru_cache speedup > 2x, got ${fibFinding.optimization.benchmark.speedupFactor}`
      );
      assert.ok(fibFinding.optimization.correctnessDetails?.includes('unittest'));
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('flags correctness failure when candidate changes behavior or fails unit tests', async function () {
    this.timeout(20000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-p5-fail-'));
    try {
      const targetFile = path.join(tmpRoot, 'broken_opt.py');
      const testFile = path.join(tmpRoot, 'test_broken_opt.py');

      await fs.promises.writeFile(
        targetFile,
        [
          'def compute_sum(n):',
          '    return sum([i for i in range(n)])',
          '',
        ].join('\n'),
        'utf8'
      );
      await fs.promises.writeFile(
        testFile,
        [
          'import unittest',
          'from broken_opt import compute_sum',
          '',
          'class TestBroken(unittest.TestCase):',
          '    def test_sum(self):',
          '        self.assertEqual(compute_sum(5), 10)',
          '',
        ].join('\n'),
        'utf8'
      );

      const finding: CostFinding = {
        id: 'fail-1',
        language: 'python',
        filePath: targetFile,
        relativePath: 'broken_opt.py',
        functionName: 'compute_sum',
        range: { start: { line: 1, column: 1 }, end: { line: 2, column: 38 } },
        category: 'memory-allocation',
        severity: 'medium',
        sourceTool: 'python-ast',
        title: 'Broken candidate test',
        explanation: 'Test failure detection.',
        rationale: 'Test.',
        suggestedImprovement: 'Test.',
        optimization: {
          ruleId: 'test-broken-rule',
          title: 'Broken replacement',
          strategyTitle: 'Broken replacement',
          category: 'memory',
          rationale: 'Intentional wrong snippet to test correctness gate.',
          explanation: 'Wrong snippet.',
          priorityScore: 50,
          confidence: 'medium',
          evidenceSource: 'static-estimate',
          assumptions: [],
          behaviorPreservationNotes: [],
          edgeCaseWarnings: [],
          correctnessStatus: 'unverified',
          editPreview: {
            filePath: targetFile,
            targetRange: { start: { line: 2, column: 1 }, end: { line: 2, column: 38 } },
            originalSnippet: '    return sum([i for i in range(n)])',
            suggestedSnippet: '    return 999',
            isSafeAutoApply: false,
          },
        },
      };

      const toolchain = await detectPythonToolchain({ rootPath: tmpRoot });
      assert.ok(toolchain.python);

      const res = await runPythonOptimizationBenchmark({
        rootPath: tmpRoot,
        finding,
        toolchain,
        callExpression: 'compute_sum(5)',
        runs: 2,
        warmupRuns: 0,
        testMode: 'unittest',
      });

      assert.strictEqual(res.correctnessStatus, 'failed');
      assert.ok(
        res.correctnessDetails.toLowerCase().includes('failed') ||
          res.correctnessDetails.toLowerCase().includes('differed')
      );
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('updates WorkspaceStateStore and builds safely escaped Report C HTML', () => {
    const store = new WorkspaceStateStore();
    const scanSummary: ProjectScanSummary = {
      projectName: 'BenchProj<script>alert(1)</script>',
      rootPath: '/repo',
      languageMode: 'python',
      scannedAt: '2026-12-06T00:00:00.000Z',
      durationMs: 12,
      totalFilesScanned: 1,
      totalLinesOfCode: 50,
      pythonFileCount: 1,
      cppFileCount: 0,
      files: [],
      detectedConfigs: [],
      dependencies: [],
      skippedFiles: [],
      excludedCount: 0,
      cancelled: false,
    };
    store.setScanResult(scanSummary);

    const finding: CostFinding = {
      id: 'f-rep',
      language: 'python',
      filePath: '/repo/app.py',
      relativePath: 'app.py',
      functionName: 'fn<bad>',
      range: { start: { line: 1, column: 1 }, end: { line: 5, column: 1 } },
      category: 'recursion',
      severity: 'critical',
      sourceTool: 'python-ast',
      title: 'Naive recursion',
      explanation: 'Exponential.',
      rationale: 'Recomputes.',
      suggestedImprovement: 'Memoize.',
      optimization: {
        ruleId: 'py-lru-cache',
        title: 'Add @functools.lru_cache',
        strategyTitle: 'Add @functools.lru_cache',
        category: 'algorithmic',
        rationale: 'Cache repeated subproblems.',
        explanation: 'Cache.',
        priorityScore: 95,
        confidence: 'high',
        evidenceSource: 'profiler-confirmed',
        assumptions: [],
        behaviorPreservationNotes: [],
        edgeCaseWarnings: [],
        correctnessStatus: 'unverified',
      },
    };
    store.setFindings([finding]);

    const env = {
      os: 'Windows 11',
      runtimeOrCompilerVersion: 'Python 3.12.0',
      inputDescription: 'driver.py',
      profilerTool: 'costlens-benchmark-runner',
      toolVersion: '1.0',
      limitations: ['tracemalloc only'],
    };

    const bench = {
      runs: 5,
      warmupRuns: 2,
      originalMedianMs: 100,
      optimizedMedianMs: 2,
      originalStdDevMs: 3.1,
      optimizedStdDevMs: 0.2,
      originalPeakMemoryBytes: 65536,
      optimizedPeakMemoryBytes: 32768,
      speedupFactor: 50,
      memoryDeltaBytes: -32768,
      environment: env,
    };

    store.recordFindingBenchmark(
      'f-rep',
      {
        correctnessStatus: 'passed',
        correctnessDetails: 'unittest passed & output matched <tag>',
        benchmark: bench,
      },
      {
        findingId: 'f-rep',
        filePath: '/repo/app.py',
        relativePath: 'app.py',
        functionName: 'fn<bad>',
        ruleId: 'py-lru-cache',
        optimizationTitle: 'Add @functools.lru_cache',
        category: 'algorithmic',
        evidenceSource: 'profiler-confirmed',
        correctnessStatus: 'passed',
        correctnessDetails: 'unittest passed & output matched <tag>',
        benchmark: bench,
      },
      {
        durationMs: 420,
        entryRelativePath: 'driver.py',
        runs: 5,
        warmupRuns: 2,
        environment: env,
        limitations: ['tracemalloc only'],
      }
    );
    store.markOptimizationAccepted('f-rep');

    const snap = store.getSnapshot();
    assert.strictEqual(snap.benchmarkStatus, 'completed');
    assert.strictEqual(snap.benchmarkSummary?.improvedCount, 1);
    assert.strictEqual(snap.benchmarkSummary?.entries[0].accepted, true);
    assert.strictEqual(snap.findings[0].optimization?.correctnessStatus, 'passed');

    const report = buildOptimizationComparisonReport({
      scanSummary,
      benchmarkSummary: snap.benchmarkSummary!,
      findings: snap.findings,
    });
    assert.strictEqual(report.summary.bestSpeedupFactor, 50);
    assert.strictEqual(report.summary.bestMemorySavingsBytes, 32768);

    const html = renderOptimizationComparisonReportHtml(report, { includeExportButton: false });
    assert.ok(html.includes('Optimization Comparison Report (Report C)'));
    assert.ok(html.includes('50.00x'));
    assert.ok(html.includes('APPLIED'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    store.clear();
    assert.strictEqual(store.getSnapshot().benchmarkStatus, 'not_run');
    assert.strictEqual(store.getSnapshot().benchmarkSummary, undefined);
  });

  it('skips comment-only/advisory previews and computes improvedCount/regressedCount only on passed runs', async function () {
    this.timeout(15000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-p5-advisory-'));
    try {
      const targetFile = path.join(tmpRoot, 'matrix.py');
      await fs.promises.writeFile(
        targetFile,
        [
          'def mat_sum(matrix):',
          '    total = 0',
          '    for row in matrix:',
          '        for val in row:',
          '            total += val',
          '    return total',
          '',
        ].join('\n'),
        'utf8'
      );

      const rawFinding: CostFinding = {
        id: 'adv-1',
        language: 'python',
        filePath: targetFile,
        relativePath: 'matrix.py',
        functionName: 'mat_sum',
        range: { start: { line: 3, column: 5 }, end: { line: 5, column: 25 } },
        category: 'nested-loop',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Nested loop (depth 2)',
        explanation: 'Depth 2 loop.',
        rationale: 'Quadratic.',
        suggestedImprovement: 'Consider numpy.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(n^2)',
          loopNestingDepth: 2,
          confidence: 'medium',
          confidenceReason: 'Nested loop',
        },
      };

      const [enriched] = generateOptimizationSuggestions([rawFinding], { rootPath: tmpRoot });
      assert.strictEqual(isAdvisoryOnlyEditPreview(enriched.optimization?.editPreview), true);

      const toolchain = await detectPythonToolchain({ rootPath: tmpRoot });
      const res = await runPythonOptimizationBenchmark({
        rootPath: tmpRoot,
        finding: enriched,
        toolchain,
        callExpression: 'mat_sum([[1, 2], [3, 4]])',
        runs: 2,
        warmupRuns: 0,
      });

      assert.strictEqual(res.correctnessStatus, 'inconclusive');
      assert.strictEqual(res.benchmark, undefined);
      assert.ok(res.correctnessDetails.toLowerCase().includes('advisory'));

      // Verify improvedCount & regressedCount ignore failed entries
      const env = {
        os: 'test',
        runtimeOrCompilerVersion: 'Python 3.12',
        inputDescription: 'fn()',
        profilerTool: 'costlens-benchmark-runner',
        toolVersion: '1.0',
        limitations: [],
      };
      const counts = summarizeBenchmarkEntries([
        {
          findingId: 'e1',
          filePath: targetFile,
          relativePath: 'matrix.py',
          ruleId: 'r1',
          optimizationTitle: 'Improved',
          category: 'algorithmic',
          evidenceSource: 'static-estimate',
          correctnessStatus: 'passed',
          benchmark: {
            runs: 3,
            warmupRuns: 1,
            originalMedianMs: 20,
            optimizedMedianMs: 5,
            speedupFactor: 4,
            environment: env,
          },
        },
        {
          findingId: 'e2',
          filePath: targetFile,
          relativePath: 'matrix.py',
          ruleId: 'r2',
          optimizationTitle: 'Regressed',
          category: 'memory',
          evidenceSource: 'static-estimate',
          correctnessStatus: 'passed',
          benchmark: {
            runs: 3,
            warmupRuns: 1,
            originalMedianMs: 10,
            optimizedMedianMs: 15,
            speedupFactor: 0.67,
            environment: env,
          },
        },
        {
          findingId: 'e3',
          filePath: targetFile,
          relativePath: 'matrix.py',
          ruleId: 'r3',
          optimizationTitle: 'Failed slower',
          category: 'memory',
          evidenceSource: 'static-estimate',
          correctnessStatus: 'failed',
          benchmark: {
            runs: 3,
            warmupRuns: 1,
            originalMedianMs: 10,
            optimizedMedianMs: 25,
            speedupFactor: 0.4,
            environment: env,
          },
        },
      ]);
      assert.strictEqual(counts.passedCount, 2);
      assert.strictEqual(counts.failedCount, 1);
      assert.strictEqual(counts.improvedCount, 1);
      assert.strictEqual(counts.regressedCount, 1);
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('suppresses misleading speedups on failed/inconclusive runs in benchmark_runner.py and Report C', async function () {
    this.timeout(20000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-p5-suppress-'));
    try {
      const targetFile = path.join(tmpRoot, 'fast_fib.py');
      const originalSource = [
        'def naive_fib(n):',
        '    if n <= 1:',
        '        return n',
        '    return naive_fib(n - 1) + naive_fib(n - 2)',
        '',
      ].join('\n');
      const brokenCandidate = [
        'def naive_fib(n):',
        '    return 42',
        '',
      ].join('\n');
      const fastCandidate = [
        'import functools',
        '@functools.lru_cache(maxsize=None)',
        'def naive_fib(n):',
        '    if n <= 1:',
        '        return n',
        '    return naive_fib(n - 1) + naive_fib(n - 2)',
        '',
      ].join('\n');
      await fs.promises.writeFile(targetFile, originalSource, 'utf8');

      const toolchain = await detectPythonToolchain({ rootPath: tmpRoot });
      assert.ok(toolchain.python);
      const runnerScript = path.resolve(__dirname, '../../../python/benchmark_runner.py');

      // 1. Direct Python CLI check: failed correctness omits benchmark/speedup
      const failProc = await runProcess(
        toolchain.python.command,
        [...toolchain.python.prefixArgs, '-B', runnerScript],
        {
          cwd: tmpRoot,
          stdinData: JSON.stringify({
            rootPath: tmpRoot,
            targetFile,
            candidateCode: brokenCandidate,
            functionName: 'naive_fib',
            callExpression: 'naive_fib(18)',
            runs: 3,
            warmupRuns: 1,
            testMode: 'none',
          }),
        }
      );
      const failJson = JSON.parse(failProc.stdout.trim()) as {
        correctnessStatus: string;
        benchmark: unknown;
      };
      assert.strictEqual(failJson.correctnessStatus, 'failed');
      assert.strictEqual(failJson.benchmark, null);

      // 2. Direct Python CLI check: isolated timing loop gives large verified speedup on fast callable
      const passProc = await runProcess(
        toolchain.python.command,
        [...toolchain.python.prefixArgs, '-B', runnerScript],
        {
          cwd: tmpRoot,
          stdinData: JSON.stringify({
            rootPath: tmpRoot,
            targetFile,
            candidateCode: fastCandidate,
            functionName: 'naive_fib',
            callExpression: 'naive_fib(20)',
            runs: 5,
            warmupRuns: 1,
            testMode: 'none',
          }),
        }
      );
      const passJson = JSON.parse(passProc.stdout.trim()) as {
        correctnessStatus: string;
        benchmark: { speedupFactor: number; originalMedianMs: number; optimizedMedianMs: number; peakMemoryBytes?: number } | null;
      };
      assert.strictEqual(passJson.correctnessStatus, 'passed');
      assert.ok(passJson.benchmark);
      assert.ok(
        passJson.benchmark.speedupFactor > 5,
        `Expected isolated timing speedup > 5x on naive_fib(20), got ${passJson.benchmark.speedupFactor}`
      );

      // 3. Report C suppresses speedupFactor for failed & inconclusive entries even if numeric values exist
      const env = {
        os: 'test',
        runtimeOrCompilerVersion: 'Python 3.12',
        inputDescription: 'fn()',
        profilerTool: 'costlens-benchmark-runner',
        toolVersion: '1.0',
        limitations: [],
      };
      const scanSummary: ProjectScanSummary = {
        projectName: 'SuppressDemo',
        rootPath: tmpRoot,
        languageMode: 'python',
        scannedAt: '2026-12-07T00:00:00.000Z',
        durationMs: 10,
        totalFilesScanned: 1,
        totalLinesOfCode: 10,
        pythonFileCount: 1,
        cppFileCount: 0,
        files: [],
        detectedConfigs: [],
        dependencies: [],
        skippedFiles: [],
        excludedCount: 0,
        cancelled: false,
      };
      const report = buildOptimizationComparisonReport({
        scanSummary,
        benchmarkSummary: {
          benchmarkedAt: '2026-12-07T00:00:00.000Z',
          durationMs: 50,
          runs: 3,
          warmupRuns: 1,
          totalEvaluated: 3,
          passedCount: 1,
          failedCount: 1,
          inconclusiveCount: 1,
          improvedCount: 1,
          regressedCount: 0,
          entries: [
            {
              findingId: 'ok-1',
              filePath: targetFile,
              relativePath: 'fast_fib.py',
              ruleId: 'r-ok',
              optimizationTitle: 'Verified Opt',
              category: 'algorithmic',
              evidenceSource: 'static-estimate',
              correctnessStatus: 'passed',
              benchmark: {
                runs: 3,
                warmupRuns: 1,
                originalMedianMs: 12,
                optimizedMedianMs: 2,
                speedupFactor: 6,
                environment: env,
              },
            },
            {
              findingId: 'inc-1',
              filePath: targetFile,
              relativePath: 'fast_fib.py',
              ruleId: 'r-inc',
              optimizationTitle: 'Inconclusive Opt',
              category: 'memory',
              evidenceSource: 'static-estimate',
              correctnessStatus: 'inconclusive',
              benchmark: {
                runs: 3,
                warmupRuns: 1,
                originalMedianMs: 10,
                optimizedMedianMs: 1,
                speedupFactor: 99.9,
                environment: env,
              },
            },
            {
              findingId: 'fail-1',
              filePath: targetFile,
              relativePath: 'fast_fib.py',
              ruleId: 'r-fail',
              optimizationTitle: 'Failed Opt',
              category: 'memory',
              evidenceSource: 'static-estimate',
              correctnessStatus: 'failed',
              benchmark: {
                runs: 3,
                warmupRuns: 1,
                originalMedianMs: 10,
                optimizedMedianMs: 0.5,
                speedupFactor: 20.0,
                environment: env,
              },
            },
          ],
          environment: env,
          limitations: [],
        },
        findings: [],
      });
      assert.strictEqual(report.summary.bestSpeedupFactor, 6);
      const html = renderOptimizationComparisonReportHtml(report, { includeExportButton: false });
      assert.ok(html.includes('6.00x'));
      assert.ok(!html.includes('99.90x'));
      assert.ok(!html.includes('20.00x'));
      assert.ok(html.includes('Blocked (failed)'));
      assert.ok(html.includes('Unverified'));
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('handles sys.exit(0) entrypoints cleanly, keeps inconclusive test runs inconclusive, and isolates mixed-language batch entries', async function () {
    this.timeout(25000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-bench-reg-'));
    try {
      const pyFile = path.join(tmpRoot, 'cli_work.py');
      await fs.promises.writeFile(
        pyFile,
        [
          'import sys',
          'def work(n: int) -> int:',
          '    total = 0',
          '    for i in range(n):',
          '        total += i',
          '    return total',
          'if __name__ == "__main__":',
          '    print(work(100))',
          '    sys.exit(0)',
        ].join('\n'),
        'utf8'
      );

      const runnerScript = path.resolve(__dirname, '../../../python/benchmark_runner.py');
      const toolchain = await detectPythonToolchain({ rootPath: tmpRoot });
      assert.ok(toolchain.python);

      // 1. Entrypoint calling sys.exit(0) must produce valid JSON and pass equivalence
      const exitZeroProc = await runProcess(
        toolchain.python.command,
        [...toolchain.python.prefixArgs, '-B', runnerScript],
        {
          cwd: tmpRoot,
          stdinData: JSON.stringify({
            rootPath: tmpRoot,
            targetFile: pyFile,
            candidateCode: (await fs.promises.readFile(pyFile, 'utf8')).replace('total += i', 'total += i + 0'),
            functionName: 'work',
            entryFile: pyFile,
            runs: 2,
            warmupRuns: 1,
            testMode: 'none',
          }),
        }
      );
      assert.strictEqual(exitZeroProc.exitCode, 0, exitZeroProc.stderr);
      const exitZeroJson = JSON.parse(exitZeroProc.stdout.trim()) as {
        correctnessStatus: string;
        benchmark: { speedupFactor: number } | null;
      };
      assert.strictEqual(exitZeroJson.correctnessStatus, 'passed');
      assert.ok(exitZeroJson.benchmark);

      // 2. Failing baseline unittest makes test_status='inconclusive' and must NOT become 'passed'
      const failingBaselineTest = path.join(tmpRoot, 'test_broken_baseline.py');
      await fs.promises.writeFile(
        failingBaselineTest,
        [
          'import unittest',
          'class BrokenBaseline(unittest.TestCase):',
          '    def test_preexisting_failure(self):',
          '        self.assertEqual(1, 2)',
        ].join('\n'),
        'utf8'
      );
      const incProc = await runProcess(
        toolchain.python.command,
        [...toolchain.python.prefixArgs, '-B', runnerScript],
        {
          cwd: tmpRoot,
          stdinData: JSON.stringify({
            rootPath: tmpRoot,
            targetFile: pyFile,
            candidateCode: await fs.promises.readFile(pyFile, 'utf8'),
            functionName: 'work',
            entryFile: pyFile,
            runs: 2,
            warmupRuns: 1,
            testMode: 'unittest',
          }),
        }
      );
      const incJson = JSON.parse(incProc.stdout.trim()) as { correctnessStatus: string };
      assert.strictEqual(incJson.correctnessStatus, 'inconclusive');

      // 3. Mixed batch with Python entryFile + missing cppToolchain keeps C++ target inconclusive cleanly
      const cppFile = path.join(tmpRoot, 'sample.cpp');
      await fs.promises.writeFile(cppFile, '#include <iostream>\nvoid p() { std::cout << 1 << std::endl; }\n', 'utf8');
      const cppFinding: CostFinding = {
        id: 'cpp-batch-1',
        language: 'cpp',
        filePath: cppFile,
        relativePath: 'sample.cpp',
        functionName: 'p',
        range: { start: { line: 2, column: 1 }, end: { line: 2, column: 45 } },
        category: 'io-or-blocking',
        severity: 'medium',
        sourceTool: 'cpp-structural',
        title: 'Flushing std::endl',
        explanation: 'Uses std::endl.',
        rationale: 'Extra flush.',
        suggestedImprovement: "Use '\\n'.",
        optimization: {
          ruleId: 'cpp-opt-endl-to-newline',
          title: "Replace std::endl with '\\n'",
          strategyTitle: "Replace std::endl with '\\n'",
          category: 'structure',
          transformationKind: 'code-transformation',
          evidenceSource: 'static-estimate',
          confidence: 'high',
          priorityScore: 50,
          explanation: 'std::endl forces a stream flush on every line.',
          rationale: 'Avoid unnecessary flush.',
          assumptions: [],
          behaviorPreservationNotes: [],
          edgeCaseWarnings: [],
          editPreview: {
            filePath: cppFile,
            targetRange: { start: { line: 2, column: 1 }, end: { line: 2, column: 45 } },
            originalSnippet: 'void p() { std::cout << 1 << std::endl; }',
            suggestedSnippet: "void p() { std::cout << 1 << '\\n'; }",
            isSafeAutoApply: true,
          },
          correctnessStatus: 'unverified',
        },
      };
      const mixedBatch = await benchmarkOptimizationBatch({
        rootPath: tmpRoot,
        findings: [cppFinding],
        toolchain,
        entryFile: pyFile,
        runs: 1,
        warmupRuns: 0,
      });
      assert.strictEqual(mixedBatch.summary.inconclusiveCount, 1);
      assert.strictEqual(mixedBatch.summary.failedCount, 0);
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('produces clean workspace-relative labels when rootPath uses Windows 8.3 short paths', async function () {
    this.timeout(15000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-bench short~1-'));
    try {
      const subDir = path.join(tmpRoot, 'pkg');
      await fs.promises.mkdir(subDir, { recursive: true });
      const pyFile = path.join(subDir, 'algo.py');
      await fs.promises.writeFile(
        pyFile,
        [
          'def has_item(items, target):',
          '    return target in items',
          '',
          'if __name__ == "__main__":',
          '    print(has_item([1, 2, 3], 2))',
          '',
        ].join('\n'),
        'utf8'
      );

      let shortRoot = tmpRoot;
      if (process.platform === 'win32') {
        const out = cp
          .spawnSync('cmd.exe', ['/d', '/c', 'for %I in ("%COSTLENS_P%") do @echo %~sI'], {
            env: { ...process.env, COSTLENS_P: tmpRoot },
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
          })
          .stdout?.trim()
          .replace(/^"+|"+$/g, '');
        if (out && out.includes('~') && fs.existsSync(out)) {
          shortRoot = out;
        }
      }

      const toolchain = await detectPythonToolchain({ rootPath: shortRoot });
      assert.ok(toolchain.python);
      const longPyFile = await fs.promises.realpath(pyFile);
      const finding: CostFinding = {
        id: 'bench-short-1',
        language: 'python',
        filePath: longPyFile,
        relativePath: 'pkg/algo.py',
        functionName: 'has_item',
        range: { start: { line: 1, column: 1 }, end: { line: 2, column: 25 } },
        category: 'inefficient-lookup',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Membership check on list',
        explanation: 'Uses list lookup.',
        rationale: 'O(n) scan.',
        suggestedImprovement: 'Use set.',
        optimization: {
          ruleId: 'py-set-membership',
          title: 'Convert list to set',
          strategyTitle: 'Convert list to set',
          category: 'algorithmic',
          transformationKind: 'code-transformation',
          evidenceSource: 'static-estimate',
          confidence: 'medium',
          priorityScore: 60,
          explanation: 'Set lookup is O(1).',
          rationale: 'Hash lookup.',
          assumptions: [],
          behaviorPreservationNotes: [],
          edgeCaseWarnings: [],
          editPreview: {
            filePath: longPyFile,
            targetRange: { start: { line: 1, column: 1 }, end: { line: 2, column: 25 } },
            originalSnippet: 'def has_item(items, target):\n    return target in items',
            suggestedSnippet: 'def has_item(items, target):\n    return target in set(items)',
            isSafeAutoApply: true,
          },
          correctnessStatus: 'unverified',
        },
      };

      const batch = await benchmarkOptimizationBatch({
        rootPath: shortRoot,
        findings: [finding],
        toolchain,
        entryFile: longPyFile,
        runs: 1,
        warmupRuns: 0,
      });

      assert.strictEqual(batch.summary.entryRelativePath, 'pkg/algo.py');
      assert.strictEqual(batch.summary.environment.inputDescription.includes('..'), false);
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
