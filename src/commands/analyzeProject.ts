import * as vscode from 'vscode';
import {
  mergeStaticAnalyses,
  NormalizedPythonAnalysis,
  normalizeCppStaticAnalysis,
  normalizeJaxStaticAnalysis,
  normalizePythonStaticAnalysis,
} from '../core/costModel';
import { generateOptimizationSuggestions } from '../core/optimizationEngine';
import { runCppStaticAnalyzers } from '../integrations/cpp/cppStaticAnalyzer';
import { runJaxStaticAnalyzer } from '../integrations/jax/jaxStaticAnalyzer';
import { runPythonStaticAnalyzers } from '../integrations/python/pythonStaticAnalyzer';
import {
  CppToolchainStatus,
  detectCppToolchain,
  detectPythonToolchain,
  PythonToolchainStatus,
} from '../integrations/toolManager';
import { isWorkspaceTrusted } from '../security/workspaceTrust';
import { Logger } from '../utils/logger';
import { WorkspaceStateStore } from '../utils/workspaceState';
import { runScanProjectCommand } from './scanProject';

export async function runAnalyzeProjectCommand(
  store: WorkspaceStateStore,
  logger: Logger,
  extensionPath: string
): Promise<boolean> {
  const activeOp = store.isOperationInProgress();
  if (activeOp) {
    vscode.window.showInformationMessage(
      `CostLens: A ${activeOp} is already running. Please wait for it to finish or cancel it first.`
    );
    return false;
  }

  if (!store.getSnapshot().scanSummary) {
    await runScanProjectCommand(store, logger);
  }

  const scanSummary = store.getSnapshot().scanSummary;
  if (!scanSummary || scanSummary.cancelled) {
    return false;
  }

  const pythonFiles = scanSummary.files.filter((f) => f.language === 'python').map((f) => f.filePath);
  const cppFiles = scanSummary.files.filter((f) => f.language === 'cpp').map((f) => f.filePath);
  if (pythonFiles.length === 0 && cppFiles.length === 0) {
    vscode.window.showInformationMessage('CostLens: No Python or C++ files found to analyze.');
    return false;
  }

  const config = vscode.workspace.getConfiguration('costlens', vscode.Uri.file(scanSummary.rootPath));
  const configuredPythonPath = config.get<string>('pythonPath', '');
  const configuredCppCompiler = config.get<string>('cppCompilerPath', '');
  const configuredClangTidy = config.get<string>('clangTidyPath', '');
  const configuredGoogleBenchmark = config.get<string>('googleBenchmarkPath', '');
  const timeoutMs = config.get<number>('executionTimeoutMs', 30000);
  const cyclomaticThreshold = config.get<number>('cyclomaticComplexityThreshold', 10);

  const untrustedWorkspace = !isWorkspaceTrusted();
  if (untrustedWorkspace) {
    logger.warn(
      'Workspace is in Restricted Mode: skipping workspace .venv interpreters and external C++ compiler/clang-tidy execution.'
    );
  }

  store.setAnalyzing();
  logger.info(
    `Starting static analysis across ${pythonFiles.length} Python and ${cppFiles.length} C++ file(s)...`
  );

  const controller = new AbortController();

  try {
    const startTime = Date.now();

    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'CostLens: Analyzing project code statically...',
        cancellable: true,
      },
      async (progress, token) => {
        const cancelDisp = token.onCancellationRequested(() => controller.abort());
        try {
          const parts: NormalizedPythonAnalysis[] = [];
          let pythonToolchain: PythonToolchainStatus | undefined;
          let cppToolchain: CppToolchainStatus | undefined;

          if (pythonFiles.length > 0) {
            if (controller.signal.aborted) {
              throw new Error('Static analysis was cancelled.');
            }
            progress.report({ message: 'Checking Python & Radon toolchain...' });
            pythonToolchain = await detectPythonToolchain({
              rootPath: scanSummary.rootPath,
              configuredPythonPath,
              timeoutMs,
              untrustedWorkspace,
            });

            if (!pythonToolchain.python) {
              if (cppFiles.length === 0) {
                throw new Error(
                  'Python 3 interpreter not found. Install Python 3.10+ or set `costlens.pythonPath` in settings.'
                );
              }
              logger.warn('Python 3 interpreter not found; skipping Python files and analyzing C++ files.');
            } else {
              logger.info(
                `Using Python ${pythonToolchain.python.version} (${pythonToolchain.python.executablePath}); ` +
                  `Radon: ${pythonToolchain.radon.available ? `v${pythonToolchain.radon.version}` : 'not installed'}` +
                  (pythonToolchain.radon.reason ? ` (${pythonToolchain.radon.reason})` : '') +
                  `; JAX: ${pythonToolchain.jax?.available ? `v${pythonToolchain.jax.version ?? 'unknown'}` : 'not installed (optional)'}`
              );

              if (!pythonToolchain.radon.available && pythonToolchain.radon.installHint) {
                logger.warn(`Radon missing: ${pythonToolchain.radon.installHint}`);
                vscode.window.showWarningMessage(
                  `CostLens: Radon is not installed (${pythonToolchain.radon.installHint}). Continuing with AST static analysis.`
                );
              }

              progress.report({ message: `Analyzing ${pythonFiles.length} Python file(s)...` });
              const rawPy = await runPythonStaticAnalyzers({
                rootPath: scanSummary.rootPath,
                filePaths: pythonFiles,
                toolchain: pythonToolchain,
                extensionPath,
                timeoutMs,
                signal: controller.signal,
              });

              const normalizedPy = normalizePythonStaticAnalysis({
                rootPath: scanSummary.rootPath,
                raw: rawPy,
                durationMs: Date.now() - startTime,
                cyclomaticThreshold,
              });

              progress.report({ message: 'Checking JAX numerical acceleration candidates...' });
              const jaxAvailable = Boolean(pythonToolchain.jax?.available);
              try {
                const rawJax = await runJaxStaticAnalyzer({
                  rootPath: scanSummary.rootPath,
                  filePaths: pythonFiles,
                  toolchain: pythonToolchain,
                  extensionPath,
                  timeoutMs,
                  signal: controller.signal,
                });
                const normalizedJax = normalizeJaxStaticAnalysis({
                  rootPath: scanSummary.rootPath,
                  raw: rawJax,
                });
                normalizedPy.findings.push(...normalizedJax.findings);
                normalizedPy.summary.jaxAnalysis = {
                  candidatesCount: normalizedJax.findings.length,
                  unsuitable: normalizedJax.diagnostics,
                  limitations: rawJax.limitations,
                  jaxAvailable,
                  jaxVersion: jaxAvailable ? pythonToolchain.jax?.version : undefined,
                };
                for (const lim of rawJax.limitations) {
                  if (!normalizedPy.summary.limitations.includes(lim)) {
                    normalizedPy.summary.limitations.push(lim);
                  }
                }
                normalizedPy.summary.optimizationOpportunitiesCount =
                  normalizedPy.findings.filter((f) => Boolean(f.suggestedImprovement)).length;
                logger.info(
                  `JAX suitability analysis: ${normalizedJax.findings.length} candidate(s), ` +
                    `${normalizedJax.diagnostics.length} unsuitable numeric function(s); ` +
                    `JAX runtime: ${jaxAvailable ? `v${pythonToolchain.jax?.version ?? 'unknown'}` : 'not installed (optional)'}.`
                );
              } catch (jaxErr) {
                if (controller.signal.aborted) {
                  throw jaxErr;
                }
                const jaxMsg = jaxErr instanceof Error ? jaxErr.message : String(jaxErr);
                logger.warn(`JAX suitability analysis skipped (non-fatal): ${jaxMsg}`);
                normalizedPy.summary.jaxAnalysis = {
                  candidatesCount: 0,
                  unsuitable: [],
                  limitations: [`JAX suitability analysis skipped: ${jaxMsg}`],
                  jaxAvailable,
                  jaxVersion: jaxAvailable ? pythonToolchain.jax?.version : undefined,
                };
                normalizedPy.summary.limitations.push(
                  `JAX suitability analysis skipped (non-fatal): ${jaxMsg}`
                );
              }

              parts.push(normalizedPy);
            }
          }

          if (cppFiles.length > 0) {
            if (controller.signal.aborted) {
              throw new Error('Static analysis was cancelled.');
            }
            progress.report({ message: 'Checking C++ toolchain (Clang / clang-tidy)...' });
            cppToolchain = await detectCppToolchain({
              rootPath: scanSummary.rootPath,
              configuredCompilerPath: configuredCppCompiler,
              configuredClangTidyPath: configuredClangTidy,
              configuredGoogleBenchmarkPath: configuredGoogleBenchmark,
              timeoutMs,
              untrustedWorkspace,
            });
            logger.info(
              `C++ toolchain — Compiler: ${cppToolchain.compiler ? `${cppToolchain.compiler.kind} ${cppToolchain.compiler.version}` : 'none'}, ` +
                `Clang AST: ${cppToolchain.clangAst.available ? 'yes' : 'fallback'}, ` +
                `clang-tidy: ${cppToolchain.clangTidy.available ? 'yes' : 'fallback'}`
            );

            progress.report({ message: `Analyzing ${cppFiles.length} C++ file(s)...` });
            const rawCpp = await runCppStaticAnalyzers({
              rootPath: scanSummary.rootPath,
              filePaths: cppFiles,
              toolchain: cppToolchain,
              timeoutMs,
              signal: controller.signal,
            });

            parts.push(
              normalizeCppStaticAnalysis({
                rootPath: scanSummary.rootPath,
                raw: rawCpp,
                durationMs: Date.now() - startTime,
                cyclomaticThreshold,
              })
            );
          }

          const merged = mergeStaticAnalyses(parts, Date.now() - startTime);
          const enrichedFindings = generateOptimizationSuggestions(merged.findings, {
            rootPath: scanSummary.rootPath,
          });
          merged.findings = enrichedFindings;
          merged.summary.optimizationOpportunitiesCount = enrichedFindings.filter((f) =>
            Boolean(f.optimization)
          ).length;

          return { pythonToolchain, cppToolchain, normalized: merged };
        } finally {
          cancelDisp.dispose();
        }
      }
    );

    store.setAnalysisResult(
      result.normalized.summary,
      result.normalized.findings,
      result.pythonToolchain,
      result.cppToolchain
    );

    const { summary, findings } = result.normalized;
    logger.info(
      `Static analysis complete in ${summary.durationMs} ms: ` +
        `${summary.functionsAnalyzed} functions analyzed, ${findings.length} finding(s), ` +
        `${summary.parseErrors.length} parse error(s).`
    );

    vscode.window.showInformationMessage(
      `CostLens: Analyzed ${summary.functionsAnalyzed} function(s) — ${findings.length} static finding(s) (${summary.highPriorityCount} high/critical).`
    );
    return true;
  } catch (err) {
    if (controller.signal.aborted) {
      store.setAnalysisCancelled();
      logger.warn('Static analysis cancelled by user.');
      vscode.window.showInformationMessage('CostLens: Static analysis cancelled.');
      return false;
    }
    const message = err instanceof Error ? err.message : String(err);
    store.setAnalysisError(message);
    logger.error('Static analysis failed', err);
    vscode.window.showErrorMessage(`CostLens analysis failed: ${message}`);
    return false;
  }
}
