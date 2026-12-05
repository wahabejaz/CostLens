import { CostFinding } from '../core/findings';
import { PreExecutionReport } from './reportBuilder';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

  const exportBar = options?.includeExportButton
    ? `<button id="exportHtmlBtn" class="btn">Export HTML Report</button>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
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
    .btn { background: var(--accent); color: #09131d; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; cursor: pointer; }
    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
  </style>
</head>
<body>
  <header>
    <div>
      <div class="tag">${escapeHtml(report.label)}</div>
      <h1>Pre-Execution Cost Report — ${escapeHtml(report.project.name)}</h1>
      <div class="muted">Generated ${escapeHtml(report.generatedAt)} &bull; Language: ${escapeHtml(report.project.languageMode)} &bull; Python ${escapeHtml(report.toolStatus.pythonVersion ?? 'N/A')} &bull; Radon ${escapeHtml(report.toolStatus.radonVersion ?? 'Not installed')}</div>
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

  ${parseErrorsHtml}

  <section class="card">
    <h2>Analysis Limitations &amp; Confidence Notes</h2>
    <ul>${limitationsHtml}</ul>
  </section>

  ${
    options?.includeExportButton
      ? `<script>
          const vscode = acquireVsCodeApi();
          document.getElementById('exportHtmlBtn')?.addEventListener('click', () => {
            vscode.postMessage({ command: 'exportHtml' });
          });
        </script>`
      : ''
  }
</body>
</html>`;
}
