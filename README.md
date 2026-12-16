# CostLens

**Project-Level Code Cost Analysis, Profiling, Optimization & Benchmarking for Visual Studio Code**

CostLens helps **Python** and **C++** developers identify algorithmic and resource-cost bottlenecks statically before execution, confirm hot spots with isolated runtime profiling, review deterministic optimization diffs safely, verify correctness before reporting performance deltas, and export standalone HTML or print-ready PDF reports.

> **Target Initial Platform:** Windows x64 (`win32-x64`). Cross-platform fallbacks exist in source, but initial release testing focuses on Windows x64.
>
> **Note on JAX:** JAX integration is an **optional** numerical acceleration capability for supported Python functions. JAX is not required: existing scanning, analysis, profiling, optimization, benchmarking, C++ workflows, and reports continue to work when JAX is not installed. See [docs/JAX_INTEGRATION.md](docs/JAX_INTEGRATION.md).

---

## Table of Contents

1. [Problem Statement](#1-problem-statement)
2. [Key Features](#2-key-features)
3. [Architecture Overview](#3-architecture-overview)
4. [Supported Languages](#4-supported-languages)
5. [Technology Stack](#5-technology-stack)
6. [Installation](#6-installation)
7. [Dependency Setup](#7-dependency-setup)
8. [Using CostLens](#8-using-costlens)
9. [Python Analysis Workflow](#9-python-analysis-workflow)
10. [JAX Numerical Acceleration (Optional)](#10-jax-numerical-acceleration-optional)
11. [C++ Analysis Workflow](#11-c-analysis-workflow)
12. [Runtime Profiling](#12-runtime-profiling)
13. [Optimization Suggestions](#13-optimization-suggestions)
14. [Controlled Benchmarking](#14-controlled-benchmarking)
15. [Screenshots](#15-screenshots)
16. [Known Limitations](#16-known-limitations)
17. [Troubleshooting](#17-troubleshooting)
18. [Contributing](#18-contributing)
19. [License](#19-license)

---

## 1. Problem Statement

Developers frequently miss quadratic loops, repeated membership scans (`x in list`, `std::find` in loops), unmemoized recursion, repeated object/string allocations, and synchronous I/O flushes until code reaches production. Traditional tools isolate either static syntax linters or raw profiler dumps without linking static complexity estimates, measured runtime cost, side-by-side optimization diffs, and equivalence-checked benchmarks in one non-destructive IDE workflow.

## 2. Key Features

- **Workspace Scanner (`costlens.scanProject`):** Non-destructive file, config, and dependency discovery across Python and C++ repositories respecting `.gitignore`, default artifact exclusions (`node_modules`, `.git`, `.venv`, `venv`, `__pycache__`, `build`, `dist`, `out`, `target`), file-size limits, symlink containment, and cancellation.
- **Dependency Health Diagnostics (`costlens.checkEnvironment`):** Categorizes detected tools into **Required**, **Optional**, **Misconfigured**, and **Platform-Unsupported**, with quick-fix links to exact VS Code settings.
- **Python & C++ Static Cost Analysis (`costlens.analyzeProject`):** Non-executing static complexity, loop-depth, and anti-pattern analysis surfaced through Problems Diagnostics, CodeLens, Hover tooltips, Code Actions, and inline Editor Decorations—labeling static estimates separately from measured profiler metrics.
- **Optional JAX Acceleration (`src/integrations/jax/`, `python/jax_analyzer.py`, `python/jax_runner.py`):** Detects supported numerical Python functions, generates `jax.jit`/`jax.vmap`/`jax.numpy` previews, verifies equivalence, and benchmarks with JIT compilation and asynchronous execution accounted for. JAX is optional; non-JAX workflows and C++ analysis are unaffected when it is absent.
- **Isolated Runtime Profiling (`costlens.profileProject`):** Executes user entrypoints strictly in isolated subprocesses with workspace trust gating, timeouts, output caps, and static-to-runtime bottleneck correlation.
- **Deterministic Optimization & Candidate Diff Review (`costlens.optimizeFunction`, `costlens.editCandidate`):** Separates concrete `[Code Transformation]` patches from `[Guidance Only]` advice, previews changes side-by-side without overwriting source files automatically, validates Python candidate syntax (`ast.parse`), and applies targeted `WorkspaceEdit` hunks upon approval.
- **Verification & Benchmarking (`costlens.benchmarkOptimization`):** Stages candidate code cleanly without mutating user files on disk, runs correctness checks (`unittest`, `pytest`, workload equivalence, standalone C++ tests, CMake/CTest) before trusting speedups, and suppresses verified speedups on failed or inconclusive runs.
- **Reports A, B, C & Export (`costlens.generatePreReport`, `costlens.generatePostReport`, `costlens.generateComparisonReport`, `costlens.exportReportPdf`):** Generates interactive webviews backed by nonce-gated Content Security Policy (`default-src 'none'`), standalone HTML export, and headless Edge/Chrome/WeasyPrint PDF export.

## 3. Architecture Overview

CostLens uses a modular extension-host + isolated-subprocess pipeline (see [docs/architecture.md](docs/architecture.md) for full details):

1. **Scanner (`src/scanner/`):** Discovers eligible `.py`/`.pyw` and C++ source/header files plus manifest configs.
2. **Toolchain & Security Layer (`src/integrations/toolManager.ts`, `src/security/`):** Validates paths (`realpath` root containment), enforces Workspace Trust for code execution, spawns external processes safely with `shell: false`, and terminates Windows process trees on timeout or cancellation.
3. **Static & Runtime Adapters (`src/integrations/`, `python/`):** Bridges to Python AST/Radon/Scalene/`cProfile`+`tracemalloc` adapters and C++ structural/Clang/`clang-tidy`/CMake/Google Benchmark runners.
4. **Core Intelligence (`src/core/`):** Normalizes findings (`CostFinding`), correlates static vs. measured bottlenecks, and ranks optimization rules (`optimizationEngine.ts`, `pythonRefactor.ts`).
5. **Providers & Reporting (`src/providers/`, `src/reporting/`):** Renders Dashboard/Findings TreeViews, CodeLens, Diagnostics, Hover, CodeActions, CSP-hardened Webviews, HTML exports, and PDF reports.

## 4. Supported Languages

- **Python:** `.py`, `.pyw` (Python 3.10+ recommended for accurate AST end-line ranges).
- **C++:** `.cpp`, `.cc`, `.cxx`, `.c++`, `.hpp`, `.hh`, `.hxx`, `.h++`, `.h` (automatically distinguishes C++ vs. C-like `.h` headers).

## 5. Technology Stack

- **Extension Host:** TypeScript, Node.js, VS Code Extension API (`^1.85.0`), bundled via `esbuild` with zero runtime npm dependencies.
- **Python Analysis & Profiling:** Standard library `ast`, `cProfile`, `pstats`, `tracemalloc`, `timeit`, plus optional `radon`, `scalene`, and `pytest`.
- **Optional JAX Acceleration:** `jax`, `jaxlib`, and `jax.numpy` (with `jax.jit` and `jax.vmap`) used only for supported numerical functions previewed through the existing optimization workflow; `numpy` for input generation/equivalence checks.
- **C++ Analysis & Benchmarking:** Built-in structural AST/pattern analyzer (`src/integrations/cpp/cppStaticAnalyzer.ts`), optional Clang JSON AST (`clang++`), `clang-tidy`, MSVC (`cl.exe`), GCC (`g++`), `cmake`/`ctest`, Google Benchmark, and WSL/Linux Valgrind Callgrind.
- **PDF Rendering:** Headless Microsoft Edge, Google Chrome, Chromium, or optional Python `weasyprint`.

## 6. Installation

See [docs/INSTALLATION.md](docs/INSTALLATION.md) for step-by-step setup:

- **From `.vsix` (Local or GitHub Releases):**
  1. Download `costlens-win32-x64-<version>.vsix` (or universal `.vsix`) from Releases.
  2. In VS Code, open the Extensions view (`Ctrl+Shift+X`), choose `...` → **Install from VSIX...**, or run:
     ```powershell
     code --install-extension costlens-win32-x64-0.1.0.vsix
     ```
- **From VS Code Marketplace:** Available once publisher `wahabejaz` verification and Marketplace publication are finalized.

## 7. Dependency Setup

Run **`CostLens: Check Environment & Dependencies`** (`costlens.checkEnvironment`) from the Command Palette or Dashboard **Actions** tree to inspect your local environment:

- **Required (Python workflow):** Python `3.10+` (`costlens.pythonPath` if not in `.venv` or `PATH`).
- **Optional (Python):** `pip install radon scalene pytest` inside your project virtual environment or fallback interpreter.
- **Optional (C++ native):** MSVC Build Tools (`cl.exe`), LLVM/Clang (`clang++`, `clang-tidy`), MSYS2/MinGW (`g++`), `cmake`, and Google Benchmark (`vcpkg install benchmark` or `costlens.googleBenchmarkPath`). Deterministic C++ structural analysis works even without any native compiler installed.
- **Optional (JAX numerical acceleration):** `python -m pip install jax` in the project environment or configured Python interpreter (`jax`/`jaxlib` are detected without importing JAX). Static analysis works without JAX; runtime verification/benchmarking requires it.
- **Optional (PDF export):** Microsoft Edge, Google Chrome, Chromium, or `pip install weasyprint`.

## 8. Using CostLens

1. Open a Python, C++, or mixed project folder in VS Code (explore the included sample workspace in [`demo/`](demo/README.md)).
2. Open the **CostLens** Activity Bar sidebar.
3. Run **`CostLens: Scan Entire Project`** to inventory files and dependencies.
4. Run **`CostLens: Analyze Code`** to inspect static bottlenecks inline and open **Report A**.
5. Trust the workspace (`Restricted Mode` blocks runtime execution commands for safety) and run **`CostLens: Profile Runtime Cost`** to generate **Report B**.
6. Inspect optimization diffs via **`CostLens: Optimize This Function`**, verify speedups via **`CostLens: Verify & Benchmark Optimization`** (**Report C**), and export HTML or PDF via **`CostLens: Export Report as PDF`**.

## 9. Python Analysis Workflow

- Reads source files strictly read-only via `python/ast_analyzer.py` (`ast.parse`—never imports or executes analyzed modules).
- Computes symbolic Big-O complexity, loop nesting depth, branching recursion, container membership lookups (`x in list`), string `+=` concatenation, loop-invariant calls, `re.compile` in loops, `sum([...])` allocations, and `copy.deepcopy` in loops.
- Enriches findings with McCabe cyclomatic complexity and Halstead metrics via `python/radon_adapter.py` when `radon` is available (including automatic fallback to system Python if missing from a project `.venv`).

## 10. JAX Numerical Acceleration (Optional)

- **Static suitability detection:** `python/jax_analyzer.py` (invoked read-only via `src/integrations/jax/` as part of static analysis) identifies annotated numerical Python functions with a single flat loop over one sequence parameter and explains why other functions are unsuitable.
- **Preview-only transformations:** Generates in-memory candidates using `jax.numpy` (`jnp`), a module-level `jax.jit` helper, and `jax.vmap` for elementwise or sum/product reduction loops. Original files are never overwritten automatically.
- **Equivalence verification & benchmarking:** `CostLens: Verify & Benchmark Optimization` stages original and candidate modules without editing workspace files, verifies numeric equivalence against auto-generated inputs (`rtol=1e-4`, `atol=1e-5`), and benchmarks with warmups, alternating runs, first-call JIT accounting, and synchronized JAX execution (`jax.block_until_ready`).
- **Reports:** JAX availability, unsuitable-function reasons, transformation details, verification results, JIT overhead, synchronization strategy, and JAX environment metadata are surfaced in Reports A, B, and C. Missing JAX produces an `INCONCLUSIVE` result with install guidance.
- See [docs/JAX_INTEGRATION.md](docs/JAX_INTEGRATION.md) for supported patterns, limitations, and security details.

## 11. C++ Analysis Workflow

- Uses `cppStaticAnalyzer.ts` out of the box—flagging nested loops, unmemoized branching recursion, STL pass-by-value container copies, range-for element copies, `push_back`/`emplace_back` without `.reserve()`, linear `std::find`/`std::count`/`std::search` inside loops, `std::endl` flushes, and string `+=` growth.
- When `clang++`, `clang-tidy`, and `compile_commands.json` are present in a trusted workspace, augments structural findings with Clang AST JSON metrics and `performance-*` diagnostics.

## 12. Runtime Profiling

- **Python:** Invokes `scalene` (when installed) or built-in `cProfile` + `tracemalloc` + `timeit` inside an isolated child process (`python/runtime_profiler.py`). When Scalene produces function samples in `auto` mode, CostLens runs the script once without duplicate execution; on Windows (`--cpu-only`) or short runs where Scalene produces empty function tables, CostLens falls back automatically to `cProfile` + `tracemalloc` and records exact provenance.
- **C++:** Uses Valgrind Callgrind (Linux or WSL when installed) or compiles an isolated temporary `<chrono>` timing binary. *(Live native C++ execution requires MSVC `cl.exe`, `g++`, or `clang++` to be installed on Windows.)*
- **Correlation:** `src/core/correlation.ts` links measured CPU%, self-time, and peak memory against static findings, separating `[Confirmed]` hotspots from `[Static Estimate]` findings.

## 13. Optimization Suggestions

- Concrete rewrites (`[Code Transformation]`) modify candidate code in memory or temporary candidate editors (`CostLens: Edit Optimization Candidate`), checking Python candidate syntax before diff review.
- Architectural patterns that cannot guarantee semantic equivalence statically (`[Guidance Only]`) explicitly prevent one-click auto-apply.
- Original files are updated via VS Code `WorkspaceEdit` only after explicit user confirmation (**Accept & Apply**).

## 14. Controlled Benchmarking

- Stages original and candidate implementations without mutating workspace files.
- Runs configured verification (`unittest`, `pytest`, standalone workload stdout comparison, or C++ external tests / CMake CTest / Google Benchmark) **before** reporting speedups.
- Computes median wall-clock duration, sample standard deviation, speedup ratio, and peak Python heap delta; marks runs `failed` or `inconclusive` (and hides verified speedups) whenever tests fail or verification cannot be established.

## 15. Screenshots

> *Visual assets below are marked as pending and will be added after final UI walkthrough capture on Windows 11 x64:*
> - `[Screenshot Pending]`: CostLens Sidebar Dashboard & Findings TreeView
> - `[Screenshot Pending]`: Inline CodeLens, Hover Cost Breakdown & Side-by-Side Optimization Diff
> - `[Screenshot Pending]`: Pre-Execution (Report A), Post-Execution (Report B), and Comparison Report (Report C) Webviews

## 16. Known Limitations

See [docs/known-limitations.md](docs/known-limitations.md) for the complete list, including intra-procedural static analysis boundaries, Python heap-only `tracemalloc` visibility, optional native C++ toolchain requirements, optional JAX limitations (supported loop patterns only, generated-input equivalence checks, JIT overhead accounting, JAX device memory outside `tracemalloc`), and sandboxed browser restrictions during headless PDF rendering. See also [docs/JAX_INTEGRATION.md](docs/JAX_INTEGRATION.md).

## 17. Troubleshooting

- **Python or Radon not found:** Run `CostLens: Check Environment & Dependencies`, confirm `.venv` or set `costlens.pythonPath`, or install Radon (`pip install radon`).
- **Profiling/Benchmarking blocked:** Confirm the VS Code workspace is **Trusted** (Restricted Mode intentionally disables executing workspace scripts and native compilers).
- **PDF Export fails:** Install Microsoft Edge or Google Chrome (or `pip install weasyprint`), or click **Export HTML Instead** to print/save from any browser.
- **No C++ compiler found:** C++ structural analysis still works automatically; install Visual Studio C++ Build Tools, LLVM/Clang, or MSYS2 `g++` for C++ profiling and benchmarking.

## 18. Contributing

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and [docs/TESTING.md](docs/TESTING.md) before opening pull requests.

## 19. License

Licensed under the [MIT License](LICENSE).
