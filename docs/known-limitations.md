# Known Limitations

## Phase 1 & 2 Limitations
1. **Intra-Procedural Static Analysis (Python):** `python/ast_analyzer.py` inspects each function body independently without full inter-procedural call-graph or alias tracking. Calling an `O(n)` helper inside a loop is not multiplied into the caller's complexity automatically; confidence notes explain this uncertainty.
2. **Dynamic Python Typing:** Container type inference (e.g., distinguishing `list` vs `set` for `x in c`) relies on annotations and local assignments. Unknown containers are flagged with `low` confidence to avoid misleading warnings.
3. **Optional Radon Metrics:** Cyclomatic complexity and Halstead metrics require `radon` (`pip install radon`). When `radon` is absent, CostLens continues with AST analysis and records the omission in the Dashboard and Pre-Execution Report.
4. **`.gitignore` Negation & Nested Rules:** Top-level `.gitignore` exclusions are respected; negated patterns (`!pattern`) and nested directory `.gitignore` overrides are not yet evaluated.
5. **Windows Process Sandboxing:** Subprocess execution enforces `shell: false`, timeouts, output caps, and project path validation, but local subprocesses still execute under the host user's OS privileges.
6. **`@vscode/test-electron` on Windows Paths with Spaces:** `@vscode/test-electron` v2.4.1 spawns Electron with `shell: true` on Windows without quoting `--extensionTestsPath` / `--extensionDevelopmentPath` arguments containing spaces; extension host UI integration tests should be run from a path without spaces or launched via VS Code **F5** (`Run CostLens Extension`).

## Phase 3 Limitations
9. **Scalene on Windows & Short-Lived Scripts:** On Windows (`win32`), Scalene runs in `--cpu-only` mode or may fail depending on environment hooks, and sampling-based profilers can emit empty function tables for scripts completing faster than the sampling interval. CostLens automatically supplements or falls back to `cProfile` + `tracemalloc` and records exact tool/limitation provenance in Report B.
10. **`tracemalloc` Scope:** `tracemalloc` tracks allocations made through the Python memory allocator; direct C-extension `malloc` allocations (e.g., inside NumPy native buffers) are not captured when Scalene memory profiling is unavailable.
11. **Single-Input Profiling:** Runtime measurements reflect only the executed entrypoint and provided CLI arguments; static hotspots on unexecuted branches are labeled `unconfirmed-hotspot` rather than refuted.

## Phase 4 Limitations
12. **Structural Refactor Previews:** Complex multi-branch or inter-procedural patterns (such as high cyclomatic complexity, nested loops, `deque` migration, or divide-and-conquer index bounds) generate localized guidance previews rather than automated whole-function rewrites; always inspect the side-by-side diff before clicking **Accept & Apply**.
13. **Python-Only Optimization Rules:** Phase 4 optimization rules target Python findings; C++ optimization support will follow C++ static/runtime integration in Phase 6.

## Phase 5 & 6 Limitations
14. **Test-Coverage Dependency for Correctness Verification:** Automated correctness verification (`passed` vs. `inconclusive`) relies on the project's existing `pytest` / `unittest` suite and/or the selected entrypoint/call expression. When no unit tests cover a function and no runnable workload is supplied, CostLens honestly reports `inconclusive` rather than assuming equivalence.
15. **Python Heap Memory Only (`tracemalloc`):** Benchmark peak memory deltas measure Python heap allocations via `tracemalloc`; native C-extension allocations (e.g. NumPy C buffers) are outside `tracemalloc` scope.
16. **Optional Native C++ Tooling (`clang++`, `clang-tidy`, `valgrind`):** When Clang or `clang-tidy` is absent, CostLens runs its built-in deterministic C++ structural analyzer. Valgrind Callgrind is not natively available on Windows; without a compiler or `callgrind.out` file, C++ runtime profiling and C++ benchmarking record exact availability limitations rather than fabricating measurements.
17. **External Libraries & Complex CMake Link Graphs:** CostLens compiles multi-file C++ targets by linking the selected entrypoint with companion non-`main` `.cpp` files and applying `compile_commands.json` `-I`/`-D`/`-std=` flags; projects linking external third-party static/shared libraries outside standard/SDK include paths still require a pre-configured CMake/Google Benchmark build target.
