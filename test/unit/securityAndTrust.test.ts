import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildDependencyHealthReport,
  CppToolchainStatus,
  detectCppToolchain,
  detectPythonToolchain,
  PythonToolchainStatus,
} from '../../src/integrations/toolManager';
import { ProcessRunResult } from '../../src/security/processRunner';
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
import { WorkspaceStateStore } from '../../src/utils/workspaceState';

describe('Security, Trust, CSP, Concurrency & Dependency Health', () => {
  it('enforces Webview Content-Security-Policy with unique script nonces and strips scripts from standalone exports', () => {
    const scanSummary = {
      projectName: 'SecurityDemo',
      rootPath: '/demo',
      languageMode: 'python' as const,
      scannedAt: '2026-12-14T00:00:00.000Z',
      durationMs: 5,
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

    const reportA = buildPreExecutionReport({
      scanSummary,
      analysisSummary: {
        analyzedAt: '2026-12-14T00:00:01.000Z',
        durationMs: 10,
        filesAnalyzed: 1,
        functionsAnalyzed: 1,
        classesFound: 0,
        complexityDistribution: { 'O(1)': 1 },
        highPriorityCount: 0,
        cpuConcernsCount: 0,
        memoryConcernsCount: 0,
        optimizationOpportunitiesCount: 0,
        functions: [],
        parseErrors: [],
        limitations: [],
      },
      findings: [],
    });

    const webHtmlA = renderPreExecutionReportHtml(reportA, { includeExportButton: true });
    assert.ok(webHtmlA.includes('http-equiv="Content-Security-Policy"'));
    assert.ok(/default-src 'none'/.test(webHtmlA));
    const nonceMatch = /script-src 'nonce-([a-f0-9]+)'/.exec(webHtmlA);
    assert.ok(nonceMatch, 'Webview HTML should declare nonce-gated script-src');
    assert.ok(webHtmlA.includes(`<script nonce="${nonceMatch![1]}">`));

    const standaloneHtmlA = renderPreExecutionReportHtml(reportA, { includeExportButton: false });
    assert.ok(standaloneHtmlA.includes('http-equiv="Content-Security-Policy"'));
    assert.strictEqual(/script-src/.test(standaloneHtmlA), false);
    assert.strictEqual(standaloneHtmlA.includes('<script'), false);

    const env = {
      os: 'Windows 11',
      runtimeOrCompilerVersion: 'Python 3.12',
      inputDescription: 'main.py',
      profilerTool: 'cProfile+tracemalloc',
      toolVersion: 'stdlib',
      limitations: [],
    };
    const reportB = buildPostExecutionReport({
      scanSummary,
      profilingSummary: {
        profiledAt: '2026-12-14T00:00:02.000Z',
        durationMs: 20,
        entryFile: '/demo/main.py',
        entryRelativePath: 'main.py',
        profilerMode: 'builtin',
        totalRunTimeMs: 10,
        confirmedBottlenecksCount: 0,
        runtimeOnlyCount: 0,
        functions: [],
        environment: env,
        limitations: [],
      },
      findings: [],
    });
    const webHtmlB = renderPostExecutionReportHtml(reportB, { includeExportButton: true });
    assert.ok(/script-src 'nonce-[a-f0-9]+'/.test(webHtmlB));

    const reportC = buildOptimizationComparisonReport({
      scanSummary,
      benchmarkSummary: {
        benchmarkedAt: '2026-12-14T00:00:03.000Z',
        durationMs: 20,
        runs: 3,
        warmupRuns: 1,
        totalEvaluated: 0,
        passedCount: 0,
        failedCount: 0,
        inconclusiveCount: 0,
        improvedCount: 0,
        regressedCount: 0,
        entries: [],
        environment: env,
        limitations: [],
      },
      findings: [],
    });
    const webHtmlC = renderOptimizationComparisonReportHtml(reportC, { includeExportButton: true });
    assert.ok(/script-src 'nonce-[a-f0-9]+'/.test(webHtmlC));
  });

  it('tracks active operations on WorkspaceStateStore and resets cleanly on analysis cancellation', () => {
    const store = new WorkspaceStateStore();
    assert.strictEqual(store.isOperationInProgress(), undefined);

    store.setScanning();
    assert.strictEqual(store.isOperationInProgress(), 'project scan');
    store.clear();

    store.setAnalyzing();
    assert.strictEqual(store.isOperationInProgress(), 'static analysis');
    store.setAnalysisCancelled();
    assert.strictEqual(store.getSnapshot().analysisStatus, 'idle');

    store.setProfiling();
    assert.strictEqual(store.isOperationInProgress(), 'runtime profiling run');

    store.clear();
    assert.strictEqual(store.isOperationInProgress(), undefined);
  });

  it('skips workspace .venv, configured paths, and external C++ compilers in untrusted workspaces', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-untrusted-'));
    try {
      const pyTc = await detectPythonToolchain({
        rootPath: tmpRoot,
        configuredPythonPath: path.join(tmpRoot, 'malicious-python.exe'),
        untrustedWorkspace: true,
      });
      assert.ok(pyTc.limitations.some((l) => l.includes('Restricted Mode')));
      assert.strictEqual(pyTc.misconfiguredTools, undefined);

      const cppTc = await detectCppToolchain({
        rootPath: tmpRoot,
        configuredCompilerPath: path.join(tmpRoot, 'malicious-g++.exe'),
        untrustedWorkspace: true,
      });
      assert.strictEqual(cppTc.compiler, null);
      assert.strictEqual(cppTc.clangAst.available, false);
      assert.strictEqual(cppTc.clangTidy.available, false);
      assert.ok(cppTc.limitations.some((l) => l.includes('Restricted Mode')));
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('detects and classifies misconfigured, required, optional, and unsupported dependencies', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-dephealth-'));
    try {
      const badPy = path.join(tmpRoot, 'missing-python.exe');
      const badCpp = path.join(tmpRoot, 'missing-g++.exe');
      const badTidy = path.join(tmpRoot, 'missing-clang-tidy.exe');
      const badGb = path.join(tmpRoot, 'missing-gbench');
      const pythonProbeResult: ProcessRunResult = {
        exitCode: 0,
        stdout: JSON.stringify({
          version: '3.12.0',
          executable: path.join(tmpRoot, 'python.exe'),
          radon: { available: false },
          scalene: { available: false },
        }),
        stderr: '',
        timedOut: false,
        cancelled: false,
        truncated: false,
        durationMs: 0,
      };
      const failedProbeResult: ProcessRunResult = {
        exitCode: 1,
        stdout: '',
        stderr: '',
        timedOut: false,
        cancelled: false,
        truncated: false,
        durationMs: 0,
      };
      const runProcessFn = async (
        command: string,
        args: readonly string[]
      ): Promise<ProcessRunResult> => {
        if ([badPy, badCpp, badTidy].includes(command)) {
          throw Object.assign(new Error('Configured executable not found'), { code: 'ENOENT' });
        }
        return args.includes('-c') ? pythonProbeResult : failedProbeResult;
      };

      const [pyTc, cppTc] = await Promise.all([
        detectPythonToolchain({
          rootPath: tmpRoot,
          configuredPythonPath: badPy,
          runProcessFn,
        }),
        detectCppToolchain({
          rootPath: tmpRoot,
          configuredCompilerPath: badCpp,
          configuredClangTidyPath: badTidy,
          configuredGoogleBenchmarkPath: badGb,
          runProcessFn,
        }),
      ]);

      assert.ok(pyTc.misconfiguredTools?.some((m) => m.settingKey === 'costlens.pythonPath'));
      assert.ok(cppTc.misconfiguredTools?.some((m) => m.settingKey === 'costlens.cppCompilerPath'));
      assert.ok(cppTc.misconfiguredTools?.some((m) => m.settingKey === 'costlens.clangTidyPath'));
      assert.ok(cppTc.misconfiguredTools?.some((m) => m.settingKey === 'costlens.googleBenchmarkPath'));

      const report = buildDependencyHealthReport({
        pythonToolchain: pyTc,
        cppToolchain: cppTc,
        pdfRenderer: null,
        trustedWorkspace: true,
        platform: 'win32',
      });

      assert.strictEqual(report.counts.misconfigured, 4);
      assert.strictEqual(report.hasActionableIssues, true);
      assert.ok(report.items.some((i) => i.id === 'python-interpreter' && i.category === 'required'));
      assert.ok(report.items.some((i) => i.id === 'radon' && i.category === 'optional'));
      const cgItem = report.items.find((i) => i.id === 'callgrind');
      assert.ok(cgItem);
      if (!cppTc.callgrind.available) {
        assert.strictEqual(cgItem.category, 'unsupported');
      }
      assert.ok(report.items.some((i) => i.id === 'pdf-renderer' && i.status === 'missing'));

      // Restricted mode dependency report marks runtime tools as restricted cleanly
      const fakePy: PythonToolchainStatus = {
        python: null,
        radon: { available: false },
        scalene: { available: false },
        limitations: [],
      };
      const fakeCpp: CppToolchainStatus = {
        compiler: null,
        clangAst: { available: false },
        clangTidy: { available: false },
        callgrind: { available: false },
        googleBenchmark: { available: false },
        limitations: [],
      };
      const restrictedReport = buildDependencyHealthReport({
        pythonToolchain: fakePy,
        cppToolchain: fakeCpp,
        trustedWorkspace: false,
        platform: 'win32',
      });
      assert.strictEqual(restrictedReport.items.find((i) => i.id === 'scalene')?.status, 'restricted');
      assert.strictEqual(restrictedReport.items.find((i) => i.id === 'cpp-compiler')?.status, 'restricted');
    } finally {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
