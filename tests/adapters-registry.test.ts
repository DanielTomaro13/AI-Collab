import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquirePidLock } from '../src/server/boot.js';
import type { TurnGateway } from '../src/shared/connections.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import { PROVIDER_IDS, type AdapterEvent, type ProviderId } from '../src/shared/types.js';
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

describe('Connections', () => {
  const connectionsOf = ({ registry }: ReturnType<typeof setupCli>, provider: ProviderId = 'claude') => registry.getCapabilities(provider).connections;

  it('are for programs that are new enough, and an unknown version is not', async () => {
    for (const [version, wanted] of [['2.1.120 (Claude Code)', 'yes'], ['2.1.119 (Claude Code)', 'too_old'], ['no number', 'too_old']] as const) {
      const cli = setupCli('claude', '', { version });
      expect(connectionsOf(cli)).toBe('too_old');
      await cli.registry.learnVersions(['claude']);
      expect(connectionsOf(cli), version).toBe(wanted);
    }
  });

  it('are open for each agent whose program was looked at, and for no agent without one', async () => {
    for (const provider of PROVIDER_IDS) {
      const cli = setupCli(provider, '', provider === 'antigravity' ? { version: '1.6.5' } : {});
      await cli.registry.learnVersions([provider]);
      expect(connectionsOf(cli, provider)).toBe('yes');
    }
    const cli = setupCli('claude', '', { env: { CLAUDE_BIN: path.join(makeTempDir(), 'missing') } });
    await cli.registry.learnVersions(['claude']);
    expect(connectionsOf(cli)).toBe('too_old');
  });

  it('say nothing about an agent that answers without a program', () => {
    const { registry } = setupCli('claude', '', { env: { ANTHROPIC_API_KEY: 'placeholder-key', AI_COLLAB_DEFAULT_TRANSPORT: 'api' } });
    expect(registry.getConfiguredTransport('claude')).toBe('api');
    expect(registry.getCapabilities('claude').connections).toBeUndefined();
  });

  it('ask again after an update, and not when the version is known to be new enough', async () => {
    const asked = path.join(makeTempDir(), 'asked');
    const cli = setupCli('claude', '', { version: '2.1.100 (Claude Code)', registry: { healthCacheTtlMs: 0 } });
    const { registry, config } = cli;
    await registry.learnVersions(['claude']);
    expect(connectionsOf(cli)).toBe('too_old');
    const { bin } = config.providers.claude;
    fs.writeFileSync(
      bin,
      fs.readFileSync(bin, 'utf8').replace("console.log(\"2.1.100 (Claude Code)\")", `fs.appendFileSync(${JSON.stringify(asked)}, 'x'); console.log("2.1.300 (Claude Code)")`),
    );
    for (let i = 0; i < 3; i += 1) await registry.learnVersions(['claude']);
    expect(connectionsOf(cli)).toBe('yes');
    expect(fs.readFileSync(asked, 'utf8')).toBe('x');
  });

  it('do not start a program that is too old each time somebody looks', async () => {
    const asked = path.join(makeTempDir(), 'asked');
    const cli = setupCli('claude', '', { version: '2.1.100 (Claude Code)' });
    const { bin } = cli.config.providers.claude;
    fs.writeFileSync(bin, fs.readFileSync(bin, 'utf8').replace("'--version') {", `$& fs.appendFileSync(${JSON.stringify(asked)}, 'x');`));
    for (let i = 0; i < 3; i += 1) await cli.registry.learnVersions(['claude']);
    expect(connectionsOf(cli)).toBe('too_old');
    expect(fs.readFileSync(asked, 'utf8')).toBe('x');
  });

  it('do not keep a run waiting for a program that does not say its version', async () => {
    const cli = setupCli('claude', '', { registry: { versionWaitMs: 100 } });
    const { bin } = cli.config.providers.claude;
    fs.writeFileSync(bin, `#!${process.execPath}\nsetTimeout(() => {}, 2500);`, { mode: 0o755 });
    const startedAt = Date.now();
    await cli.registry.learnVersions(['claude']);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(connectionsOf(cli)).toBe('too_old');
  });

  describe('and the paid API', () => {
    /** The program ends like this after `calls` calls of tools. */
    function setup(calls: number, ends = USED_UP) {
      const asked: string[] = [];
      vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
        asked.push(init.body);
        const events = [{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Paid answer.' } }, { type: 'message_stop' }];
        return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''));
      });
      const cli = setupCli('claude', ends, { env: { ANTHROPIC_API_KEY: 'placeholder-key', AUTO_API_FALLBACK: 'true' } });
      const gateway: TurnGateway = {
        port: 1, key: 'k', tools: [{ given: 'notes_add', title: 'Add' }],
        facts: { services: ['Notes'], mayAct: true, unattended: false, done: [] },
        heldMs: () => 0, ownerMs: () => 0, wasAsked: () => true, used: () => calls > 0, close: () => {},
      };
      return { ...cli, gateway, asked };
    }

    it('it begins the answer anew only while no service was called', async () => {
      const { turn, gateway, asked } = setup(0);
      expect(answerOf(await turn({ gateway }))).toBe('Paid answer.');
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain('Correction: web search, project files and connected services are not available for this answer.');
      expect(asked[0]).not.toContain('notes_add');
    });

    it('it does not begin the answer anew after a call', async () => {
      const { turn, gateway, asked } = setup(1);
      expect(only(await turn({ gateway }), 'error')).toMatchObject([{ code: ERROR_CODES.CLI_SUBSCRIPTION_CAP }]);
      expect(asked).toEqual([]);
    });

    it.each([[0, 1], [1, 0]])('after %i calls and a sign-in that ended, it is asked %i times', async (calls, times) => {
      const signedOut = prints([
        { type: 'assistant', error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: 'Not logged in. Please run /login' }] } },
      ]);
      const { registry, turn, gateway, asked } = setup(calls, `${signedOut}process.exitCode = 1;`);
      expect(only(await turn({ gateway }), 'error')).toMatchObject([{ code: ERROR_CODES.CLI_AUTH_EXPIRED }]);
      expect(asked).toEqual([]);
      // The owner asks once more, which also tries out whether the sign-in is back.
      const request = { runId: 'run', threadId: 'thread', provider: 'claude' as const, systemPrompt: '', prompt: 'hello', quality: 'fast' as const, signal: new AbortController().signal, gateway };
      const events: AdapterEvent[] = [];
      for await (const event of registry.streamTurn({ request, userInitiated: true })) events.push(event);
      expect(asked).toHaveLength(times);
      expect(only(events, 'error')).toHaveLength(1 - times);
    });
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
  it('is taken over when the server that wrote it is gone', async () => {
    const lock = path.join(makeTempDir(), 'server.pid');
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((resolve) => gone.once('exit', resolve));
    fs.writeFileSync(lock, `${gone.pid}\n`);
    await acquirePidLock(lock);
    expect(fs.readFileSync(lock, 'utf8').trim()).toBe(String(process.pid));
  });
});
