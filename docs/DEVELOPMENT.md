# Development Guide

## Prerequisites

- **Node.js** `20.19+` or `22+` (LTS) and `npm`
- **Python** `3.10+`
- **Visual Studio Code** `1.85.0+`

## Getting Started

```powershell
npm install
npm run compile
```

- Press **F5** inside VS Code to launch an Extension Development Host using `.vscode/launch.json`.
- Use `npm run watch` for incremental `esbuild` rebuilds during development.

## Repository Layout

- `src/extension.ts` — Extension activation and command/provider wiring.
- `src/commands/` — Command handlers (`scanProject`, `analyzeProject`, `profileProject`, `optimizeCode`, `benchmarkOptimization`, `generateReport`, `checkEnvironment`).
- `src/scanner/` — Workspace file discovery and exclusion matching.
- `src/integrations/` — Python, C++, and toolchain detection adapters.
- `src/core/` — Findings model, cost model, correlation, deterministic optimization rules, and Python AST refactor helpers.
- `src/benchmarking/` — Python & C++ isolated verification and benchmarking orchestrators.
- `src/providers/` — TreeViews, Diagnostics, CodeLens, Hover, CodeActions, Decorations, and Webviews.
- `src/reporting/` — Report A/B/C builders, CSP-protected HTML exporter, and headless PDF exporter.
- `src/security/` — Path containment, `shell: false` / process-tree termination runner, and Workspace Trust checks.
- `python/` — Standalone Python analysis, profiling, and benchmarking scripts.
- `demo/` — Self-contained Python + C++ demo project.

## Packaging Locally

```powershell
npx vsce ls
npx vsce package --target win32-x64
```
