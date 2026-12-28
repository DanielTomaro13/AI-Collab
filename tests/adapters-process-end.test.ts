import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runShortCommand } from '../src/server/adapters/process-runner.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import { PROVIDER_IDS } from '../src/shared/types.js';
import { answerLines, answerOf, hasEnded, isAlive, makeTempDir, only, prints, removeTempDirs, setupCli } from './adapters-harness.js';

const helperPids: number[] = [];

afterEach(() => {
  for (const pid of helperPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone, as it should be.
    }
  }
  removeTempDirs();
});

/** Starts a helper that ignores requests to stop. `inherit` keeps the output of the CLI open. */
const startsHelper = (pidFile: string, output: 'inherit' | 'ignore') =>
  `const helper = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000); require('node:fs').writeFileSync(${JSON.stringify(pidFile).replaceAll('"', "'")}, String(process.pid))"], { stdio: ['ignore', ${JSON.stringify(output)}, 'ignore'] });
helper.unref();
while (!fs.existsSync(${JSON.stringify(pidFile)}) || !fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`;

function pidIn(file: string): number {
  const pid = Number(fs.readFileSync(file, 'utf8'));
  expect(pid).toBeGreaterThan(1);
  helperPids.push(pid);
  return pid;
}

describe('A CLI that leaves a helper running', () => {
  for (const provider of PROVIDER_IDS) {
    it(`${provider}: the answer arrives and the helper is stopped`, async () => {
      const pidFile = path.join(makeTempDir(), 'helper.pid');
      const { turn } = setupCli(
        provider,
        `${prints(answerLines(provider, 'All done.'))}\n${startsHelper(pidFile, 'inherit')}\nprocess.exit(0);`,
      );
      const startedAt = Date.now();
      const events = await turn();
      expect(only(events, 'error')).toEqual([]);
      expect(answerOf(events)).toBe('All done.');
      expect(Date.now() - startedAt).toBeLessThan(6_000);
      expect(await hasEnded(pidIn(pidFile))).toBe(true);
    });
  }

  it('is stopped as well when it does not hold the output', async () => {
    const pidFile = path.join(makeTempDir(), 'helper.pid');
    const { turn } = setupCli(
      'claude',
      `${prints(answerLines('claude', 'All done.'))}\n${startsHelper(pidFile, 'ignore')}\nprocess.exit(0);`,
    );
    expect(answerOf(await turn())).toBe('All done.');
    expect(await hasEnded(pidIn(pidFile))).toBe(true);
  });

  it('is stopped with the CLI when the owner stops the answer, even if neither wants to stop', async () => {
    const pidFile = path.join(makeTempDir(), 'helper.pid');
    const { stream } = setupCli(
      'grok',
      `process.on('SIGTERM', () => {});\n${startsHelper(pidFile, 'inherit')}\n${prints([{ type: 'text', data: 'Half' }])}\nsetTimeout(() => {}, 60000);`,
    );
    const controller = new AbortController();
    const events = [];
    for await (const ev of stream({ signal: controller.signal })) {
      events.push(ev);
      if (ev.type === 'text_delta') controller.abort();
    }
    expect(only(events, 'error')).toMatchObject([{ code: ERROR_CODES.RUN_ABORTED }]);
    expect(await hasEnded(pidIn(pidFile))).toBe(true);
  });

  it('is stopped at once by the owner when only the helper is left', async () => {
    const pidFile = path.join(makeTempDir(), 'helper.pid');
    const { stream } = setupCli(
      'claude',
      `${startsHelper(pidFile, 'inherit')}\n${prints([answerLines('claude', 'Half')[1]])}\nprocess.exit(0);`,
    );
    const controller = new AbortController();
    const events = [];
    let stoppedAt = 0;
    for await (const ev of stream({ signal: controller.signal })) {
      events.push(ev);
      if (ev.type !== 'text_delta') continue;
      // Long enough for the CLI itself to end.
      await new Promise((r) => setTimeout(r, 400));
      stoppedAt = Date.now();
      controller.abort();
    }
    expect(only(events, 'error')).toMatchObject([{ code: ERROR_CODES.RUN_ABORTED }]);
    expect(Date.now() - stoppedAt).toBeLessThan(700);
    expect(await hasEnded(pidIn(pidFile))).toBe(true);
  });
});

describe('A CLI that writes a lot just before it ends', () => {
  it('loses nothing', async () => {
    const text = 'x'.repeat(400_000);
    const { turn } = setupCli('grok', prints(answerLines('grok', text)));
    expect(answerOf(await turn())).toBe(text);
  });
});

describe('Short questions to a CLI', () => {
  it('do not wait for a helper either, and end it', async () => {
    const root = makeTempDir();
    const pidFile = path.join(root, 'helper.pid');
    const script = `const fs = require('node:fs'); const { spawn } = require('node:child_process'); console.log('1.2.3');\n${startsHelper(pidFile, 'inherit')}\nprocess.exit(0);`;
    const startedAt = Date.now();
    const result = await runShortCommand(process.execPath, ['-e', script], {
      env: { PATH: process.env.PATH ?? '' },
      timeoutMs: 8_000,
    });
    expect(result).toMatchObject({ code: 0, stdout: '1.2.3\n', timedOut: false });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(await hasEnded(pidIn(pidFile))).toBe(true);
  });

  it('are ended when they take too long', async () => {
    const pidFile = path.join(makeTempDir(), 'program.pid');
    const result = await runShortCommand(
      process.execPath,
      ['-e', `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`],
      { env: { PATH: process.env.PATH ?? '' }, timeoutMs: 1_000 },
    );
    expect(result.timedOut).toBe(true);
    const pid = pidIn(pidFile);
    expect(await hasEnded(pid)).toBe(true);
    expect(isAlive(pid)).toBe(false);
  });
});
