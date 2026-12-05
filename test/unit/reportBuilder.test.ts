import * as assert from 'assert';
import { CostFinding, ProjectScanSummary, StaticAnalysisSummary } from '../../src/core/findings';
import { renderPreExecutionReportHtml } from '../../src/reporting/htmlExporter';
import { buildPreExecutionReport } from '../../src/reporting/reportBuilder';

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
});
