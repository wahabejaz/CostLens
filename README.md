# CostLens

**An Intelligent Project-Level Code Cost Analysis and Optimization Extension for Visual Studio Code**

CostLens helps Python and C++ developers scan entire projects, estimate computational cost statically before execution, profile actual runtime behavior, generate deterministic optimization candidates with side-by-side review, and verify improvements through controlled benchmarking.

> **Current Status:** Phase 2 (Python Static Analysis & Highlighting) implemented. See [Architecture](docs/architecture.md), [Development Progress](docs/development-progress.md), and [Known Limitations](docs/known-limitations.md).

## Features Implemented

### Phase 1 — Project Foundation
- Dedicated **CostLens** activity-bar icon and sidebar (`Dashboard` and `Findings` views).
- Non-destructive **Project Scanner** (`CostLens: Scan Entire Project`) with workspace root detection, Python/C++ classification, config/dependency discovery, configurable exclusions (`costlens.excludePatterns`), `.gitignore` support, symlink safety, progress reporting, and cancellation.
- **Unified Internal Representation (IR)** in `src/core/findings.ts` separating static estimates from runtime measurements.
- **Security Primitives**: path containment (`src/security/pathValidator.ts`) and shell-free timeout-enforced subprocess execution (`src/security/processRunner.ts`).

### Phase 2 — Python Static Analysis & Highlighting
- **Python AST Analyzer** (`python/ast_analyzer.py`) extracting functions, classes, loops, conditionals, calls, symbolic time/space complexity estimates, operation estimates, and performance patterns (nested loops, linear membership tests inside loops, repeated loop-invariant calls/regex compilation, string concatenation in loops, unnecessary list comprehensions, `deepcopy` in loops, quadratic swap patterns, and unmemoized branching recursion).
- **Radon Integration** (`python/radon_adapter.py` + `src/integrations/toolManager.ts`) collecting Cyclomatic Complexity and Halstead metrics when `radon` is installed, and degrading gracefully with installation instructions when absent.
- **Code Cost Highlighter** using native VS Code Diagnostics, CodeLens, Hover tooltips, Code Actions, and editor Decorations—clearly distinguishing `[Static Estimate]` from `[Profiler Confirmed]` bottlenecks.
- **Pre-Execution Cost Report (Report A)** (`CostLens: Generate Pre-Execution Report`) rendered in a VS Code Webview with self-contained HTML export.

## Development Setup

### Prerequisites
- **Node.js (LTS)** and **npm**
- **VS Code** (`^1.85.0`)
- **Python 3.10+**
- Optional Python package for full Phase 2 metrics: `pip install radon`

### Build and Test
```bash
npm install
npm run compile
npm run test:unit
```

Press **F5** inside VS Code to launch the Extension Development Host using `.vscode/launch.json`.
