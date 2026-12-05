import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CostFinding,
  ProjectScanSummary,
  RuntimeProfilingSummary,
  StaticAnalysisSummary,
} from '../../src/core/findings';
import {
  applyEditPreviewToSource,
  generateOptimizationSuggestions,
  prepareOptimizationCandidate,
  rankOptimizationFindings,
} from '../../src/core/optimizationEngine';
import {
  renderPostExecutionReportHtml,
  renderPreExecutionReportHtml,
} from '../../src/reporting/htmlExporter';
import {
  buildPostExecutionReport,
  buildPreExecutionReport,
} from '../../src/reporting/reportBuilder';

function makeBaseFinding(overrides: Partial<CostFinding>): CostFinding {
  return {
    id: 'f-1',
    language: 'python',
    filePath: path.resolve('/demo/sample.py'),
    relativePath: 'sample.py',
    functionName: 'fn',
    range: { start: { line: 1, column: 1 }, end: { line: 4, column: 1 } },
    category: 'other',
    severity: 'medium',
    sourceTool: 'python-ast',
    title: 'Sample finding',
    explanation: 'Sample explanation.',
    rationale: 'Sample rationale.',
    suggestedImprovement: 'Sample improvement.',
    staticMetrics: {
      isEstimate: true,
      timeComplexity: 'O(n)',
      confidence: 'medium',
      confidenceReason: 'Static AST heuristic',
    },
    correlation: {
      status: 'not-profiled',
      explanation: 'Not profiled yet.',
    },
    ...overrides,
  };
}

describe('Deterministic Optimization Engine (Phase 4)', () => {
  it('matches all core Python optimization rules with concrete snippets, rationale, and behavior caveats', () => {
    const filePath = path.resolve('/demo/inefficiencies.py');
    const source = [
      'import re',
      '',
      'def check_items(items_a, items_b):', // 3
      '    for x in items_a:', // 4
      '        if x in items_b:', // 5
      '            return True', // 6
      '    return False', // 7
      '',
      'def join_words(words):', // 9
      '    out = ""', // 10
      '    for w in words:', // 11
      '        out += w + ","', // 12
      '    return out', // 13
      '',
      'def regex_scan(lines):', // 15
      '    for line in lines:', // 16
      '        if re.compile(r"(\\d+)").search(line):', // 17
      '            return True', // 18
      '    return False', // 19
      '',
      'def sum_squares(pairs):', // 21
      '    return sum([p[0] * p[0] for p in pairs])', // 22
      '',
      'def branchy(a, b, c):', // 24
      '    if a:', // 25
      '        return 1', // 26
      '    return 0', // 27
      '',
      'def quad_sort(arr):', // 29
      '    for i in range(len(arr)):', // 30
      '        for j in range(len(arr) - 1):', // 31
      '            if arr[j] > arr[j + 1]:', // 32
      '                arr[j], arr[j + 1] = arr[j + 1], arr[j]', // 33
    ].join('\n');

    const sourceByFile = new Map<string, string>([[filePath, source]]);

    const findings: CostFinding[] = [
      makeBaseFinding({
        id: 'set-1',
        filePath,
        functionName: 'check_items',
        category: 'inefficient-lookup',
        severity: 'high',
        title: 'Linear membership test (`in` list) inside loop',
        range: { start: { line: 5, column: 12 }, end: { line: 5, column: 24 } },
      }),
      makeBaseFinding({
        id: 'str-1',
        filePath,
        functionName: 'join_words',
        category: 'memory-allocation',
        severity: 'medium',
        title: 'Repeated string concatenation (`+=`) inside loop',
        range: { start: { line: 12, column: 9 }, end: { line: 12, column: 22 } },
      }),
      makeBaseFinding({
        id: 'hoist-1',
        filePath,
        functionName: 'regex_scan',
        category: 'repeated-computation',
        severity: 'medium',
        title: 'Regex compiled repeatedly inside loop',
        range: { start: { line: 17, column: 12 }, end: { line: 17, column: 34 } },
      }),
      makeBaseFinding({
        id: 'gen-1',
        filePath,
        functionName: 'sum_squares',
        category: 'memory-allocation',
        severity: 'low',
        title: 'Unnecessary list allocation inside `sum([...])`',
        range: { start: { line: 22, column: 12 }, end: { line: 22, column: 45 } },
      }),
      makeBaseFinding({
        id: 'cc-1',
        filePath,
        functionName: 'branchy',
        category: 'high-complexity',
        severity: 'medium',
        title: 'High cyclomatic complexity (14, rank C)',
        range: { start: { line: 24, column: 1 }, end: { line: 27, column: 13 } },
      }),
      makeBaseFinding({
        id: 'sort-1',
        filePath,
        functionName: 'quad_sort',
        category: 'inefficient-algorithm',
        severity: 'high',
        title: 'Quadratic swap-based sorting pattern (depth 2)',
        range: { start: { line: 30, column: 5 }, end: { line: 33, column: 56 } },
      }),
    ];

    const originalSnapshot = JSON.stringify(findings);
    const enriched = generateOptimizationSuggestions(findings, { sourceByFile });

    // Input findings must never be mutated
    assert.strictEqual(JSON.stringify(findings), originalSnapshot);

    const byId = new Map(enriched.map((f) => [f.id, f]));

    const setOpt = byId.get('set-1')?.optimization;
    assert.ok(setOpt);
    assert.strictEqual(setOpt.ruleId, 'py-opt-set-lookup');
    assert.strictEqual(setOpt.category, 'data-structure');
    assert.ok(setOpt.editPreview?.suggestedSnippet.includes('items_b_set = set(items_b)'));
    assert.ok(setOpt.editPreview?.suggestedSnippet.includes('if x in items_b_set:'));
    assert.ok(setOpt.edgeCaseWarnings.some((w) => w.toLowerCase().includes('unhashable')));

    const strOpt = byId.get('str-1')?.optimization;
    assert.ok(strOpt);
    assert.strictEqual(strOpt.ruleId, 'py-opt-string-join');
    assert.strictEqual(strOpt.category, 'memory');
    assert.ok(strOpt.editPreview?.suggestedSnippet.includes('out_parts = []'));
    assert.ok(strOpt.editPreview?.suggestedSnippet.includes('"".join(out_parts)'));

    const hoistOpt = byId.get('hoist-1')?.optimization;
    assert.ok(hoistOpt);
    assert.strictEqual(hoistOpt.ruleId, 'py-opt-loop-hoist');
    assert.strictEqual(hoistOpt.category, 'loop-hoisting');
    assert.ok(
      hoistOpt.editPreview?.suggestedSnippet.includes('_compiled_pattern = re.compile(r"(\\d+)")'),
      `Expected balanced regex call extraction, got:\n${hoistOpt.editPreview?.suggestedSnippet}`
    );

    const genOpt = byId.get('gen-1')?.optimization;
    assert.ok(genOpt);
    assert.strictEqual(genOpt.ruleId, 'py-opt-genexpr-aggregate');
    assert.strictEqual(genOpt.editPreview?.isSafeAutoApply, true);
    assert.ok(genOpt.editPreview?.suggestedSnippet.includes('sum(p[0] * p[0] for p in pairs)'));

    const ccOpt = byId.get('cc-1')?.optimization;
    assert.ok(ccOpt);
    assert.strictEqual(ccOpt.ruleId, 'py-opt-reduce-cyclomatic');
    assert.strictEqual(ccOpt.category, 'structure');
    assert.ok(ccOpt.editPreview?.originalSnippet);
    assert.ok(ccOpt.editPreview?.suggestedSnippet);

    const sortOpt = byId.get('sort-1')?.optimization;
    assert.ok(sortOpt);
    assert.strictEqual(sortOpt.ruleId, 'py-opt-builtin-sort');
    assert.ok(sortOpt.editPreview?.suggestedSnippet.includes('arr.sort()'));

    // Every suggestion must include behavior-preservation notes, edge-case warnings, and NO fabricated benchmarks
    for (const f of enriched) {
      const opt = f.optimization!;
      assert.ok(opt.rationale.length > 0);
      assert.ok(opt.behaviorPreservationNotes.length > 0);
      assert.ok(opt.edgeCaseWarnings.length > 0);
      assert.ok(opt.editPreview?.originalSnippet);
      assert.ok(opt.editPreview?.suggestedSnippet);
      assert.strictEqual(opt.correctnessStatus, 'unverified');
      assert.strictEqual(opt.benchmark, undefined);
      assert.strictEqual(f.staticMetrics?.isEstimate, true);
    }
  });

  it('keeps loop header intact when rewriting `in container` inside loop over same collection and handles .count()', () => {
    const filePath = path.resolve('/demo/edge.py');
    const source = [
      'def scan(items):', // 1
      '    for x in items:', // 2
      '        if x in items:', // 3
      '            pass', // 4
      '    for y in items:', // 5
      '        c = items.count(y)', // 6
    ].join('\n');

    const findings: CostFinding[] = [
      makeBaseFinding({
        id: 'self-in',
        filePath,
        category: 'inefficient-lookup',
        severity: 'high',
        title: 'Linear membership test (`in` list) inside loop',
        range: { start: { line: 3, column: 12 }, end: { line: 3, column: 22 } },
      }),
      makeBaseFinding({
        id: 'count-call',
        filePath,
        category: 'inefficient-lookup',
        severity: 'medium',
        title: 'Linear container method `.count()` inside loop',
        range: { start: { line: 6, column: 13 }, end: { line: 6, column: 27 } },
      }),
    ];

    const enriched = generateOptimizationSuggestions(findings, {
      sourceByFile: new Map([[filePath, source]]),
    });

    const selfIn = enriched[0].optimization?.editPreview?.suggestedSnippet ?? '';
    assert.ok(selfIn.includes('for x in items:'), 'Loop header must remain `for x in items:`');
    assert.ok(selfIn.includes('if x in items_set:'), 'Body lookup should use `items_set`');

    const countCall = enriched[1].optimization?.editPreview?.suggestedSnippet ?? '';
    assert.ok(countCall.includes('collections.Counter'));
  });

  it('prioritizes profiler-confirmed and runtime-only suggestions ahead of static-estimate-only findings', () => {
    const env = {
      os: 'Linux',
      runtimeOrCompilerVersion: 'Python 3.12.0',
      inputDescription: 'app.py --n 1000',
      profilerTool: 'cProfile+tracemalloc',
      toolVersion: 'Python 3.12.0 stdlib',
      limitations: [],
    };

    const staticCritical = makeBaseFinding({
      id: 'static-crit',
      severity: 'critical',
      category: 'nested-loop',
      title: 'Nested loop (depth 3)',
      correlation: { status: 'unconfirmed-hotspot', explanation: 'Not executed in profiled run.' },
    });

    const staticLowImpact = makeBaseFinding({
      id: 'low-impact',
      severity: 'high',
      category: 'inefficient-lookup',
      title: 'Linear membership test (`in` list) inside loop',
      runtimeMetrics: {
        confirmedBottleneck: false,
        selfTimeMs: 0.2,
        totalTimeMs: 0.2,
        cpuPercent: 0.5,
        environment: env,
      },
      correlation: { status: 'low-runtime-impact', explanation: 'Executed < 1% CPU.' },
    });

    const confirmedMedium = makeBaseFinding({
      id: 'confirmed-med',
      severity: 'medium',
      category: 'memory-allocation',
      title: 'Repeated string concatenation (`+=`) inside loop',
      runtimeMetrics: {
        confirmedBottleneck: true,
        selfTimeMs: 140,
        totalTimeMs: 140,
        cpuPercent: 72,
        environment: env,
      },
      correlation: { status: 'confirmed', explanation: 'Confirmed bottleneck at runtime.' },
    });

    const runtimeOnly = makeBaseFinding({
      id: 'rt-only',
      severity: 'high',
      category: 'other',
      sourceTool: 'cProfile+tracemalloc',
      title: 'Runtime-only hotspot in fetch_batch (25% CPU, 50.00 ms)',
      staticMetrics: undefined,
      runtimeMetrics: {
        confirmedBottleneck: true,
        selfTimeMs: 50,
        totalTimeMs: 50,
        cpuPercent: 25,
        callCount: 2500,
        environment: env,
      },
      correlation: { status: 'runtime-only', explanation: 'Runtime-only hotspot.' },
    });

    const enriched = generateOptimizationSuggestions([
      staticCritical,
      staticLowImpact,
      confirmedMedium,
      runtimeOnly,
    ]);
    const ranked = rankOptimizationFindings(enriched);

    assert.strictEqual(ranked.length, 4);
    assert.strictEqual(ranked[0].optimization?.evidenceSource, 'profiler-confirmed');
    assert.strictEqual(ranked[1].optimization?.evidenceSource, 'profiler-confirmed');
    assert.strictEqual(ranked[2].id, 'static-crit');
    assert.strictEqual(ranked[2].optimization?.evidenceSource, 'static-estimate');
    assert.strictEqual(ranked[3].id, 'low-impact');
    assert.ok(
      ranked[0].optimization!.priorityScore > ranked[2].optimization!.priorityScore,
      'Profiler-confirmed suggestion must outrank static-only critical suggestion'
    );
    assert.ok(
      ranked[2].optimization!.priorityScore > ranked[3].optimization!.priorityScore,
      'Unprofiled static critical should outrank low-runtime-impact finding'
    );
  });

  it('generates candidate code safely without mutating source files on disk and blocks path traversal', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-opt-safe-'));
    try {
      const targetFile = path.join(tmpDir, 'mod.py');
      const originalCode = 'def total(n):\n    return sum([i * i for i in range(n)])\n';
      await fs.promises.writeFile(targetFile, originalCode, 'utf8');

      const finding = makeBaseFinding({
        id: 'gen-file',
        filePath: targetFile,
        relativePath: 'mod.py',
        functionName: 'total',
        category: 'memory-allocation',
        severity: 'low',
        title: 'Unnecessary list allocation inside `sum([...])`',
        range: { start: { line: 2, column: 12 }, end: { line: 2, column: 44 } },
      });

      const [enriched] = generateOptimizationSuggestions([finding], { rootPath: tmpDir });
      assert.ok(enriched.optimization?.editPreview);

      const candidate = prepareOptimizationCandidate(enriched, originalCode, tmpDir);
      assert.strictEqual(candidate.ok, true);
      assert.strictEqual(
        candidate.candidateCode,
        'def total(n):\n    return sum(i * i for i in range(n))\n'
      );

      // Original file on disk must remain untouched
      const diskAfter = await fs.promises.readFile(targetFile, 'utf8');
      assert.strictEqual(diskAfter, originalCode);

      // Stale source mismatch must be rejected cleanly
      const stale = applyEditPreviewToSource(
        'def total(n):\n    return sum([i + 1 for i in range(n)])\n',
        enriched.optimization!.editPreview!
      );
      assert.strictEqual(stale.applied, false);
      assert.ok(stale.reason?.includes('changed'));

      // Outside-root path must be rejected
      const outsideFinding: CostFinding = {
        ...enriched,
        filePath: path.resolve(tmpDir, '..', 'outside.py'),
      };
      const blocked = prepareOptimizationCandidate(outsideFinding, originalCode, tmpDir);
      assert.strictEqual(blocked.ok, false);
      assert.ok(blocked.reason?.includes('outside project root'));
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('includes Optimization Recommendations tagged Static Estimate vs Profiler-Confirmed in Reports A & B', () => {
    const scanSummary: ProjectScanSummary = {
      projectName: 'OptDemo',
      rootPath: '/demo',
      languageMode: 'python',
      scannedAt: '2026-12-05T00:00:00.000Z',
      durationMs: 10,
      totalFilesScanned: 1,
      totalLinesOfCode: 40,
      pythonFileCount: 1,
      cppFileCount: 0,
      files: [],
      detectedConfigs: [],
      dependencies: [],
      skippedFiles: [],
      excludedCount: 0,
      cancelled: false,
    };

    const env = {
      os: 'Windows 11',
      runtimeOrCompilerVersion: 'Python 3.12.0',
      inputDescription: 'app.py',
      profilerTool: 'cProfile+tracemalloc',
      toolVersion: 'Python 3.12.0 stdlib',
      limitations: [],
    };

    const staticFinding = makeBaseFinding({
      id: 'f-static',
      functionName: 'join_slow',
      category: 'memory-allocation',
      severity: 'medium',
      title: 'Repeated string concatenation (`+=`) inside loop',
    });

    const confirmedFinding = makeBaseFinding({
      id: 'f-conf',
      functionName: 'lookup_slow',
      category: 'inefficient-lookup',
      severity: 'high',
      title: 'Linear membership test (`in` list) inside loop',
      runtimeMetrics: {
        confirmedBottleneck: true,
        selfTimeMs: 80,
        totalTimeMs: 80,
        cpuPercent: 65,
        environment: env,
      },
      correlation: { status: 'confirmed', explanation: 'Confirmed bottleneck.' },
    });

    const analysisSummary: StaticAnalysisSummary = {
      analyzedAt: '2026-12-05T00:00:01.000Z',
      durationMs: 20,
      filesAnalyzed: 1,
      functionsAnalyzed: 2,
      classesFound: 0,
      complexityDistribution: { 'O(n^2) / Quadratic': 1, 'O(n) / Linear': 1 },
      highPriorityCount: 1,
      cpuConcernsCount: 1,
      memoryConcernsCount: 1,
      optimizationOpportunitiesCount: 2,
      functions: [],
      parseErrors: [],
      limitations: [],
    };

    const reportA = buildPreExecutionReport({
      scanSummary,
      analysisSummary,
      findings: [staticFinding],
    });
    assert.strictEqual(reportA.optimizationRecommendations.length, 1);
    assert.strictEqual(reportA.optimizationRecommendations[0].evidenceLabel, 'Static Estimate');

    const htmlA = renderPreExecutionReportHtml(reportA, { includeExportButton: false });
    assert.ok(htmlA.includes('Optimization Recommendations (1)'));
    assert.ok(htmlA.includes('Static Estimate'));

    const profilingSummary: RuntimeProfilingSummary = {
      profiledAt: '2026-12-05T00:02:00.000Z',
      durationMs: 100,
      entryFile: '/demo/sample.py',
      entryRelativePath: 'sample.py',
      profilerMode: 'builtin',
      totalRunTimeMs: 120,
      confirmedBottlenecksCount: 1,
      runtimeOnlyCount: 0,
      functions: [],
      environment: env,
      limitations: [],
    };

    const reportB = buildPostExecutionReport({
      scanSummary,
      profilingSummary,
      findings: [staticFinding, confirmedFinding],
    });
    assert.strictEqual(reportB.optimizationRecommendations.length, 2);
    assert.strictEqual(reportB.optimizationRecommendations[0].findingId, 'f-conf');
    assert.strictEqual(reportB.optimizationRecommendations[0].evidenceLabel, 'Profiler-Confirmed');
    assert.strictEqual(reportB.optimizationRecommendations[1].evidenceLabel, 'Static Estimate');

    const htmlB = renderPostExecutionReportHtml(reportB, { includeExportButton: false });
    assert.ok(htmlB.includes('Optimization Recommendations (2)'));
    assert.ok(htmlB.includes('Profiler-Confirmed'));
    assert.ok(htmlB.includes('Static Estimate'));
  });

  it('handles multi-statement string += with inline comments, descending swap sort, repeated non-loop calls, and missing functools import', () => {
    const filePath = path.resolve('/demo/compiler_edges.py');
    const source = [
      '"""Module docstring."""', // 1
      'from __future__ import annotations', // 2
      '', // 3
      'def fib(n):', // 4
      '    if n <= 1:', // 5
      '        return n', // 6
      '    return fib(n - 1) + fib(n - 2)', // 7
      '', // 8
      'def join_multi(items):', // 9
      '    out = ""', // 10
      '    for x in items:', // 11
      '        out += x  # keep comment', // 12
      '        out += ","', // 13
      '    return out', // 14
      '', // 15
      'def desc_sort(arr):', // 16
      '    for i in range(len(arr)):', // 17
      '        for j in range(len(arr) - 1):', // 18
      '            if arr[j] < arr[j + 1]:', // 19
      '                arr[j], arr[j + 1] = arr[j + 1], arr[j]', // 20
      '', // 21
      'def dup_call(x):', // 22
      '    a = helper(x)', // 23
      '    b = helper(x)', // 24
      '    return a + b', // 25
    ].join('\n');

    const findings: CostFinding[] = [
      makeBaseFinding({
        id: 'fib-1',
        filePath,
        functionName: 'fib',
        category: 'recursion',
        severity: 'high',
        title: 'Unmemoized branching recursion in `fib`',
        range: { start: { line: 4, column: 1 }, end: { line: 7, column: 35 } },
      }),
      makeBaseFinding({
        id: 'str-multi',
        filePath,
        functionName: 'join_multi',
        category: 'memory-allocation',
        severity: 'medium',
        title: 'Repeated string concatenation (`+=`) inside loop',
        range: { start: { line: 12, column: 9 }, end: { line: 12, column: 18 } },
      }),
      makeBaseFinding({
        id: 'sort-desc',
        filePath,
        functionName: 'desc_sort',
        category: 'inefficient-algorithm',
        severity: 'high',
        title: 'Quadratic swap-based sorting pattern (depth 2)',
        range: { start: { line: 17, column: 5 }, end: { line: 20, column: 56 } },
      }),
      makeBaseFinding({
        id: 'rep-call',
        filePath,
        functionName: 'dup_call',
        category: 'repeated-computation',
        severity: 'low',
        title: 'Repeated call `helper(x)` (2 times)',
        range: { start: { line: 24, column: 9 }, end: { line: 24, column: 18 } },
      }),
    ];

    const enriched = generateOptimizationSuggestions(findings, {
      sourceByFile: new Map([[filePath, source]]),
    });

    const fibCandidate = applyEditPreviewToSource(source, enriched[0].optimization!.editPreview!);
    assert.strictEqual(fibCandidate.applied, true);
    assert.ok(fibCandidate.candidateCode.includes('from __future__ import annotations\nimport functools'));
    assert.ok(fibCandidate.candidateCode.includes('@functools.lru_cache(maxsize=None)\ndef fib(n):'));

    const strCandidate = applyEditPreviewToSource(source, enriched[1].optimization!.editPreview!);
    assert.strictEqual(strCandidate.applied, true);
    assert.ok(strCandidate.candidateCode.includes('out_parts.append(x)  # keep comment'));
    assert.ok(strCandidate.candidateCode.includes('out_parts.append(",")'));

    const sortCandidate = applyEditPreviewToSource(source, enriched[2].optimization!.editPreview!);
    assert.strictEqual(sortCandidate.applied, true);
    assert.ok(sortCandidate.candidateCode.includes('arr.sort(reverse=True)'));

    assert.strictEqual(enriched[3].optimization?.ruleId, 'py-opt-repeated-call-cache');
    assert.strictEqual(
      enriched[3].optimization?.editPreview?.originalSnippet.includes('for item in items:'),
      false
    );
  });
});
