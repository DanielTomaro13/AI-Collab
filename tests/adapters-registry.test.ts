import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquirePidLock } from '../src/server/boot.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import { answerLines, answerOf, makeTempDir, only, prints, removeTempDirs, setupCli } from './adapters-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
  removeTempDirs();
});

const USED_UP =
  prints([
    {
      type: 'assistant',
      error: 'rate_limit',
      message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your limit" }] },
    },
  ]) + 'process.exitCode = 1;';

describe('Running without the macOS sandbox', () => {
  const setup = (mode: string, available: boolean) => {
    const probeSandbox = vi.fn(async () => ({ available, reason: available ? undefined : 'nested' }));
    return { ...setupCli('claude', '', { env: { SANDBOX_MODE: mode }, registry: { probeSandbox } }), probeSandbox };
  };
  const logged = (logs: Array<{ event: string }>) => logs.filter((l) => l.event === 'sandbox_unavailable');

  it('is shown for each agent and logged once', async () => {
    const { registry, logs, probeSandbox } = setup('auto', false);
    for (let i = 0; i < 2; i++) {
      expect(await registry.getHealth('claude', true)).toMatchObject({ ready: true, detail: expect.stringMatching(/without the macOS sandbox/) });
    }
    expect(logged(logs)).toEqual([{ event: 'sandbox_unavailable', fields: { sandboxMode: 'auto', reason: 'nested' } }]);
    expect(probeSandbox).toHaveBeenCalledTimes(1);
  });

  it('is shown when the owner chose it, too', async () => {
    const { registry, logs } = setup('off', true);
    expect((await registry.getHealth('claude')).detail).toMatch(/SANDBOX_MODE is off/);
    expect(logged(logs)).toEqual([]);
  });

  it.each([['auto', true], ['strict', true], ['strict', false]] as const)('is not claimed in %s mode when it works: %s', async (mode, available) => {
    const { registry, logs } = setup(mode, available);
    expect((await registry.getHealth('claude')).detail).toBeUndefined();
    expect(logged(logs)).toEqual([]);
  });
});

describe('The paid API as a stand-in for a used-up plan', () => {
  function setup(allowed: boolean) {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(String(url));
      return new Response(
        [
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Paid answer.' } },
          { type: 'message_stop' },
        ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
      );
    });
    const made = setupCli('claude', USED_UP, {
      env: { ANTHROPIC_API_KEY: 'placeholder-key', AUTO_API_FALLBACK: String(allowed) },
    });
    return { ...made, calls };
  }

  it('is never called while that is switched off, though a key is set', async () => {
    const { turn, runs, calls, registry } = setup(false);
    expect(only(await turn(), 'error')).toMatchObject([{ code: ERROR_CODES.CLI_SUBSCRIPTION_CAP }]);
    // The second turn finds the provider paused, which is the other way to the API.
    expect(only(await turn(), 'error')).toHaveLength(1);
    expect(runs()).toHaveLength(1);
    expect(calls).toEqual([]);
    expect((await registry.isUsable('claude')).ok).toBe(false);
    expect((await registry.getHealth('claude')).ready).toBe(false);
  });

  it('is called once per turn when that is switched on', async () => {
    const { turn, calls } = setup(true);
    expect(answerOf(await turn())).toBe('Paid answer.');
    expect(calls).toHaveLength(1);
    expect(answerOf(await turn())).toBe('Paid answer.');
    expect(calls).toHaveLength(2);
  });
});

describe('Turns at the same time', () => {
  it('start only as many programs as allowed; the next one waits for its turn', async () => {
    const dir = makeTempDir();
    const waitsFor = path.join(dir, 'go');
    const { turn, runs, registry } = setupCli(
      'claude',
      `const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(waitsFor)})) return;
        clearInterval(timer);
        ${prints(answerLines('claude', 'Fine.'))}
      }, 20);`,
      { env: { MAX_CONCURRENT_PER_PROVIDER: '2' } },
    );
    const turns = [turn(), turn(), turn()];
    await vi.waitFor(() => expect(runs()).toHaveLength(2), { timeout: 5_000 });
    // Long enough for a third program to start, had it been allowed to.
    await new Promise((r) => setTimeout(r, 500));
    expect(runs()).toHaveLength(2);
    expect(registry.getSemaphoreStats()).toMatchObject({ globalActive: 2, globalQueued: 1 });
    fs.writeFileSync(waitsFor, '');
    expect((await Promise.all(turns)).map(answerOf)).toEqual(['Fine.', 'Fine.', 'Fine.']);
    expect(runs()).toHaveLength(3);
    expect(registry.getSemaphoreStats()).toMatchObject({ globalActive: 0, globalQueued: 0 });
  });
});

describe('The lock file of the server', () => {
  it('stops a second server while the first one runs, and is taken over when that one is gone', async () => {
    const lock = path.join(makeTempDir(), 'server.pid');
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      await new Promise((resolve) => other.once('spawn', resolve));
      fs.writeFileSync(lock, `${other.pid}\n`);
      expect(() => acquirePidLock(lock)).toThrow(`PID ${other.pid}`);
      expect(fs.readFileSync(lock, 'utf8').trim()).toBe(String(other.pid));
    } finally {
      other.kill('SIGKILL');
      await new Promise((resolve) => (other.exitCode ?? other.signalCode) !== null ? resolve(null) : other.once('exit', resolve));
    }
    acquirePidLock(lock);
    expect(fs.readFileSync(lock, 'utf8').trim()).toBe(String(process.pid));
  });
});
