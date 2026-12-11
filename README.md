# CostLens

**An Intelligent Project-Level Code Cost Analysis and Optimization Extension for Visual Studio Code**

CostLens helps Python and C++ developers scan entire projects, estimate computational cost statically before execution, profile actual runtime behavior, generate deterministic optimization candidates with side-by-side diff review, verify correctness and speedup via controlled benchmarking, and export standalone HTML and PDF reports.

> **Current Status:** Phases 1–7 implemented. See [Architecture](docs/architecture.md), [Development Progress](docs/development-progress.md), and [Known Limitations](docs/known-limitations.md), or explore the end-to-end sample project in [demo/](demo/README.md).

## Key Features

- **Project Scanner (`costlens.scanProject`):** Non-destructive workspace discovery across Python and C++ sources, config/dependency files (`pyproject.toml`, `requirements.txt`, `CMakeLists.txt`, `vcpkg.json`, `compile_commands.json`), `.gitignore` and `costlens.excludePatterns` filtering, symlink safety, and progress/cancellation support.
- **Static Cost Analysis (`costlens.analyzeProject`) & Code Cost Highlighter:**
  - **Python:** AST analyzer (`python/ast_analyzer.py`) and optional Radon adapter (`python/radon_adapter.py`) reporting symbolic complexity, nested loops, linear container lookups, loop-invariant work, `deepcopy` in loops, unmemoized branching recursion, and McCabe/Halstead metrics.
  - **C++:** Clang JSON AST + `clang-tidy` integration (`src/integrations/cpp/cppStaticAnalyzer.ts`) with deterministic structural fallback and C vs. C++ `.h` header disambiguation.
  - **In-Editor Signals:** Diagnostics, CodeLens, Hover tooltips, Code Actions, and editor Decorations keeping `[Static Estimate]` strictly separate from `[Profiler Confirmed]`.
- **Runtime Profiling & Correlation (`costlens.profileProject`):**
  - **Python:** Isolated subprocess profiling via Scalene (1.x/2.x) with `cProfile` + `tracemalloc` + `timeit` fallback/supplementation and self-time CPU attribution.
  - **C++:** Valgrind Callgrind (`callgrind.out` / WSL Callgrind) or isolated `<chrono>` timed execution fallback.
- **Optimization Engine & Safe Diff Review (`costlens.optimizeFunction`, `costlens.editCandidate`):**
  - Deterministic Python & C++ optimization rules distinguishing executable `[Code Transformation]` rewrites from `[Guidance Only]` suggestions, syntax-checked (`ast.parse`) `Edit Candidate` editing in isolated temp files, and targeted `WorkspaceEdit` application preserving undo history.
- **Verification & Benchmarking (`costlens.benchmarkOptimization`):**
  - **Python:** In-memory `sys.meta_path` candidate staging with `pytest`/`unittest`/workload equivalence verification before reporting isolated `time.perf_counter_ns` + `tracemalloc` median/stddev deltas.
  - **C++:** Isolated workspace staging compiling multi-TU targets against standalone C++ tests, CMake/CTest, or Google Benchmark JSON / `<chrono>` timing harnesses.
- **Reports A, B, C & HTML/PDF Export (`costlens.generatePreReport`, `costlens.generatePostReport`, `costlens.generateComparisonReport`, `costlens.exportReportPdf`):**
  - Pre-Execution (Report A), Post-Execution (Report B), and Optimization Comparison (Report C) interactive webviews with self-contained HTML export and headless Chromium/Edge/WeasyPrint PDF export (`@media print` styling).

## Development Setup

### Prerequisites
- **Node.js (LTS)** and **npm**
- **VS Code** (`^1.85.0`)
- **Python 3.10+**
- Optional Python tools: `pip install radon scalene pytest`
- Optional C++ tools: `clang++` / `g++` / MSVC `cl.exe`, `clang-tidy`, `cmake`/`ctest`, Google Benchmark, or `valgrind` (Linux/WSL)
- Optional PDF export backend: Microsoft Edge, Google Chrome, Chromium, or `weasyprint`

### Build and Test
```bash
npm install
npm run compile
npm run test:unit
npm run test:ext
```

Press **F5** inside VS Code to launch the Extension Development Host using `.vscode/launch.json`.
