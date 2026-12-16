# Installing CostLens (Windows x64)

## Supported Environment

- **Operating System:** Windows 10 / Windows 11 (x64 initial release target)
- **VS Code:** `1.85.0` or newer
- **Python:** Python `3.10+` (for Python project scanning & analysis; `3.12+` tested)

## Installing the Extension

### Option 1 — Install from VSIX (Local / GitHub Releases)

1. Download `costlens-win32-x64-0.1.0.vsix` from the repository **Releases** page (or build locally with `npx vsce package --target win32-x64`).
2. Open Visual Studio Code and run either:
   - Extensions sidebar (`Ctrl+Shift+X`) → `...` menu → **Install from VSIX...**, or
   - Terminal:
     ```powershell
     code --install-extension costlens-win32-x64-0.1.0.vsix
     ```
3. Reload VS Code when prompted and click the **CostLens** icon in the Activity Bar.

### Option 2 — Install from VS Code Marketplace

Once published under publisher `wahabejaz`, search for **CostLens** in the VS Code Extensions view (`wahabejaz.costlens`).

## Configuring Dependencies

After installing, open your workspace and run **`CostLens: Check Environment & Dependencies`** from the Command Palette (`Ctrl+Shift+P`).

| Dependency | Requirement | Setup Command / Notes |
| :--- | :--- | :--- |
| **Python 3** | Required for Python projects | Install from [python.org](https://www.python.org) or set `costlens.pythonPath` |
| **Radon** | Optional (cyclomatic/Halstead metrics) | `pip install radon` |
| **Scalene** | Optional (Python sampling profiler) | `pip install scalene` (`cProfile+tracemalloc` runs automatically if absent) |
| **pytest** | Optional (verification test runner) | `pip install pytest` (`unittest` works via Python stdlib) |
| **JAX** | Optional (numerical acceleration previews, verification & benchmarking) | `python -m pip install jax` in the project environment or configured Python interpreter. Static analysis/previews work without JAX; non-JAX and C++ workflows are unaffected |
| **C++ Compiler** | Optional (native C++ profile/benchmark) | Install VS C++ Build Tools (`cl.exe`), LLVM/Clang (`winget install LLVM.LLVM`), or MSYS2 `g++` |
| **Google Benchmark** | Optional (C++ microbenchmarks) | `vcpkg install benchmark` or configure `costlens.googleBenchmarkPath` |
| **PDF Renderer** | Optional (PDF export) | Microsoft Edge or Google Chrome (pre-installed on most Windows 10/11 machines) or `pip install weasyprint` |
