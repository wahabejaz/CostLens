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
  renderPostExecutionReportHtml,
  renderPreExecutionReportHtml,
} from '../../src/reporting/htmlExporter';
import { discoverPdfRenderer, exportHtmlToPdf } from '../../src/reporting/pdfExporter';
import {
  buildPostExecutionReport,
  buildPreExecutionReport,
} from '../../src/reporting/reportBuilder';

describe('Pre-Execution Cost Report (Phase 2)', () => {
  it('builds Pre-Execution Report labeled as static estimate and escapes HTML safely', () => {
    const scanSummary: ProjectScanSummary = {
      projectName: 'Demo<script>alert(1)</script>',
      rootPath: '/demo',
      languageMode: 'python',
      scannedAt: '2026-12-05T00:00:00.000Z',
      durationMs: 15,
      totalFilesScanned: 2,
      totalLinesOfCode: 100,
      pythonFileCount: 2,
      cppFileCount: 0,
      files: [],
      detectedConfigs: [],
      dependencies: [],
      skippedFiles: [],
      excludedCount: 0,
      cancelled: false,
    };

    const findings: CostFinding[] = [
      {
        id: 'f-1',
        language: 'python',
        filePath: '/demo/app.py',
        relativePath: 'app.py',
        functionName: 'slow_fn',
        range: { start: { line: 4, column: 1 }, end: { line: 9, column: 1 } },
        category: 'nested-loop',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Nested loop (depth 2)',
        explanation: 'Loop nesting depth 2.',
        rationale: 'Scales quadratically.',
        suggestedImprovement: 'Use a dict index.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(n^2)',
          loopNestingDepth: 2,
          confidence: 'medium',
          confidenceReason: 'Dynamic loop bounds',
        },
      },
    ];

    const analysisSummary: StaticAnalysisSummary = {
      analyzedAt: '2026-12-05T00:00:01.000Z',
      durationMs: 42,
      filesAnalyzed: 2,
      functionsAnalyzed: 3,
      classesFound: 0,
      complexityDistribution: { 'O(n^2) / Quadratic': 1, 'O(1) / Constant': 2 },
      highPriorityCount: 1,
      cpuConcernsCount: 1,
      memoryConcernsCount: 0,
      optimizationOpportunitiesCount: 1,
      functions: [
        {
          language: 'python',
          filePath: '/demo/app.py',
          relativePath: 'app.py',
          name: 'slow_fn',
          qualifiedName: 'slow_fn',
          range: { start: { line: 4, column: 1 }, end: { line: 9, column: 1 } },
          loopCount: 2,
          maxLoopDepth: 2,
          conditionalCount: 0,
          callCount: 0,
          isRecursive: false,
          estimatedTimeComplexity: 'O(n^2)',
          estimatedSpaceComplexity: 'O(1)',
          confidence: 'medium',
          confidenceReason: 'Dynamic bounds',
        },
      ],
      parseErrors: [],
      limitations: ['Radon not installed.'],
    };

    const report = buildPreExecutionReport({
      scanSummary,
      analysisSummary,
      findings,
    });

    assert.strictEqual(report.reportType, 'pre-execution');
    assert.ok(report.label.includes('Static Estimate'));
    assert.strictEqual(report.potentiallyExpensiveFunctions.length, 1);
    assert.strictEqual(report.highPriorityFindings.length, 1);

    const html = renderPreExecutionReportHtml(report, { includeExportButton: false });
    assert.ok(html.includes('Static Estimate (Pre-Execution'));
    assert.ok(html.includes('slow_fn'));
    assert.strictEqual(html.includes('<script>alert(1)</script>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('builds Post-Execution Report (Report B) with environment metadata and HTML escaping', () => {
    const scanSummary: ProjectScanSummary = {
      projectName: 'DemoApp',
      rootPath: '/demo',
      languageMode: 'python',
      scannedAt: '2026-12-05T00:00:00.000Z',
      durationMs: 15,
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

    const environment = {
      os: 'Windows 11 <x64>',
      runtimeOrCompilerVersion: 'Python 3.12.0',
      inputDescription: 'app.py --n 100',
      profilerTool: 'cProfile+tracemalloc',
      toolVersion: 'Python 3.12.0 stdlib',
      limitations: ['tracemalloc tracks Python allocations only.'],
    };

    const profilingSummary: RuntimeProfilingSummary = {
      profiledAt: '2026-12-05T00:05:00.000Z',
      durationMs: 180,
      entryFile: '/demo/app.py',
      entryRelativePath: 'app.py',
      profilerMode: 'auto',
      totalRunTimeMs: 120.5,
      peakMemoryBytes: 2 * 1024 * 1024,
      confirmedBottlenecksCount: 1,
      runtimeOnlyCount: 0,
      functions: [
        {
          language: 'python',
          filePath: '/demo/app.py',
          relativePath: 'app.py',
          name: 'slow_fn',
          qualifiedName: 'slow_fn',
          range: { start: { line: 4, column: 1 }, end: { line: 9, column: 1 } },
          selfTimeMs: 95.0,
          totalTimeMs: 95.0,
          cpuPercent: 78.8,
          allocatedBytes: 1024 * 512,
          callCount: 10,
          confirmedBottleneck: true,
          sourceProfiler: 'cProfile+tracemalloc',
        },
      ],
      environment,
      limitations: ['Scalene not installed; fell back to cProfile+tracemalloc.'],
    };

    const findings: CostFinding[] = [
      {
        id: 'f-1',
        language: 'python',
        filePath: '/demo/app.py',
        relativePath: 'app.py',
        functionName: 'slow_fn',
        range: { start: { line: 4, column: 1 }, end: { line: 9, column: 1 } },
        category: 'nested-loop',
        severity: 'high',
        sourceTool: 'python-ast',
        title: 'Nested loop',
        explanation: 'Loop depth 2.',
        rationale: 'O(n^2).',
        suggestedImprovement: 'Use a set.',
        staticMetrics: {
          isEstimate: true,
          timeComplexity: 'O(n^2)',
          confidence: 'medium',
          confidenceReason: 'Loop depth 2',
        },
        runtimeMetrics: {
          confirmedBottleneck: true,
          selfTimeMs: 95.0,
          totalTimeMs: 95.0,
          cpuPercent: 78.8,
          allocatedBytes: 1024 * 512,
          callCount: 10,
          environment,
        },
        correlation: {
          status: 'confirmed',
          explanation: 'Confirmed at runtime: 95.00 ms (78.8% CPU).',
        },
      },
    ];

    const report = buildPostExecutionReport({
      scanSummary,
      profilingSummary,
      findings,
    });

    assert.strictEqual(report.reportType, 'post-execution');
    assert.ok(report.label.includes('Measured Runtime Profile'));
    assert.strictEqual(report.confirmedBottlenecks.length, 1);
    assert.strictEqual(report.correlationSummary.confirmedCount, 1);

    const html = renderPostExecutionReportHtml(report, { includeExportButton: false });
    assert.ok(html.includes('Post-Execution Cost Report'));
    assert.ok(html.includes('cProfile+tracemalloc'));
    assert.ok(html.includes('Windows 11 &lt;x64&gt;'));
    assert.ok(html.includes('95.00 ms'));
  });

  it('handles PDF exporter timeout, non-zero exit, valid PDF creation, isolated user-data-dir, and temp cleanup deterministically', async () => {
    const tmpStageParent = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-pdf-mock-parent-'));
    const outDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-pdf-out-'));
    const fakeRenderer = {
      kind: 'chromium' as const,
      command: 'mock-chromium',
      displayName: 'Mock Chromium',
    };
    try {
      // 1. Timeout cleans up temp directory cleanly
      const timeoutRes = await exportHtmlToPdf({
        htmlContent: '<html><body>Timeout Test</body></html>',
        outputPdfPath: path.join(outDir, 'timeout.pdf'),
        renderer: fakeRenderer,
        timeoutMs: 5000,
        tempRootDir: tmpStageParent,
        runProcessFn: async () => ({
          stdout: '',
          stderr: '',
          exitCode: null,
          timedOut: true,
          cancelled: false,
          truncated: false,
          durationMs: 5000,
        }),
      });
      assert.strictEqual(timeoutRes.ok, false);
      assert.ok(timeoutRes.reason?.includes('timed out'));
      assert.deepStrictEqual(await fs.promises.readdir(tmpStageParent), []);

      // 2. Non-zero exit cleans up temp directory cleanly
      const failRes = await exportHtmlToPdf({
        htmlContent: '<html><body>Fail Test</body></html>',
        outputPdfPath: path.join(outDir, 'fail.pdf'),
        renderer: fakeRenderer,
        tempRootDir: tmpStageParent,
        runProcessFn: async () => ({
          stdout: '',
          stderr: 'Renderer crashed',
          exitCode: 1,
          timedOut: false,
          cancelled: false,
          truncated: false,
          durationMs: 25,
        }),
      });
      assert.strictEqual(failRes.ok, false);
      assert.strictEqual(failRes.reason, 'Renderer crashed');
      assert.deepStrictEqual(await fs.promises.readdir(tmpStageParent), []);

      // 3. Valid PDF creation uses isolated --user-data-dir, verifies %PDF-, copies output, and cleans temp stage
      let capturedArgs: readonly string[] = [];
      const validOutPath = path.join(outDir, 'valid.pdf');
      const okRes = await exportHtmlToPdf({
        htmlContent: '<html><body>Valid Report</body></html>',
        outputPdfPath: validOutPath,
        renderer: fakeRenderer,
        tempRootDir: tmpStageParent,
        runProcessFn: async (_cmd, args) => {
          capturedArgs = args;
          const pdfArg = args.find((a) => a.startsWith('--print-to-pdf='));
          assert.ok(pdfArg);
          const targetPdf = pdfArg.slice('--print-to-pdf='.length);
          await fs.promises.writeFile(targetPdf, Buffer.from('%PDF-1.4\n%%EOF\n', 'ascii'));
          return {
            stdout: '',
            stderr: '',
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            truncated: false,
            durationMs: 50,
          };
        },
      });
      assert.strictEqual(okRes.ok, true, okRes.reason);
      assert.ok(capturedArgs.includes('--headless'));
      assert.ok(
        capturedArgs.some((a) => a.startsWith(`--user-data-dir=${tmpStageParent}`)),
        'Chromium invocation must use an isolated --user-data-dir inside the temporary directory'
      );
      const written = await fs.promises.readFile(validOutPath);
      assert.ok(written.subarray(0, 5).toString('ascii').startsWith('%PDF-'));
      assert.deepStrictEqual(await fs.promises.readdir(tmpStageParent), []);
    } finally {
      await fs.promises.rm(tmpStageParent, { recursive: true, force: true });
      await fs.promises.rm(outDir, { recursive: true, force: true });
    }
  });

  it('includes print CSS and Export PDF controls and exports valid PDF when a headless renderer exists', async function () {
    this.timeout(30000);
    const scanSummary: ProjectScanSummary = {
      projectName: 'PdfExportTest',
      rootPath: '/demo',
      languageMode: 'python',
      scannedAt: '2026-12-08T00:00:00.000Z',
      durationMs: 10,
      totalFilesScanned: 1,
      totalLinesOfCode: 20,
      pythonFileCount: 1,
      cppFileCount: 0,
      files: [],
      detectedConfigs: [],
      dependencies: [],
      skippedFiles: [],
      excludedCount: 0,
      cancelled: false,
    };
    const analysisSummary: StaticAnalysisSummary = {
      analyzedAt: '2026-12-08T00:00:01.000Z',
      durationMs: 12,
      filesAnalyzed: 1,
      functionsAnalyzed: 1,
      classesFound: 0,
      complexityDistribution: { 'O(1) / Constant': 1 },
      highPriorityCount: 0,
      cpuConcernsCount: 0,
      memoryConcernsCount: 0,
      optimizationOpportunitiesCount: 0,
      functions: [],
      parseErrors: [],
      limitations: [],
    };
    const report = buildPreExecutionReport({ scanSummary, analysisSummary, findings: [] });
    const webHtml = renderPreExecutionReportHtml(report, { includeExportButton: true });
    assert.ok(webHtml.includes('@media print'));
    assert.ok(webHtml.includes('id="exportPdfBtn"'));

    const standaloneHtml = renderPreExecutionReportHtml(report, { includeExportButton: false });
    assert.ok(standaloneHtml.includes('@media print'));
    assert.strictEqual(standaloneHtml.includes('id="exportPdfBtn"'), false);

    // Explicit missing-renderer fallback check
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-pdf-test-'));
    try {
      const noRendererRes = await exportHtmlToPdf({
        htmlContent: standaloneHtml,
        outputPdfPath: path.join(tmpDir, 'missing.pdf'),
        renderer: null,
      });
      assert.strictEqual(noRendererRes.ok, false);
      assert.ok(noRendererRes.installHint?.includes('Edge'));

      const detected = await discoverPdfRenderer();
      if (detected) {
        const outPdf = path.join(tmpDir, 'costlens-report.pdf');
        const pdfRes = await exportHtmlToPdf({
          htmlContent: standaloneHtml,
          outputPdfPath: outPdf,
          renderer: detected,
          timeoutMs: 12000,
        });
        if (!pdfRes.ok && /timed out/i.test(pdfRes.reason ?? '')) {
          // Restricted/sandboxed environments can block headless Chromium IPC; deterministic mocked coverage runs above
          this.skip();
        }
        assert.strictEqual(pdfRes.ok, true, pdfRes.reason);
        const bytes = await fs.promises.readFile(outPdf);
        assert.ok(bytes.subarray(0, 5).toString('ascii').startsWith('%PDF-'));
      }
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
