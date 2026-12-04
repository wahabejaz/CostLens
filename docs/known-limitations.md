# Known Limitations

## Phase 1 Limitations
1. **Structural AST Extraction Pending (Phase 2 & 6):** Phase 1 performs file, language, line-count, configuration, and dependency discovery. Function/class/loop/call extraction and complexity estimation will be added via Python AST + Radon in Phase 2 and Clang AST in Phase 6.
2. **`.gitignore` Negation & Nested Rules:** Top-level `.gitignore` exclusions are respected; negated patterns (`!pattern`) and nested directory `.gitignore` overrides are not yet evaluated.
3. **Header Classification (`.h`):** `.h` files are grouped under C++ source discovery; C vs. C++ header disambiguation will improve in Phase 6 when `compile_commands.json` and Clang tooling are integrated.
4. **Windows Process Sandboxing:** Subprocess execution enforces `shell: false`, timeouts, output caps, and project path validation, but local subprocesses still execute under the host user's OS privileges.
5. **`@vscode/test-electron` on Windows Paths with Spaces:** `@vscode/test-electron` v2.4.1 spawns Electron with `shell: true` on Windows without quoting `--extensionTestsPath` / `--extensionDevelopmentPath` arguments containing spaces; extension host UI integration tests should be run from a path without spaces or launched via VS Code **F5** (`Run CostLens Extension`).
