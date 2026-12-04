# CostLens

**An Intelligent Project-Level Code Cost Analysis and Optimization Extension for Visual Studio Code**

CostLens helps Python and C++ developers scan entire projects, estimate computational cost statically before execution, profile actual runtime behavior, generate deterministic optimization candidates with side-by-side review, and verify improvements through controlled benchmarking.

> **Current Status:** Phase 1 (Project Foundation) complete. See [Architecture](docs/architecture.md), [Development Progress](docs/development-progress.md), and [Known Limitations](docs/known-limitations.md).

## Features Implemented (Phase 1)

- Dedicated **CostLens** activity-bar icon and sidebar (`Dashboard` and `Findings` views).
- Non-destructive **Project Scanner** (`CostLens: Scan Entire Project`) with:
  - Workspace root detection and multi-root picker.
  - Python (`.py`, `.pyw`) and C++ (`.cpp`, `.cc`, `.cxx`, `.c++`, `.hpp`, `.hh`, `.hxx`, `.h++`, `.h`) classification.
  - Project configuration & dependency detection (`pyproject.toml`, `requirements.txt`, `CMakeLists.txt`, `compile_commands.json`, `vcpkg.json`, etc.).
  - Configurable exclusions (`costlens.excludePatterns`), `.gitignore` support, symlink-escape protection, and max file size guard.
  - Progress reporting and cancellation support.
- **Unified Internal Representation (IR)** in `src/core/findings.ts` separating static estimates from runtime measurements.
- **Security Primitives**: path containment checks (`src/security/pathValidator.ts`) and shell-free timeout-enforced subprocess runner (`src/security/processRunner.ts`).

## Development Setup

### Prerequisites
- **Node.js (LTS)** and **npm**
- **VS Code** (`^1.85.0`)
- **Python 3.10+** (required starting Phase 2)

### Build and Test
```bash
npm install
npm run compile
npm run test:unit
```

Press **F5** inside VS Code to launch the Extension Development Host using `.vscode/launch.json`.
