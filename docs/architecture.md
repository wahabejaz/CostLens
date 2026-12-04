# CostLens Architecture

## Overview

CostLens is a VS Code extension for Python and C++ that combines project-wide discovery, static complexity/pattern estimation, runtime profiling, deterministic optimization candidate generation, and controlled benchmarking.

Its central design rule is **separation of concerns**:
1. **Extension UI & Providers** (`src/extension.ts`, `src/providers/`, `src/commands/`) handle VS Code presentation and user interaction only.
2. **Project Scanner** (`src/scanner/`) discovers files, languages, configs, and dependencies non-destructively.
3. **Tool Integrations** (`src/integrations/`) isolate language-specific external tools (Python AST/Radon/Scalene in `python/`, Clang/clang-tidy/Callgrind/Google Benchmark in `cpp/`).
4. **Core Intelligence** (`src/core/`) normalizes tool outputs into a Unified Internal Representation (`CostFinding`) and performs cost modeling, static/runtime correlation, and optimization selection.
5. **Benchmarking & Reporting** (`src/benchmarking/`, `src/reporting/`) verify equivalence, measure performance deltas, and generate Reports A, B, and C.
6. **Security & Process Isolation** (`src/security/`) prevent path traversal and shell command injection and enforce execution timeouts.

## Unified Internal Representation (`src/core/findings.ts`)

Both Python and C++ adapters normalize findings into `CostFinding`, keeping:
- **`staticMetrics` (`isEstimate: true`):** symbolic complexity, loop nesting depth, cyclomatic complexity, Halstead metrics, and confidence reason.
- **`runtimeMetrics`:** profiler-measured execution time, CPU%, memory consumption, call counts, and full environment metadata (`os`, tool version, input description, limitations).
- **`correlation`:** explicit link explaining whether static hotspots were confirmed at runtime.
- **`optimization`:** candidate code stored outside user source files, assumptions, correctness verification status, and benchmark comparison metrics.

## Security Boundaries

- Arbitrary user code is never evaluated or imported inside the VS Code Node.js extension host.
- External analyzers and profilers run via `runProcess()` (`child_process.spawn` with `shell: false`), strict timeouts, `AbortSignal` cancellation, and bounded stdout/stderr buffers.
- Path validation (`isPathInsideRoot`, `resolveSafePath`) verifies candidate paths and symlink targets remain inside the workspace root.
- Original user files are never modified during scanning, profiling, optimization generation, or benchmarking; edits apply only upon explicit user acceptance.

## Development Workflow & Branching

- `main`: stable, verified milestones only.
- Feature branches (`feat/...`, `fix/...`): all new phases and features are developed and tested on branches, reviewed via `git diff`, and merged into `main` only after passing tests.
