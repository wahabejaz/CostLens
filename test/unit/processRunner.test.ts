import * as assert from 'assert';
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
});
