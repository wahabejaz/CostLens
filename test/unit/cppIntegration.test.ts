import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  benchmarkOptimizationBatch,
} from '../../src/benchmarking/benchmarkRunner';
import {
  parseGoogleBenchmarkJson,
  runCppOptimizationBenchmark,
  runExternalCppVerification,
  verifyGoogleBenchmarkCorrectness,
} from '../../src/benchmarking/cppBenchmarkRunner';
import {
  detectCppToolchain,
  detectPythonToolchain,
  discoverGoogleBenchmarkInstall,
} from '../../src/integrations/toolManager';
import { mergeStaticAnalyses, normalizeCppStaticAnalysis } from '../../src/core/costModel';
import { correlateFindings } from '../../src/core/correlation';
import { CostFinding, ProjectScanSummary } from '../../src/core/findings';
import {
  generateOptimizationSuggestions,
  prepareOptimizationCandidate,
} from '../../src/core/optimizationEngine';
import {
  buildCppCompileArgs,
  parseCompileCommandsJson,
  resolveCompanionCppSources,
  resolveMsvcEnv,
  stageCppWorkspaceCopy,
  translateFlagForMsvc,
} from '../../src/integrations/cpp/cppBuildHelper';
import { parseCallgrindOutput, runCppRuntimeProfiler } from '../../src/integrations/cpp/cppRuntimeProfiler';
import {
  analyzeCppSourceStructurally,
  classifyCppHeaderFlavor,
  parseClangAstJson,
  parseClangTidyOutput,
  runCppStaticAnalyzers,
} from '../../src/integrations/cpp/cppStaticAnalyzer';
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

  it('parses Callgrind output and correlates C++ hotspots with static findings', async function () {
    this.timeout(15000);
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

  it('generates deterministic C++ optimization candidates without mutating source files', async function () {
    this.timeout(15000);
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

  it('parses Google Benchmark JSON, degrades gracefully without compiler, and builds C++ Reports A/B/C', async function () {
    this.timeout(15000);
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

  it('detects multiple pass-by-value parameters and trailing return types (`auto f() -> int`)', () => {
    const code = [
      '#include <string>',
      '#include <vector>',
      '',
      'auto combine_sizes(std::vector<int> first, std::string second) -> int {',
      '    int total = static_cast<int>(first.size() + second.size());',
      '    return total;',
      '}',
      '',
    ].join('\n');

    const res = analyzeCppSourceStructurally('/demo/trailing.cpp', code);
    assert.strictEqual(res.functions.length, 1);
    assert.strictEqual(res.functions[0].name, 'combine_sizes');
    const passByValue = res.findings.filter((f) => f.title.includes('Pass-by-value'));
    assert.strictEqual(passByValue.length, 2);
    assert.ok(passByValue.some((f) => f.title.includes('first')));
    assert.ok(passByValue.some((f) => f.title.includes('second')));
  });

  it('parses compile_commands.json flags, resolves multi-TU companions, and tests real compiler/clang-tidy when installed', async function () {
    this.timeout(45000);
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-p6-native-'));
    try {
      const headerFile = path.join(tmpRoot, 'ops.h');
      const helperCpp = path.join(tmpRoot, 'ops.cpp');
      const mainCpp = path.join(tmpRoot, 'main.cpp');
      const ccJson = path.join(tmpRoot, 'compile_commands.json');

      const headerCode = [
        '#pragma once',
        '#include <iostream>',
        '#include <vector>',
        '',
        'inline long long sum_header_items(const std::vector<int>& vals) {',
        '    long long s = 0;',
        '    for (int i = 0; i < 3; ++i) {',
        '        std::cout << i << std::endl;',
        '    }',
        '    for (int v : vals) { s += v; }',
        '    return s;',
        '}',
        '',
      ].join('\n');

      const helperCode = [
        '#include "ops.h"',
        'int companion_mul(int a, int b) {',
        '    return a * b;',
        '}',
        '',
      ].join('\n');

      const mainCode = [
        '#include <iostream>',
        '#include <vector>',
        '#include "ops.h"',
        'int companion_mul(int a, int b);',
        'int main() {',
        '    std::vector<int> v{1, 2, 3};',
        '    std::cout << sum_header_items(v) + companion_mul(3, 4) << "\\n";',
        '    return 0;',
        '}',
        '',
      ].join('\n');

      await fs.promises.writeFile(headerFile, headerCode, 'utf8');
      await fs.promises.writeFile(helperCpp, helperCode, 'utf8');
      await fs.promises.writeFile(mainCpp, mainCode, 'utf8');
      await fs.promises.writeFile(
        ccJson,
        JSON.stringify([
          {
            directory: tmpRoot,
            file: mainCpp,
            arguments: ['clang++', '-std=c++20', '-O2', '-DCOSTLENS_TEST=1', '-I', tmpRoot, mainCpp],
          },
          {
            directory: tmpRoot,
            file: helperCpp,
            command: `g++ -std=c++20 -O2 -I"${tmpRoot}" -c ops.cpp`,
          },
        ]),
        'utf8'
      );

      const parsedCc = await parseCompileCommandsJson(ccJson, tmpRoot);
      assert.strictEqual(parsedCc.length, 2);
      assert.ok(parsedCc[0].flags.includes('-std=c++20'));
      assert.ok(parsedCc[0].flags.includes('-DCOSTLENS_TEST=1'));

      const companions = await resolveCompanionCppSources(tmpRoot, mainCpp, parsedCc);
      assert.strictEqual(companions.length, 1);
      assert.strictEqual(path.resolve(companions[0]), path.resolve(helperCpp));

      const tc = await detectCppToolchain({ rootPath: tmpRoot });

      // Real clang-tidy verification if installed on host (e.g. VS BuildTools LLVM clang-tidy.exe)
      if (tc.clangTidy.available) {
        const tidyRaw = await runCppStaticAnalyzers({
          rootPath: fixtureRoot,
          filePaths: [inefficienciesPath],
          toolchain: { ...tc, compileCommandsPath: undefined },
        });
        assert.ok(tidyRaw.fileResults[0].findings.length > 0);
      }

      // Real C++ compilation, header #include candidate staging, multi-TU linking & profiling if a compiler is installed
      if (tc.compiler) {
        const headerAnalysis = await runCppStaticAnalyzers({
          rootPath: tmpRoot,
          filePaths: [headerFile],
          toolchain: tc,
        });
        const normHeader = normalizeCppStaticAnalysis({
          rootPath: tmpRoot,
          raw: headerAnalysis,
          durationMs: 10,
        });
        const [endlFinding] = generateOptimizationSuggestions(
          normHeader.findings.filter((f) => f.category === 'io-or-blocking'),
          { rootPath: tmpRoot }
        );
        assert.ok(endlFinding?.optimization?.editPreview);

        // Verify header candidate is compiled instead of original header, AND multi-TU (main.cpp + ops.cpp) links!
        const benchRes = await runCppOptimizationBenchmark({
          rootPath: tmpRoot,
          finding: endlFinding,
          sourceText: headerCode,
          toolchain: tc,
          entryFile: mainCpp,
          runs: 2,
          warmupRuns: 1,
        });

        assert.strictEqual(benchRes.correctnessStatus, 'passed', benchRes.correctnessDetails);
        assert.ok(benchRes.candidateCode?.includes("'\\n'"));
        assert.ok(!benchRes.candidateCode?.includes('std::endl'));
        assert.ok(benchRes.benchmark);
        assert.ok(benchRes.benchmark.runs === 2);

        // Original header on disk must remain untouched
        const headerAfter = await fs.promises.readFile(headerFile, 'utf8');
        assert.strictEqual(headerAfter, headerCode);

        // Prove #include "ops.h" resolves to staged header (not original header on disk):
        // a candidate header change that alters return value must be detected as 'failed'
        const brokenHeaderFinding: CostFinding = {
          ...endlFinding,
          id: 'broken-header-check',
          optimization: {
            ...endlFinding.optimization!,
            editPreview: {
              filePath: headerFile,
              targetRange: { start: { line: 6, column: 1 }, end: { line: 6, column: 21 } },
              originalSnippet: '    long long s = 0;',
              suggestedSnippet: '    long long s = 999;',
              isSafeAutoApply: false,
            },
          },
        };
        const brokenHeaderRes = await runCppOptimizationBenchmark({
          rootPath: tmpRoot,
          finding: brokenHeaderFinding,
          sourceText: headerCode,
          toolchain: tc,
          entryFile: mainCpp,
          runs: 1,
          warmupRuns: 0,
        });
        assert.strictEqual(brokenHeaderRes.correctnessStatus, 'failed');

        // Also test multi-TU runtime profiling fallback using real compiler
        const profSummary = await runCppRuntimeProfiler({
          rootPath: tmpRoot,
          entryFile: mainCpp,
          toolchain: tc,
        });
        assert.ok(profSummary.totalRunTimeMs >= 0);
        assert.ok(profSummary.environment.compilerFlags?.includes('-std=c++20'));
      }

      // Verify advisory-only C++ findings (e.g., nested loop guidance) are NOT benchmarked
      const rawNested = analyzeCppSourceStructurally(algorithmsPath, await fs.promises.readFile(algorithmsPath, 'utf8'));
      const normNested = normalizeCppStaticAnalysis({
        rootPath: fixtureRoot,
        raw: { fileResults: [rawNested], limitations: [] },
        durationMs: 10,
      });
      const nestedFinding = generateOptimizationSuggestions(
        normNested.findings.filter((f) => f.category === 'nested-loop'),
        { rootPath: fixtureRoot }
      )[0];
      assert.ok(nestedFinding);
      const advRes = await runCppOptimizationBenchmark({
        rootPath: fixtureRoot,
        finding: nestedFinding,
        toolchain: tc,
      });
      assert.strictEqual(advRes.correctnessStatus, 'inconclusive');
      assert.strictEqual(advRes.benchmark, undefined);

      // Google Benchmark correctness verification checks
      const gbFail = verifyGoogleBenchmarkCorrectness({
        originalJsonText: JSON.stringify({ benchmarks: [{ name: 'BM_A', real_time: 10 }] }),
        optimizedJsonText: JSON.stringify({
          benchmarks: [{ name: 'BM_A', error_occurred: true, error_message: 'assertion failed' }],
        }),
      });
      assert.strictEqual(gbFail.status, 'failed');

      const gbMissing = verifyGoogleBenchmarkCorrectness({
        originalJsonText: JSON.stringify({ benchmarks: [{ name: 'BM_A', real_time: 10 }] }),
        optimizedJsonText: JSON.stringify({ benchmarks: [{ name: 'BM_Other', real_time: 5 }] }),
      });
      assert.strictEqual(gbMissing.status, 'failed');

      const gbNoTests = verifyGoogleBenchmarkCorrectness({
        originalJsonText: JSON.stringify({ benchmarks: [{ name: 'BM_A', real_time: 10 }] }),
        optimizedJsonText: JSON.stringify({ benchmarks: [{ name: 'BM_A', real_time: 5 }] }),
      });
      assert.strictEqual(gbNoTests.status, 'inconclusive');

      const gbWithTests = verifyGoogleBenchmarkCorrectness({
        originalJsonText: JSON.stringify({ benchmarks: [{ name: 'BM_A', real_time: 10 }] }),
        optimizedJsonText: JSON.stringify({ benchmarks: [{ name: 'BM_A', real_time: 5 }] }),
        externalTestsPassed: true,
      });
      assert.strictEqual(gbWithTests.status, 'passed');

      // MSVC flag translation & PDB containment check
      assert.strictEqual(translateFlagForMsvc('-std=c++20'), '/std:c++20');
      assert.strictEqual(translateFlagForMsvc('-O3'), '/O2');
      assert.strictEqual(translateFlagForMsvc('-O1'), '/O1');
      assert.strictEqual(translateFlagForMsvc('-Wall'), '/W4');
      const msvcArgs = buildCppCompileArgs({
        compiler: { kind: 'cl', command: 'cl.exe', displayPath: 'cl.exe', version: '19.44' },
        compileFlags: ['-O2', '-std=c++20', '-g', '-DFOO=1'],
        sources: [mainCpp, helperCpp],
        includeDirs: [tmpRoot],
        outputExe: path.join(tmpRoot, 'out.exe'),
        objDir: path.join(tmpRoot, 'obj'),
      });
      assert.ok(msvcArgs.includes('/std:c++20'));
      assert.ok(msvcArgs.includes('/DFOO=1'));
      assert.ok(msvcArgs.some((a) => a.startsWith('/Fd') && a.endsWith('costlens.pdb')));

      // Windows Google Benchmark discovery & MSVC /LIBPATH: + .lib linking
      const winGbPrefix = path.join(tmpRoot, 'vcpkg_installed', 'x64-windows');
      const winGbHeader = path.join(winGbPrefix, 'include', 'benchmark', 'benchmark.h');
      const winGbLibDir = path.join(winGbPrefix, 'lib');
      await fs.promises.mkdir(path.dirname(winGbHeader), { recursive: true });
      await fs.promises.mkdir(winGbLibDir, { recursive: true });
      await fs.promises.writeFile(winGbHeader, '// mock benchmark.h', 'utf8');

      const gbFound = discoverGoogleBenchmarkInstall({
        rootPath: tmpRoot,
        platform: 'win32',
        env: {},
      });
      assert.strictEqual(gbFound.found, true);
      assert.ok(gbFound.includeDirs.some((d) => d.endsWith('include')));
      assert.ok(gbFound.libraryDirs.some((d) => d.endsWith('lib')));
      assert.deepStrictEqual(gbFound.libraries, ['benchmark', 'shlwapi']);

      const msvcGbArgs = buildCppCompileArgs({
        compiler: { kind: 'cl', command: 'cl.exe', displayPath: 'cl.exe', version: '19.44' },
        compileFlags: ['-O2', '-std=c++17'],
        sources: [mainCpp],
        includeDirs: [tmpRoot, ...gbFound.includeDirs],
        outputExe: path.join(tmpRoot, 'gb.exe'),
        objDir: path.join(tmpRoot, 'obj'),
        extraFlags: ['-lbenchmark', '-lpthread'],
        libraryDirs: gbFound.libraryDirs,
        libraries: gbFound.libraries,
      });
      assert.ok(!msvcGbArgs.includes('-lbenchmark'));
      assert.ok(!msvcGbArgs.includes('-lpthread'));
      assert.ok(msvcGbArgs.includes('/link'));
      assert.ok(msvcGbArgs.some((a) => a.startsWith('/LIBPATH:')));
      assert.ok(msvcGbArgs.includes('benchmark.lib'));
      assert.ok(msvcGbArgs.includes('shlwapi.lib'));

      const gppGbArgs = buildCppCompileArgs({
        compiler: { kind: 'g++', command: 'g++', displayPath: 'g++', version: '13.2' },
        compileFlags: ['-O2', '-std=c++17'],
        sources: [mainCpp],
        includeDirs: [tmpRoot, ...gbFound.includeDirs],
        outputExe: path.join(tmpRoot, 'gb'),
        libraryDirs: gbFound.libraryDirs,
        libraries: ['benchmark', 'pthread'],
      });
      assert.ok(gppGbArgs.some((a) => a.startsWith('-L')));
      assert.ok(gppGbArgs.includes('-lbenchmark'));
      assert.ok(gppGbArgs.includes('-lpthread'));

      // Companion discovery skips `test/` dir, `auto main() -> int`, `BENCHMARK_MAIN()`,
      // while keeping files whose only `main` mention is in a comment
      await fs.promises.mkdir(path.join(tmpRoot, 'tests'), { recursive: true });
      await fs.promises.writeFile(
        path.join(tmpRoot, 'tests', 'test_unit.cpp'),
        'void run_tests() {}',
        'utf8'
      );
      await fs.promises.writeFile(
        path.join(tmpRoot, 'other_main.cpp'),
        'auto main() -> int { return 0; }',
        'utf8'
      );
      await fs.promises.writeFile(
        path.join(tmpRoot, 'comment_only_main.cpp'),
        '// int main() { return 0; }\nint helper_two() { return 2; }\n',
        'utf8'
      );
      const discovered = await resolveCompanionCppSources(tmpRoot, mainCpp);
      assert.ok(discovered.some((p) => p.endsWith('ops.cpp')));
      assert.ok(discovered.some((p) => p.endsWith('comment_only_main.cpp')));
      assert.ok(!discovered.some((p) => p.endsWith('other_main.cpp')));
      assert.ok(!discovered.some((p) => p.endsWith('test_unit.cpp')));

      // Mixed Python + C++ batch benchmarking verification & C++ standalone test runner wiring
      await fs.promises.writeFile(
        path.join(tmpRoot, 'tests', 'test_ops.cpp'),
        [
          '#include <cassert>',
          '#include <vector>',
          '#include "ops.h"',
          'int companion_mul(int a, int b);',
          'int main() {',
          '    assert(sum_header_items({1, 2, 3}) == 6);',
          '    assert(companion_mul(3, 4) == 12);',
          '    return 0;',
          '}',
          '',
        ].join('\n'),
        'utf8'
      );
      if (tc.compiler) {
        const stageDir = path.join(tmpRoot, '_ext_stage');
        const extTmp = path.join(tmpRoot, '_ext_tmp');
        await fs.promises.mkdir(stageDir, { recursive: true });
        await fs.promises.mkdir(extTmp, { recursive: true });
        const stagedPass = await stageCppWorkspaceCopy(
          tmpRoot,
          stageDir,
          headerFile,
          headerCode.replace('std::endl', "'\\n'")
        );
        const extPass = await runExternalCppVerification({
          rootPath: tmpRoot,
          candStageDir: stageDir,
          targetSafe: headerFile,
          stagedTarget: stagedPass.stagedTarget,
          compiler: tc.compiler,
          compilerEnv: tc.compiler.kind === 'cl' ? resolveMsvcEnv(tc.compiler.command) : undefined,
          compileFlags: ['-O2', '-std=c++17'],
          companionSources: [helperCpp],
          toStagedPath: stagedPass.toStagedPath,
          tmpDir: extTmp,
          testFile: path.join(tmpRoot, 'tests', 'test_ops.cpp'),
          timeoutMs: 20000,
        });
        assert.strictEqual(extPass.externalTestsPassed, true);

        const stageFailDir = path.join(tmpRoot, '_ext_stage_fail');
        await fs.promises.mkdir(stageFailDir, { recursive: true });
        const stagedFail = await stageCppWorkspaceCopy(
          tmpRoot,
          stageFailDir,
          headerFile,
          headerCode.replace('long long s = 0;', 'long long s = 100;')
        );
        const extFail = await runExternalCppVerification({
          rootPath: tmpRoot,
          candStageDir: stageFailDir,
          targetSafe: headerFile,
          stagedTarget: stagedFail.stagedTarget,
          compiler: tc.compiler,
          compilerEnv: tc.compiler.kind === 'cl' ? resolveMsvcEnv(tc.compiler.command) : undefined,
          compileFlags: ['-O2', '-std=c++17'],
          companionSources: [helperCpp],
          toStagedPath: stagedFail.toStagedPath,
          tmpDir: extTmp,
          testFile: path.join(tmpRoot, 'tests', 'test_ops.cpp'),
          timeoutMs: 20000,
        });
        assert.strictEqual(extFail.externalTestsPassed, false);
      }
      const pyScript = path.join(tmpRoot, 'py_work.py');
      await fs.promises.writeFile(
        pyScript,
        [
          'def slow_fib(n):',
          '    if n <= 1:',
          '        return n',
          '    return slow_fib(n - 1) + slow_fib(n - 2)',
          '',
          'if __name__ == "__main__":',
          '    print(slow_fib(24))',
          '',
        ].join('\n'),
        'utf8'
      );
      const pyFindingRaw: CostFinding = {
        id: 'mixed-py-fib',
        language: 'python',
        filePath: pyScript,
        relativePath: 'py_work.py',
        functionName: 'slow_fib',
        range: { start: { line: 1, column: 1 }, end: { line: 4, column: 41 } },
        category: 'recursion',
        severity: 'critical',
        sourceTool: 'python-ast',
        title: 'Unmemoized branching recursion in slow_fib',
        explanation: 'Exponential recursion.',
        rationale: 'Recomputes subproblems.',
        suggestedImprovement: 'Use @functools.lru_cache.',
      };
      const [pyEnriched] = generateOptimizationSuggestions([pyFindingRaw], { rootPath: tmpRoot });
      const pyToolchain = await detectPythonToolchain({ rootPath: tmpRoot });

      if (tc.compiler && pyToolchain.python) {
        const cppHeaderFindings = normalizeCppStaticAnalysis({
          rootPath: tmpRoot,
          raw: await runCppStaticAnalyzers({
            rootPath: tmpRoot,
            filePaths: [headerFile],
            toolchain: tc,
          }),
          durationMs: 10,
        }).findings.filter((f) => f.category === 'io-or-blocking');
        const [cppEnriched] = generateOptimizationSuggestions(cppHeaderFindings, { rootPath: tmpRoot });

        // Note: batch runs each language target with its own entry or function-level fallback
        const pyBatch = await benchmarkOptimizationBatch({
          rootPath: tmpRoot,
          findings: [pyEnriched],
          toolchain: pyToolchain,
          entryFile: pyScript,
          runs: 2,
          warmupRuns: 1,
          testMode: 'none',
        });
        assert.strictEqual(pyBatch.summary.passedCount, 1);

        const cppBatch = await benchmarkOptimizationBatch({
          rootPath: tmpRoot,
          findings: [cppEnriched],
          cppToolchain: tc,
          entryFile: mainCpp,
          runs: 2,
          warmupRuns: 1,
        });
        assert.strictEqual(cppBatch.summary.passedCount, 1);
      }
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
