# Testing Guide

## Unit Tests

Run compilation and the full Mocha unit test suite:

```powershell
npm run compile
npm run test:unit
```

### Coverage Scope

- `test/unit/projectScanner.test.ts` — Discovery, `.gitignore`, size limits, dependency parsing, cancellation.
- `test/unit/pythonStaticAnalysis.test.ts` — AST complexity, Radon metrics, fallback Python resolution, non-execution safety.
- `test/unit/pythonRuntimeProfiler.test.ts` — `cProfile`+`tracemalloc`, Scalene JSON/args, self-time attribution, containment.
- `test/unit/correlation.test.ts` — Static/runtime linkage and multi-language IDs.
- `test/unit/optimizationEngine.test.ts` — Python transform rules, edge-case guards, `Edit Candidate`.
- `test/unit/benchmarkEngine.test.ts` — Correctness verification, `SystemExit(0)` workloads, batch error isolation.
- `test/unit/jaxIntegration.test.ts` — Optional JAX static candidate detection, unsuitable-function explanations, syntax-valid previews without disk mutation, containment and C++ independence, environment probing/fallback and dependency health, missing-dependency messaging/reports, mocked report rendering, and live JAX equivalence/benchmark/failure tests (live tests skip cleanly when JAX is not installed).
- `test/unit/cppIntegration.test.ts` — Structural C++, Clang JSON AST/`clang-tidy`, Callgrind, CMake/CTest, Google Benchmark & MSVC flag translation (external compilers mocked when unavailable locally).
- `test/unit/reportBuilder.test.ts` — Reports A/B/C escaping, PDF mocked error/timeout/cleanup tests, live Edge/Chrome headless test.
- `test/unit/securityAndTrust.test.ts` — Nonce Webview CSP, concurrency tracking, Restricted Mode guards, misconfigured dependency diagnostics.
- `test/unit/treeViewProvider.test.ts` — UI providers, PDF dialog fallback, command wiring, Restricted Mode blocking.
- `test/unit/pathValidator.test.ts`, `processRunner.test.ts`, `workspaceState.test.ts` — Containment, process tree termination, and state store.

## Extension Host Integration Tests

```powershell
npm run test:ext
```

`test/integration/runTest.ts` spawns VS Code Electron directly with `shell: false` on Windows so paths containing spaces (such as workspace folders with spaces) execute reliably.

## Demo Verification Tests

```powershell
python -m unittest discover -s demo/python -p "test_*.py" -v
python demo/python/data_pipeline.py
```
