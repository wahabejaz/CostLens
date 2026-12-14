import * as assert from 'assert';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runProcess, terminateChildProcess } from '../../src/security/processRunner';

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

  it('handles async Windows taskkill spawn errors without throwing and falls back to child.kill()', async () => {
    let fallbackKillCalls = 0;
    let spawnOptionsChecked = false;
    const mockChild = {
      pid: 424242,
      killed: false,
      exitCode: null as number | null,
      kill: () => {
        fallbackKillCalls++;
        mockChild.killed = true;
        return true;
      },
    };

    const fakeKiller = new EventEmitter() as EventEmitter & { unref: () => void };
    fakeKiller.unref = () => {};

    terminateChildProcess(mockChild, {
      platform: 'win32',
      spawnFn: ((command: string, args: readonly string[], opts: { shell?: boolean }) => {
        assert.strictEqual(command, 'taskkill');
        assert.deepStrictEqual(args, ['/PID', '424242', '/T', '/F']);
        assert.strictEqual(opts.shell, false);
        spawnOptionsChecked = true;
        process.nextTick(() => {
          fakeKiller.emit('error', new Error('spawn taskkill ENOENT'));
        });
        return fakeKiller as unknown as ReturnType<typeof import('child_process').spawn>;
      }) as typeof import('child_process').spawn,
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(spawnOptionsChecked, true);
    assert.strictEqual(fallbackKillCalls, 1);
  });

  it('handles synchronous Windows taskkill spawn failure and falls back to child.kill()', () => {
    let fallbackKillCalls = 0;
    const mockChild = {
      pid: 515151,
      killed: false,
      exitCode: null as number | null,
      kill: () => {
        fallbackKillCalls++;
        mockChild.killed = true;
        return true;
      },
    };

    terminateChildProcess(mockChild, {
      platform: 'win32',
      spawnFn: (() => {
        throw new Error('EPERM spawning taskkill');
      }) as typeof import('child_process').spawn,
    });

    assert.strictEqual(fallbackKillCalls, 1);
  });
});
