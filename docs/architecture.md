# CostLens Architecture

## Overview

CostLens is a VS Code extension for Python and C++ that combines project-wide discovery, static complexity/pattern estimation, runtime profiling, deterministic optimization candidate generation, and controlled benchmarking.

Its central design rule is **separation of concerns**:
1. **Extension UI & Providers** (`src/extension.ts`, `src/providers/`, `src/commands/`) handle VS Code presentation (TreeView, Diagnostics, CodeLens, Hover, Code Actions, Decorations, Webview reports) and user commands (`scanProject`, `analyzeProject`, `profileProject`, `optimizeFunction`, `editCandidate`, `benchmarkOptimization`, `generatePreReport`, `generatePostReport`, `generateComparisonReport`, `exportReportPdf`, `checkEnvironment`), enforcing concurrency guards and cancellation.
2. **Project Scanner** (`src/scanner/`) discovers files, languages, configs, and dependencies non-destructively.
3. **Tool Integrations** (`src/integrations/`) isolate language-specific external tools:
   - `toolManager.ts` probes Python interpreters (`costlens.pythonPath`, project `.venv`/`venv`/`env`, and system Python), resolves optional tools (`radon`, `scalene`, C++ compilers, Clang, Google Benchmark, Callgrind/WSL), validates misconfigured paths, and classifies dependencies into Required, Optional, Misconfigured, and Platform-Unsupported (`buildDependencyHealthReport()`).
   - `src/integrations/python/pythonStaticAnalyzer.ts` bridges to `python/ast_analyzer.py` and `python/radon_adapter.py` via stdin/stdout JSON.
   - `src/integrations/cpp/` houses Clang AST / `clang-tidy` / built-in structural static analysis (`cppStaticAnalyzer.ts`) and Callgrind / isolated temp-build runtime profiling (`cppRuntimeProfiler.ts`).
   - `src/integrations/jax/` implements optional JAX environment detection (`jaxEnvironment.ts`) and read-only suitability analysis (`jaxStaticAnalyzer.ts`) backed by `python/jax_analyzer.py`; preview-only transformations flow through the existing optimization engine as a Python-only rule, and `src/benchmarking/jaxBenchmarkRunner.ts` invokes `python/jax_runner.py` for equivalence verification and JAX-aware benchmarking.
4. **Core Intelligence** (`src/core/`) normalizes tool outputs into the Unified Internal Representation (`CostFinding`) in `findings.ts` and performs cost modeling (`costModel.ts`), static/runtime correlation (`correlation.ts`), and optimization selection (`optimizationEngine.ts`).
5. **Benchmarking & Reporting** (`src/benchmarking/`, `python/benchmark_runner.py`, `python/jax_runner.py`, `src/reporting/`) verify candidate correctness (`pytest`/`unittest` + workload equivalence, or JAX numeric equivalence) and run controlled before/after benchmarks purely in memory to generate Report A (Pre-Execution), Report B (Post-Execution), and Report C (Optimization Comparison) with safe HTML escaping. Optional JAX findings are benchmarked with JIT compile accounting and synchronized execution, and their suitability/metadata are included in the reports.
6. **Security & Process Isolation** (`src/security/`) prevent path traversal and shell command injection and enforce execution timeouts.

## Unified Internal Representation (`src/core/findings.ts`)

Both Python and C++ adapters normalize findings into `CostFinding`, keeping:
- **`staticMetrics` (`isEstimate: true`):** symbolic complexity, loop nesting depth, cyclomatic complexity (explicitly labeled as a control-flow metric rather than execution cost), Halstead metrics, and confidence reason.
- **`runtimeMetrics`:** profiler-measured execution time, CPU%, memory consumption, call counts, and full environment metadata (`os`, tool version, input description, limitations).
- **`correlation`:** explicit link explaining whether static hotspots were confirmed at runtime.
- **`optimization`:** candidate code stored outside user source files, assumptions, correctness verification status, and benchmark comparison metrics.

## Security Boundaries

- **Restricted Mode (`src/security/workspaceTrust.ts`):** `capabilities.untrustedWorkspaces` limits untrusted workspaces to non-executing scan/AST inspection; runtime profiling, benchmarking, external C++ compiler execution, and workspace `.venv`/tool paths are blocked in Restricted Mode.
- Arbitrary user code is never evaluated, imported, or executed inside the VS Code Node.js extension host or during Python/C++ static analysis.
- External analyzers run via `runProcess()` (`child_process.spawn` with `shell: false`), strict timeouts, `AbortSignal` cancellation, Windows child process-tree termination (`taskkill /PID ... /T /F`), and bounded stdout/stderr buffers.
- Report Webviews enforce nonce-based Content Security Policy (`default-src 'none'`, `localResourceRoots: []`), and standalone HTML exports strip script execution completely.
- Path validation (`isPathInsideRoot`, `resolveSafePath`) verifies file paths and symlink targets remain inside the workspace root.
- Original user files are never modified during scanning, static analysis, profiling, optimization generation, or benchmarking; edits apply only upon explicit user acceptance.

## Development Workflow & Branching

- `main`: stable, verified milestones only.
- Feature branches (`feat/...`, `fix/...`): all new phases and features are developed and tested on branches, reviewed via `git diff`, and merged into `main` only after passing tests.
