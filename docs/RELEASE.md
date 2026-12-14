# Release & Publishing Guide

## Pre-Release Checklist

1. Confirm all changes are reviewed and `git status` is clean.
2. Verify build, unit tests, and package contents:
   ```powershell
   npm run compile
   npm run test:unit
   npx vsce ls
   npx vsce package --target win32-x64
   ```
3. Verify local installation from the generated VSIX in a clean VS Code profile:
   ```powershell
   code --install-extension costlens-win32-x64-<version>.vsix --user-data-dir <clean-dir>
   ```
4. Confirm version number in `package.json` and release notes in `CHANGELOG.md`.

## GitHub Release Workflow (`.github/workflows/release.yml`)

- Triggered on version tags (`v*`, e.g., `v0.1.0`) or manual `workflow_dispatch`.
- Runs full compilation and tests on Windows x64, packages `costlens-win32-x64-<version>.vsix` plus `.sha256` checksum, and attaches artifacts to the GitHub Release using `GITHUB_TOKEN` (`permissions: contents: write`).

## VS Code Marketplace Trusted Publishing (`.github/workflows/publish-marketplace.yml`)

CostLens uses GitHub Actions **OIDC Trusted Publishing** (`id-token: write` + `vsce publish --oidc`) rather than long-lived Azure DevOps PATs:

1. Verify publisher `wahabejaz` in the [Visual Studio Marketplace Publisher Portal](https://marketplace.visualstudio.com/manage).
2. Configure a **Trusted Publishing policy** linking GitHub repository `wahabejaz/CostLens` and `.github/workflows/publish-marketplace.yml` to publisher `wahabejaz`.
3. Trigger the **Publish to VS Code Marketplace** workflow manually via GitHub Actions `workflow_dispatch` once ready for public release.
