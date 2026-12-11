import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { runProcess } from '../security/processRunner';

export interface PdfRendererSpec {
  kind: 'chromium' | 'weasyprint';
  command: string;
  displayName: string;
}

export interface PdfExportResult {
  ok: boolean;
  outputPath?: string;
  renderer?: string;
  reason?: string;
  installHint?: string;
}

function getChromiumCandidates(plat: NodeJS.Platform): Array<{ command: string; displayName: string }> {
  if (plat === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? '';
    return [
      {
        command: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        displayName: 'Microsoft Edge (headless)',
      },
      {
        command: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        displayName: 'Microsoft Edge (headless)',
      },
      {
        command: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        displayName: 'Google Chrome (headless)',
      },
      {
        command: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        displayName: 'Google Chrome (headless)',
      },
      ...(localAppData
        ? [
            {
              command: path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
              displayName: 'Google Chrome (headless)',
            },
          ]
        : []),
      { command: 'msedge', displayName: 'Microsoft Edge (headless)' },
      { command: 'chrome', displayName: 'Google Chrome (headless)' },
    ];
  }

  if (plat === 'darwin') {
    return [
      {
        command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        displayName: 'Google Chrome (headless)',
      },
      {
        command: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        displayName: 'Microsoft Edge (headless)',
      },
      {
        command: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        displayName: 'Chromium (headless)',
      },
      { command: 'google-chrome', displayName: 'Google Chrome (headless)' },
      { command: 'chromium', displayName: 'Chromium (headless)' },
    ];
  }

  return [
    { command: 'google-chrome', displayName: 'Google Chrome (headless)' },
    { command: 'chromium', displayName: 'Chromium (headless)' },
    { command: 'chromium-browser', displayName: 'Chromium (headless)' },
    { command: 'microsoft-edge', displayName: 'Microsoft Edge (headless)' },
  ];
}

/**
 * Discovers an installed headless browser or WeasyPrint binary capable of
 * converting CostLens standalone HTML reports into PDF without external npm bloat.
 */
export async function discoverPdfRenderer(
  platformOverride?: NodeJS.Platform,
  existsFn: (p: string) => boolean = fs.existsSync,
  runProcessFn: typeof runProcess = runProcess
): Promise<PdfRendererSpec | null> {
  const plat = platformOverride ?? process.platform;

  for (const cand of getChromiumCandidates(plat)) {
    const isAbs = path.isAbsolute(cand.command);
    if (isAbs) {
      if (existsFn(cand.command)) {
        return { kind: 'chromium', command: cand.command, displayName: cand.displayName };
      }
      continue;
    }
    try {
      const probe = await runProcessFn(cand.command, ['--version'], { timeoutMs: 3000 });
      if (probe.exitCode === 0 && !probe.timedOut) {
        return { kind: 'chromium', command: cand.command, displayName: cand.displayName };
      }
    } catch {
      // Binary not on PATH
    }
  }

  try {
    const weasy = await runProcessFn('weasyprint', ['--version'], { timeoutMs: 3000 });
    if (weasy.exitCode === 0 && !weasy.timedOut) {
      return { kind: 'weasyprint', command: 'weasyprint', displayName: 'WeasyPrint' };
    }
  } catch {
    // WeasyPrint not installed
  }

  return null;
}

/**
 * Renders standalone CostLens report HTML to a PDF file using headless Chromium/Edge
 * or WeasyPrint inside an isolated temp HTML stage.
 */
export async function exportHtmlToPdf(options: {
  htmlContent: string;
  outputPdfPath: string;
  timeoutMs?: number;
  renderer?: PdfRendererSpec | null;
  runProcessFn?: typeof runProcess;
  tempRootDir?: string;
}): Promise<PdfExportResult> {
  const timeoutMs = options.timeoutMs ?? 20000;
  const outputPdfPath = path.resolve(options.outputPdfPath);
  const runProc = options.runProcessFn ?? runProcess;
  const renderer =
    options.renderer !== undefined
      ? options.renderer
      : await discoverPdfRenderer(undefined, fs.existsSync, runProc);

  if (!renderer) {
    return {
      ok: false,
      reason:
        'No headless PDF renderer (Microsoft Edge, Google Chrome, Chromium, or WeasyPrint) was found.',
      installHint:
        'Install Microsoft Edge / Google Chrome or `pip install weasyprint`, or export HTML and print to PDF from your browser.',
    };
  }

  const tempParent = options.tempRootDir ? path.resolve(options.tempRootDir) : os.tmpdir();
  const tmpDir = await fs.promises.mkdtemp(path.join(tempParent, 'costlens-pdf-'));
  const tmpHtmlPath = path.join(tmpDir, 'report.html');
  const tmpPdfPath = path.join(tmpDir, 'report.pdf');
  const userDataDir = path.join(tmpDir, 'browser-profile');

  try {
    await fs.promises.writeFile(tmpHtmlPath, options.htmlContent, 'utf8');
    if (renderer.kind === 'chromium') {
      await fs.promises.mkdir(userDataDir, { recursive: true });
    }

    const args =
      renderer.kind === 'chromium'
        ? [
            '--headless',
            '--disable-gpu',
            '--no-pdf-header-footer',
            `--user-data-dir=${userDataDir}`,
            `--print-to-pdf=${tmpPdfPath}`,
            pathToFileURL(tmpHtmlPath).toString(),
          ]
        : [tmpHtmlPath, tmpPdfPath];

    const res = await runProc(renderer.command, args, {
      timeoutMs,
      maxOutputBytes: 1024 * 1024,
    });

    if (res.timedOut) {
      return {
        ok: false,
        renderer: renderer.displayName,
        reason: `PDF export timed out after ${timeoutMs} ms.`,
      };
    }

    if (res.exitCode !== 0) {
      return {
        ok: false,
        renderer: renderer.displayName,
        reason: res.stderr.trim() || res.stdout.trim() || `Renderer exited with code ${res.exitCode}.`,
      };
    }

    if (!fs.existsSync(tmpPdfPath)) {
      return {
        ok: false,
        renderer: renderer.displayName,
        reason: 'PDF renderer finished without creating output file.',
      };
    }

    const head = await fs.promises.readFile(tmpPdfPath);
    if (head.length < 8 || !head.subarray(0, 5).toString('ascii').startsWith('%PDF-')) {
      return {
        ok: false,
        renderer: renderer.displayName,
        reason: 'Generated file is not a valid PDF document.',
      };
    }

    await fs.promises.mkdir(path.dirname(outputPdfPath), { recursive: true });
    await fs.promises.copyFile(tmpPdfPath, outputPdfPath);

    return {
      ok: true,
      outputPath: outputPdfPath,
      renderer: renderer.displayName,
    };
  } catch (err) {
    return {
      ok: false,
      renderer: renderer.displayName,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
