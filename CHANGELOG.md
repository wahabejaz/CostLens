# Changelog

All notable changes to **CostLens** are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Optional JAX Numerical Acceleration:** Added dedicated JAX integration (`src/integrations/jax/`, `python/jax_analyzer.py`, `python/jax_runner.py`, `src/benchmarking/jaxBenchmarkRunner.ts`) that detects supported numerical Python functions, generates preview-only `jax.numpy`/`jax.jit`/`jax.vmap` candidates, verifies functional equivalence on auto-generated inputs, and benchmarks original vs. optimized implementations with JIT compilation accounting and synchronized asynchronous execution. Environment/dependency detection reports optional `jax`/`jaxlib` availability without importing JAX, and Reports A/B/C surface JAX suitability, badges, verification results, and JIT metadata. Existing rules and C++ workflows remain independent of JAX.

## [0.1.0] - 2026-12-14

### Added
- **Project Scanner:** Non-destructive Python & C++ discovery, config/dependency parsing (`pyproject.toml`, `requirements.txt`, `CMakeLists.txt`, `vcpkg.json`, `compile_commands.json`), `.gitignore` and glob exclusions, file-size limits, and cancellation support.
- **Static Cost Analysis & In-Editor Diagnostics:** Python AST & Radon analyzer (`python/ast_analyzer.py`, `python/radon_adapter.py`) and C++ structural / Clang AST / `clang-tidy` analyzer surfaced via Diagnostics, CodeLens, Hover, Code Actions, and Decorations.
- **Runtime Profiling & Correlation:** Isolated Python profiling (`cProfile` + `tracemalloc` + `timeit` and optional `scalene`), C++ Callgrind/WSL & `<chrono>` timing fallback, and static-to-runtime correlation.
- **Deterministic Optimization & Verification Engine:** Side-by-side diff review, `Edit Candidate` workflow, syntax-checked Python rewrites, conservative equivalence verification (`unittest`, `pytest`, standalone C++ tests, CMake/CTest, Google Benchmark), and median/stddev benchmarking.
- **Reports A, B, C & PDF Export:** Pre-Execution, Post-Execution, and Optimization Comparison HTML reports with `@media print` CSS and headless Edge/Chrome/WeasyPrint PDF export.
- **Environment Diagnostics & Security Hardening:** Added `CostLens: Check Environment & Dependencies` (`costlens.checkEnvironment`), Restricted Mode (`untrustedWorkspaces: limited`) enforcement, nonce-gated Webview CSP headers, Windows child process-tree termination (`taskkill /T /F`), and command concurrency guards.
- **Release Infrastructure:** Added `.vscodeignore`, `LICENSE`, `resources/costlens-icon.png`, full project documentation, CI/CD release workflows, and VS Code Marketplace Trusted Publishing workflow.
