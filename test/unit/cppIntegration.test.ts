import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { parseGoogleBenchmarkJson, runCppOptimizationBenchmark } from '../../src/benchmarking/cppBenchmarkRunner';
import { mergeStaticAnalyses, normalizeCppStaticAnalysis } from '../../src/core/costModel';
import { correlateFindings } from '../../src/core/correlation';
import { ProjectScanSummary } from '../../src/core/findings';
import {
  generateOptimizationSuggestions,
  prepareOptimizationCandidate,
} from '../../src/core/optimizationEngine';
import { parseCallgrindOutput } from '../../src/integrations/cpp/cppRuntimeProfiler';
import {
  classifyCppHeaderFlavor,
  parseClangAstJson,
  parseClangTidyOutput,
  runCppStaticAnalyzers,
} from '../../src/integrations/cpp/cppStaticAnalyzer';
import { detectCppToolchain } from '../../src/integrations/toolManager';
import {
  renderOptimizationComparisonReportHtml,
  renderPostExecutionReportHtml,
  renderPreExecutionReportHtml,
} from '../../src/reporting/htmlExporter';
import {
  buildOptimizationComparisonReport,
  buildPostExecutionReport,
  buildPreExecutionReport,
} from '../../src/reporting/reportBuilder';

describe('Phase 6 — C++ Integration (Static Analysis, Callgrind, Optimizations & Benchmarking)', () => {
  const fixtureRoot = path.resolve(__dirname, '../../../test/fixtures/cpp_sample');
  const algorithmsPath = path.join(fixtureRoot, 'algorithms.cpp');
  const inefficienciesPath = path.join(fixtureRoot, 'inefficiencies.cpp');
  const utilsHeaderPath = path.join(fixtureRoot, 'utils.h');
  const cHeaderPath = path.join(fixtureRoot, 'c_helper.h');

  it('detects C++ toolchain cleanly and records fallback hints when tools are absent', async function () {
    this.timeout(15000);
    const tc = await detectCppToolchain({ rootPath: fixtureRoot });
    assert.strictEqual(typeof tc.clangAst.available, 'boolean');
    assert.strictEqual(typeof tc.clangTidy.available, 'boolean');
    assert.strictEqual(typeof tc.callgrind.available, 'boolean');
    assert.strictEqual(typeof tc.googleBenchmark.available, 'boolean');
    if (!tc.clangAst.available) {
      assert.ok(tc.clangAst.installHint?.toLowerCase().includes('llvm') || tc.clangAst.installHint?.toLowerCase().includes('clang'));
    }
  });

  it('disambiguates C++ headers from C-like .h headers and analyzes C++ fixtures structurally', async function () {
    this.timeout(15000);
    const cppHeaderText = await fs.promises.readFile(utilsHeaderPath, 'utf8');
    const cHeaderText = await fs.promises.readFile(cHeaderPath, 'utf8');
    assert.strictEqual(classifyCppHeaderFlavor(cppHeaderText), 'cpp');
    assert.strictEqual(classifyCppHeaderFlavor(cHeaderText), 'c-like');

    const tc = await detectCppToolchain({ rootPath: fixtureRoot });
    const raw = await runCppStaticAnalyzers({
      rootPath: fixtureRoot,
      filePaths: [algorithmsPath, inefficienciesPath, utilsHeaderPath, cHeaderPath],
      toolchain: tc,
    });

    const normalized = normalizeCppStaticAnalysis({
      rootPath: fixtureRoot,
      raw,
      durationMs: 40,
    });

    const fnByName = new Map(normalized.summary.functions.map((f) => [f.qualifiedName, f]));
    assert.strictEqual(fnByName.get('binary_search_cpp')?.estimatedTimeComplexity, 'O(log n)');
    assert.strictEqual(fnByName.get('nested_matrix_sum_cpp')?.estimatedTimeComplexity, 'O(n^2)');
    assert.strictEqual(fnByName.get('nested_matrix_sum_cpp')?.maxLoopDepth, 2);
    assert.strictEqual(fnByName.get('naive_fib_cpp')?.estimatedTimeComplexity, 'O(2^n)');

    // Expected anti-pattern findings across C++ fixtures
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'bubble_sort_cpp' && f.category === 'inefficient-algorithm'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'naive_fib_cpp' && f.category === 'recursion'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'count_matching' && f.category === 'inefficient-lookup'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'count_matching' && f.title.includes('Pass-by-value')
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'build_squares' && f.title.includes('.reserve()')
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'print_words' && f.category === 'io-or-blocking'
      )
    );
    assert.ok(
      normalized.findings.some(
        (f) => f.functionName === 'print_words' && f.title.includes('Range-based for loop copies')
      )
    );
  });

  it('parses Clang JSON AST and clang-tidy diagnostics with path containment', () => {
    const fakeAst = {
      kind: 'TranslationUnitDecl',
      inner: [
        {
          kind: 'CXXRecordDecl',
          name: 'MatrixOps',
          loc: { file: algorithmsPath, line: 1 },
          inner: [
            {
              kind: 'CXXMethodDecl',
              name: 'sum',
              loc: { file: algorithmsPath, line: 3 },
              range: { begin: { file: algorithmsPath, line: 3, col: 5 }, end: { file: algorithmsPath, line: 10, col: 5 } },
              inner: [
                {
                  kind: 'CompoundStmt',
                  inner: [
                    {
                      kind: 'ForStmt',
                      inner: [{ kind: 'ForStmt', inner: [] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          kind: 'FunctionDecl',
          name: 'external_std_fn',
          loc: { file: '/usr/include/vector', line: 99 },
          inner: [{ kind: 'CompoundStmt', inner: [] }],
        },
      ],
    };

    const astParsed = parseClangAstJson(fakeAst, algorithmsPath);
    assert.strictEqual(astParsed.classesCount, 1);
    assert.strictEqual(astParsed.functions.length, 1);
    assert.strictEqual(astParsed.functions[0].qualifiedName, 'MatrixOps::sum');
    assert.strictEqual(astParsed.functions[0].maxLoopDepth, 2);
    assert.strictEqual(astParsed.functions[0].estimatedTimeComplexity, 'O(n^2)');

    const outsidePath = path.resolve(fixtureRoot, '..', 'outside.cpp');
    const tidyOutput = [
      `${inefficienciesPath}:6:35: warning: the parameter 'items' is copied for each invocation but only used as a const reference [performance-unnecessary-value-param]`,
      `${outsidePath}:10:5: warning: should be ignored outside root [performance-for-range-copy]`,
    ].join('\n');

    const tidyFindings = parseClangTidyOutput(tidyOutput, fixtureRoot);
    assert.strictEqual(tidyFindings.length, 1);
    assert.strictEqual(tidyFindings[0].category, 'memory-allocation');
    assert.strictEqual(tidyFindings[0].sourceTool, 'clang-tidy');
  });

  it('parses Callgrind output and correlates C++ hotspots with static findings', async () => {
    const tc = await detectCppToolchain({ rootPath: fixtureRoot });
    const raw = await runCppStaticAnalyzers({
      rootPath: fixtureRoot,
      filePaths: [algorithmsPath, inefficienciesPath],
      toolchain: tc,
    });
    const normalized = normalizeCppStaticAnalysis({
      rootPath: fixtureRoot,
      raw,
      durationMs: 30,
    });

    const callgrindSample = [
      'events: Ir',
      'cmd: ./app --n 5000',
      'totals: 1000000',
      `fl=(1) ${algorithmsPath}`,
      'fn=(1) nested_matrix_sum_cpp(std::vector<std::vector<int>> const&)',
      '35 650000',
      'fn=(2) hot_helper_only()',
      '90 250000',
      `fl=(2) ${path.resolve(fixtureRoot, '..', 'external_lib.cpp')}`,
      'fn=(3) external_fn()',
      '12 100000',
    ].join('\n');

    const cgSummary = parseCallgrindOutput(callgrindSample, {
      rootPath: fixtureRoot,
      entryFile: algorithmsPath,
      compilerFlags: ['-O2', '-g'],
      bottleneckCpuThresholdPercent: 15,
      measuredWallMs: 42.5,
      toolVersion: '3.22.0',
    });

    assert.strictEqual(cgSummary.functions.length, 2);
    assert.strictEqual(cgSummary.functions[0].name, 'nested_matrix_sum_cpp');
    assert.strictEqual(cgSummary.functions[0].cpuPercent, 65);
    assert.strictEqual(cgSummary.functions[0].confirmedBottleneck, true);

    const correlated = correlateFindings(normalized.findings, cgSummary, {
      bottleneckCpuThresholdPercent: 15,
      staticFunctions: normalized.summary.functions,
    });

    const confirmed = correlated.findings.find(
      (f) => f.functionName === 'nested_matrix_sum_cpp' && f.correlation?.status === 'confirmed'
    );
    assert.ok(confirmed);
    assert.strictEqual(confirmed.staticMetrics?.isEstimate, true);
    assert.ok(confirmed.runtimeMetrics?.environment.compilerFlags?.includes('-O2'));

    const runtimeOnly = correlated.findings.find(
      (f) => f.functionName === 'hot_helper_only' && f.correlation?.status === 'runtime-only'
    );
    assert.ok(runtimeOnly);
  });

  it('generates deterministic C++ optimization candidates without mutating source files', async () => {
    const source = await fs.promises.readFile(inefficienciesPath, 'utf8');
    const tc = await detectCppToolchain({ rootPath: fixtureRoot });
    const raw = await runCppStaticAnalyzers({
      rootPath: fixtureRoot,
      filePaths: [inefficienciesPath],
      toolchain: tc,
    });
    const normalized = normalizeCppStaticAnalysis({
      rootPath: fixtureRoot,
      raw,
      durationMs: 20,
    });

    const enriched = generateOptimizationSuggestions(normalized.findings, {
      rootPath: fixtureRoot,
    });

    const constRef = enriched.find((f) => f.optimization?.ruleId === 'cpp-opt-const-ref-param');
    assert.ok(constRef?.optimization?.editPreview);
    const candConstRef = prepareOptimizationCandidate(constRef, source, fixtureRoot);
    assert.strictEqual(candConstRef.ok, true);
    assert.ok(candConstRef.candidateCode?.includes('const std::vector<int>& items'));

    const rangeRef = enriched.find((f) => f.optimization?.ruleId === 'cpp-opt-range-for-const-ref');
    assert.ok(rangeRef);
    const candRange = prepareOptimizationCandidate(rangeRef, source, fixtureRoot);
    assert.strictEqual(candRange.ok, true);
    assert.ok(candRange.candidateCode?.includes('for (const auto& w :'));

    const endlOpt = enriched.find((f) => f.optimization?.ruleId === 'cpp-opt-endl-to-newline');
    assert.ok(endlOpt);
    const candEndl = prepareOptimizationCandidate(endlOpt, source, fixtureRoot);
    assert.strictEqual(candEndl.ok, true);
    assert.ok(candEndl.candidateCode?.includes("'\\n'"));

    const reserveOpt = enriched.find((f) => f.optimization?.ruleId === 'cpp-opt-vector-reserve');
    assert.ok(reserveOpt);
    const candReserve = prepareOptimizationCandidate(reserveOpt, source, fixtureRoot);
    assert.strictEqual(candReserve.ok, true);
    assert.ok(candReserve.candidateCode?.includes('out.reserve(n);'));

    // Disk file must remain untouched
    const diskAfter = await fs.promises.readFile(inefficienciesPath, 'utf8');
    assert.strictEqual(diskAfter, source);
  });

  it('parses Google Benchmark JSON, degrades gracefully without compiler, and builds C++ Reports A/B/C', async () => {
    const origJson = JSON.stringify({
      benchmarks: [
        { name: 'BM_CountMatching/1000', run_type: 'iteration', real_time: 2400000, time_unit: 'ns' },
        { name: 'BM_CountMatching/1000_median', run_type: 'aggregate', aggregate_name: 'median', real_time: 2400000, time_unit: 'ns' },
        { name: 'BM_CountMatching/1000_stddev', run_type: 'aggregate', aggregate_name: 'stddev', real_time: 50000, time_unit: 'ns' },
      ],
    });
    const optJson = JSON.stringify({
      benchmarks: [
        { name: 'BM_CountMatching/1000', run_type: 'iteration', real_time: 300, time_unit: 'us' },
        { name: 'BM_CountMatching/1000_median', run_type: 'aggregate', aggregate_name: 'median', real_time: 300, time_unit: 'us' },
        { name: 'BM_CountMatching/1000_stddev', run_type: 'aggregate', aggregate_name: 'stddev', real_time: 10, time_unit: 'us' },
      ],
    });

    const metrics = parseGoogleBenchmarkJson({
      originalJsonText: origJson,
      optimizedJsonText: optJson,
      benchmarkName: 'BM_CountMatching',
      compilerFlags: ['-O3', '-std=c++17'],
      runs: 5,
    });

    assert.strictEqual(metrics.originalMedianMs, 2.4);
    assert.strictEqual(metrics.optimizedMedianMs, 0.3);
    assert.strictEqual(metrics.speedupFactor, 8);
    assert.deepStrictEqual(metrics.environment.compilerFlags, ['-O3', '-std=c++17']);

    // Graceful missing-compiler check for runCppOptimizationBenchmark
    const source = await fs.promises.readFile(inefficienciesPath, 'utf8');
    const tc = await detectCppToolchain({ rootPath: fixtureRoot });
    const raw = await runCppStaticAnalyzers({
      rootPath: fixtureRoot,
      filePaths: [inefficienciesPath],
      toolchain: tc,
    });
    const normalized = normalizeCppStaticAnalysis({ rootPath: fixtureRoot, raw, durationMs: 15 });
    const enriched = generateOptimizationSuggestions(normalized.findings, { rootPath: fixtureRoot });
    const targetFinding = enriched.find((f) => f.optimization?.ruleId === 'cpp-opt-endl-to-newline')!;

    const noCompilerRes = await runCppOptimizationBenchmark({
      rootPath: fixtureRoot,
      finding: targetFinding,
      sourceText: source,
      toolchain: {
        ...tc,
        compiler: null,
        limitations: ['No C++ compiler installed.'],
      },
    });
    assert.strictEqual(noCompilerRes.correctnessStatus, 'inconclusive');
    assert.ok(noCompilerRes.correctnessDetails.includes('No C++ compiler'));

    // Reports A, B, and C for C++ / Mixed project
    const merged = mergeStaticAnalyses([normalized], 25);
    const scanSummary: ProjectScanSummary = {
      projectName: 'CppApp<script>',
      rootPath: fixtureRoot,
      languageMode: 'cpp',
      scannedAt: '2026-12-06T00:00:00.000Z',
      durationMs: 10,
      totalFilesScanned: 4,
      totalLinesOfCode: 100,
      pythonFileCount: 0,
      cppFileCount: 4,
      files: [],
      detectedConfigs: [],
      dependencies: [],
      skippedFiles: [],
      excludedCount: 0,
      cancelled: false,
    };

    const reportA = buildPreExecutionReport({
      scanSummary,
      analysisSummary: merged.summary,
      findings: enriched,
      cppToolchain: tc,
    });
    const htmlA = renderPreExecutionReportHtml(reportA, { includeExportButton: false });
    assert.ok(htmlA.includes('C++:'));
    assert.ok(!htmlA.includes('CppApp<script>'));

    const cgSummary = parseCallgrindOutput('events: Ir\ntotals: 100\n', {
      rootPath: fixtureRoot,
      entryFile: algorithmsPath,
      compilerFlags: ['-O2'],
    });
    const reportB = buildPostExecutionReport({
      scanSummary,
      profilingSummary: cgSummary,
      findings: enriched,
    });
    const htmlB = renderPostExecutionReportHtml(reportB, { includeExportButton: false });
    assert.ok(htmlB.includes('-O2'));

    const reportC = buildOptimizationComparisonReport({
      scanSummary,
      benchmarkSummary: {
        benchmarkedAt: '2026-12-06T00:00:00.000Z',
        durationMs: 100,
        entryRelativePath: 'inefficiencies.cpp',
        runs: 5,
        warmupRuns: 1,
        totalEvaluated: 1,
        passedCount: 1,
        failedCount: 0,
        inconclusiveCount: 0,
        improvedCount: 1,
        regressedCount: 0,
        entries: [
          {
            findingId: targetFinding.id,
            filePath: inefficienciesPath,
            relativePath: 'inefficiencies.cpp',
            functionName: 'print_words',
            ruleId: 'cpp-opt-endl-to-newline',
            optimizationTitle: targetFinding.optimization!.title,
            category: 'structure',
            evidenceSource: 'static-estimate',
            correctnessStatus: 'passed',
            correctnessDetails: 'Compiled with -O3 and matched stdout.',
            benchmark: metrics,
          },
        ],
        environment: metrics.environment,
        limitations: [],
      },
      findings: enriched,
    });
    const htmlC = renderOptimizationComparisonReportHtml(reportC, { includeExportButton: false });
    assert.ok(htmlC.includes('8.00x'));
    assert.ok(htmlC.includes('-O3 -std=c++17'));
  });
});
