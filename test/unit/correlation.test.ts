import * as assert from 'assert';
import * as path from 'path';
import { correlateFindings } from '../../src/core/correlation';
import { CostFinding, RuntimeProfilingSummary } from '../../src/core/findings';

describe('Static-to-Runtime Correlation Engine (Phase 3)', () => {
  const root = path.resolve('/demo');
  const appFile = path.join(root, 'app.py');
  const unusedFile = path.join(root, 'unused_module.py');

  const baseEnv = {
    os: 'Linux 6.1',
    runtimeOrCompilerVersion: 'Python 3.11.0',
    inputDescription: 'app.py --n 1000',
    profilerTool: 'cProfile+tracemalloc',
    toolVersion: 'Python 3.11.0 stdlib',
    limitations: ['tracemalloc tracks Python allocations only.'],
  };

  it('classifies confirmed, low-impact, unconfirmed, runtime-only, and not-profiled while preserving static estimates', () => {
    const staticFindings: CostFinding[] = [
      {
        id: 'st-1',
        language: 'python',
        filePath: appFile,
        relativePath: 'app.py',
        functionName: 'hot_quad',
        range: { start: { line: 10, column: 1 }, end: { line: 16, column: 1 } },
        category: 'nested-loop',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Nested loop (depth 2)',
        explanation: 'Static quadratic loop.',
        rationale: 'O(n^2) scaling.',
        suggestedImprovement: 'Use dict lookup.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(n^2)',
          loopNestingDepth: 2,
          confidence: 'medium',
          confidenceReason: 'Loop depth 2',
        },
        correlation: {
          status: 'not-profiled',
          explanation: 'Not profiled yet.',
        },
      },
      {
        id: 'st-2',
        language: 'python',
        filePath: appFile,
        relativePath: 'app.py',
        functionName: 'cold_loop',
        range: { start: { line: 20, column: 1 }, end: { line: 25, column: 1 } },
        category: 'nested-loop',
        severity: 'medium',
        sourceTool: 'python-ast',
        title: 'Nested loop in cold_loop',
        explanation: 'Static loop.',
        rationale: 'Scales quadratically.',
        suggestedImprovement: 'Index data.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(n^2)',
          confidence: 'medium',
          confidenceReason: 'Loop depth 2',
        },
      },
      {
        id: 'st-3',
        language: 'python',
        filePath: appFile,
        relativePath: 'app.py',
        functionName: 'dead_branch_fn',
        range: { start: { line: 30, column: 1 }, end: { line: 35, column: 1 } },
        category: 'recursion',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Unmemoized recursion',
        explanation: 'Exponential branching.',
        rationale: 'O(2^n).',
        suggestedImprovement: 'Add @lru_cache.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(2^n)',
          confidence: 'high',
          confidenceReason: 'Self-recursive calls',
        },
      },
      {
        id: 'st-4',
        language: 'python',
        filePath: unusedFile,
        relativePath: 'unused_module.py',
        functionName: 'other_fn',
        range: { start: { line: 1, column: 1 }, end: { line: 5, column: 1 } },
        category: 'inefficient-lookup',
        severity: 'low',
        sourceTool: 'python-ast',
        title: 'Linear membership check',
        explanation: 'x in list.',
        rationale: 'O(n) lookup.',
        suggestedImprovement: 'Use a set.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(n)',
          confidence: 'low',
          confidenceReason: 'Unknown container',
        },
      },
    ];

    const profilingSummary: RuntimeProfilingSummary = {
      profiledAt: '2026-12-05T12:00:00.000Z',
      durationMs: 250,
      entryFile: appFile,
      entryRelativePath: 'app.py',
      profilerMode: 'builtin',
      totalRunTimeMs: 200,
      peakMemoryBytes: 4 * 1024 * 1024,
      confirmedBottlenecksCount: 0,
      runtimeOnlyCount: 0,
      functions: [
        {
          language: 'python',
          filePath: appFile,
          relativePath: 'app.py',
          name: 'hot_quad',
          qualifiedName: 'hot_quad',
          range: { start: { line: 9, column: 1 }, end: { line: 17, column: 1 } },
          selfTimeMs: 140,
          totalTimeMs: 140,
          cpuPercent: 70,
          allocatedBytes: 512 * 1024,
          callCount: 1,
          confirmedBottleneck: true,
          sourceProfiler: 'cProfile+tracemalloc',
        },
        {
          language: 'python',
          filePath: appFile,
          relativePath: 'app.py',
          name: 'cold_loop',
          qualifiedName: 'cold_loop',
          range: { start: { line: 19, column: 1 }, end: { line: 26, column: 1 } },
          selfTimeMs: 2,
          totalTimeMs: 2,
          cpuPercent: 1,
          callCount: 3,
          confirmedBottleneck: false,
          sourceProfiler: 'cProfile+tracemalloc',
        },
        {
          language: 'python',
          filePath: appFile,
          relativePath: 'app.py',
          name: 'io_chatter',
          qualifiedName: 'io_chatter',
          range: { start: { line: 40, column: 1 }, end: { line: 48, column: 1 } },
          selfTimeMs: 55,
          totalTimeMs: 55,
          cpuPercent: 27.5,
          callCount: 5000,
          confirmedBottleneck: true,
          sourceProfiler: 'cProfile+tracemalloc',
        },
      ],
      environment: baseEnv,
      limitations: baseEnv.limitations,
    };

    const result = correlateFindings(staticFindings, profilingSummary, {
      bottleneckCpuThresholdPercent: 15,
    });

    assert.deepStrictEqual(result.counts, {
      confirmed: 1,
      lowRuntimeImpact: 1,
      unconfirmedHotspot: 1,
      runtimeOnly: 1,
      notProfiled: 1,
    });

    const byId = new Map(result.findings.map((f) => [f.id, f]));
    const f1 = byId.get('st-1')!;
    assert.strictEqual(f1.correlation?.status, 'confirmed');
    assert.strictEqual(f1.runtimeMetrics?.confirmedBottleneck, true);
    assert.strictEqual(f1.runtimeMetrics?.totalTimeMs, 140);
    // Static estimate remains strictly separate and untouched
    assert.strictEqual(f1.staticMetrics?.isEstimate, true);
    assert.strictEqual(f1.staticMetrics?.timeComplexity, 'O(n^2)');

    const f2 = byId.get('st-2')!;
    assert.strictEqual(f2.correlation?.status, 'low-runtime-impact');
    assert.strictEqual(f2.runtimeMetrics?.confirmedBottleneck, false);
    assert.strictEqual(f2.staticMetrics?.timeComplexity, 'O(n^2)');

    const f3 = byId.get('st-3')!;
    assert.strictEqual(f3.correlation?.status, 'unconfirmed-hotspot');
    assert.strictEqual(f3.runtimeMetrics, undefined);

    const f4 = byId.get('st-4')!;
    assert.strictEqual(f4.correlation?.status, 'not-profiled');
    assert.strictEqual(f4.runtimeMetrics, undefined);

    const rtOnly = result.findings.find((f) => f.correlation?.status === 'runtime-only');
    assert.ok(rtOnly);
    assert.strictEqual(rtOnly.functionName, 'io_chatter');
    assert.strictEqual(rtOnly.staticMetrics, undefined);
    assert.strictEqual(rtOnly.runtimeMetrics?.confirmedBottleneck, true);
    assert.strictEqual(result.profilingSummary.confirmedBottlenecksCount, 2);
    assert.strictEqual(result.profilingSummary.runtimeOnlyCount, 1);
  });

  it('disambiguates functions sharing identical short names using range when correlating', () => {
    const methodFile = path.join(root, 'multi_methods.py');
    const staticFindings: CostFinding[] = [
      {
        id: 'm-alpha',
        language: 'python',
        filePath: methodFile,
        relativePath: 'multi_methods.py',
        range: { start: { line: 12, column: 9 }, end: { line: 14, column: 20 } },
        category: 'nested-loop',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Nested loop in Alpha',
        explanation: 'Loop.',
        rationale: 'O(n^2).',
        suggestedImprovement: 'Index.',
      },
      {
        id: 'm-beta',
        language: 'python',
        filePath: methodFile,
        relativePath: 'multi_methods.py',
        range: { start: { line: 34, column: 9 }, end: { line: 36, column: 20 } },
        category: 'nested-loop',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Nested loop in Beta',
        explanation: 'Loop.',
        rationale: 'O(n^2).',
        suggestedImprovement: 'Index.',
      },
    ];

    const profilingSummary: RuntimeProfilingSummary = {
      profiledAt: '2026-12-07T00:00:00.000Z',
      durationMs: 100,
      entryFile: methodFile,
      entryRelativePath: 'multi_methods.py',
      profilerMode: 'builtin',
      totalRunTimeMs: 100,
      confirmedBottlenecksCount: 1,
      runtimeOnlyCount: 0,
      functions: [
        {
          language: 'python',
          filePath: methodFile,
          relativePath: 'multi_methods.py',
          name: 'process',
          qualifiedName: 'Alpha.process',
          range: { start: { line: 10, column: 5 }, end: { line: 18, column: 20 } },
          selfTimeMs: 2,
          totalTimeMs: 2,
          cpuPercent: 2,
          confirmedBottleneck: false,
          sourceProfiler: 'cProfile+tracemalloc',
        },
        {
          language: 'python',
          filePath: methodFile,
          relativePath: 'multi_methods.py',
          name: 'process',
          qualifiedName: 'Beta.process',
          range: { start: { line: 30, column: 5 }, end: { line: 40, column: 20 } },
          selfTimeMs: 75,
          totalTimeMs: 75,
          cpuPercent: 75,
          confirmedBottleneck: true,
          sourceProfiler: 'cProfile+tracemalloc',
        },
        {
          language: 'python',
          filePath: methodFile,
          relativePath: 'multi_methods.py',
          name: 'process',
          qualifiedName: 'Gamma.process',
          range: { start: { line: 50, column: 5 }, end: { line: 60, column: 20 } },
          selfTimeMs: 1,
          totalTimeMs: 1,
          cpuPercent: 1,
          confirmedBottleneck: false,
          sourceProfiler: 'cProfile+tracemalloc',
        },
      ],
      environment: baseEnv,
      limitations: [],
    };

    const res = correlateFindings(staticFindings, profilingSummary, { bottleneckCpuThresholdPercent: 15 });
    const byId = new Map(res.findings.map((f) => [f.id, f]));
    assert.strictEqual(byId.get('m-alpha')?.correlation?.status, 'low-runtime-impact');
    assert.strictEqual(byId.get('m-alpha')?.runtimeMetrics?.cpuPercent, 2);
    assert.strictEqual(byId.get('m-beta')?.correlation?.status, 'confirmed');
    assert.strictEqual(byId.get('m-beta')?.runtimeMetrics?.cpuPercent, 75);
  });

  it('preserves C++ language identity and cpp-rt prefix on runtime-only hotspots', () => {
    const cppFile = path.join(root, 'engine.cpp');
    const cppProfile: RuntimeProfilingSummary = {
      profiledAt: '2026-12-08T00:00:00.000Z',
      durationMs: 40,
      entryFile: cppFile,
      entryRelativePath: 'engine.cpp',
      profilerMode: 'auto',
      totalRunTimeMs: 120,
      confirmedBottlenecksCount: 1,
      runtimeOnlyCount: 0,
      functions: [
        {
          language: 'cpp',
          filePath: cppFile,
          relativePath: 'engine.cpp',
          name: 'hot_kernel',
          qualifiedName: 'hot_kernel',
          range: { start: { line: 10, column: 1 }, end: { line: 25, column: 1 } },
          selfTimeMs: 90,
          totalTimeMs: 90,
          cpuPercent: 75,
          confirmedBottleneck: true,
          sourceProfiler: 'valgrind-callgrind',
        },
      ],
      environment: {
        ...baseEnv,
        runtimeOrCompilerVersion: 'g++ 13.2.0',
        profilerTool: 'valgrind-callgrind',
      },
      limitations: [],
    };

    const correlated = correlateFindings([], cppProfile, { bottleneckCpuThresholdPercent: 15 });
    assert.strictEqual(correlated.findings.length, 1);
    assert.strictEqual(correlated.findings[0].language, 'cpp');
    assert.ok(correlated.findings[0].id.startsWith('cpp-rt-'));
    assert.strictEqual(correlated.findings[0].correlation?.status, 'runtime-only');
  });
});
