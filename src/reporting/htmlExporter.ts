import * as crypto from 'crypto';
import { CostFinding } from '../core/findings';
import {
  OptimizationComparisonReport,
  OptimizationRecommendationEntry,
  PostExecutionReport,
  PreExecutionReport,
} from './reportBuilder';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderJaxBadge(jax?: { transformationKind?: string }): string {
  if (!jax) {
    return '';
  }
  return ` <span class="badge badge-jax">JAX ${escapeHtml(jax.transformationKind ?? 'acceleration')}</span>`;
}

function renderOptimizationRecommendationsRows(
  items: readonly OptimizationRecommendationEntry[],
  includeMeasuredColumn: boolean
): string {
  const colCount = includeMeasuredColumn ? 7 : 6;
  if (items.length === 0) {
    return `<tr><td colspan="${colCount}" class="muted">No optimization recommendations generated.</td></tr>`;
  }
  return items
    .map((item) => {
      const evidenceBadge =
        item.evidenceSource === 'profiler-confirmed'
          ? '<span class="badge badge-confirmed">Profiler-Confirmed</span>'
          : '<span class="badge badge-estimate">Static Estimate</span>';
      const kindLabel =
        item.transformationKind === 'code-transformation'
          ? 'Code Transformation'
          : 'Guidance Only';
      const jaxInfoHtml = item.jax
        ? `<div class="muted">Requires optional <code>${escapeHtml(item.jax.requiresDependency)}</code>${
            item.jax.helperName
              ? ` &bull; helper <code>${escapeHtml(item.jax.helperName)}</code>`
              : ''
          }${item.jax.inputDescription ? `<br/>Inputs: ${escapeHtml(item.jax.inputDescription)}` : ''}</div>`
        : '';
      const caveats = [
        ...item.behaviorPreservationNotes.map((n) => `<li><strong>Behavior:</strong> ${escapeHtml(n)}</li>`),
        ...item.edgeCaseWarnings.map((w) => `<li><strong>Caveat:</strong> ${escapeHtml(w)}</li>`),
      ].join('');
      const snippetHtml =
        item.originalSnippet && item.suggestedSnippet
          ? `<details><summary>Preview diff snippet</summary><div class="snippet-grid"><div><div class="muted">Original</div><pre><code>${escapeHtml(item.originalSnippet)}</code></pre></div><div><div class="muted">Suggested</div><pre><code>${escapeHtml(item.suggestedSnippet)}</code></pre></div></div></details>`
          : '';
      const measuredCell = includeMeasuredColumn
        ? `<td><code>${escapeHtml(item.measuredSummary ?? 'Not executed / N/A')}</code></td>`
        : '';

      return `<tr>
        <td>${evidenceBadge}${renderJaxBadge(item.jax)}<div class="muted">${escapeHtml(kindLabel)} &bull; Priority ${item.priorityScore}/100</div></td>
        <td><code>${escapeHtml(item.relativePath)}:${item.line}</code>${
          item.functionName ? `<div class="muted">${escapeHtml(item.functionName)}</div>` : ''
        }</td>
        <td><strong>${escapeHtml(item.title)}</strong><div class="muted">${escapeHtml(item.category)} &bull; <code>${escapeHtml(item.ruleId)}</code></div>${jaxInfoHtml}<div class="muted">${escapeHtml(item.rationale)}</div>${snippetHtml}</td>
        <td><code>${escapeHtml(item.expectedComplexityDelta ?? item.staticComplexity ?? '—')}</code></td>
        ${measuredCell}
        <td><ul class="notes-list">${caveats || '<li class="muted">None</li>'}</ul></td>
      </tr>`;
    })
    .join('\n');
}

function renderOptimizationRecommendationsCard(
  items: readonly OptimizationRecommendationEntry[],
  includeMeasuredColumn: boolean
): string {
  const measuredHeader = includeMeasuredColumn ? '<th>Measured Runtime</th>' : '';
  return `<section class="card">
    <h2>Optimization Recommendations (${items.length})</h2>
    <p class="muted">Recommendations backed by <strong>Profiler-Confirmed</strong> runtime bottlenecks are ranked ahead of <strong>Static Estimate</strong> candidates. Expected complexity deltas are structural/asymptotic estimates; benchmark verification occurs after applying changes.</p>
    <table>
      <thead><tr><th>Evidence &amp; Priority</th><th>Location</th><th>Recommendation &amp; Rationale</th><th>Expected Delta (Estimate)</th>${measuredHeader}<th>Behavior &amp; Edge-Case Caveats</th></tr></thead>
      <tbody>${renderOptimizationRecommendationsRows(items, includeMeasuredColumn)}</tbody>
    </table>
  </section>`;
}

function renderFindingRows(findings: CostFinding[]): string {
  if (findings.length === 0) {
    return '<tr><td colspan="6" class="muted">None detected.</td></tr>';
  }
  return findings
    .map((f) => {
      const complexity = f.staticMetrics?.timeComplexity ?? '—';
      const confidence = f.staticMetrics
        ? `${f.staticMetrics.confidence} (${f.staticMetrics.confidenceReason})`
        : '—';
      return `<tr>
        <td><span class="badge badge-${escapeHtml(f.severity)}">${escapeHtml(f.severity.toUpperCase())}</span></td>
        <td><code>${escapeHtml(f.relativePath)}:${f.range.start.line}</code>${
          f.functionName ? `<div class="muted">${escapeHtml(f.functionName)}</div>` : ''
        }</td>
        <td><strong>${escapeHtml(f.title)}</strong><div class="muted">${escapeHtml(f.explanation)}</div></td>
        <td><code>${escapeHtml(complexity)}</code></td>
        <td>${escapeHtml(confidence)}</td>
        <td>${escapeHtml(f.suggestedImprovement)}</td>
      </tr>`;
    })
    .join('\n');
}

function generateCspNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

function buildReportCspMeta(nonce?: string): string {
  const scriptSrc = nonce ? ` script-src 'nonce-${nonce}';` : '';
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';${scriptSrc} img-src data:; base-uri 'none'; form-action 'none';" />`;
}

function renderExportBar(includeExportButton?: boolean): string {
  if (!includeExportButton) {
    return '';
  }
  return `<div class="export-actions">
    <button id="exportHtmlBtn" class="btn">Export HTML Report</button>
    <button id="exportPdfBtn" class="btn btn-secondary">Export PDF</button>
  </div>`;
}

function renderExportScript(includeExportButton?: boolean, nonce?: string): string {
  if (!includeExportButton) {
    return '';
  }
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
  return `<script${nonceAttr}>
    const vscode = acquireVsCodeApi();
    document.getElementById('exportHtmlBtn')?.addEventListener('click', () => {
      vscode.postMessage({ command: 'exportHtml' });
    });
    document.getElementById('exportPdfBtn')?.addEventListener('click', () => {
      vscode.postMessage({ command: 'exportPdf' });
    });
  </script>`;
}

const PRINT_AND_EXPORT_CSS = `
    .export-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .btn-secondary { background: transparent; color: var(--text); border: 1px solid var(--border); }
    @media print {
      @page { size: A4; margin: 12mm; }
      :root { --bg: #ffffff; --card: #ffffff; --border: #d0d7de; --text: #111827; --muted: #4b5563; --accent: #1d4ed8; }
      body { background: #ffffff; color: #111827; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .export-actions { display: none !important; }
      .card, .metric, tr { break-inside: avoid; }
      pre { background: #f6f8fa; }
    }`;

function renderJaxAnalysisCard(report: PreExecutionReport): string {
  const jax = report.jaxAnalysis;
  if (!jax) {
    return '';
  }
  const runtimeStatus = jax.jaxAvailable
    ? `available${jax.jaxVersion ? ` (JAX ${jax.jaxVersion})` : ''}`
    : 'not installed (optional) — static previews are still generated; verification and benchmarking require JAX';
  const installHintLine =
    !jax.jaxAvailable && report.toolStatus.jaxInstallHint
      ? `<div class="muted">Install hint: <code>${escapeHtml(report.toolStatus.jaxInstallHint)}</code></div>`
      : '';
  const unsuitableHtml =
    jax.unsuitable.length > 0
      ? `<table>
          <thead><tr><th>Function</th><th>Location</th><th>Reasons JAX Optimization Is Unsuitable</th></tr></thead>
          <tbody>${jax.unsuitable
            .map(
              (u) => `<tr>
                <td><code>${escapeHtml(u.functionName)}</code></td>
                <td><code>${escapeHtml(u.relativePath)}:${u.line}</code></td>
                <td><ul class="notes-list">${u.reasons
                  .map((r) => `<li>${escapeHtml(r)}</li>`)
                  .join('')}</ul></td>
              </tr>`
            )
            .join('\n')}</tbody>
        </table>`
      : '<p class="muted">No numeric functions were rejected by the JAX suitability checks.</p>';
  const limitationsHtml =
    jax.limitations.length > 0
      ? `<details><summary>JAX analysis limitations (${jax.limitations.length})</summary><ul class="notes-list">${jax.limitations
          .map((item) => `<li>${escapeHtml(item)}</li>`)
          .join('')}</ul></details>`
      : '';
  return `<section class="card">
    <h2>JAX Numerical Acceleration Analysis (Optional)</h2>
    <p class="muted">Static JAX suitability scan detected <strong>${jax.candidatesCount}</strong> candidate function(s) and <strong>${jax.unsuitable.length}</strong> unsuitable/unsupported function(s). JAX runtime: ${escapeHtml(runtimeStatus)}. Only conservative top-level numeric sequence operations are supported; arbitrary Python code is not transformed.</p>
    ${installHintLine}
    ${unsuitableHtml}
    ${limitationsHtml}
  </section>`;
}

export function renderPreExecutionReportHtml(
  report: PreExecutionReport,
  options?: { includeExportButton?: boolean }
): string {
  const distEntries = Object.entries(report.analysis.complexityDistribution);
  const distHtml =
    distEntries.length > 0
      ? distEntries
          .map(
            ([bucket, count]) =>
              `<li><span>${escapeHtml(bucket)}</span><strong>${count}</strong></li>`
          )
          .join('')
      : '<li class="muted">No functions analyzed.</li>';

  const expensiveFnsHtml =
    report.potentiallyExpensiveFunctions.length > 0
      ? report.potentiallyExpensiveFunctions
          .map(
            (fn) => `<tr>
              <td><code>${escapeHtml(fn.qualifiedName)}</code></td>
              <td><code>${escapeHtml(fn.relativePath)}:${fn.range.start.line}</code></td>
              <td><code>${escapeHtml(fn.estimatedTimeComplexity)}</code></td>
              <td><code>${escapeHtml(fn.estimatedSpaceComplexity)}</code></td>
              <td>${fn.maxLoopDepth}</td>
              <td>${fn.cyclomaticComplexity !== undefined ? `${fn.cyclomaticComplexity} (${escapeHtml(fn.cyclomaticRank ?? '')})` : 'N/A'}</td>
              <td>${escapeHtml(fn.confidence)}</td>
            </tr>`
          )
          .join('\n')
      : '<tr><td colspan="7" class="muted">No high-complexity or nested-loop functions identified.</td></tr>';

  const limitationsHtml = report.limitations
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');

  const parseErrorsHtml =
    report.parseErrors.length > 0
      ? `<section class="card">
          <h2>Parse Errors (${report.parseErrors.length})</h2>
          <ul>${report.parseErrors
            .map((e) => `<li><code>${escapeHtml(e.relativePath)}</code>: ${escapeHtml(e.error)}</li>`)
            .join('')}</ul>
        </section>`
      : '';

  const exportBar = renderExportBar(options?.includeExportButton);
  const cspNonce = options?.includeExportButton ? generateCspNonce() : undefined;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${buildReportCspMeta(cspNonce)}
  <title>CostLens Pre-Execution Cost Report — ${escapeHtml(report.project.name)}</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #11161d;
      --card: #1a222d;
      --border: #2b3748;
      --text: #e6edf3;
      --muted: #9aa7b8;
      --accent: #4ea1ff;
    }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 24px; background: var(--bg); color: var(--text); line-height: 1.5; }
    header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 20px; }
    .tag { display: inline-block; padding: 4px 10px; border-radius: 999px; background: rgba(78,161,255,0.16); color: var(--accent); font-size: 12px; font-weight: 600; margin-bottom: 8px; }
    h1 { margin: 0 0 4px 0; font-size: 22px; }
    h2 { margin: 0 0 12px 0; font-size: 16px; }
    .muted { color: var(--muted); font-size: 12px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .metric { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
    .metric .label { font-size: 12px; color: var(--muted); }
    .metric .value { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px; margin-bottom: 16px; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    ul.dist { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; }
    ul.dist li { display: flex; justify-content: space-between; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; }
    .badge { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: 700; }
    .badge-critical { background: #6e1414; color: #ffd4d4; }
    .badge-high { background: #7a3808; color: #ffe0c2; }
    .badge-medium { background: #5e4b08; color: #fff1b8; }
    .badge-low { background: #1d3d5c; color: #cfe8ff; }
    .badge-confirmed { background: #1e5c34; color: #c7f9d4; }
    .badge-estimate { background: #2c3e55; color: #d6e9ff; }
    .badge-jax { background: #3b2767; color: #e9dcff; }
    .notes-list { margin: 0; padding-left: 16px; font-size: 12px; }
    .snippet-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 6px; }
    pre { margin: 4px 0 0 0; padding: 8px; background: rgba(0,0,0,0.25); border: 1px solid var(--border); border-radius: 6px; overflow-x: auto; }
    .btn { background: var(--accent); color: #09131d; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; }
    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }${PRINT_AND_EXPORT_CSS}
  </style>
</head>
<body>
  <header>
    <div>
      <div class="tag">${escapeHtml(report.label)}</div>
      <h1>Pre-Execution Cost Report — ${escapeHtml(report.project.name)}</h1>
      <div class="muted">Generated ${escapeHtml(report.generatedAt)} &bull; Language: ${escapeHtml(report.project.languageMode)} &bull; Python ${escapeHtml(report.toolStatus.pythonVersion ?? 'N/A')} &bull; Radon ${escapeHtml(report.toolStatus.radonVersion ?? 'Not installed')}${
        report.toolStatus.jaxVersion || report.toolStatus.jaxInstallHint
          ? ` &bull; JAX ${escapeHtml(report.toolStatus.jaxVersion ?? 'Not installed (optional)')}`
          : ''
      }${
        report.toolStatus.cppCompiler
          ? ` &bull; C++: ${escapeHtml(report.toolStatus.cppCompiler)} (${escapeHtml(report.toolStatus.clangAst ?? 'structural')})`
          : ''
      }</div>
    </div>
    ${exportBar}
  </header>

  <section class="grid">
    <div class="metric"><div class="label">Files Scanned</div><div class="value">${report.project.filesScanned}</div></div>
    <div class="metric"><div class="label">Functions Analyzed</div><div class="value">${report.analysis.functionsAnalyzed}</div></div>
    <div class="metric"><div class="label">High-Priority Findings</div><div class="value">${report.highPriorityFindings.length}</div></div>
    <div class="metric"><div class="label">CPU Concerns</div><div class="value">${report.cpuConcerns.length}</div></div>
    <div class="metric"><div class="label">Memory Concerns</div><div class="value">${report.memoryConcerns.length}</div></div>
    <div class="metric"><div class="label">Optimization Opportunities</div><div class="value">${report.optimizationOpportunities.length}</div></div>
  </section>

  <section class="card">
    <h2>Estimated Complexity Distribution</h2>
    <ul class="dist">${distHtml}</ul>
  </section>

  <section class="card">
    <h2>Potentially Expensive Functions (Static Estimate)</h2>
    <table>
      <thead>
        <tr><th>Function</th><th>Location</th><th>Est. Time</th><th>Est. Space</th><th>Loop Depth</th><th>Cyclomatic (Branching)</th><th>Confidence</th></tr>
      </thead>
      <tbody>${expensiveFnsHtml}</tbody>
    </table>
  </section>

  <section class="card">
    <h2>High-Priority Findings (${report.highPriorityFindings.length})</h2>
    <table>
      <thead><tr><th>Severity</th><th>Location</th><th>Finding</th><th>Est. Complexity</th><th>Confidence</th><th>Suggested Improvement</th></tr></thead>
      <tbody>${renderFindingRows(report.highPriorityFindings)}</tbody>
    </table>
  </section>

  <section class="card">
    <h2>All CPU &amp; Memory Concerns (${report.cpuConcerns.length + report.memoryConcerns.length})</h2>
    <table>
      <thead><tr><th>Severity</th><th>Location</th><th>Finding</th><th>Est. Complexity</th><th>Confidence</th><th>Suggested Improvement</th></tr></thead>
      <tbody>${renderFindingRows([...report.cpuConcerns, ...report.memoryConcerns])}</tbody>
    </table>
  </section>

  ${renderOptimizationRecommendationsCard(report.optimizationRecommendations, false)}

  ${renderJaxAnalysisCard(report)}

  ${parseErrorsHtml}

  <section class="card">
    <h2>Analysis Limitations &amp; Confidence Notes</h2>
    <ul>${limitationsHtml}</ul>
  </section>

  ${renderExportScript(options?.includeExportButton, cspNonce)}
</body>
</html>`;
}

function formatBytesForHtml(bytes?: number): string {
  if (bytes === undefined || bytes === null) {
    return 'N/A';
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function formatMsForHtml(ms?: number): string {
  if (ms === undefined || ms === null) {
    return 'N/A';
  }
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(2)} ms`;
}

function renderCorrelatedRows(findings: CostFinding[]): string {
  if (findings.length === 0) {
    return '<tr><td colspan="6" class="muted">None in this category.</td></tr>';
  }
  return findings
    .map((f) => {
      const staticEst = f.staticMetrics?.timeComplexity
        ? `${f.staticMetrics.timeComplexity} (${f.staticMetrics.confidence})`
        : 'None (Runtime-Only)';
      const measuredParts: string[] = [];
      if (f.runtimeMetrics?.totalTimeMs !== undefined) {
        measuredParts.push(`Total: ${formatMsForHtml(f.runtimeMetrics.totalTimeMs)}`);
      }
      if (f.runtimeMetrics?.cpuPercent !== undefined) {
        measuredParts.push(`CPU: ${f.runtimeMetrics.cpuPercent}%`);
      }
      if (f.runtimeMetrics?.allocatedBytes !== undefined) {
        measuredParts.push(`Alloc: ${formatBytesForHtml(f.runtimeMetrics.allocatedBytes)}`);
      }
      if (f.runtimeMetrics?.callCount !== undefined) {
        measuredParts.push(`Calls: ${f.runtimeMetrics.callCount}`);
      }
      const measuredSummary = measuredParts.length > 0 ? measuredParts.join(' | ') : 'Not executed';
      const corrStatus = f.correlation?.status ?? 'not-profiled';

      return `<tr>
        <td><span class="badge badge-${escapeHtml(f.severity)}">${escapeHtml(f.severity.toUpperCase())}</span><div class="muted">${escapeHtml(corrStatus)}</div></td>
        <td><code>${escapeHtml(f.relativePath)}:${f.range.start.line}</code>${
          f.functionName ? `<div class="muted">${escapeHtml(f.functionName)}</div>` : ''
        }</td>
        <td><strong>${escapeHtml(f.title)}</strong><div class="muted">${escapeHtml(f.correlation?.explanation ?? f.explanation)}</div></td>
        <td><code>${escapeHtml(staticEst)}</code></td>
        <td><code>${escapeHtml(measuredSummary)}</code></td>
        <td>${escapeHtml(f.suggestedImprovement)}</td>
      </tr>`;
    })
    .join('\n');
}

export function renderPostExecutionReportHtml(
  report: PostExecutionReport,
  options?: { includeExportButton?: boolean }
): string {
  const measuredRows =
    report.topMeasuredFunctions.length > 0
      ? report.topMeasuredFunctions
          .map(
            (fn) => `<tr>
              <td><code>${escapeHtml(fn.qualifiedName)}</code></td>
              <td><code>${escapeHtml(fn.relativePath)}:${fn.range.start.line}</code></td>
              <td>${fn.confirmedBottleneck ? '<span class="badge badge-critical">CONFIRMED</span>' : '<span class="badge badge-low">LOW IMPACT</span>'}</td>
              <td>${escapeHtml(formatMsForHtml(fn.totalTimeMs))}</td>
              <td>${escapeHtml(formatMsForHtml(fn.selfTimeMs))}</td>
              <td>${fn.cpuPercent}%</td>
              <td>${escapeHtml(formatBytesForHtml(fn.allocatedBytes))}</td>
              <td>${fn.callCount !== undefined ? fn.callCount : 'N/A'}</td>
              <td><code>${escapeHtml(fn.sourceProfiler)}</code></td>
            </tr>`
          )
          .join('\n')
      : '<tr><td colspan="9" class="muted">No project functions were sampled or executed during this profiling run.</td></tr>';

  const limitationsHtml =
    report.limitations.length > 0
      ? report.limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join('')
      : '<li class="muted">No additional limitations recorded.</li>';

  const exportBar = renderExportBar(options?.includeExportButton);
  const cspNonceB = options?.includeExportButton ? generateCspNonce() : undefined;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${buildReportCspMeta(cspNonceB)}
  <title>CostLens Post-Execution Cost Report — ${escapeHtml(report.project.name)}</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #11161d;
      --card: #1a222d;
      --border: #2b3748;
      --text: #e6edf3;
      --muted: #9aa7b8;
      --accent: #3fb950;
    }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 24px; background: var(--bg); color: var(--text); line-height: 1.5; }
    header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 20px; }
    .tag { display: inline-block; padding: 4px 10px; border-radius: 999px; background: rgba(63,185,80,0.16); color: var(--accent); font-size: 12px; font-weight: 600; margin-bottom: 8px; }
    h1 { margin: 0 0 4px 0; font-size: 22px; }
    h2 { margin: 0 0 12px 0; font-size: 16px; }
    .muted { color: var(--muted); font-size: 12px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .metric { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
    .metric .label { font-size: 12px; color: var(--muted); }
    .metric .value { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px; margin-bottom: 16px; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    .env-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 8px; margin: 0; padding: 0; list-style: none; }
    .env-list li { border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; }
    .badge { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: 700; }
    .badge-critical { background: #6e1414; color: #ffd4d4; }
    .badge-high { background: #7a3808; color: #ffe0c2; }
    .badge-medium { background: #5e4b08; color: #fff1b8; }
    .badge-low { background: #1d3d5c; color: #cfe8ff; }
    .badge-confirmed { background: #1e5c34; color: #c7f9d4; }
    .badge-estimate { background: #2c3e55; color: #d6e9ff; }
    .badge-jax { background: #3b2767; color: #e9dcff; }
    .notes-list { margin: 0; padding-left: 16px; font-size: 12px; }
    .snippet-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 6px; }
    pre { margin: 4px 0 0 0; padding: 8px; background: rgba(0,0,0,0.25); border: 1px solid var(--border); border-radius: 6px; overflow-x: auto; }
    .btn { background: var(--accent); color: #09131d; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; }
    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }${PRINT_AND_EXPORT_CSS}
  </style>
</head>
<body>
  <header>
    <div>
      <div class="tag">${escapeHtml(report.label)}</div>
      <h1>Post-Execution Cost Report — ${escapeHtml(report.project.name)}</h1>
      <div class="muted">Generated ${escapeHtml(report.generatedAt)} &bull; Entrypoint: <code>${escapeHtml(report.project.entryRelativePath)}</code> &bull; Profiler: <code>${escapeHtml(report.environment.profilerTool)}</code></div>
    </div>
    ${exportBar}
  </header>

  <section class="grid">
    <div class="metric"><div class="label">Measured Run Time</div><div class="value">${escapeHtml(formatMsForHtml(report.profiling.totalRunTimeMs))}</div></div>
    <div class="metric"><div class="label">Peak Memory</div><div class="value">${escapeHtml(formatBytesForHtml(report.profiling.peakMemoryBytes))}</div></div>
    <div class="metric"><div class="label">Functions Profiled</div><div class="value">${report.profiling.functionsProfiled}</div></div>
    <div class="metric"><div class="label">Confirmed Bottlenecks</div><div class="value">${report.correlationSummary.confirmedCount + report.correlationSummary.runtimeOnlyCount}</div></div>
    <div class="metric"><div class="label">Low Runtime Impact</div><div class="value">${report.correlationSummary.lowImpactCount}</div></div>
    <div class="metric"><div class="label">Unconfirmed (Not Hit)</div><div class="value">${report.correlationSummary.unconfirmedCount}</div></div>
  </section>

  <section class="card">
    <h2>Execution Environment &amp; Provenance</h2>
    <ul class="env-list">
      <li><div class="muted">Operating System</div><strong>${escapeHtml(report.environment.os)}</strong></li>
      <li><div class="muted">Runtime Version</div><strong>${escapeHtml(report.environment.runtimeOrCompilerVersion)}</strong>${
        report.environment.compilerFlags && report.environment.compilerFlags.length > 0
          ? `<div class="muted">Flags: <code>${escapeHtml(report.environment.compilerFlags.join(' '))}</code></div>`
          : ''
      }</li>
      <li><div class="muted">Profiler Tool &amp; Version</div><strong>${escapeHtml(report.environment.profilerTool)} (${escapeHtml(report.environment.toolVersion)})</strong></li>
      <li><div class="muted">Profiled Input</div><code>${escapeHtml(report.environment.inputDescription)}</code></li>
    </ul>
  </section>

  <section class="card">
    <h2>Measured Function Profile</h2>
    <table>
      <thead>
        <tr><th>Function</th><th>Location</th><th>Status</th><th>Total Time</th><th>Self Time</th><th>CPU %</th><th>Allocated Memory</th><th>Calls</th><th>Profiler</th></tr>
      </thead>
      <tbody>${measuredRows}</tbody>
    </table>
  </section>

  <section class="card">
    <h2>Confirmed Static Hotspots (${report.confirmedBottlenecks.length})</h2>
    <table>
      <thead><tr><th>Severity &amp; Status</th><th>Location</th><th>Finding &amp; Correlation</th><th>Static Estimate</th><th>Measured Runtime</th><th>Suggested Improvement</th></tr></thead>
      <tbody>${renderCorrelatedRows(report.confirmedBottlenecks)}</tbody>
    </table>
  </section>

  <section class="card">
    <h2>Runtime-Only Bottlenecks (${report.runtimeOnlyBottlenecks.length})</h2>
    <table>
      <thead><tr><th>Severity &amp; Status</th><th>Location</th><th>Finding &amp; Correlation</th><th>Static Estimate</th><th>Measured Runtime</th><th>Suggested Improvement</th></tr></thead>
      <tbody>${renderCorrelatedRows(report.runtimeOnlyBottlenecks)}</tbody>
    </table>
  </section>

  <section class="card">
    <h2>Static Hotspots with Low Runtime Impact (${report.lowRuntimeImpactFindings.length})</h2>
    <table>
      <thead><tr><th>Severity &amp; Status</th><th>Location</th><th>Finding &amp; Correlation</th><th>Static Estimate</th><th>Measured Runtime</th><th>Suggested Improvement</th></tr></thead>
      <tbody>${renderCorrelatedRows(report.lowRuntimeImpactFindings)}</tbody>
    </table>
  </section>

  <section class="card">
    <h2>Unconfirmed Static Hotspots (${report.unconfirmedStaticHotspots.length})</h2>
    <table>
      <thead><tr><th>Severity &amp; Status</th><th>Location</th><th>Finding &amp; Correlation</th><th>Static Estimate</th><th>Measured Runtime</th><th>Suggested Improvement</th></tr></thead>
      <tbody>${renderCorrelatedRows(report.unconfirmedStaticHotspots)}</tbody>
    </table>
  </section>

  ${renderOptimizationRecommendationsCard(report.optimizationRecommendations, true)}

  <section class="card">
    <h2>Profiler Limitations &amp; Measurement Notes</h2>
    <ul>${limitationsHtml}</ul>
  </section>

  ${renderExportScript(options?.includeExportButton, cspNonceB)}
</body>
</html>`;
}

function formatMemoryDeltaForHtml(bytes?: number): string {
  if (bytes === undefined || bytes === null) {
    return 'N/A';
  }
  const sign = bytes > 0 ? '+' : bytes < 0 ? '-' : '';
  const abs = Math.abs(bytes);
  if (abs >= 1024 * 1024) {
    return `${sign}${(abs / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (abs >= 1024) {
    return `${sign}${(abs / 1024).toFixed(1)} KiB`;
  }
  return `${sign}${abs} B`;
}

export function renderOptimizationComparisonReportHtml(
  report: OptimizationComparisonReport,
  options?: { includeExportButton?: boolean }
): string {
  const comparisonRows =
    report.comparisons.length > 0
      ? report.comparisons
          .map((c) => {
            const statusBadge =
              c.correctnessStatus === 'passed'
                ? '<span class="badge badge-confirmed">PASSED</span>'
                : c.correctnessStatus === 'failed'
                  ? '<span class="badge badge-critical">FAILED</span>'
                  : '<span class="badge badge-medium">INCONCLUSIVE</span>';
            const evidenceBadge =
              c.evidenceSource === 'profiler-confirmed'
                ? '<span class="badge badge-confirmed">Profiler-Confirmed</span>'
                : '<span class="badge badge-estimate">Static Estimate</span>';
            const acceptedTag = c.accepted ? ' &bull; <span class="badge badge-low">APPLIED</span>' : '';
            const b = c.benchmark;
            const jaxDetails = b?.jax;
            const jaxMeta = c.jax;
            const hasJax = Boolean(jaxMeta || jaxDetails);
            const jaxBadge = hasJax
              ? renderJaxBadge({
                  transformationKind: jaxMeta?.transformationKind ?? jaxDetails?.transformationKind,
                })
              : '';
            const jaxNoteLines: string[] = [];
            if (hasJax) {
              jaxNoteLines.push(
                `<div class="muted">JAX <code>${escapeHtml(jaxMeta?.transformationKind ?? jaxDetails?.transformationKind ?? 'acceleration')}</code>${
                  jaxMeta
                    ? ` &bull; requires optional <code>${escapeHtml(jaxMeta.requiresDependency)}</code>`
                    : ''
                }${jaxMeta?.inputDescription ? ` &bull; ${escapeHtml(jaxMeta.inputDescription)}` : ''}</div>`
              );
            }
            if (jaxDetails) {
              const compileParts: string[] = [];
              if (jaxDetails.jitCompileTimeMs !== undefined) {
                compileParts.push(
                  `JIT compile est. ${formatMsForHtml(jaxDetails.jitCompileTimeMs)} excluded from steady-state` +
                    (jaxDetails.firstOptimizedCallMs !== undefined
                      ? ` (first optimized call ${formatMsForHtml(jaxDetails.firstOptimizedCallMs)})`
                      : '')
                );
              } else if (jaxDetails.firstOptimizedCallMs !== undefined) {
                compileParts.push(
                  `first optimized call ${formatMsForHtml(jaxDetails.firstOptimizedCallMs)} excluded from steady-state`
                );
              }
              if (jaxDetails.syncStrategy) {
                compileParts.push(`sync: ${escapeHtml(jaxDetails.syncStrategy)}`);
              }
              if (jaxDetails.benchmarkSize !== undefined) {
                compileParts.push(`benchmark size ${jaxDetails.benchmarkSize}`);
              }
              if (jaxDetails.verificationCases !== undefined) {
                compileParts.push(`${jaxDetails.verificationCases} verification case(s)`);
              }
              if (
                jaxDetails.toleranceRtol !== undefined ||
                jaxDetails.toleranceAtol !== undefined
              ) {
                compileParts.push(
                  `tolerance rtol=${jaxDetails.toleranceRtol ?? 'default'}, atol=${jaxDetails.toleranceAtol ?? 'default'}`
                );
              }
              if (compileParts.length > 0) {
                jaxNoteLines.push(`<div class="muted">${compileParts.join(' &bull; ')}</div>`);
              }
              const envParts: string[] = [];
              if (jaxDetails.jaxVersion) {
                envParts.push(`JAX ${jaxDetails.jaxVersion}`);
              }
              if (jaxDetails.jaxlibVersion) {
                envParts.push(`jaxlib ${jaxDetails.jaxlibVersion}`);
              }
              if (jaxDetails.x64Enabled !== undefined) {
                envParts.push(
                  `x64 ${jaxDetails.x64Enabled ? 'enabled' : 'disabled (float32/int32)'}`
                );
              }
              if (jaxDetails.devices && jaxDetails.devices.length > 0) {
                envParts.push(`devices: ${jaxDetails.devices.join(', ')}`);
              }
              if (envParts.length > 0) {
                jaxNoteLines.push(
                  `<div class="muted">${envParts.map((part) => escapeHtml(part)).join(' &bull; ')}</div>`
                );
              }
            }
            const jaxNotesHtml = jaxNoteLines.join('');
            const origTime = b
              ? `${formatMsForHtml(b.originalMedianMs)}<div class="muted">&plusmn; ${formatMsForHtml(b.originalStdDevMs)}</div>`
              : 'N/A';
            const optTime = b
              ? `${formatMsForHtml(b.optimizedMedianMs)}<div class="muted">&plusmn; ${formatMsForHtml(b.optimizedStdDevMs)}</div>`
              : 'N/A';
            const hasVerifiedSpeedup =
              c.correctnessStatus === 'passed' &&
              b !== undefined &&
              typeof b.speedupFactor === 'number' &&
              Number.isFinite(b.speedupFactor);
            const speedupCell = hasVerifiedSpeedup
              ? `<strong>${b!.speedupFactor!.toFixed(2)}x</strong><div class="muted">${b!.runs} runs (${b!.warmupRuns} warmup)</div>`
              : c.correctnessStatus === 'failed'
                ? '<span class="muted">Blocked (failed)</span>'
                : b
                  ? `<span class="muted">Unverified</span><div class="muted">${b.runs} runs (${b.warmupRuns} warmup)</div>`
                  : 'N/A';
            const memCell = b
              ? b.jax &&
                b.memoryDeltaBytes === undefined &&
                b.originalPeakMemoryBytes === undefined &&
                b.optimizedPeakMemoryBytes === undefined
                ? '<span class="muted">N/A</span><div class="muted">JAX device buffers are not captured by tracemalloc</div>'
                : `${escapeHtml(formatMemoryDeltaForHtml(b.memoryDeltaBytes))}<div class="muted">${escapeHtml(formatBytesForHtml(b.originalPeakMemoryBytes))} &rarr; ${escapeHtml(formatBytesForHtml(b.optimizedPeakMemoryBytes))}</div>`
              : 'N/A';

            return `<tr>
              <td>${statusBadge}${acceptedTag}${jaxBadge}<div class="muted" style="margin-top:4px">${evidenceBadge}</div></td>
              <td><code>${escapeHtml(c.relativePath)}</code>${
                c.functionName ? `<div class="muted">${escapeHtml(c.functionName)}</div>` : ''
              }</td>
              <td><strong>${escapeHtml(c.optimizationTitle)}</strong><div class="muted">${escapeHtml(c.category)} &bull; <code>${escapeHtml(c.ruleId)}</code></div><div class="muted">${escapeHtml(c.correctnessDetails ?? '')}</div>${jaxNotesHtml}</td>
              <td>${origTime}</td>
              <td>${optTime}</td>
              <td>${speedupCell}</td>
              <td>${memCell}</td>
            </tr>`;
          })
          .join('\n')
      : '<tr><td colspan="7" class="muted">No optimization candidates have been benchmarked yet.</td></tr>';

  const limitationsHtml =
    report.limitations.length > 0
      ? report.limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join('')
      : '<li class="muted">No additional limitations recorded.</li>';

  const exportBar = renderExportBar(options?.includeExportButton);
  const cspNonceC = options?.includeExportButton ? generateCspNonce() : undefined;
  const hasJaxComparisons = report.comparisons.some((c) =>
    Boolean(c.jax || c.benchmark?.jax)
  );
  const jaxBenchmarkedCount =
    report.summary.jaxBenchmarkedCount ??
    report.comparisons.filter((c) => Boolean(c.jax || c.benchmark?.jax)).length;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${buildReportCspMeta(cspNonceC)}
  <title>CostLens Optimization Comparison Report (Report C) — ${escapeHtml(report.project.name)}</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #11161d;
      --card: #1a222d;
      --border: #2b3748;
      --text: #e6edf3;
      --muted: #9aa7b8;
      --accent: #a371f7;
    }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 24px; background: var(--bg); color: var(--text); line-height: 1.5; }
    header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 20px; }
    .tag { display: inline-block; padding: 4px 10px; border-radius: 999px; background: rgba(163,113,247,0.18); color: var(--accent); font-size: 12px; font-weight: 600; margin-bottom: 8px; }
    h1 { margin: 0 0 4px 0; font-size: 22px; }
    h2 { margin: 0 0 12px 0; font-size: 16px; }
    .muted { color: var(--muted); font-size: 12px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .metric { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
    .metric .label { font-size: 12px; color: var(--muted); }
    .metric .value { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px; margin-bottom: 16px; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    .env-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px; margin: 0; padding: 0; list-style: none; }
    .env-list li { border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; }
    .badge { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: 700; }
    .badge-critical { background: #6e1414; color: #ffd4d4; }
    .badge-high { background: #7a3808; color: #ffe0c2; }
    .badge-medium { background: #5e4b08; color: #fff1b8; }
    .badge-low { background: #1d3d5c; color: #cfe8ff; }
    .badge-confirmed { background: #1e5c34; color: #c7f9d4; }
    .badge-estimate { background: #2c3e55; color: #d6e9ff; }
    .badge-jax { background: #3b2767; color: #e9dcff; }
    .notes-list { margin: 0; padding-left: 16px; font-size: 12px; }
    .snippet-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 6px; }
    pre { margin: 4px 0 0 0; padding: 8px; background: rgba(0,0,0,0.25); border: 1px solid var(--border); border-radius: 6px; overflow-x: auto; }
    .btn { background: var(--accent); color: #09131d; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; }
    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }${PRINT_AND_EXPORT_CSS}
  </style>
</head>
<body>
  <header>
    <div>
      <div class="tag">${escapeHtml(report.label)}</div>
      <h1>Optimization Comparison Report (Report C) — ${escapeHtml(report.project.name)}</h1>
      <div class="muted">Generated ${escapeHtml(report.generatedAt)} &bull; Runner: <code>${escapeHtml(report.environment.profilerTool)}</code> &bull; Runs: ${report.summary.runs} measured + ${report.summary.warmupRuns} warmup</div>
    </div>
    ${exportBar}
  </header>

  <section class="grid">
    <div class="metric"><div class="label">Candidates Evaluated</div><div class="value">${report.summary.totalEvaluated}</div></div>
    <div class="metric"><div class="label">Correctness Passed</div><div class="value">${report.summary.passedCount}</div></div>
    <div class="metric"><div class="label">Correctness Failed</div><div class="value">${report.summary.failedCount}</div></div>
    <div class="metric"><div class="label">Measured Faster</div><div class="value">${report.summary.improvedCount}</div></div>
    <div class="metric"><div class="label">Best Verified Speedup</div><div class="value">${report.summary.bestSpeedupFactor !== undefined ? `${report.summary.bestSpeedupFactor.toFixed(2)}x` : 'N/A'}</div></div>
    <div class="metric"><div class="label">Best Peak Memory Saved</div><div class="value">${report.summary.bestMemorySavingsBytes !== undefined ? escapeHtml(formatBytesForHtml(report.summary.bestMemorySavingsBytes)) : 'N/A'}</div></div>
    ${
      hasJaxComparisons
        ? `<div class="metric"><div class="label">JAX Benchmarked</div><div class="value">${jaxBenchmarkedCount}</div></div>`
        : ''
    }
  </section>

  <section class="card">
    <h2>Benchmark Methodology &amp; Environment Provenance</h2>
    <ul class="env-list">
      <li><div class="muted">Operating System</div><strong>${escapeHtml(report.environment.os)}</strong></li>
      <li><div class="muted">Runtime Version</div><strong>${escapeHtml(report.environment.runtimeOrCompilerVersion)}</strong>${
        report.environment.compilerFlags && report.environment.compilerFlags.length > 0
          ? `<div class="muted">Flags: <code>${escapeHtml(report.environment.compilerFlags.join(' '))}</code></div>`
          : ''
      }</li>
      <li><div class="muted">Benchmark Harness</div><strong>${escapeHtml(report.environment.profilerTool)} (${escapeHtml(report.environment.toolVersion)})</strong></li>
      <li><div class="muted">Workload / Input</div><code>${escapeHtml(report.environment.inputDescription)}</code></li>
    </ul>
  </section>

  <section class="card">
    <h2>Before vs. After Controlled Benchmark Results (${report.comparisons.length})</h2>
    <p class="muted">Candidates are staged purely in memory without modifying source files on disk. Warmup iterations precede interleaved original/candidate runs; median wall-clock duration and peak traced heap memory are reported alongside sample standard deviation.</p>
    ${
      hasJaxComparisons
        ? '<p class="muted">JAX candidates: every optimized call is synchronized inside the timer so asynchronous dispatch is included. The first optimized call (JIT tracing/compilation plus dispatch and first execution) is measured separately and excluded from steady-state samples; the estimated compile overhead shown is the first-call time minus the steady-state optimized median. JAX memory is not reported because tracemalloc does not capture device buffers. Verification uses deterministic auto-generated numeric inputs derived from annotations.</p>'
        : ''
    }
    <table>
      <thead>
        <tr><th>Correctness &amp; Evidence</th><th>Location</th><th>Optimization &amp; Verification Details</th><th>Original Median</th><th>Optimized Median</th><th>Speedup</th><th>Peak Memory Delta</th></tr>
      </thead>
      <tbody>${comparisonRows}</tbody>
    </table>
  </section>

  ${
    report.unbenchmarkedRecommendations.length > 0
      ? `<section class="card">
          <h2>Remaining Unbenchmarked Recommendations (${report.unbenchmarkedRecommendations.length})</h2>
          <table>
            <thead><tr><th>Evidence &amp; Priority</th><th>Location</th><th>Recommendation &amp; Rationale</th><th>Expected Delta (Estimate)</th><th>Behavior &amp; Edge-Case Caveats</th></tr></thead>
            <tbody>${renderOptimizationRecommendationsRows(report.unbenchmarkedRecommendations, false)}</tbody>
          </table>
        </section>`
      : ''
  }

  <section class="card">
    <h2>Benchmark Limitations &amp; Methodology Notes</h2>
    <ul>${limitationsHtml}</ul>
  </section>

  ${renderExportScript(options?.includeExportButton, cspNonceC)}
</body>
</html>`;
}
