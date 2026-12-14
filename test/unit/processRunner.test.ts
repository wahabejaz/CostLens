import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runProcess } from '../../src/security/processRunner';

describe('processRunner', () => {
  it('executes a command safely without shell interpolation', async () => {
    const marker = 'hello & $(echo should-not-expand)';
    const res = await runProcess(process.execPath, ['-e', 'console.log(process.argv[1])', marker], {
      timeoutMs: 5000,
    });

    assert.strictEqual(res.exitCode, 0);
    assert.strictEqual(res.timedOut, false);
    assert.strictEqual(res.cancelled, false);
    assert.strictEqual(res.stdout.trim(), marker);
  });

  it('terminates processes that exceed timeoutMs', async () => {
    const res = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      timeoutMs: 150,
    });

    assert.strictEqual(res.timedOut, true);
  });

  it('supports cancellation via AbortSignal', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);

    const res = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      timeoutMs: 5000,
      signal: controller.signal,
    });

    assert.strictEqual(res.cancelled, true);
  });

  it('caps output exceeding maxOutputBytes', async () => {
    const res = await runProcess(
      process.execPath,
      ['-e', 'process.stdout.write("A".repeat(4096))'],
      { timeoutMs: 5000, maxOutputBytes: 512 }
    );

    assert.strictEqual(res.truncated, true);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 512);
  });

  it('terminates spawned child process trees on timeout', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'costlens-proctree-'));
    const pidFile = path.join(tmpDir, 'child.pid');
    const parentScript = [
      'const { spawn } = require("child_process");',
      'const fs = require("fs");',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      'setTimeout(() => {}, 30000);',
    ].join('\n');

    try {
      const res = await runProcess(process.execPath, ['-e', parentScript], {
        timeoutMs: 400,
      });
      assert.strictEqual(res.timedOut, true);
      if (fs.existsSync(pidFile)) {
        const childPid = Number(await fs.promises.readFile(pidFile, 'utf8'));
        await new Promise((r) => setTimeout(r, 250));
        let alive = true;
        try {
          process.kill(childPid, 0);
        } catch {
          alive = false;
        }
        assert.strictEqual(alive, false, `Grandchild PID ${childPid} should be terminated`);
      }
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
