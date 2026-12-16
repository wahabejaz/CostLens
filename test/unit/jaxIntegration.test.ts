import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { benchmarkOptimizationBatch } from '../../src/benchmarking/benchmarkRunner';
import { runJaxOptimizationBenchmark } from '../../src/benchmarking/jaxBenchmarkRunner';
import { normalizeJaxStaticAnalysis, NormalizedJaxAnalysis } from '../../src/core/costModel';
import {
  CostFinding,
  JaxTransformDetails,
  ProjectScanSummary,
  RuntimeProfilingSummary,
  StaticAnalysisSummary,
  BenchmarkRunSummary,
} from '../../src/core/findings';
import { generateOptimizationSuggestions, prepareOptimizationCandidate } from '../../src/core/optimizationEngine';
import {
  JAX_OPTIMIZATION_RULE_ID,
  getJaxStatus,
  isJaxFinding,
} from '../../src/integrations/jax/jaxEnvironment';
import {
  JaxStaticAnalysisRawResult,
  runJaxStaticAnalyzer,
} from '../../src/integrations/jax/jaxStaticAnalyzer';
import {
  buildDependencyHealthReport,
  detectCppToolchain,
  detectPythonToolchain,
  PythonToolchainStatus,
} from '../../src/integrations/toolManager';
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
import { runProcess } from '../../src/security/processRunner';
import { buildBenchmarkMetricsFromSamples } from '../../src/benchmarking/benchmarkRunner';

const projectRoot = path.resolve(__dirname, '../../..');
const fixturePath = path.resolve(projectRoot, 'test/fixtures/jax_sample/jax_numerics.py');

function makeScanSummary(rootPath: string): ProjectScanSummary {
  return {
    projectName: 'JAX Fixture',
    rootPath,
    languageMode: 'python',
    scannedAt: '2026-12-15T00:00:00.000Z',
    durationMs: 10,
    totalFilesScanned: 1,
    totalLinesOfCode: 87,
    pythonFileCount: 1,
    cppFileCount: 0,
    files: [],
    detectedConfigs: [],
    dependencies: [],
    skippedFiles: [],
    excludedCount: 0,
    cancelled: false,
  };
}

function withMissingJax(toolchain: PythonToolchainStatus): PythonToolchainStatus {
  return {
    ...toolchain,
    jax: {
      available: false,
      installHint: `${toolchain.python?.displayPath ?? 'python'} -m pip install jax`,
      reason: 'Simulated missing JAX runtime for tests.',
    },
  };
}

function findJaxFinding(findings: readonly CostFinding[], functionName: string): CostFinding {
  const found = findings.find((f) => f.functionName === functionName);
  assert.ok(found, `Expected JAX finding for ${functionName}`);
  return found as CostFinding;
}

describe('JAX Integration', () => {
  const tempDirs: string[] = [];

  async function makeWorkspace(): Promise<{ rootPath: string; targetFile: string }> {
    const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-jax-'));
    tempDirs.push(rootPath);
    const targetFile = path.join(rootPath, 'jax_numerics.py');
    await fs.promises.copyFile(fixturePath, targetFile);
    return { rootPath, targetFile };
  }

  async function analyzeWorkspace(
    rootPath: string,
    targetFile: string
  ): Promise<{
    toolchain: PythonToolchainStatus;
    raw: JaxStaticAnalysisRawResult;
    normalized: NormalizedJaxAnalysis;
    enriched: CostFinding[];
    sourceText: string;
  }> {
    const toolchain = await detectPythonToolchain({ rootPath });
    assert.ok(toolchain.python, 'Python 3 interpreter should be detected');
    const sourceText = await fs.promises.readFile(targetFile, 'utf8');
    const raw = await runJaxStaticAnalyzer({
      rootPath,
      filePaths: [targetFile],
      toolchain,
      extensionPath: projectRoot,
    });
    const normalized = normalizeJaxStaticAnalysis({ rootPath, raw });
    const enriched = generateOptimizationSuggestions(normalized.findings, { rootPath });
    return { toolchain, raw, normalized, enriched, sourceText };
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  describe('static suitability, code generation, and previews', () => {
    it('detects suitable functions, generates safe jax.jit/jax.vmap previews, and explains unsuitable functions', async function () {
      this.timeout(20000);
      const { rootPath, targetFile } = await makeWorkspace();
      const { raw, normalized, enriched, sourceText } = await analyzeWorkspace(rootPath, targetFile);

      const fileResult = raw.results[0];
      assert.ok(fileResult, 'analyzer should return a result for the fixture');
      const candidateNames = fileResult.candidates.map((c) => c.functionName).sort();
      assert.deepStrictEqual(candidateNames, [
        'scale_and_shift',
        'sin_amplitude',
        'sum_squares',
        'total_via_sum',
      ]);

      const unsuitableByName = new Map(
        fileResult.unsuitable.map((u) => [u.functionName, u.reasons.join(' ')])
      );
      assert.match(unsuitableByName.get('scalar_multiply') ?? '', /scalar/i);
      assert.match(unsuitableByName.get('decorated_transform') ?? '', /decorated/i);
      assert.match(unsuitableByName.get('unannotated_transform') ?? '', /annotation/i);
      assert.match(unsuitableByName.get('conditional_scale') ?? '', /conditional|control-flow/i);
      assert.match(unsuitableByName.get('nested_transform') ?? '', /nested loop/i);
      assert.match(unsuitableByName.get('indexed_transform') ?? '', /range\/index\/enumerate\/zip|iterate directly/i);
      assert.match(unsuitableByName.get('pair_transform') ?? '', /multiple sequence/i);
      assert.match(unsuitableByName.get('call_helper') ?? '', /unsupported math call|factorial/i);
      assert.match(unsuitableByName.get('format_labels') ?? '', /f-string|string/i);
      assert.match(unsuitableByName.get('product_of_weights') ?? '', /integer product|int32|overflow/i);

      assert.strictEqual(normalized.findings.length, 4);
      for (const finding of normalized.findings) {
        assert.strictEqual(finding.category, 'numerical-compute');
        assert.strictEqual(finding.language, 'python');
        assert.strictEqual(finding.sourceTool, 'costlens-jax-analyzer');
        assert.strictEqual(finding.staticMetrics?.isEstimate, true);
        assert.strictEqual(finding.correlation?.status, 'not-profiled');
        assert.ok(finding.jaxTransform, 'finding should include JAX transformation metadata');
        assert.strictEqual(finding.jaxTransform!.requiredImport, 'import jax, jax.numpy as jnp');
        assert.ok(finding.jaxTransform!.suggestedSnippet.includes('@jax.jit'));
        assert.ok(finding.jaxTransform!.suggestedSnippet.includes('jax.vmap'));
        assert.ok(finding.jaxTransform!.suggestedSnippet.includes('jnp.asarray'));
      }

      for (const finding of enriched) {
        const opt = finding.optimization;
        assert.ok(opt, `finding ${finding.functionName} should have optimization suggestion`);
        assert.strictEqual(opt!.ruleId, JAX_OPTIMIZATION_RULE_ID);
        assert.strictEqual(opt!.category, 'numerical-acceleration');
        assert.strictEqual(opt!.transformationKind, 'code-transformation');
        assert.strictEqual(opt!.jax?.requiresDependency, 'jax');
        assert.ok(opt!.jax?.transformationKind);
        assert.ok(isJaxFinding(finding));
        const preview = opt!.editPreview;
        assert.ok(preview);
        assert.strictEqual(preview!.isSafeAutoApply, true);
        assert.strictEqual(preview!.requiredImport, 'import jax, jax.numpy as jnp');
        assert.ok(opt!.assumptions.length > 0);
        assert.ok(opt!.behaviorPreservationNotes.length > 0);
        assert.ok(opt!.edgeCaseWarnings.length > 0);
      }

      const scale = findJaxFinding(enriched, 'scale_and_shift');
      assert.ok(scale.jaxTransform!.suggestedSnippet.includes('jnp.float32'));
      assert.ok(scale.jaxTransform!.suggestedSnippet.includes('def scale_and_shift(values: list[float], scale: float, shift: float) -> jax.Array'));
      assert.strictEqual(scale.jaxTransform!.transformationKind, 'elementwise-vmap');

      const sinFinding = findJaxFinding(enriched, 'sin_amplitude');
      assert.ok(sinFinding.jaxTransform!.suggestedSnippet.includes('jnp.sin('));
      assert.ok(sinFinding.jaxTransform!.suggestedSnippet.includes('amplitude: float = 1.0'));

      const sumSquares = findJaxFinding(enriched, 'sum_squares');
      assert.strictEqual(sumSquares.jaxTransform!.transformationKind, 'reduction-vmap');
      assert.ok(sumSquares.jaxTransform!.suggestedSnippet.includes('jnp.sum'));
      assert.ok(sumSquares.jaxTransform!.suggestedSnippet.includes('jnp.float32'));

      const totalViaSum = findJaxFinding(enriched, 'total_via_sum');
      assert.ok(totalViaSum.jaxTransform!.suggestedSnippet.includes('jnp.sum'));

      const prepared = prepareOptimizationCandidate(scale, sourceText, rootPath);
      assert.strictEqual(prepared.ok, true, prepared.reason);
      assert.ok(prepared.candidateCode);
      assert.notStrictEqual(prepared.candidateCode, sourceText);
      assert.ok(prepared.candidateCode!.includes('import jax, jax.numpy as jnp'));
      assert.ok(prepared.candidateCode!.includes('def _costlens_jax_scale_and_shift'));
      assert.ok(prepared.candidateCode!.includes('def scale_and_shift('));

      const diskAfter = await fs.promises.readFile(targetFile, 'utf8');
      assert.strictEqual(diskAfter, sourceText, 'analyzing/generating previews must not modify source files');
    });

    it('produces syntactically valid Python candidates for every suitable function', async function () {
      this.timeout(30000);
      const { rootPath, targetFile } = await makeWorkspace();
      const { toolchain, enriched, sourceText } = await analyzeWorkspace(rootPath, targetFile);
      const python = toolchain.python!;
      for (const finding of enriched) {
        const prepared = prepareOptimizationCandidate(finding, sourceText, rootPath);
        assert.strictEqual(prepared.ok, true, prepared.reason);
        assert.ok(prepared.candidateCode);
        const proc = await runProcess(
          python.command,
          [...python.prefixArgs, '-B', '-c', 'import sys; compile(sys.stdin.read(), "<costlens-jax-candidate>", "exec")'],
          {
            cwd: rootPath,
            stdinData: prepared.candidateCode,
            timeoutMs: 15000,
          }
        );
        assert.strictEqual(
          proc.exitCode,
          0,
          `candidate for ${finding.functionName} should compile: ${proc.stderr}`
        );
      }
    });

    it('blocks files outside the workspace root and keeps C++ findings independent from the JAX rule', async function () {
      this.timeout(20000);
      const { rootPath, targetFile } = await makeWorkspace();
      const { toolchain } = await analyzeWorkspace(rootPath, targetFile);
      const outsidePath = path.resolve(rootPath, '..', 'outside_jax.py');
      const raw = await runJaxStaticAnalyzer({
        rootPath,
        filePaths: [outsidePath],
        toolchain,
        extensionPath: projectRoot,
      });
      assert.strictEqual(raw.results.length, 0);

      const syntheticJaxTransform: JaxTransformDetails = {
        transformationKind: 'elementwise-vmap',
        helperName: '_costlens_jax_demo',
        requiredImport: 'import jax, jax.numpy as jnp',
        targetRange: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
        originalSnippet: 'int demo(int x) { return x; }',
        suggestedSnippet: 'int demo(int x) { return x; }',
        inputDescription: 'synthetic C++ finding',
        expectedComplexityDelta: 'none',
        title: 'Synthetic JAX metadata',
        explanation: 'Synthetic test input',
        rationale: 'Synthetic test input',
        suggestedImprovement: 'Synthetic test input',
        assumptions: [],
        behaviorPreservationNotes: [],
        edgeCaseWarnings: [],
        confidence: 'low',
        confidenceReason: 'Synthetic test input',
      };
      const cppFinding: CostFinding = {
        id: 'cpp-synthetic-jax',
        language: 'cpp',
        filePath: path.join(rootPath, 'demo.cpp'),
        relativePath: 'demo.cpp',
        functionName: 'demo',
        range: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
        category: 'numerical-compute',
        severity: 'medium',
        sourceTool: 'cpp-structural',
        title: 'Synthetic C++ numerical finding',
        explanation: 'Synthetic test input',
        rationale: 'Synthetic test input',
        suggestedImprovement: 'Synthetic test input',
        jaxTransform: syntheticJaxTransform,
      };
      const [processed] = generateOptimizationSuggestions([cppFinding], { rootPath });
      assert.strictEqual(processed.optimization, undefined);
      assert.strictEqual(isJaxFinding(processed), true);
    });
  });

  describe('environment and dependency detection', () => {
    it('reports JAX availability in the real probe and classifies dependency health', async function () {
      this.timeout(30000);
      const { rootPath } = await makeWorkspace();
      const [toolchain, cppToolchain] = await Promise.all([
        detectPythonToolchain({ rootPath }),
        detectCppToolchain({ rootPath }),
      ]);
      assert.ok(toolchain.python);
      assert.ok(toolchain.jax, 'toolchain should include JAX probe status');
      const jaxStatus = getJaxStatus(toolchain);
      assert.strictEqual(jaxStatus.available, toolchain.jax!.available);
      if (toolchain.jax!.available) {
        assert.match(toolchain.jax!.version ?? '', /^\d+\.\d+/);
      } else {
        assert.ok(toolchain.jax!.installHint?.includes('pip install jax'));
        assert.ok(toolchain.jax!.reason?.toLowerCase().includes('jax'));
        assert.ok(toolchain.limitations.some((l) => l.includes('JAX is not installed')));
      }

      const trustedReport = buildDependencyHealthReport({
        pythonToolchain: toolchain,
        cppToolchain,
        pdfRenderer: null,
        trustedWorkspace: true,
      });
      const jaxItem = trustedReport.items.find((item) => item.id === 'jax');
      assert.ok(jaxItem, 'dependency health report should include a JAX item');
      assert.strictEqual(jaxItem!.category, 'optional');
      assert.ok(jaxItem!.name.includes('JAX'));
      assert.strictEqual(jaxItem!.status, toolchain.jax!.available ? 'available' : 'missing');
      if (!toolchain.jax!.available) {
        assert.ok(jaxItem!.installHint?.includes('pip install jax'));
      }

      const restrictedReport = buildDependencyHealthReport({
        pythonToolchain: toolchain,
        cppToolchain,
        pdfRenderer: null,
        trustedWorkspace: false,
      });
      const restrictedJaxItem = restrictedReport.items.find((item) => item.id === 'jax');
      assert.strictEqual(restrictedJaxItem?.status, 'restricted');
      assert.ok(restrictedJaxItem?.detail.includes('Restricted Mode'));
    });

    it('parses mocked probe payloads for available and missing JAX', async function () {
      this.timeout(30000);
      const { rootPath } = await makeWorkspace();
      const fakePython = path.join(rootPath, 'fake-python.exe');

      const makeProbeResult = (jax: { available: boolean; version?: string; jaxlibVersion?: string }) => ({
        exitCode: 0,
        stdout: JSON.stringify({
          version: '3.12.4',
          executable: fakePython,
          radon: { available: false },
          scalene: { available: false },
          jax,
        }),
        stderr: '',
        timedOut: false,
        cancelled: false,
        truncated: false,
        durationMs: 0,
      });

      const availableToolchain = await detectPythonToolchain({
        rootPath,
        configuredPythonPath: fakePython,
        runProcessFn: async () => makeProbeResult({ available: true, version: '0.4.30', jaxlibVersion: '0.4.30' }),
      });
      assert.strictEqual(availableToolchain.jax?.available, true);
      assert.strictEqual(availableToolchain.jax?.version, '0.4.30');
      assert.strictEqual(availableToolchain.jax?.jaxlibVersion, '0.4.30');
      assert.strictEqual(
        availableToolchain.limitations.some((l) => l.includes('JAX is not installed')),
        false
      );

      const missingToolchain = await detectPythonToolchain({
        rootPath,
        configuredPythonPath: fakePython,
        runProcessFn: async () => makeProbeResult({ available: false }),
      });
      assert.strictEqual(missingToolchain.jax?.available, false);
      assert.ok(missingToolchain.jax?.installHint?.includes('pip install jax'));
      assert.ok(missingToolchain.limitations.some((l) => l.includes('JAX is not installed')));

      const cppToolchain = await detectCppToolchain({ rootPath });
      const report = buildDependencyHealthReport({
        pythonToolchain: availableToolchain,
        cppToolchain,
        pdfRenderer: null,
        trustedWorkspace: true,
      });
      const jaxItem = report.items.find((item) => item.id === 'jax');
      assert.strictEqual(jaxItem?.status, 'available');
      assert.ok(jaxItem?.detail.includes('JAX v0.4.30'));
      assert.ok(jaxItem?.detail.includes('jaxlib v0.4.30'));
    });

    it('resolves JAX from a fallback Python interpreter when the primary lacks it', async function () {
      this.timeout(20000);
      const { rootPath } = await makeWorkspace();
      const primaryCommand = process.platform === 'win32' ? 'python' : 'python3';
      const fallbackCommand = process.platform === 'win32' ? 'python3' : 'python';
      const primaryExe = path.join(rootPath, 'primary-python.exe');
      const fallbackExe = path.join(rootPath, 'fallback-python.exe');

      const toolchain = await detectPythonToolchain({
        rootPath,
        untrustedWorkspace: true,
        runProcessFn: async (command: string) => {
          if (command === primaryCommand) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                version: '3.12.1',
                executable: primaryExe,
                radon: { available: false },
                scalene: { available: false },
                jax: { available: false },
              }),
              stderr: '',
              timedOut: false,
              cancelled: false,
              truncated: false,
              durationMs: 0,
            };
          }
          if (command === fallbackCommand) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                version: '3.12.2',
                executable: fallbackExe,
                radon: { available: false },
                scalene: { available: false },
                jax: { available: true, version: '0.4.31', jaxlibVersion: '0.4.31' },
              }),
              stderr: '',
              timedOut: false,
              cancelled: false,
              truncated: false,
              durationMs: 0,
            };
          }
          return {
            exitCode: 1,
            stdout: '',
            stderr: '',
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 0,
          };
        },
      });

      assert.strictEqual(toolchain.jax?.available, true);
      assert.strictEqual(toolchain.jax?.version, '0.4.31');
      assert.ok(toolchain.jax?.reason?.includes('Resolved from fallback Python'));
    });
  });

  describe('missing dependencies and benchmarking behavior', () => {
    it('returns actionable missing-dependency messages without a benchmark when JAX is unavailable', async function () {
      this.timeout(30000);
      const { rootPath, targetFile } = await makeWorkspace();
      const { toolchain, enriched, sourceText } = await analyzeWorkspace(rootPath, targetFile);
      const finding = findJaxFinding(enriched, 'scale_and_shift');
      const missingToolchain = withMissingJax(toolchain);
      const installHint = missingToolchain.jax!.installHint!;

      const result = await runJaxOptimizationBenchmark({
        rootPath,
        finding,
        toolchain: missingToolchain,
        runs: 1,
        warmupRuns: 0,
        extensionPath: projectRoot,
      });

      assert.strictEqual(result.correctnessStatus, 'inconclusive');
      assert.strictEqual(result.benchmark, undefined);
      assert.strictEqual(result.entry.correctnessStatus, 'inconclusive');
      assert.strictEqual(result.entry.benchmark, undefined);
      assert.ok(result.correctnessDetails.includes('JAX'));
      assert.ok(result.correctnessDetails.includes(installHint));
      assert.ok(result.limitations.some((l) => l.includes('Static JAX previews remain available')));
      assert.ok(result.error?.includes('pip install jax'));
      assert.strictEqual(fs.readFileSync(targetFile, 'utf8'), sourceText);

      const batch = await benchmarkOptimizationBatch({
        rootPath,
        findings: enriched,
        targetFindingIds: [finding.id],
        toolchain: missingToolchain,
        runs: 1,
        warmupRuns: 0,
        extensionPath: projectRoot,
      });
      assert.strictEqual(batch.summary.totalEvaluated, 1);
      assert.strictEqual(batch.summary.inconclusiveCount, 1);
      assert.strictEqual(batch.summary.passedCount, 0);
      assert.strictEqual(batch.summary.improvedCount, 0);
      assert.strictEqual(batch.summary.entries[0].jax?.requiresDependency, 'jax');
      const updated = batch.updatedFindings.find((f) => f.id === finding.id);
      assert.strictEqual(updated?.optimization?.correctnessStatus, 'inconclusive');
      assert.strictEqual(updated?.optimization?.benchmark, undefined);

      const report = buildOptimizationComparisonReport({
        scanSummary: makeScanSummary(rootPath),
        benchmarkSummary: batch.summary,
        findings: batch.updatedFindings,
      });
      const html = renderOptimizationComparisonReportHtml(report);
      assert.ok(html.includes('badge-jax'));
      assert.ok(html.includes('INCONCLUSIVE'));
      assert.ok(html.includes('pip install jax'));
      assert.ok(html.includes('JAX Benchmarked'));
      assert.ok(html.includes('first optimized call') || html.includes('JAX'));
    });

    it('reports missing JAX from the Python runner when toolchain jax status was not probed', async function () {
      const { rootPath, targetFile } = await makeWorkspace();
      const { toolchain, enriched } = await analyzeWorkspace(rootPath, targetFile);
      if (toolchain.jax?.available) {
        this.skip();
        return;
      }
      const finding = findJaxFinding(enriched, 'scale_and_shift');
      const legacyToolchain: PythonToolchainStatus = { ...toolchain };
      delete (legacyToolchain as { jax?: unknown }).jax;

      const result = await runJaxOptimizationBenchmark({
        rootPath,
        finding,
        toolchain: legacyToolchain,
        runs: 1,
        warmupRuns: 0,
        extensionPath: projectRoot,
      });

      assert.strictEqual(result.correctnessStatus, 'inconclusive');
      assert.strictEqual(result.benchmark, undefined);
      assert.match(result.correctnessDetails, /JAX is not installed|No module named 'jax'/);
      assert.ok(result.correctnessDetails.includes('Install command:'));
      assert.ok(result.correctnessDetails.includes('pip install jax'));
      assert.ok(result.limitations.some((l) => l.includes('JAX package is required')));
    });
  });

  describe('reports integration', () => {
    it('includes JAX suitability analysis and badges in Reports A and B', async function () {
      this.timeout(30000);
      const { rootPath, targetFile } = await makeWorkspace();
      const { toolchain, raw, normalized, enriched } = await analyzeWorkspace(rootPath, targetFile);
      const missingToolchain = withMissingJax(toolchain);
      const scanSummary = makeScanSummary(rootPath);
      const jaxAnalysis = {
        candidatesCount: normalized.findings.length,
        unsuitable: normalized.diagnostics,
        limitations: raw.limitations,
        jaxAvailable: false,
      };
      const analysisSummary: StaticAnalysisSummary = {
        analyzedAt: '2026-12-15T00:00:00.000Z',
        durationMs: 15,
        filesAnalyzed: 1,
        functionsAnalyzed: 14,
        classesFound: 0,
        complexityDistribution: { 'O(n) / Linear': 5 },
        highPriorityCount: 0,
        cpuConcernsCount: 0,
        memoryConcernsCount: 0,
        optimizationOpportunitiesCount: enriched.length,
        functions: [],
        parseErrors: [],
        limitations: raw.limitations,
        jaxAnalysis,
      };

      const preReport = buildPreExecutionReport({
        scanSummary,
        analysisSummary,
        findings: enriched,
        toolchain: missingToolchain,
      });
      assert.strictEqual(preReport.jaxAnalysis?.candidatesCount, 4);
      assert.ok(preReport.toolStatus.jaxInstallHint?.includes('pip install jax'));
      const preHtml = renderPreExecutionReportHtml(preReport);
      assert.ok(preHtml.includes('JAX Numerical Acceleration Analysis (Optional)'));
      assert.ok(preHtml.includes('Not installed (optional)'));
      assert.ok(preHtml.includes('Install hint:'));
      assert.ok(preHtml.includes('conditional_scale'));
      assert.ok(preHtml.includes('badge-jax'));
      assert.ok(preHtml.includes('JAX elementwise-vmap'));
      assert.ok(preHtml.includes('Requires optional'));
      assert.ok(preHtml.includes('helper'));

      const profilingSummary: RuntimeProfilingSummary = {
        profiledAt: '2026-12-15T00:01:00.000Z',
        durationMs: 20,
        entryFile: targetFile,
        entryRelativePath: 'jax_numerics.py',
        profilerMode: 'builtin',
        totalRunTimeMs: 12,
        confirmedBottlenecksCount: 0,
        runtimeOnlyCount: 0,
        functions: [],
        environment: {
          os: 'test-os',
          runtimeOrCompilerVersion: 'Python 3.12',
          inputDescription: 'fixture',
          profilerTool: 'cProfile',
          toolVersion: '1.0',
          limitations: [],
        },
        limitations: [],
      };
      const postReport = buildPostExecutionReport({
        scanSummary,
        profilingSummary,
        findings: enriched,
      });
      assert.strictEqual(postReport.optimizationRecommendations.length, 4);
      assert.ok(postReport.optimizationRecommendations.every((r) => r.jax?.requiresDependency === 'jax'));
      const postHtml = renderPostExecutionReportHtml(postReport);
      assert.ok(postHtml.includes('badge-jax'));
      assert.ok(postHtml.includes('JAX reduction-vmap'));
    });

    it('renders JAX compile accounting, synchronization, verification tolerance, and device notes in Report C', async function () {
      this.timeout(30000);
      const { rootPath, targetFile } = await makeWorkspace();
      const { enriched } = await analyzeWorkspace(rootPath, targetFile);
      const finding = findJaxFinding(enriched, 'scale_and_shift');
      const environment = {
        os: 'test-os',
        runtimeOrCompilerVersion: 'Python 3.12; JAX 0.4.30; jaxlib 0.4.30',
        inputDescription: 'synthetic report rendering input',
        profilerTool: 'costlens-jax-runner',
        toolVersion: '1.0',
        limitations: ['Synthetic report rendering data.'],
      };
      const metrics = buildBenchmarkMetricsFromSamples({
        runs: 3,
        warmupRuns: 1,
        originalSamplesMs: [10.0, 11.0, 10.5],
        optimizedSamplesMs: [1.0, 1.1, 1.05],
        environment,
      });
      metrics.jax = {
        transformationKind: 'elementwise-vmap',
        jitCompileTimeMs: 420.5,
        firstOptimizedCallMs: 425.0,
        syncStrategy: 'jax.block_until_ready',
        verificationCases: 3,
        toleranceRtol: 1e-4,
        toleranceAtol: 1e-5,
        benchmarkSize: 100000,
        jaxVersion: '0.4.30',
        jaxlibVersion: '0.4.30',
        x64Enabled: false,
        devices: ['cpu'],
      };
      const entry = {
        findingId: finding.id,
        filePath: finding.filePath,
        relativePath: finding.relativePath,
        functionName: finding.functionName,
        ruleId: finding.optimization!.ruleId,
        optimizationTitle: finding.optimization!.title,
        category: finding.optimization!.category,
        evidenceSource: finding.optimization!.evidenceSource,
        correctnessStatus: 'passed' as const,
        correctnessDetails: 'Equivalence verified across 3 auto-generated numeric input case(s).',
        benchmark: metrics,
        jax: finding.optimization!.jax,
      };
      const benchmarkSummary: BenchmarkRunSummary = {
        benchmarkedAt: '2026-12-15T00:02:00.000Z',
        durationMs: 1000,
        runs: 3,
        warmupRuns: 1,
        totalEvaluated: 1,
        passedCount: 1,
        failedCount: 0,
        inconclusiveCount: 0,
        improvedCount: 1,
        regressedCount: 0,
        entries: [entry],
        environment,
        limitations: environment.limitations,
      };
      const report = buildOptimizationComparisonReport({
        scanSummary: makeScanSummary(rootPath),
        benchmarkSummary,
        findings: enriched,
      });
      assert.strictEqual(report.summary.jaxBenchmarkedCount, 1);

      const html = renderOptimizationComparisonReportHtml(report);
      assert.ok(html.includes('JAX Benchmarked'));
      assert.ok(html.includes('badge-jax'));
      assert.ok(html.includes('JIT compile est.'));
      assert.ok(html.includes('excluded from steady-state'));
      assert.ok(html.includes('sync: jax.block_until_ready'));
      assert.ok(html.includes('benchmark size 100000'));
      assert.ok(html.includes('3 verification case(s)'));
      assert.ok(html.includes('tolerance rtol=0.0001, atol=0.00001'));
      assert.ok(html.includes('x64 disabled (float32/int32)'));
      assert.ok(html.includes('devices: cpu'));
      assert.ok(html.includes('JAX device buffers are not captured by tracemalloc'));
      assert.ok(html.includes('JAX candidates:'));
      assert.ok(html.includes(finding.functionName!));
      assert.ok(html.includes(finding.relativePath));
    });
  });

  describe('runtime verification and benchmarking (requires JAX)', () => {
    it('verifies equivalence, benchmarks with JIT compile accounting, and integrates into Report C', async function () {
      this.timeout(120000);
      const { rootPath, targetFile } = await makeWorkspace();
      const { toolchain, enriched, sourceText } = await analyzeWorkspace(rootPath, targetFile);
      if (!toolchain.jax?.available) {
        this.skip();
        return;
      }
      const scale = findJaxFinding(enriched, 'scale_and_shift');
      const sumSquares = findJaxFinding(enriched, 'sum_squares');

      const result = await runJaxOptimizationBenchmark({
        rootPath,
        finding: scale,
        toolchain,
        runs: 3,
        warmupRuns: 1,
        seed: 424242,
        verifySizes: [1, 8],
        benchmarkSize: 20000,
        extensionPath: projectRoot,
      });

      assert.strictEqual(result.correctnessStatus, 'passed', result.correctnessDetails);
      assert.ok(result.correctnessDetails.includes('Equivalence verified across 2/2'));
      assert.ok(result.candidateCode?.includes('@jax.jit'));
      assert.ok(result.candidateCode?.includes('jax.vmap'));
      assert.ok(result.candidateCode?.includes('import jax, jax.numpy as jnp'));
      assert.strictEqual(fs.readFileSync(targetFile, 'utf8'), sourceText);
      assert.ok(result.benchmark, 'passed JAX candidate should include benchmark metrics');
      const metrics = result.benchmark!;
      assert.strictEqual(metrics.runs, 3);
      assert.strictEqual(metrics.warmupRuns, 1);
      assert.strictEqual(metrics.originalSamplesMs?.length, 3);
      assert.strictEqual(metrics.optimizedSamplesMs?.length, 3);
      assert.ok(metrics.originalMedianMs > 0);
      assert.ok(metrics.optimizedMedianMs > 0);
      assert.ok(typeof metrics.speedupFactor === 'number' && Number.isFinite(metrics.speedupFactor));
      assert.ok(metrics.jax, 'benchmark metrics should include JAX details');
      assert.strictEqual(metrics.jax?.transformationKind, 'elementwise-vmap');
      assert.ok(typeof metrics.jax?.firstOptimizedCallMs === 'number' && metrics.jax!.firstOptimizedCallMs! > 0);
      assert.ok(typeof metrics.jax?.jitCompileTimeMs === 'number' && metrics.jax!.jitCompileTimeMs! >= 0);
      assert.ok(metrics.jax?.syncStrategy?.includes('block_until_ready'));
      assert.strictEqual(metrics.jax?.verificationCases, 2);
      assert.strictEqual(metrics.jax?.toleranceRtol, 1e-4);
      assert.strictEqual(metrics.jax?.toleranceAtol, 1e-5);
      assert.strictEqual(metrics.jax?.benchmarkSize, 20000);
      assert.ok(metrics.jax?.jaxVersion);
      assert.ok(Array.isArray(metrics.jax?.devices) && metrics.jax!.devices!.length > 0);
      assert.ok(result.environment.runtimeOrCompilerVersion.includes('JAX'));
      assert.strictEqual(result.environment.profilerTool, 'costlens-jax-runner');
      assert.strictEqual(result.entry.jax?.requiresDependency, 'jax');
      assert.strictEqual(result.entry.benchmark?.jax?.syncStrategy, metrics.jax?.syncStrategy);

      const reductionResult = await runJaxOptimizationBenchmark({
        rootPath,
        finding: sumSquares,
        toolchain,
        runs: 2,
        warmupRuns: 1,
        seed: 515151,
        verifySizes: [2, 16],
        benchmarkSize: 10000,
        extensionPath: projectRoot,
      });
      assert.strictEqual(reductionResult.correctnessStatus, 'passed', reductionResult.correctnessDetails);
      assert.ok(reductionResult.benchmark);
      assert.strictEqual(reductionResult.benchmark!.jax?.transformationKind, 'reduction-vmap');
      assert.ok(typeof reductionResult.benchmark!.speedupFactor === 'number');
      assert.ok(reductionResult.candidateCode?.includes('jnp.sum'));

      const batch = await benchmarkOptimizationBatch({
        rootPath,
        findings: enriched,
        targetFindingIds: [scale.id],
        toolchain,
        runs: 2,
        warmupRuns: 1,
        extensionPath: projectRoot,
      });
      assert.strictEqual(batch.summary.totalEvaluated, 1);
      assert.strictEqual(batch.summary.passedCount, 1);
      assert.strictEqual(batch.summary.entries[0].correctnessStatus, 'passed');
      const updated = batch.updatedFindings.find((f) => f.id === scale.id);
      assert.strictEqual(updated?.optimization?.correctnessStatus, 'passed');
      assert.ok(updated?.optimization?.benchmark?.jax);

      const report = buildOptimizationComparisonReport({
        scanSummary: makeScanSummary(rootPath),
        benchmarkSummary: batch.summary,
        findings: batch.updatedFindings,
      });
      assert.strictEqual(report.summary.jaxBenchmarkedCount, 1);
      const html = renderOptimizationComparisonReportHtml(report);
      assert.ok(html.includes('JAX Benchmarked'));
      assert.ok(html.includes('PASSED'));
      assert.ok(html.includes('JIT compile est.'));
      assert.ok(html.includes('excluded from steady-state'));
      assert.ok(html.includes('JAX candidates:'));
      assert.ok(html.includes(`${batch.summary.entries[0].benchmark!.speedupFactor!.toFixed(2)}x`));
    });

    it('fails equivalence verification for a tampered candidate and blocks benchmark/apply', async function () {
      this.timeout(120000);
      const { rootPath, targetFile } = await makeWorkspace();
      const { toolchain, enriched, sourceText } = await analyzeWorkspace(rootPath, targetFile);
      if (!toolchain.jax?.available) {
        this.skip();
        return;
      }
      const originalFinding = findJaxFinding(enriched, 'scale_and_shift');
      const originalPreview = originalFinding.optimization!.editPreview!;
      const tamperedPreviewSnippet = originalPreview.suggestedSnippet.replace(/\+ shift/g, '+ 0.0');
      assert.notStrictEqual(tamperedPreviewSnippet, originalPreview.suggestedSnippet);
      const tamperedFinding: CostFinding = {
        ...originalFinding,
        jaxTransform: {
          ...originalFinding.jaxTransform!,
          suggestedSnippet: tamperedPreviewSnippet,
        },
        optimization: {
          ...originalFinding.optimization!,
          editPreview: {
            ...originalPreview,
            suggestedSnippet: tamperedPreviewSnippet,
          },
        },
      };

      const result = await runJaxOptimizationBenchmark({
        rootPath,
        finding: tamperedFinding,
        toolchain,
        runs: 2,
        warmupRuns: 0,
        seed: 777,
        verifySizes: [2, 8],
        benchmarkSize: 5000,
        extensionPath: projectRoot,
      });
      assert.strictEqual(result.correctnessStatus, 'failed');
      assert.ok(result.correctnessDetails.includes('FAILED'));
      assert.match(result.correctnessDetails, /max abs diff|mismatch|tolerance/i);
      assert.strictEqual(result.benchmark, undefined);
      assert.strictEqual(result.entry.correctnessStatus, 'failed');
      assert.strictEqual(result.entry.benchmark, undefined);
      assert.ok(result.entry.jax?.requiresDependency === 'jax');
      assert.ok(result.candidateCode?.includes('+ 0.0'));
      assert.strictEqual(fs.readFileSync(targetFile, 'utf8'), sourceText);

      const batch = await benchmarkOptimizationBatch({
        rootPath,
        findings: [tamperedFinding],
        targetFindingIds: [tamperedFinding.id],
        toolchain,
        runs: 1,
        warmupRuns: 0,
        extensionPath: projectRoot,
      });
      assert.strictEqual(batch.summary.failedCount, 1);
      assert.strictEqual(batch.summary.passedCount, 0);
      assert.strictEqual(batch.summary.improvedCount, 0);
      assert.strictEqual(batch.summary.entries[0].benchmark, undefined);
      assert.strictEqual(batch.updatedFindings[0].optimization?.correctnessStatus, 'failed');
      assert.strictEqual(batch.updatedFindings[0].optimization?.benchmark, undefined);
      const report = buildOptimizationComparisonReport({
        scanSummary: makeScanSummary(rootPath),
        benchmarkSummary: batch.summary,
        findings: batch.updatedFindings,
      });
      const html = renderOptimizationComparisonReportHtml(report);
      assert.ok(html.includes('FAILED'));
      assert.ok(html.includes('Blocked (failed)'));
    });
  });
});
