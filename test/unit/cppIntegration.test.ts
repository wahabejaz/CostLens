import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  benchmarkOptimizationBatch,
} from '../../src/benchmarking/benchmarkRunner';
import {
  classifyCppTestCandidate,
  discoverCppTestCandidates,
  parseGoogleBenchmarkJson,
  runCppOptimizationBenchmark,
  runExternalCppVerification,
  verifyGoogleBenchmarkCorrectness,
} from '../../src/benchmarking/cppBenchmarkRunner';
import {
  detectCppToolchain,
  detectPythonToolchain,
  discoverCmakeToolchainFile,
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
  buildRuntimeExecutionEnv,
  hasMainEntrypoint,
  mergeCompileCommandFlags,
  normalizeComparePath,
  parseCompileCommandsJson,
  rebaseFlagsForStagedWorkspace,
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

        assert.strictEqual(benchRes.correctnessStatus, 'inconclusive', benchRes.correctnessDetails);
        assert.ok(
          benchRes.correctnessDetails.includes('Stdout-only check'),
          `Expected stdout-only correctness details; received: ${benchRes.correctnessDetails}`
        );
        assert.strictEqual(benchRes.benchmark?.speedupFactor, undefined);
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

  it('distinguishes standalone, framework-dependent, helper, and .cc/.cxx test files safely', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-cpp-disc-'));
    try {
      const testsDir = path.join(tmpRoot, 'tests');
      await fs.promises.mkdir(testsDir, { recursive: true });

      const standaloneCc = path.join(testsDir, 'math_test.cc');
      const standaloneCxx = path.join(testsDir, 'test_algo.cxx');
      const helperCpp = path.join(testsDir, 'test_helper.cpp');
      const gtestCpp = path.join(testsDir, 'unit_test.cpp');
      const catchMainCpp = path.join(testsDir, 'catch_runner.cpp');
      const stringMainCpp = path.join(tmpRoot, 'string_only_main.cpp');
      const entryInTest = path.join(testsDir, 'bench_driver.cpp');

      await fs.promises.writeFile(
        standaloneCc,
        '#include <cassert>\nint main() { assert(1 + 1 == 2); return 0; }\n',
        'utf8'
      );
      await fs.promises.writeFile(
        standaloneCxx,
        '#include <cassert>\nint main() { return 0; }\n',
        'utf8'
      );
      await fs.promises.writeFile(
        helperCpp,
        'int make_fixture_value() { return 7; }\n',
        'utf8'
      );
      await fs.promises.writeFile(
        gtestCpp,
        '#include <gtest/gtest.h>\nTEST(Suite, Case) { EXPECT_EQ(1, 1); }\n',
        'utf8'
      );
      await fs.promises.writeFile(
        catchMainCpp,
        '#define CATCH_CONFIG_MAIN\n#include "catch.hpp"\n',
        'utf8'
      );
      await fs.promises.writeFile(
        stringMainCpp,
        'const char* snippet() { return "int main() { return 0; }"; }\n',
        'utf8'
      );
      await fs.promises.writeFile(
        entryInTest,
        'int main() { return 0; }\n',
        'utf8'
      );

      assert.strictEqual(hasMainEntrypoint('#define CATCH_CONFIG_MAIN\n'), true);
      assert.strictEqual(hasMainEntrypoint('#define BOOST_TEST_MAIN\n'), true);
      assert.strictEqual(hasMainEntrypoint('#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN\n'), true);
      assert.strictEqual(hasMainEntrypoint('int WinMain() { return 0; }\n'), true);
      assert.strictEqual(
        hasMainEntrypoint('const char* s = "int main() { return 0; }";'),
        false
      );

      assert.strictEqual(
        classifyCppTestCandidate(standaloneCc, 'int main() { return 0; }').kind,
        'standalone'
      );
      assert.strictEqual(
        classifyCppTestCandidate(gtestCpp, '#include <gtest/gtest.h>\nTEST(A, B) {}').kind,
        'framework-dependent'
      );
      assert.strictEqual(
        classifyCppTestCandidate(helperCpp, 'int helper() { return 1; }').kind,
        'helper'
      );

      const discovered = await discoverCppTestCandidates(tmpRoot);
      assert.deepStrictEqual(
        discovered.standaloneFiles.map((f) => path.basename(f)),
        ['math_test.cc', 'test_algo.cxx']
      );
      assert.deepStrictEqual(
        discovered.frameworkDependentFiles.map((f) => path.basename(f)),
        ['unit_test.cpp']
      );
      assert.deepStrictEqual(
        discovered.helperFiles.map((f) => path.basename(f)),
        ['test_helper.cpp']
      );

      // Even when entry is inside tests/, companion resolution excludes CATCH_CONFIG_MAIN and sibling test files
      const companions = await resolveCompanionCppSources(tmpRoot, entryInTest);
      assert.ok(companions.some((p) => p.endsWith('string_only_main.cpp')));
      assert.ok(!companions.some((p) => p.endsWith('catch_runner.cpp')));
      assert.ok(!companions.some((p) => p.endsWith('unit_test.cpp')));
      assert.ok(!companions.some((p) => p.endsWith('math_test.cc')));
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves compile_commands libs, rebases staged includes, and enforces mocked external C++/CMake semantics', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-cpp-mock-'));
    try {
      const incDir = path.join(tmpRoot, 'include');
      const testsDir = path.join(tmpRoot, 'tests');
      const vcpkgBin = path.join(tmpRoot, 'vcpkg_installed', 'x64-windows', 'bin');
      const vcpkgLib = path.join(tmpRoot, 'vcpkg_installed', 'x64-windows', 'lib');
      const vcpkgInc = path.join(tmpRoot, 'vcpkg_installed', 'x64-windows', 'include', 'benchmark');
      await fs.promises.mkdir(incDir, { recursive: true });
      await fs.promises.mkdir(testsDir, { recursive: true });
      await fs.promises.mkdir(vcpkgBin, { recursive: true });
      await fs.promises.mkdir(vcpkgLib, { recursive: true });
      await fs.promises.mkdir(vcpkgInc, { recursive: true });
      await fs.promises.writeFile(path.join(vcpkgInc, 'benchmark.h'), '// mock', 'utf8');

      const vcpkgRoot = path.join(tmpRoot, 'vcpkg');
      const vcpkgCmake = path.join(vcpkgRoot, 'scripts', 'buildsystems', 'vcpkg.cmake');
      await fs.promises.mkdir(path.dirname(vcpkgCmake), { recursive: true });
      await fs.promises.writeFile(vcpkgCmake, '# mock vcpkg toolchain', 'utf8');

      const helperCpp = path.join(tmpRoot, 'helper.cpp');
      const helperTestCpp = path.join(testsDir, 'helper_test.cxx');
      const headerH = path.join(incDir, 'calc.hpp');
      await fs.promises.writeFile(headerH, '#pragma once\nint fast_calc(int n);\n', 'utf8');
      await fs.promises.writeFile(helperCpp, '#include "calc.hpp"\nint fast_calc(int n) { return n * 2; }\n', 'utf8');
      await fs.promises.writeFile(
        helperTestCpp,
        '#include <benchmark/benchmark.h>\n#include "calc.hpp"\nint main() { return fast_calc(2) == 4 ? 0 : 1; }\n',
        'utf8'
      );

      const ccPath = path.join(tmpRoot, 'compile_commands.json');
      await fs.promises.writeFile(
        ccPath,
        JSON.stringify([
          {
            directory: tmpRoot,
            file: 'helper.cpp',
            arguments: ['g++', '-O2', '-Iinclude', '-Ldeps/lib', '-lmylib', '-c', 'helper.cpp'],
          },
          {
            directory: tmpRoot,
            file: 'tests/helper_test.cxx',
            arguments: ['cl.exe', '/Iinclude', `/LIBPATH:${vcpkgLib}`, 'gtest_extra.lib', 'tests/helper_test.cxx'],
          },
        ]),
        'utf8'
      );

      const parsedCc = await parseCompileCommandsJson(ccPath, tmpRoot);
      const merged = mergeCompileCommandFlags(parsedCc, [helperCpp, helperTestCpp], ['-O2']);
      assert.ok(merged.libraryDirs.some((d) => d.endsWith(path.join('deps', 'lib'))));
      assert.ok(merged.libraryDirs.some((d) => path.resolve(d) === path.resolve(vcpkgLib)));
      assert.ok(merged.libraries.includes('mylib'));
      assert.ok(merged.libraries.includes('gtest_extra.lib'));

      const stageDir = path.join(tmpRoot, '_stage_check');
      const rebased = rebaseFlagsForStagedWorkspace(merged.flags, tmpRoot, stageDir);
      assert.ok(rebased.some((f) => f === `-I${path.join(stageDir, 'include')}`));
      assert.ok(rebased.some((f) => f === `/I${path.join(stageDir, 'include')}`));

      const gbInstall = discoverGoogleBenchmarkInstall({
        rootPath: tmpRoot,
        platform: 'win32',
        env: { VCPKG_ROOT: vcpkgRoot },
      });
      assert.strictEqual(gbInstall.found, true);
      assert.ok(gbInstall.binDirs.some((d) => path.resolve(d) === path.resolve(vcpkgBin)));
      assert.strictEqual(
        path.resolve(discoverCmakeToolchainFile({ rootPath: tmpRoot, env: { VCPKG_ROOT: vcpkgRoot } }) ?? ''),
        path.resolve(vcpkgCmake)
      );

      await fs.promises.mkdir(stageDir, { recursive: true });
      const staged = await stageCppWorkspaceCopy(
        tmpRoot,
        stageDir,
        helperCpp,
        '#include "calc.hpp"\nint fast_calc(int n) { return n << 1; }\n'
      );

      // 1. Mocked standalone test verification checks libraryDirs, libraries, rebased -I, and binDirs PATH
      const capturedCalls: Array<{ cmd: string; args: string[]; pathEnv?: string }> = [];
      const mockToolchain = {
        compiler: { kind: 'g++' as const, command: 'g++', displayPath: 'g++', version: '13.2.0' },
        clangAst: { available: false },
        clangTidy: { available: false },
        callgrind: { available: false },
        googleBenchmark: {
          available: true,
          command: gbInstall.prefix,
          version: 'header-detected',
          includeDirs: gbInstall.includeDirs,
          libraryDirs: gbInstall.libraryDirs,
          binDirs: gbInstall.binDirs,
          libraries: ['benchmark', 'pthread'],
          cmakePrefixPath: gbInstall.prefix,
        },
        compileCommandsPath: ccPath,
        cmakeToolchainFile: vcpkgCmake,
        limitations: [],
      };

      const runExt = (candExit: number, origExit = 0) =>
        runExternalCppVerification({
          rootPath: tmpRoot,
          candStageDir: stageDir,
          targetSafe: helperCpp,
          stagedTarget: staged.stagedTarget,
          compiler: mockToolchain.compiler,
          compileFlags: ['-O2', '-std=c++17'],
          companionSources: [],
          toStagedPath: staged.toStagedPath,
          tmpDir: tmpRoot,
          toolchain: mockToolchain,
          compileCommands: parsedCc,
          timeoutMs: 5000,
          runProcessFn: async (cmd, args, opts) => {
            const pathEnv = Object.entries(opts?.env ?? {}).find(
              ([key]) => key.toUpperCase() === 'PATH'
            )?.[1];
            capturedCalls.push({ cmd, args: [...args], pathEnv });
            const isCandRun = path.basename(cmd).startsWith('test_cand_');
            const isOrigRun = path.basename(cmd).startsWith('test_orig_');
            return {
              exitCode: isCandRun ? candExit : isOrigRun ? origExit : 0,
              stdout: '',
              stderr: isCandRun && candExit !== 0 ? 'assertion failed' : '',
              timedOut: false,
              cancelled: false,
              truncated: false,
              durationMs: 1,
            };
          },
        });

      const passRes = await runExt(0, 0);
      assert.strictEqual(passRes.externalTestsPassed, true);
      const origCompCall = capturedCalls.find((c) => c.cmd === 'g++' && c.args.some((a) => a.includes('test_orig_0')));
      const candCompCall = capturedCalls.find((c) => c.cmd === 'g++' && c.args.some((a) => a.includes('test_cand_0')));
      const runCall = capturedCalls.find((c) => path.basename(c.cmd).startsWith('test_orig_0'));
      assert.ok(origCompCall && origCompCall.args.includes(`-I${path.join(tmpRoot, 'include')}`));
      assert.ok(origCompCall.args.includes('-lmylib'));
      assert.ok(origCompCall.args.includes('-lbenchmark'));
      assert.ok(candCompCall && candCompCall.args.includes(`-I${path.join(stageDir, 'include')}`));
      assert.ok(!candCompCall.args.includes(`-I${path.join(tmpRoot, 'include')}`));
      assert.ok(runCall?.pathEnv?.includes(vcpkgBin));

      assert.strictEqual((await runExt(1, 0)).externalTestsPassed, false);
      assert.strictEqual((await runExt(0, 1)).externalTestsPassed, undefined);

      // 2. Main-defining target cannot link directly with standalone tests -> conservative inconclusive
      const mainTargetCpp = path.join(tmpRoot, 'main_only.cpp');
      const mainTargetSource = 'int main() { return 0; }\n';
      await fs.promises.writeFile(mainTargetCpp, mainTargetSource, 'utf8');
      const stagedMain = await stageCppWorkspaceCopy(tmpRoot, stageDir, mainTargetCpp, mainTargetSource);
      const mainGuardRes = await runExternalCppVerification({
        rootPath: tmpRoot,
        candStageDir: stageDir,
        targetSafe: mainTargetCpp,
        stagedTarget: stagedMain.stagedTarget,
        compiler: mockToolchain.compiler,
        compileFlags: ['-O2'],
        companionSources: [],
        toStagedPath: stagedMain.toStagedPath,
        tmpDir: tmpRoot,
        toolchain: mockToolchain,
        compileCommands: [],
        timeoutMs: 5000,
        runProcessFn: async () => {
          throw new Error('Should not compile standalone test against main()-defining target');
        },
      });
      assert.strictEqual(mainGuardRes.externalTestsPassed, undefined);
      assert.ok(mainGuardRes.detail?.includes('main()/BENCHMARK_MAIN()'));

      // 3. CMake/CTest path: forwards toolchain/prefix, checks baseline first, surfaces configure failures
      const cmakeRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-cpp-cmake-'));
      try {
        const cmakeStage = path.join(cmakeRoot, '_stage');
        const cmakeTarget = path.join(cmakeRoot, 'lib.cpp');
        await fs.promises.writeFile(path.join(cmakeRoot, 'CMakeLists.txt'), 'enable_testing()\nadd_test(NAME t COMMAND t)\n', 'utf8');
        await fs.promises.writeFile(cmakeTarget, 'int fn() { return 1; }\n', 'utf8');
        const stagedCmake = await stageCppWorkspaceCopy(cmakeRoot, cmakeStage, cmakeTarget, 'int fn() { return 2; }\n');

        const cmakeCalls: Array<{ cmd: string; args: string[] }> = [];
        const runMockCmake = (mode: 'cfg-fail' | 'orig-test-fail' | 'cand-test-fail' | 'both-pass') => {
          let isSecondCtest = false;
          return runExternalCppVerification({
            rootPath: cmakeRoot,
            candStageDir: cmakeStage,
            targetSafe: cmakeTarget,
            stagedTarget: stagedCmake.stagedTarget,
            compiler: mockToolchain.compiler,
            compileFlags: ['-O2'],
            companionSources: [],
            toStagedPath: stagedCmake.toStagedPath,
            tmpDir: cmakeRoot,
            toolchain: mockToolchain,
            timeoutMs: 5000,
            runProcessFn: async (cmd, args) => {
              cmakeCalls.push({ cmd, args: [...args] });
              if (cmd === 'cmake' && args[0] === '-S' && mode === 'cfg-fail') {
                return { exitCode: 1, stdout: '', stderr: 'Missing GTest package', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
              }
              if (cmd === 'ctest') {
                const second = isSecondCtest;
                isSecondCtest = true;
                if (!second && mode === 'orig-test-fail') {
                  return { exitCode: 8, stdout: '', stderr: 'baseline test failed', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
                }
                if (second && mode === 'cand-test-fail') {
                  return { exitCode: 8, stdout: '', stderr: 'candidate test failed', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
                }
              }
              return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
            },
          });
        };

        const cfgFail = await runMockCmake('cfg-fail');
        assert.strictEqual(cfgFail.externalTestsPassed, undefined);
        assert.ok(cfgFail.detail?.includes('Missing GTest package'));
        assert.ok(cmakeCalls[0].args.includes(`-DCMAKE_TOOLCHAIN_FILE=${vcpkgCmake}`));
        assert.ok(cmakeCalls[0].args.some((a) => a.startsWith('-DCMAKE_PREFIX_PATH=')));
        assert.ok(cmakeCalls[0].args.includes('-DCMAKE_CXX_COMPILER=g++'));

        assert.strictEqual((await runMockCmake('orig-test-fail')).externalTestsPassed, undefined);
        assert.strictEqual((await runMockCmake('cand-test-fail')).externalTestsPassed, false);
        assert.strictEqual((await runMockCmake('both-pass')).externalTestsPassed, true);

        // 4. Standard non-Google-Benchmark C++ path blocks regression when external test fails & suppresses speedup
        const stdEntry = path.join(cmakeRoot, 'main_std.cpp');
        await fs.promises.writeFile(stdEntry, '#include <iostream>\nint fn();\nint main(){ std::cout << 42; return 0; }\n', 'utf8');
        const stdFinding: CostFinding = {
          id: 'std-cpp-ext-1',
          language: 'cpp',
          filePath: cmakeTarget,
          relativePath: 'lib.cpp',
          functionName: 'fn',
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 24 } },
          category: 'other',
          severity: 'medium',
          sourceTool: 'cpp-structural',
          title: 'Optimize fn',
          explanation: 'Test finding',
          rationale: 'Test rationale',
          suggestedImprovement: 'Return 2',
          optimization: {
            ruleId: 'cpp-test-rule',
            title: 'Return 2',
            strategyTitle: 'Return 2',
            category: 'algorithmic',
            transformationKind: 'code-transformation',
            rationale: 'Mock opt',
            explanation: 'Mock opt',
            priorityScore: 50,
            confidence: 'high',
            evidenceSource: 'static-estimate',
            assumptions: [],
            behaviorPreservationNotes: [],
            edgeCaseWarnings: [],
            correctnessStatus: 'unverified',
            editPreview: {
              filePath: cmakeTarget,
              targetRange: { start: { line: 1, column: 1 }, end: { line: 1, column: 24 } },
              originalSnippet: 'int fn() { return 1; }',
              suggestedSnippet: 'int fn() { return 2; }',
              isSafeAutoApply: true,
            },
          },
        };
        let ctestPassIndex = 0;
        const stdFailBench = await runCppOptimizationBenchmark({
          rootPath: cmakeRoot,
          finding: stdFinding,
          toolchain: mockToolchain,
          entryFile: stdEntry,
          runs: 1,
          warmupRuns: 0,
          runProcessFn: async (cmd) => {
            if (cmd === 'ctest') {
              const idx = ctestPassIndex++;
              return { exitCode: idx === 0 ? 0 : 1, stdout: '', stderr: idx === 0 ? '' : 'ctest regression', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
            }
            return { exitCode: 0, stdout: '42', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
          },
        });
        assert.strictEqual(stdFailBench.correctnessStatus, 'failed');
        assert.strictEqual(stdFailBench.benchmark, undefined);
      } finally {
        await fs.promises.rm(cmakeRoot, { recursive: true, force: true });
      }
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('remediates Findings 1-5: framework fallback, stdout-only disclosure, Windows Path/POSIX env, multi-config CMake/spawn errors, and shared test helpers', async () => {
    // Finding 3: Mixed-case Windows Path & POSIX PATH/LD_LIBRARY_PATH preservation without duplicate keys
    const winEnv = buildRuntimeExecutionEnv(
      ['C:\\vcpkg\\installed\\x64-windows\\bin'],
      { Path: 'C:\\Windows\\System32;C:\\Tools', OTHER_VAR: 'preserved' },
      'win32'
    );
    assert.ok(winEnv);
    assert.strictEqual(winEnv.OTHER_VAR, 'preserved');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(winEnv, 'PATH'), false);
    assert.strictEqual(winEnv.Path, 'C:\\vcpkg\\installed\\x64-windows\\bin;C:\\Windows\\System32;C:\\Tools');

    const posixEnv = buildRuntimeExecutionEnv(
      ['/opt/gb/bin'],
      { PATH: '/usr/bin:/bin', LD_LIBRARY_PATH: '/usr/lib', KEEP_ME: '1' },
      'linux'
    );
    assert.ok(posixEnv);
    assert.strictEqual(posixEnv.KEEP_ME, '1');
    assert.strictEqual(posixEnv.PATH, '/opt/gb/bin:/usr/bin:/bin');
    assert.strictEqual(posixEnv.LD_LIBRARY_PATH, '/opt/gb/bin:/usr/lib');

    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-cpp-remed-'));
    try {
      const testsDir = path.join(tmpRoot, 'tests');
      await fs.promises.mkdir(testsDir, { recursive: true });

      const targetLibCpp = path.join(tmpRoot, 'ops.cpp');
      const helperInTestsCpp = path.join(testsDir, 'test_helper.cpp');
      const gtestWithIncludeOnly = path.join(testsDir, 'gtest_suite.cpp');
      const standaloneA = path.join(testsDir, 'test_alpha.cpp');
      const standaloneB = path.join(testsDir, 'test_beta.cxx');
      const conflictingMain = path.join(testsDir, 'other_runner.cpp');

      await fs.promises.writeFile(targetLibCpp, 'int mul2(int x) { return x * 2; }\n', 'utf8');
      await fs.promises.writeFile(helperInTestsCpp, 'int shared_fixture_val() { return 5; }\n', 'utf8');
      await fs.promises.writeFile(
        gtestWithIncludeOnly,
        '#include <gtest/gtest.h>\nint main(int argc, char** argv) { return argc; }\n',
        'utf8'
      );
      await fs.promises.writeFile(conflictingMain, '#define CATCH_CONFIG_MAIN\n', 'utf8');

      // Finding 1A: External framework tests classify as framework-dependent regardless of compile_commands.json
      const ccIncludeOnly = [
        {
          filePath: gtestWithIncludeOnly,
          directory: tmpRoot,
          flags: ['-O2', `-I${path.join(tmpRoot, 'include')}`],
          includeFlags: [`-I${path.join(tmpRoot, 'include')}`],
          libraryDirs: [],
          libraries: [],
        },
      ];
      assert.strictEqual(
        classifyCppTestCandidate(
          gtestWithIncludeOnly,
          '#include <gtest/gtest.h>\nint main() { return 0; }\n',
          ccIncludeOnly
        ).kind,
        'framework-dependent'
      );
      const ccWithLibs = [
        {
          filePath: gtestWithIncludeOnly,
          directory: tmpRoot,
          flags: ['-O2', `-I${path.join(tmpRoot, 'include')}`],
          includeFlags: [`-I${path.join(tmpRoot, 'include')}`],
          libraryDirs: [],
          libraries: ['gtest'],
        },
      ];
      assert.strictEqual(
        classifyCppTestCandidate(
          gtestWithIncludeOnly,
          '#include <gtest/gtest.h>\nint main() { return 0; }\n',
          ccWithLibs
        ).kind,
        'framework-dependent'
      );

      // Framework-dependent test ONLY + CMakeLists.txt => routes cleanly through CMake/CTest fallback
      await fs.promises.writeFile(
        path.join(tmpRoot, 'CMakeLists.txt'),
        'enable_testing()\nadd_test(NAME gtest_suite COMMAND gtest_suite)\n',
        'utf8'
      );
      const stageFwCmake = path.join(tmpRoot, '_stage_fw_cmake');
      const stagedFw = await stageCppWorkspaceCopy(
        tmpRoot,
        stageFwCmake,
        targetLibCpp,
        'int mul2(int x) { return x << 1; }\n'
      );
      const fwCommands: string[] = [];
      const fwCmakePass = await runExternalCppVerification({
        rootPath: tmpRoot,
        candStageDir: stageFwCmake,
        targetSafe: targetLibCpp,
        stagedTarget: stagedFw.stagedTarget,
        compiler: { kind: 'g++', command: 'g++', displayPath: 'g++', version: '13.2.0' },
        compileFlags: ['-O2'],
        companionSources: [],
        toStagedPath: stagedFw.toStagedPath,
        tmpDir: tmpRoot,
        compileCommands: ccIncludeOnly,
        timeoutMs: 5000,
        runProcessFn: async (cmd, args) => {
          fwCommands.push(`${cmd} ${args.join(' ')}`);
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
        },
      });
      assert.strictEqual(fwCmakePass.externalTestsPassed, true);
      assert.ok(fwCommands.some((c) => c.startsWith('cmake -S ')));
      assert.ok(fwCommands.some((c) => c.startsWith('ctest ')));
      assert.ok(!fwCommands.some((c) => c.startsWith('g++ ')));

      // Finding 5: Shared helper inside tests/ IS included when compiling test driver, while test/main files are excluded
      const driverCompanions = await resolveCompanionCppSources(tmpRoot, standaloneA);
      assert.ok(
        driverCompanions.some((p) => normalizeComparePath(p) === normalizeComparePath(helperInTestsCpp))
      );
      assert.ok(!driverCompanions.some((p) => path.resolve(p) === path.resolve(conflictingMain)));

      // Finding 1B: Standalone direct compile fails + CMakeLists.txt exists => falls back cleanly to CMake/CTest
      await fs.promises.writeFile(
        standaloneA,
        'int shared_fixture_val(); int mul2(int); int main() { return (mul2(shared_fixture_val()) == 10) ? 0 : 1; }\n',
        'utf8'
      );
      await fs.promises.writeFile(
        path.join(tmpRoot, 'CMakeLists.txt'),
        'enable_testing()\nadd_test(NAME alpha COMMAND alpha)\n',
        'utf8'
      );
      const stageFallback = path.join(tmpRoot, '_stage_fb');
      const stagedFb = await stageCppWorkspaceCopy(
        tmpRoot,
        stageFallback,
        targetLibCpp,
        'int mul2(int x) { return x << 1; }\n'
      );

      const msvcToolchain = {
        compiler: { kind: 'cl' as const, command: 'cl.exe', displayPath: 'cl.exe', version: '19.44' },
        clangAst: { available: false },
        clangTidy: { available: false },
        callgrind: { available: false },
        googleBenchmark: { available: false },
        limitations: [],
      };

      // When direct standalone baseline compile fails and CMakeLists.txt exists, falls back to CMake (and uses MSVC --config / -C)
      const fbCalls: Array<{ cmd: string; args: string[] }> = [];
      const fbPass = await runExternalCppVerification({
        rootPath: tmpRoot,
        candStageDir: stageFallback,
        targetSafe: targetLibCpp,
        stagedTarget: stagedFb.stagedTarget,
        compiler: msvcToolchain.compiler,
        compileFlags: ['-O2', '-std=c++17'],
        companionSources: [],
        toStagedPath: stagedFb.toStagedPath,
        tmpDir: tmpRoot,
        toolchain: msvcToolchain,
        timeoutMs: 5000,
        runProcessFn: async (cmd, args) => {
          fbCalls.push({ cmd, args: [...args] });
          if (cmd === 'cl.exe') {
            return { exitCode: 2, stdout: '', stderr: 'fatal error C1083: external header not found', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
          }
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
        },
      });
      assert.strictEqual(fbPass.externalTestsPassed, true);
      // Finding 4: MSVC multi-config CMake build + ctest receive --config Release and -C Release
      assert.ok(fbCalls.some((c) => c.cmd === 'cmake' && c.args.includes('--build') && c.args.includes('--config') && c.args.includes('Release')));
      assert.ok(fbCalls.some((c) => c.cmd === 'ctest' && c.args.includes('-C') && c.args.includes('Release')));
      // Finding 5: standalone test compilation included shared tests/test_helper.cpp
      const clCall = fbCalls.find((c) => c.cmd === 'cl.exe');
      assert.ok(clCall && clCall.args.some((a) => path.resolve(a) === path.resolve(helperInTestsCpp)));

      // When NO CMakeLists.txt exists and framework/compile fails, returns conservative inconclusive
      const noCmakeRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-cpp-nocmake-'));
      try {
        await fs.promises.mkdir(path.join(noCmakeRoot, 'tests'), { recursive: true });
        const ncTarget = path.join(noCmakeRoot, 'ops.cpp');
        const ncGtest = path.join(noCmakeRoot, 'tests', 'gtest_only_test.cpp');
        await fs.promises.writeFile(ncTarget, 'int mul2(int x) { return x * 2; }\n', 'utf8');
        await fs.promises.writeFile(ncGtest, '#include <gtest/gtest.h>\nint main() { return 0; }\n', 'utf8');
        const ncStage = path.join(noCmakeRoot, '_stage');
        const stagedNc = await stageCppWorkspaceCopy(noCmakeRoot, ncStage, ncTarget, 'int mul2(int x) { return x << 1; }\n');
        const ncRes = await runExternalCppVerification({
          rootPath: noCmakeRoot,
          candStageDir: ncStage,
          targetSafe: ncTarget,
          stagedTarget: stagedNc.stagedTarget,
          compiler: msvcToolchain.compiler,
          compileFlags: ['-O2'],
          companionSources: [],
          toStagedPath: stagedNc.toStagedPath,
          tmpDir: noCmakeRoot,
          toolchain: msvcToolchain,
          timeoutMs: 5000,
          runProcessFn: async () => {
            throw new Error('Should not compile framework-dependent file');
          },
        });
        assert.strictEqual(ncRes.externalTestsPassed, undefined);
        assert.ok(ncRes.detail?.includes('Skipped non-standalone'));

        // Finding 2: Standard non-GB C++ workflow (4 scenarios cleanly tested via mocked runProcessFn)
        const stdEntry = path.join(noCmakeRoot, 'main_std.cpp');
        await fs.promises.writeFile(stdEntry, '#include <iostream>\nint mul2(int);\nint main() { std::cout << mul2(3); return 0; }\n', 'utf8');
        // Remove framework test so this fixture has zero tests
        await fs.promises.rm(ncGtest, { force: true });
        const stdOptFinding: CostFinding = {
          id: 'std-finding-2',
          language: 'cpp',
          filePath: ncTarget,
          relativePath: 'ops.cpp',
          functionName: 'mul2',
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 33 } },
          category: 'other',
          severity: 'medium',
          sourceTool: 'cpp-structural',
          title: 'Optimize mul2',
          explanation: 'Test finding',
          rationale: 'Test rationale',
          suggestedImprovement: 'Bitshift',
          optimization: {
            ruleId: 'cpp-shift-rule',
            title: 'Bitshift',
            strategyTitle: 'Bitshift',
            category: 'algorithmic',
            transformationKind: 'code-transformation',
            rationale: 'Opt',
            explanation: 'Opt',
            priorityScore: 50,
            confidence: 'high',
            evidenceSource: 'static-estimate',
            assumptions: [],
            behaviorPreservationNotes: [],
            edgeCaseWarnings: [],
            correctnessStatus: 'unverified',
            editPreview: {
              filePath: ncTarget,
              targetRange: { start: { line: 1, column: 1 }, end: { line: 1, column: 33 } },
              originalSnippet: 'int mul2(int x) { return x * 2; }',
              suggestedSnippet: 'int mul2(int x) { return x << 1; }',
              isSafeAutoApply: true,
            },
          },
        };

        // Case 2A: Matching stdout with NO external tests -> conservative inconclusive, speedup suppressed, and explicit disclosure
        const noTestsRes = await runCppOptimizationBenchmark({
          rootPath: noCmakeRoot,
          finding: stdOptFinding,
          toolchain: msvcToolchain,
          entryFile: stdEntry,
          runs: 1,
          warmupRuns: 0,
          runProcessFn: async () => ({
            exitCode: 0,
            stdout: '6',
            stderr: '',
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 1,
          }),
        });
        assert.strictEqual(noTestsRes.correctnessStatus, 'inconclusive');
        assert.strictEqual(noTestsRes.benchmark?.speedupFactor, undefined);
        assert.ok(noTestsRes.correctnessDetails.includes('Stdout-only check'));
        assert.ok(noTestsRes.limitations.some((l) => l.includes('Stdout-only verification')));

        // Case 2B: Matching stdout WITH passing standalone external test -> notes external tests passed, no stdout-only warning
        const passTestPath = path.join(noCmakeRoot, 'tests', 'test_mul2.cpp');
        await fs.promises.writeFile(passTestPath, 'int mul2(int); int main() { return mul2(4) == 8 ? 0 : 1; }\n', 'utf8');
        const withTestsRes = await runCppOptimizationBenchmark({
          rootPath: noCmakeRoot,
          finding: stdOptFinding,
          toolchain: msvcToolchain,
          entryFile: stdEntry,
          runs: 1,
          warmupRuns: 0,
          runProcessFn: async () => ({
            exitCode: 0,
            stdout: '6',
            stderr: '',
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 1,
          }),
        });
        assert.strictEqual(withTestsRes.correctnessStatus, 'passed');
        assert.ok(withTestsRes.correctnessDetails.includes('passed external C++ tests'));
        assert.ok(!withTestsRes.limitations.some((l) => l.includes('Stdout-only verification')));
        assert.ok(typeof withTestsRes.benchmark?.speedupFactor === 'number');

        // Case 2C: Candidate stdout mismatch -> failed, no speedup
        const mismatchRes = await runCppOptimizationBenchmark({
          rootPath: noCmakeRoot,
          finding: stdOptFinding,
          toolchain: msvcToolchain,
          entryFile: stdEntry,
          runs: 1,
          warmupRuns: 0,
          runProcessFn: async (cmd) => ({
            exitCode: 0,
            stdout: path.basename(cmd).startsWith('cand') ? '7' : '6',
            stderr: '',
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 1,
          }),
        });
        assert.strictEqual(mismatchRes.correctnessStatus, 'failed');
        assert.strictEqual(mismatchRes.benchmark, undefined);

        // Case 2D: Candidate execution failure -> failed, no speedup (also catches spawn rejection conservatively)
        const candSpawnFailRes = await runCppOptimizationBenchmark({
          rootPath: noCmakeRoot,
          finding: stdOptFinding,
          toolchain: msvcToolchain,
          entryFile: stdEntry,
          runs: 1,
          warmupRuns: 0,
          runProcessFn: async (cmd) => {
            if (path.basename(cmd).startsWith('cand')) {
              throw new Error('ENOENT cand.exe');
            }
            return { exitCode: 0, stdout: '6', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
          },
        });
        assert.strictEqual(candSpawnFailRes.correctnessStatus, 'failed');
        assert.strictEqual(candSpawnFailRes.benchmark, undefined);
        assert.ok(candSpawnFailRes.correctnessDetails.includes('ENOENT cand.exe'));

        // Finding 4: Multiple standalone tests establish ALL baselines before running ANY candidate,
        // and spawn rejections on candComp / origRun / candRun return conservative results rather than rejecting
        const secondStandalone = path.join(noCmakeRoot, 'tests', 'test_second.cpp');
        await fs.promises.writeFile(secondStandalone, 'int main() { return 0; }\n', 'utf8');
        const noCmakeStage2 = path.join(noCmakeRoot, '_stage2');
        const stagedNc2 = await stageCppWorkspaceCopy(noCmakeRoot, noCmakeStage2, ncTarget, 'int mul2(int x) { return x << 1; }\n');

        let sawCandidateBuild = false;
        const origFailBeforeCand = await runExternalCppVerification({
          rootPath: noCmakeRoot,
          candStageDir: noCmakeStage2,
          targetSafe: ncTarget,
          stagedTarget: stagedNc2.stagedTarget,
          compiler: msvcToolchain.compiler,
          compileFlags: ['-O2'],
          companionSources: [],
          toStagedPath: stagedNc2.toStagedPath,
          tmpDir: noCmakeRoot,
          toolchain: msvcToolchain,
          timeoutMs: 5000,
          runProcessFn: async (cmd, args) => {
            const cmdBase = path.basename(cmd);
            if (cmdBase.startsWith('test_cand_') || args.some((a) => a.includes('test_cand_'))) {
              sawCandidateBuild = true;
            }
            // First test passes baseline; second test fails baseline -> must stop inconclusive before ever building candidate
            if (cmdBase.startsWith('test_orig_1')) {
              return { exitCode: 1, stdout: '', stderr: 'baseline test 2 failed', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
            }
            return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
          },
        });
        assert.strictEqual(origFailBeforeCand.externalTestsPassed, undefined);
        assert.strictEqual(sawCandidateBuild, false);

        // Spawn error on candRun returns conservative false (never uncaught rejection)
        await fs.promises.rm(secondStandalone, { force: true });
        const candRunThrow = await runExternalCppVerification({
          rootPath: noCmakeRoot,
          candStageDir: noCmakeStage2,
          targetSafe: ncTarget,
          stagedTarget: stagedNc2.stagedTarget,
          compiler: msvcToolchain.compiler,
          compileFlags: ['-O2'],
          companionSources: [],
          toStagedPath: stagedNc2.toStagedPath,
          tmpDir: noCmakeRoot,
          toolchain: msvcToolchain,
          timeoutMs: 5000,
          runProcessFn: async (cmd) => {
            if (path.basename(cmd).startsWith('test_cand_')) {
              throw new Error('DLL missing 0xc0000135');
            }
            return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
          },
        });
        assert.strictEqual(candRunThrow.externalTestsPassed, false);
        assert.ok(candRunThrow.detail?.includes('0xc0000135'));
      } finally {
        await fs.promises.rm(noCmakeRoot, { recursive: true, force: true });
      }
      // Keep unused variable referenced cleanly for TS check
      assert.ok(standaloneB.endsWith('.cxx'));
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('targets the specific named parameter on multi-param C++ signatures and handles trailing comments with &', () => {
    const demoRoot = path.resolve('/demo');
    const multiFile = path.join(demoRoot, 'multi_param.cpp');
    const code = [
      '#include <string>',
      '#include <vector>',
      '',
      'int multi_val(std::vector<int> first, std::string second) {',
      '    for (auto item : second) { /* check & mask */ }',
      '    return static_cast<int>(first.size() + second.size());',
      '}',
      '',
    ].join('\n');

    const res = analyzeCppSourceStructurally(multiFile, code);
    const normalized = normalizeCppStaticAnalysis({
      rootPath: demoRoot,
      raw: { fileResults: [res], limitations: [] },
      durationMs: 5,
    });
    const enriched = generateOptimizationSuggestions(normalized.findings, {
      rootPath: demoRoot,
      sourceByFile: new Map([[multiFile, code]]),
    });

    const secondOpt = enriched.find(
      (f) =>
        f.optimization?.ruleId === 'cpp-opt-const-ref-param' &&
        f.title.includes('`second`')
    );
    assert.ok(secondOpt);
    const secondCand = prepareOptimizationCandidate(secondOpt, code, demoRoot);
    assert.strictEqual(secondCand.ok, true);
    assert.ok(secondCand.candidateCode?.includes('const std::string& second'));
    assert.ok(secondCand.candidateCode?.includes('std::vector<int> first,'));

    const rangeOpt = enriched.find((f) => f.optimization?.ruleId === 'cpp-opt-range-for-const-ref');
    assert.ok(rangeOpt);
    const rangeCand = prepareOptimizationCandidate(rangeOpt, code, demoRoot);
    assert.strictEqual(rangeCand.ok, true);
    assert.ok(rangeCand.candidateCode?.includes('for (const auto& item : second)'));
  });

  it('analyzes only actual parameters for pass-by-value rules and never flags return types like generate_squares', async () => {
    const demoAnalyticsPath = path.resolve(__dirname, '../../../demo/cpp/analytics.hpp');
    const analyticsCode = await fs.promises.readFile(demoAnalyticsPath, 'utf8');
    const demoRes = analyzeCppSourceStructurally(demoAnalyticsPath, analyticsCode);

    const passByValueFindings = demoRes.findings.filter((f) => f.title.includes('Pass-by-value'));
    assert.strictEqual(
      passByValueFindings.some((f) => f.title.includes('generate_squares')),
      false,
      'Return type std::vector<int> generate_squares(...) must never be flagged as a pass-by-value parameter'
    );
    assert.ok(
      passByValueFindings.some(
        (f) => f.functionName === 'count_common_values' && f.title.includes('`lhs`')
      ),
      'Valid pass-by-value parameter lhs must still be detected'
    );
    assert.strictEqual(
      passByValueFindings.some((f) => f.title.includes('`rhs`')),
      false,
      'const reference parameter rhs must not be flagged'
    );

    const edgeSignatures = [
      '#include <string>',
      '#include <vector>',
      '',
      'inline std::vector<int> make_squares(int n) {',
      '    return std::vector<int>(n, 1);',
      '}',
      '',
      'auto trailing_ret(const std::string& label, std::vector<int>&& moved, std::string copied) -> std::vector<std::string> {',
      '    return {label, copied};',
      '}',
      '',
    ].join('\n');
    const edgeRes = analyzeCppSourceStructurally('/demo/edge_sigs.cpp', edgeSignatures);
    const edgePassByValue = edgeRes.findings.filter((f) => f.title.includes('Pass-by-value'));
    assert.strictEqual(edgePassByValue.length, 1);
    assert.ok(edgePassByValue[0].title.includes('`copied`'));
  });

  it('estimates linear STL search operations in loops accurately without double counting', async () => {
    const demoAnalyticsPath = path.resolve(__dirname, '../../../demo/cpp/analytics.hpp');
    const analyticsCode = await fs.promises.readFile(demoAnalyticsPath, 'utf8');
    const demoRes = analyzeCppSourceStructurally(demoAnalyticsPath, analyticsCode);
    const demoFnByName = new Map(demoRes.functions.map((f) => [f.qualifiedName, f]));

    assert.strictEqual(demoFnByName.get('count_common_values')?.estimatedTimeComplexity, 'O(n^2)');
    assert.strictEqual(demoFnByName.get('generate_squares')?.estimatedTimeComplexity, 'O(n)');
    assert.strictEqual(demoFnByName.get('log_labels')?.estimatedTimeComplexity, 'O(n)');

    const stlCode = [
      '#include <algorithm>',
      '#include <unordered_set>',
      '#include <vector>',
      '',
      'int sequential_stl_in_single_loop(const std::vector<int>& a, const std::vector<int>& b) {',
      '    int total = 0;',
      '    for (int x : a) {',
      '        if (std::find(b.begin(), b.end(), x) != b.end()) { total++; }',
      '        total += static_cast<int>(std::count(b.begin(), b.end(), x));',
      '    }',
      '    return total;',
      '}',
      '',
      'int inner_search_in_nested_loop(const std::vector<std::vector<int>>& grid, const std::vector<int>& pat) {',
      '    int hits = 0;',
      '    for (const auto& row : grid) {',
      '        for (int offset = 0; offset < 2; ++offset) {',
      '            if (std::search(row.begin(), row.end(), pat.begin(), pat.end()) != row.end()) { hits++; }',
      '        }',
      '    }',
      '    return hits;',
      '}',
      '',
      'int outer_find_with_inner_loop(const std::vector<std::vector<int>>& grid, const std::vector<int>& targets) {',
      '    int sum = 0;',
      '    for (const auto& row : grid) {',
      '        if (std::find(targets.begin(), targets.end(), row.empty() ? 0 : row[0]) != targets.end()) { sum++; }',
      '        for (int v : row) { sum += v; }',
      '    }',
      '    return sum;',
      '}',
      '',
      'int hash_lookup_in_loop(const std::vector<int>& items, const std::unordered_set<int>& fast) {',
      '    int found = 0;',
      '    for (int x : items) {',
      '        if (fast.find(x) != fast.end() || fast.count(x) > 0) { found++; }',
      '    }',
      '    return found;',
      '}',
      '',
    ].join('\n');

    const res = analyzeCppSourceStructurally('/demo/stl_complexity.cpp', stlCode);
    const fnByName = new Map(res.functions.map((f) => [f.qualifiedName, f]));

    // Sequential std::find + std::count in one loop remain O(n^2), never inflated to O(n^3)
    assert.strictEqual(fnByName.get('sequential_stl_in_single_loop')?.estimatedTimeComplexity, 'O(n^2)');
    assert.ok(res.findings.some((f) => f.functionName === 'sequential_stl_in_single_loop' && f.title.includes('std::find')));
    assert.ok(res.findings.some((f) => f.functionName === 'sequential_stl_in_single_loop' && f.title.includes('std::count')));

    // Depth-2 loop + inner std::search yields O(n^3)
    assert.strictEqual(fnByName.get('inner_search_in_nested_loop')?.estimatedTimeComplexity, 'O(n^3)');
    assert.ok(res.findings.some((f) => f.functionName === 'inner_search_in_nested_loop' && f.title.includes('std::search')));

    // Depth-1 outer std::find + depth-2 inner loop yields O(n^2), not O(n^3)
    assert.strictEqual(fnByName.get('outer_find_with_inner_loop')?.estimatedTimeComplexity, 'O(n^2)');

    // Member fast.find(...) / fast.count(...) stay O(n) with zero linear-scan findings
    assert.strictEqual(fnByName.get('hash_lookup_in_loop')?.estimatedTimeComplexity, 'O(n)');
    assert.strictEqual(
      res.findings.some((f) => f.functionName === 'hash_lookup_in_loop' && f.category === 'inefficient-lookup'),
      false
    );
  });

  it('maintains C++ companion resolution, flag rebasing, and staging containment across Windows 8.3 short paths', async () => {
    const baseDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-cpp-stage proj~1-'));
    const wsRoot = path.join(baseDir, 'ws root');
    const stageDir = path.join(baseDir, 'stage dir');
    try {
      await fs.promises.mkdir(path.join(wsRoot, 'include'), { recursive: true });
      await fs.promises.mkdir(stageDir, { recursive: true });

      const mainCpp = path.join(wsRoot, 'main.cpp');
      const helperCpp = path.join(wsRoot, 'helper.cpp');
      const headerHpp = path.join(wsRoot, 'include', 'calc.hpp');
      const testsDir = path.join(wsRoot, 'tests');
      const helperInTestsCpp = path.join(testsDir, 'test_helper.cpp');
      const driverInTestsCpp = path.join(testsDir, 'test_driver.cpp');
      await fs.promises.writeFile(headerHpp, '#pragma once\nint compute(int x);\n', 'utf8');
      await fs.promises.writeFile(helperCpp, '#include "include/calc.hpp"\nint compute(int x) { return x + 1; }\n', 'utf8');
      await fs.promises.writeFile(mainCpp, '#include "include/calc.hpp"\nint main() { return compute(1); }\n', 'utf8');
      await fs.promises.mkdir(testsDir, { recursive: true });
      await fs.promises.writeFile(helperInTestsCpp, 'int shared_fixture_val() { return 5; }\n', 'utf8');
      await fs.promises.writeFile(driverInTestsCpp, 'int main() { return 0; }\n', 'utf8');

      let shortWsRoot = wsRoot;
      let shortStageDir = stageDir;
      if (process.platform === 'win32') {
        const resolveShort = (p: string) =>
          cp
            .spawnSync('cmd.exe', ['/d', '/c', 'for %I in ("%COSTLENS_P%") do @echo %~sI'], {
              env: { ...process.env, COSTLENS_P: p },
              encoding: 'utf8',
              shell: false,
              windowsHide: true,
            })
            .stdout?.trim()
            .replace(/^"+|"+$/g, '');
        const sWs = resolveShort(wsRoot);
        const sStage = resolveShort(stageDir);
        if (sWs && sWs.includes('~') && fs.existsSync(sWs)) {
          shortWsRoot = sWs;
        }
        if (sStage && sStage.includes('~') && fs.existsSync(sStage)) {
          shortStageDir = sStage;
        }
      }

      const longMain = await fs.promises.realpath(mainCpp);
      const longHeaderDir = await fs.promises.realpath(path.join(wsRoot, 'include'));
      const companions = await resolveCompanionCppSources(shortWsRoot, longMain);
      assert.strictEqual(companions.length, 1);
      assert.strictEqual(path.basename(companions[0]), 'helper.cpp');

      const driverCompanions = await resolveCompanionCppSources(shortWsRoot, driverInTestsCpp);
      assert.ok(
        driverCompanions.some(
          (p) => path.resolve(p) === path.resolve(shortWsRoot, 'tests', 'test_helper.cpp')
        )
      );

      const rebased = rebaseFlagsForStagedWorkspace(
        ['-O2', `-I${longHeaderDir}`],
        shortWsRoot,
        shortStageDir
      );
      const rebasedInclude = rebased.find((f) => f.startsWith('-I'))?.slice(2);
      assert.ok(rebasedInclude);
      assert.strictEqual(rebasedInclude, path.resolve(shortStageDir, 'include'));
      assert.strictEqual(rebasedInclude.includes('..'), false);
      assert.strictEqual(path.basename(rebasedInclude), 'include');

      const { stagedTarget, toStagedPath } = await stageCppWorkspaceCopy(
        shortWsRoot,
        shortStageDir,
        longMain,
        '// modified\nint main() { return 0; }\n'
      );
      assert.strictEqual(stagedTarget.includes('..'), false);
      assert.strictEqual(path.basename(stagedTarget), 'main.cpp');
      const origMainText = await fs.promises.readFile(mainCpp, 'utf8');
      assert.ok(origMainText.includes('compute(1)'), 'Original main.cpp must never be modified during staging');
      assert.strictEqual(path.basename(toStagedPath(longMain)), 'main.cpp');

      // Out-of-root target must be rejected rather than writing outside staging directory
      const outsideCpp = path.join(baseDir, 'outside.cpp');
      await fs.promises.writeFile(outsideCpp, 'int x = 0;\n', 'utf8');
      await assert.rejects(
        () => stageCppWorkspaceCopy(shortWsRoot, shortStageDir, outsideCpp, 'int x = 1;\n'),
        /Security violation/
      );
    } finally {
      await fs.promises.rm(baseDir, { recursive: true, force: true });
    }
  });
});
