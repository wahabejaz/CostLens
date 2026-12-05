# Known Limitations

## Phase 1 & 2 Limitations
1. **Intra-Procedural Static Analysis (Python):** `python/ast_analyzer.py` inspects each function body independently without full inter-procedural call-graph or alias tracking. Calling an `O(n)` helper inside a loop is not multiplied into the caller's complexity automatically; confidence notes explain this uncertainty.
2. **Dynamic Python Typing:** Container type inference (e.g., distinguishing `list` vs `set` for `x in c`) relies on annotations and local assignments. Unknown containers are flagged with `low` confidence to avoid misleading warnings.
3. **Optional Radon Metrics:** Cyclomatic complexity and Halstead metrics require `radon` (`pip install radon`). When `radon` is absent, CostLens continues with AST analysis and records the omission in the Dashboard and Pre-Execution Report.
4. **C++ Static & Runtime Support Pending (Phase 6):** C++ files are discovered and counted in Phase 1/2, while Clang AST, `clang-tidy`, Callgrind, and Google Benchmark are scheduled for Phase 6.
5. **`.gitignore` Negation & Nested Rules:** Top-level `.gitignore` exclusions are respected; negated patterns (`!pattern`) and nested directory `.gitignore` overrides are not yet evaluated.
6. **Header Classification (`.h`):** `.h` files are grouped under C++ source discovery; C vs. C++ header disambiguation will improve in Phase 6.
7. **Windows Process Sandboxing:** Subprocess execution enforces `shell: false`, timeouts, output caps, and project path validation, but local subprocesses still execute under the host user's OS privileges.
8. **`@vscode/test-electron` on Windows Paths with Spaces:** `@vscode/test-electron` v2.4.1 spawns Electron with `shell: true` on Windows without quoting `--extensionTestsPath` / `--extensionDevelopmentPath` arguments containing spaces; extension host UI integration tests should be run from a path without spaces or launched via VS Code **F5** (`Run CostLens Extension`).
