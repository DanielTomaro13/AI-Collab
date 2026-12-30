import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseClaudeNdjsonLine } from '../src/server/adapters/claude.js';
import type { MockFaultOptions } from '../src/server/adapters/mock.js';
import type { AdapterRegistryLike } from '../src/server/adapters/types.js';
import { USAGE_REFRESH_INTERVAL_MS, UsageService, askPlan } from '../src/server/adapters/usage.js';
import {
  currentWindows,
  parseAgyUsage,
  parseCodexRateLimits,
  parseGrokUsage,
  parseJsonReport,
  usageLabel,
  windowFromRateLimit,
  type UsageAnswer,
} from '../src/server/adapters/usage-readings.js';
import { loadConfig } from '../src/server/config.js';
import type { Repository } from '../src/server/db/repo.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import { pickLead, steerByUsage } from '../src/server/orchestrator/lead.js';
import { TurnBill } from '../src/server/orchestrator/spend.js';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  MessageRecord,
  ProviderHealth,
  ProviderId,
  RouteDecision,
  RunRecord,
  ThreadRecord,
  TransportMode,
} from '../src/shared/types.js';
import type { UsageOverview, UsageWindow } from '../src/shared/usage.js';
import { noLinked } from './linked-harness.js';

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const tempDirs: string[] = [];
const servers: RunningServer[] = [];

function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-usage-')));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.shutdown();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function window(key: string, utilization: number | null, extra: Partial<UsageWindow> = {}): UsageWindow {
  return { key, label: usageLabel(key), utilization, resetsAtMs: NOW + DAY, updatedAt: NOW, ...extra };
}

/** Shaped like the frame Claude Code 2.1.358 prints with an answer. */
function claudeFrame(info: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      resetsAt: 1799013600,
      rateLimitType: 'seven_day',
      overageStatus: 'rejected',
      isUsingOverage: false,
      unifiedWindows: {
        seven_day: { utilization: 0.08, resetsAt: 1799013600, status: 'allowed' },
        five_hour: { utilization: 0.31, resetsAt: 1798500000, status: 'allowed' },
      },
      ...info,
    },
    uuid: 'u',
    session_id: 's',
  });
}

const AGY_REPORT = {
  status: 'SUCCESS',
  response: 'Usage',
  command: {
    name: 'usage',
    data: {
      description: 'Model quota',
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.86, reset_time: '2099-09-17T18:40:27Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.4, reset_time: '2099-09-12T18:40:27Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [{ id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0, reset_time: '2099-09-17T18:40:27Z' }],
        },
      ],
    },
  },
};

const GROK_REPORT = {
  status: 'ok',
  plan: 'Super',
  period: 'weekly',
  usedPercent: 68.31,
  resetsAt: '2099-12-08T01:56:22Z',
  payAsYouGo: { enabled: false },
  partialFailure: null,
};

const CODEX_RESULT = {
  rateLimits: {
    limitId: 'codex',
    limitName: null,
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 4092599349 },
    secondary: { usedPercent: 91, windowDurationMins: 10080, resetsAt: 4092699349 },
    planType: 'plus',
  },
  rateLimitsByLimitId: null,
};

describe('usage readings', () => {
  it('names limits in plain words', () => {
    expect(['five_hour', 'seven_day', 'seven_day_opus', 'overage', 'some_new_limit'].map(usageLabel)).toEqual([
      '5 hours',
      'Week',
      'Week, Opus',
      'Extra usage',
      'Some new limit',
    ]);
  });

  it('reads every limit from a Claude frame, also when the reply was allowed', () => {
    const events = parseClaudeNdjsonLine(claudeFrame());
    expect(events).toEqual([
      { type: 'rate_limit', status: 'allowed', rateLimitType: 'seven_day', utilization: 0.08, resetsAtMs: 1799013600000 },
      { type: 'rate_limit', status: 'allowed', rateLimitType: 'five_hour', utilization: 0.31, resetsAtMs: 1798500000000 },
    ]);
    // Only the limit that stopped the reply is reported as reached.
    const rejected = parseClaudeNdjsonLine(claudeFrame({ status: 'rejected' }));
    expect(rejected.map((e) => e.type === 'rate_limit' && e.status)).toEqual(['limited', 'allowed']);
    // The documented top-level field works without the detailed list.
    expect(parseClaudeNdjsonLine(claudeFrame({ unifiedWindows: undefined, utilization: 0.5 }))).toMatchObject([
      { rateLimitType: 'seven_day', utilization: 0.5 },
    ]);
  });

  it('keeps a known share when a later event brings none', () => {
    const stored = [window('seven_day', 0.6)];
    const event = { type: 'rate_limit', status: 'allowed', rateLimitType: 'seven_day', resetsAtMs: NOW + DAY } as const;
    expect(windowFromRateLimit(event, stored, NOW)).toBeNull();
    expect(windowFromRateLimit({ ...event, resetsAtMs: NOW + 8 * DAY }, stored, NOW)?.utilization).toBeNull();
    expect(windowFromRateLimit({ ...event, status: 'limited' }, stored, NOW)?.utilization).toBe(1);
    expect(windowFromRateLimit({ ...event, utilization: 1.4 }, stored, NOW)?.utilization).toBe(1);
    // A short pause for too many requests says nothing about the plan.
    expect(windowFromRateLimit({ type: 'rate_limit', status: 'limited' }, stored, NOW)).toBeNull();
  });

  it('counts a limit whose reset time has passed as empty', () => {
    const stored = [
      window('five_hour', 1, { resetsAtMs: NOW - 1 }),
      window('seven_day', 0.9),
      window('overage', 0.4, { resetsAtMs: null, updatedAt: NOW - 8 * DAY }),
      window('one_day', 0.9, { resetsAtMs: NOW - 35 * DAY, updatedAt: NOW - 36 * DAY }),
    ];
    expect(currentWindows(stored, NOW)).toEqual([
      window('five_hour', 0, { resetsAtMs: null }),
      window('seven_day', 0.9),
    ]);
  });

  it('reads the agy report and leaves out limits of models that are not used', () => {
    const windows = parseAgyUsage(AGY_REPORT, ['gemini-4-hydrogen-low'], NOW);
    expect(windows.map((w) => [w.key, w.label])).toEqual([['gemini-weekly', 'Week'], ['gemini-5h', '5 hours']]);
    expect(windows[0]!.utilization).toBeCloseTo(0.14);
    expect(windows[0]!.resetsAtMs).toBe(Date.parse('2099-09-17T18:40:27Z'));

    const all = parseAgyUsage(AGY_REPORT, ['other-model'], NOW);
    expect(all.map((w) => w.label)).toEqual(['Week, Gemini', '5 hours, Gemini', 'Week, Claude and GPT']);

    const odd = { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', remainingFraction: 0.5, resetTime: '0001-01-01T00:00:00Z' }, { id: 'x' }, { id: 'gemini-weekly', disabled: true, remaining_fraction: 1 }] }] };
    expect(parseAgyUsage(odd, ['gemini-x'], NOW)).toEqual([window('five_hour', 0.5, { key: 'gemini-5h', resetsAtMs: null })]);
    expect(parseAgyUsage({ status: 'ERROR', groups: AGY_REPORT.command.data.groups }, [], NOW)).toEqual([]);
  });

  it('reads the grok and codex reports', () => {
    expect(parseGrokUsage(GROK_REPORT, NOW)).toEqual([
      window('seven_day', 0.6831, { resetsAtMs: Date.parse(GROK_REPORT.resetsAt) }),
    ]);
    for (const bad of [{ status: 'modelEndpoint' }, { ...GROK_REPORT, usedPercent: '68' }, { ...GROK_REPORT, partialFailure: 'x' }]) {
      expect(parseGrokUsage(bad, NOW)).toEqual([]);
    }
    expect(parseCodexRateLimits(CODEX_RESULT, NOW)).toEqual([
      window('five_hour', 0.42, { resetsAtMs: 4092599349000 }),
      window('seven_day', 0.91, { resetsAtMs: 4092699349000 }),
    ]);
    const other = { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 4320, resetsAt: null }, secondary: null } };
    expect(parseCodexRateLimits(other, NOW)).toMatchObject([{ label: '3 days', resetsAtMs: null }]);
    expect(parseCodexRateLimits({}, NOW)).toEqual([]);
  });

  it('finds the report between other output', () => {
    expect(parseJsonReport(`Update available\n${JSON.stringify({ a: 1 }, null, 2)}\nbye`)).toEqual({ a: 1 });
    expect(parseJsonReport('nothing here')).toBeNull();
    expect(parseJsonReport('[1]')).toBeNull();
  });
});

describe('asking the CLIs', () => {
  /** A stand-in CLI that notes how it was called, then runs `body`. */
  function setup(provider: 'antigravity' | 'grok' | 'codex', body: string, timeoutMs = 10_000) {
    const root = makeTempDir();
    const bin = path.join(root, `${provider}.cjs`);
    const callFile = path.join(root, 'call.json');
    fs.writeFileSync(
      bin,
      `#!${process.execPath}
if (process.argv.includes('--version')) { console.log(process.env.AGY_CLI_DISABLE_AUTO_UPDATE ? '1.5.22' : '0'); process.exit(0); }
require('fs').writeFileSync(${JSON.stringify(callFile)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: process.env }));
${body}
`,
      { mode: 0o755 },
    );
    const config = loadConfig(
      {
        AI_COLLAB_DATA_DIR: path.join(root, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        SANDBOX_MODE: 'off',
        XAI_API_KEY: 'test-key-that-must-stay-here',
        [`${provider.toUpperCase()}_BIN`]: bin,
      },
      { envFilePath: null, baseEnv: {} },
    );
    return {
      config,
      ask: () => askPlan(provider, { config, timeoutMs }),
      call: () => JSON.parse(fs.readFileSync(callFile, 'utf8')) as { pid: number; args: string[]; env: Record<string, string> },
    };
  }
  const prints = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value, null, 2))});`;
  const note = (answer: UsageAnswer) => ('note' in answer ? answer.note : `windows: ${answer.windows.length}`);

  it('runs `agy usage --json` and `grok usage --json` in their own folders without secrets', async () => {
    const agy = setup('antigravity', prints(AGY_REPORT));
    expect(await agy.ask()).toMatchObject({ windows: [{ label: 'Week' }, { label: '5 hours' }] });
    expect(agy.call().args).toEqual(['usage', '--json']);

    const grok = setup('grok', prints(GROK_REPORT));
    expect(await grok.ask()).toMatchObject({ windows: [{ key: 'seven_day', utilization: 0.6831 }] });
    const { args, env } = grok.call();
    expect(args).toEqual(['usage', '--json']);
    expect(env.GROK_HOME).toBe(grok.config.paths.grokHomeDir);
    expect(JSON.stringify(env)).not.toContain('test-key-that-must-stay-here');
    // `open` on this PATH does nothing, so a signed-out CLI cannot open a login page.
    const open = path.join(env.PATH!.split(path.delimiter)[0]!, 'open');
    expect(fs.readFileSync(open, 'utf8')).toBe('#!/bin/sh\nexit 1\n');
    expect(env.BROWSER).toBe(open);
  });

  it('does not ask an agy that is too old to know the command', async () => {
    const agy = setup('antigravity', prints(AGY_REPORT));
    const bin = agy.config.providers.antigravity.bin;
    fs.writeFileSync(bin, fs.readFileSync(bin, 'utf8').replace("'1.5.22'", "'1.5.21'"));
    expect(note(await agy.ask())).toContain('1.5.22 or later');
    expect(agy.call).toThrow();
  });

  it('asks the Codex app-server, waits for the reply and ends it', async () => {
    const codex = setup(
      'codex',
      `const send = (m) => console.log(JSON.stringify(m));
let started = false;
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') { send({ id: m.id, result: { userAgent: 'x' } }); send({ method: 'some/notification', params: {} }); }
  if (m.method === 'initialized') started = true;
  if (m.method === 'account/rateLimits/read') setTimeout(() => send(started ? { id: m.id, result: ${JSON.stringify(CODEX_RESULT)} } : { id: m.id, error: {} }), 100);
}).on('close', () => process.exit(0));
setInterval(() => {}, 1000);`,
    );
    expect(await codex.ask()).toMatchObject({ windows: [{ label: '5 hours', utilization: 0.42 }, { label: 'Week', utilization: 0.91 }] });
    const { pid, args, env } = codex.call();
    expect(args[0]).toBe('app-server');
    expect(env.CODEX_HOME).toBe(codex.config.paths.codexHomeDir);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 8000 });
  });

  it('says in plain words why there are no figures, and never throws', async () => {
    const fails = (text: string, code = 1) => `console.error(${JSON.stringify(text)}); process.exitCode = ${code};`;
    const cases: Array<['grok' | 'codex', string, RegExp]> = [
      ['grok', fails("Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead."), /type \/usage/],
      ['grok', "console.log('Usage limits are managed by your team.');", /team manages/],
      ['grok', prints({ status: 'modelEndpoint' }), /no limits for this account/],
      ['grok', fails('Not signed in.'), /signed out/],
      ['grok', "process.stdout.write('x'.repeat(400 * 1024));", /could not show/],
      ['codex', prints({ x: 1 }).replace('console.log', 'void ') + `console.log(JSON.stringify({ id: 2, error: { code: -32600, message: 'codex account authentication required to read rate limits' } }));`, /signed out/],
    ];
    for (const [provider, body, expected] of cases) {
      expect(note(await setup(provider, body).ask()), body.slice(0, 80)).toMatch(expected);
    }
    expect(note(await setup('grok', 'setInterval(() => {}, 1000);', 300).ask())).toMatch(/did not answer in time/);

    const missing = setup('grok', '');
    fs.unlinkSync(missing.config.providers.grok.bin);
    expect(note(await missing.ask())).toMatch(/could not show/);
  }, 20_000);
});

describe('usage service', () => {
  function setup(answers: Partial<Record<ProviderId, UsageAnswer>>, transport: TransportMode = 'cli-oneshot') {
    const store = new Map<ProviderId, UsageWindow[]>();
    const asked: ProviderId[] = [];
    let running = 0;
    let now = NOW;
    const health = (provider: ProviderId, extra: Partial<ProviderHealth>) =>
      ({ provider, enabled: true, authStatus: 'ok', ...extra }) as ProviderHealth;
    const adapters = {
      ...noLinked(() => transport),
      getAllHealth: async () => [
        health('claude', {}),
        health('grok', { authStatus: 'unknown' }),
        health('antigravity', { authStatus: 'missing' }),
        health('codex', { authStatus: 'unknown', lastErrorCode: 'CLI_NOT_FOUND' }),
      ],
      getConfiguredTransport: () => transport,
      canAskUsage: (provider: ProviderId) => provider in answers,
      askUsage: async (provider: ProviderId) => {
        expect(running++).toBe(0);
        asked.push(provider);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return answers[provider]!;
      },
    } as unknown as AdapterRegistryLike;
    const repo = {
      listUsageWindows: (provider: ProviderId) => store.get(provider) ?? [],
      replaceUsageWindows: (provider: ProviderId, windows: UsageWindow[]) => void store.set(provider, windows),
      getProviderTotals: () => ({ claude: { messages: 2, inputTokens: 30, outputTokens: 4 } }),
    } as unknown as Repository;
    return {
      service: new UsageService({ repo, adapters, now: () => now }),
      asked,
      store,
      advance: (ms: number) => void (now += ms),
    };
  }

  it('leaves out providers that are not set up and explains missing figures', async () => {
    const { service, asked } = setup({ grok: { windows: [] } });
    const { providers } = await service.getOverview();
    expect(providers).toEqual([
      { provider: 'claude', windows: [], canRefresh: false, note: expect.stringContaining('after its next answer'), last7Days: { messages: 2, inputTokens: 30, outputTokens: 4 } },
      { provider: 'grok', windows: [], canRefresh: true, note: 'Not checked yet. Refresh to ask Grok.', last7Days: { messages: 0, inputTokens: 0, outputTokens: 0 } },
    ]);
    expect(asked).toEqual([]);
    const paid = await setup({}, 'api').service.getOverview();
    expect(paid.providers[0]!.note).toContain('paid API key');
  });

  it('asks one at a time, shares a refresh, and asks again only after five minutes', async () => {
    const { service, asked, advance } = setup({
      claude: { windows: [window('seven_day', 0.2)] },
      grok: { windows: [window('seven_day', 0.5)] },
    });
    const [first, second] = await Promise.all([service.getOverview(true), service.getOverview(true)]);
    expect(first).toEqual(second);
    expect(first.providers.map((p) => p.windows[0]!.utilization)).toEqual([0.2, 0.5]);
    await service.getOverview(true);
    expect(asked).toEqual(['claude', 'grok']);
    advance(USAGE_REFRESH_INTERVAL_MS);
    await service.getOverview(true);
    expect(asked).toHaveLength(4);
  });

  it('keeps old figures when a check fails and drops the note once a newer reading arrives', async () => {
    const { service, store } = setup({ grok: { note: 'Grok is signed out.' } });
    store.set('grok', [window('seven_day', 0.5, { updatedAt: NOW - HOUR })]);
    const grok = async (refresh: boolean) => (await service.getOverview(refresh)).providers[1]!;
    expect(await grok(true)).toMatchObject({ note: 'Grok is signed out.', windows: [{ utilization: 0.5 }] });
    store.set('grok', [window('seven_day', 0.6, { updatedAt: NOW + 1 })]);
    expect((await grok(false)).note).toBeUndefined();
  });
});

describe('who leads and who answers', () => {
  const readings = (used: Partial<Record<ProviderId, UsageWindow[]>>) => ({
    listUsageWindows: (provider: ProviderId) => used[provider] ?? [],
  });
  const team: ProviderId[] = ['antigravity', 'claude', 'grok'];

  it('gives the lead to an agent with room on its plan', () => {
    expect(pickLead(team, readings({}))).toBe('claude');
    expect(pickLead(team, readings({ claude: [window('seven_day', 0.85)] }))).toBe('claude');
    expect(pickLead(team, readings({ claude: [window('five_hour', 0.1), window('seven_day', 0.91)] }))).toBe('antigravity');
    expect(pickLead(team, readings({ claude: [window('seven_day', 1, { resetsAtMs: NOW - 1 })] }))).toBe('claude');
    const allHigh = readings({ antigravity: [window('a', 0.9)], claude: [window('a', 0.9)], grok: [window('a', 0.9)] });
    expect(pickLead(team, allHigh)).toBe('claude');
  });

  it('changes only what Auto chose, and says why', () => {
    const route: RouteDecision = {
      policy: 'auto', outcome: 'single', provider: 'claude', agents: ['claude'], reason: 'Coding', source: 'heuristic',
    } as RouteDecision;
    const steer = (change: Partial<RouteDecision>, prompt = 'Fix it', used = [window('seven_day', 0.914)]) =>
      steerByUsage({ ...route, ...change }, {
        prompt, healthy: team, readings: readings({ claude: used, antigravity: [window('five_hour', 0.99)] }), pick: (ids) => ids[0]!,
      });
    expect(steer({})).toMatchObject({
      provider: 'grok', agents: ['grok'], reason: 'Claude is at 91% of its weekly limit, so Grok answers',
    });
    expect(steer({}, 'Fix it', [window('seven_day_opus', 1)]).reason).toMatch(/^Claude has reached its weekly Opus limit/);
    expect(steer({ policy: 'manual' }).agents).toEqual(['claude']);
    expect(steer({ source: 'mention' }).agents).toEqual(['claude']);
    expect(steer({}, 'What would Claude say?').agents).toEqual(['claude']);

    const together = steer({ outcome: 'team', resolvedMode: 'collaborate', agents: team, reason: 'x'.repeat(240) });
    expect(together.agents).toEqual(team);
    expect(together.reason).toHaveLength(240);
    expect(together.reason).toMatch(/\. Claude is at 91% of its weekly limit, so Grok leads$/);
    expect(steer({ outcome: 'team', resolvedMode: 'council', agents: team }).reason).toBe('Coding');
  });
});

describe('what a turn costs', () => {
  const init = (transport: TransportMode, model = 'claude-sonnet-4-5'): AdapterEvent =>
    ({ type: 'init', provider: 'claude', transport, model }) as AdapterEvent;
  const bill = (...events: AdapterEvent[]) => {
    const b = new TurnBill('claude');
    for (const ev of events) b.add(ev);
    return b.paidUsd;
  };

  it('counts API turns only', () => {
    const usage: AdapterEvent = { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 100_000, costUsd: 9 } };
    const tokens: AdapterEvent = { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 100_000 } };
    expect(bill(init('cli-oneshot'), usage)).toBeNull();
    expect(bill(init('api'), usage)).toBe(9);
    expect(bill(init('api'), tokens)).toBeCloseTo(4.5);
    expect(bill(init('api', 'unlisted'), tokens)).toBeCloseTo(22.5);
    // The API took over: what the CLI estimated before that is not part of the bill.
    expect(bill(init('cli-oneshot'), usage, init('api'), tokens)).toBeCloseTo(4.5);
    // A second attempt does not erase the first one.
    expect(bill(init('api'), usage, init('api'), usage)).toBe(18);
  });
});

describe('in the running app', () => {
  interface BootOptions {
    mock?: Partial<Record<ProviderId, MockFaultOptions>>;
    env?: Record<string, string>;
  }

  async function start(opts: BootOptions = {}): Promise<RunningServer> {
    const root = makeTempDir();
    const server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: path.join(root, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
        AI_COLLAB_DEV_NO_AUTH: 'true',
        LOG_LEVEL: 'error',
        CAFFEINATE_MODE: 'off',
        ROUTER_LLM_ENABLED: 'false',
        ...opts.env,
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      skipPidLock: true,
      skipCaffeinate: true,
      skipStartupQr: true,
      skipSignalHandlers: true,
      pushSender: async () => {},
      mockOptions: {
        antigravity: { delayMs: 0, ...opts.mock?.antigravity },
        claude: { delayMs: 0, ...opts.mock?.claude },
        grok: { delayMs: 0, ...opts.mock?.grok },
        codex: { ready: false, authStatus: 'missing' },
      },
    });
    servers.push(server);
    return server;
  }

  async function boot(opts?: BootOptions) {
    const server = await start(opts);
    const call = async <T>(route: string, body?: unknown): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${server.baseUrl}${route}`, {
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as T };
    };
    const { thread } = (await call<{ thread: ThreadRecord }>('/api/threads', { title: 'Usage' })).body;
    const run = async (body: Record<string, unknown>) => {
      const started = await call<{ run: RunRecord; error?: { code: string } }>(`/api/threads/${thread.id}/runs`, body);
      if (started.body.run) await server.engine.waitForRun(started.body.run.id);
      await server.engine.waitForIdle();
      return started;
    };
    return { server, call, run, thread };
  }

  /** Makes every turn look as if it ran over `transport` and cost a dollar. */
  function costs(server: RunningServer, transport: TransportMode): void {
    const original = server.adapters.streamTurn.bind(server.adapters);
    server.adapters.streamTurn = async function* (opts: { request: AdapterTurnRequest }) {
      for await (const ev of original(opts)) {
        if (ev.type === 'init') yield { ...ev, transport };
        else if (ev.type === 'done') yield { ...ev, usage: { ...ev.usage, costUsd: 1 } };
        else yield ev;
      }
    } as typeof server.adapters.streamTurn;
    server.adapters.getConfiguredTransport = () => transport;
  }

  it('stores what answers report, announces it once, and serves it', async () => {
    const { server, call, run, thread } = await boot();
    const claude = async (query = '') =>
      (await call<UsageOverview>(`/api/usage${query}`)).body.providers.find((p) => p.provider === 'claude')!;
    expect(await claude()).toMatchObject({ windows: [], last7Days: { messages: 0 } });

    await run({ content: 'Hello', selectedAgents: ['claude'] });
    const after = await claude();
    expect(after.windows).toMatchObject([{ label: '5 hours', utilization: 0.42 }, { label: 'Week', utilization: 0.61 }]);
    expect(after.last7Days.messages).toBe(1);
    expect(after.last7Days.outputTokens).toBeGreaterThan(0);

    const announced = () => server.repo.getEventsAfter(thread.id, 0).filter((e) => e.type === 'usage.updated' && e.payload.provider === 'claude');
    expect(announced().at(-1)!.payload).toEqual({ provider: 'claude', windows: after.windows });
    const count = announced().length;
    await run({ content: 'Hello again', selectedAgents: ['claude'] });
    expect(announced()).toHaveLength(count);

    const all = (await call<UsageOverview>('/api/usage?refresh=1')).body.providers;
    expect(all.map((p) => p.provider).sort()).toEqual(['antigravity', 'claude', 'grok']);
    expect(all.every((p) => p.canRefresh && p.windows.length > 0)).toBe(true);
  });

  it('asks for a signed-in device like the other routes', async () => {
    const server = await start({ env: { AI_COLLAB_DEV_NO_AUTH: 'false' } });
    expect((await fetch(`${server.baseUrl}/api/usage`)).status).toBe(401);
    expect((await fetch(`${server.baseUrl}/api/usage?refresh=1`)).status).toBe(401);
  });

  it('counts finished answers of the last seven days only', async () => {
    const { server, run } = await boot();
    await run({ content: 'Hello', selectedAgents: ['claude'] });
    expect(server.repo.getProviderTotals(Date.now() - 7 * DAY).claude).toMatchObject({ messages: 1 });
    server.repo.db.run("UPDATE messages SET created_at = ? WHERE role = 'assistant'", Date.now() - 8 * DAY);
    expect(server.repo.getProviderTotals(Date.now() - 7 * DAY)).toEqual({});
    const plan = server.repo.db.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT agent_id FROM messages WHERE role = 'assistant' AND created_at >= 1",
    );
    expect(plan.map((row) => row.detail).join()).toContain('idx_messages_answers_created');
  });

  it('steers Auto and the team lead away from a plan that is nearly used up', async () => {
    const { server, run, thread } = await boot({ mock: { claude: { planUsage: { seven_day: 0.91 } } } });
    const reasonOf = (runId: string) => {
      const routed = server.repo.getEventsAfter(thread.id, 0).find((e) => e.type === 'run.routed' && e.runId === runId);
      return (routed?.payload as { routeDecision: RouteDecision }).routeDecision.reason;
    };
    const coding = 'Implement a TypeScript parser for the config file';
    server.repo.upsertUsageWindow('claude', window('seven_day', 0.91));

    const auto = (await run({ content: coding, routing: 'auto' })).body.run;
    expect(auto.selectedAgents).not.toContain('claude');
    expect(reasonOf(auto.id)).toMatch(/^Claude is at 91% of its weekly limit, so \w+ answers/);

    const own = (await run({ content: `@claude ${coding}`, routing: 'auto' })).body.run;
    expect(own.selectedAgents).toEqual(['claude']);

    const teamRun = (await run({ content: coding, mode: 'collaborate', selectedAgents: ['antigravity', 'claude', 'grok'] })).body.run;
    expect(server.repo.getRun(teamRun.id)!.moderatorAgent).toBe('antigravity');
    expect(reasonOf(teamRun.id)).toContain('Claude is at 91% of its weekly limit, so Antigravity leads');
  });

  it('never blocks a subscription for money, but still caps the paid API', async () => {
    const plan = await boot({ env: { MAX_DAILY_COST_USD: '0.5', MAX_RUN_COST_USD: '0.5' } });
    costs(plan.server, 'cli-oneshot');
    // Someone used the paid API earlier today, up to the cap.
    plan.server.repo.addSpend(5);
    const first = await plan.run({ content: 'Hello', selectedAgents: ['claude'] });
    const answer = plan.server.repo.listMessages(plan.thread.id).find((m: MessageRecord) => m.agentId === 'claude')!;
    expect(answer.estimatedCostUsd).toBe(1);
    expect(plan.server.repo.getDailySpend().costUsd).toBe(5);
    expect(first.status).toBe(202);
    const team = await plan.run({ content: 'Plan a small tool.', mode: 'collaborate', selectedAgents: ['claude', 'grok'] });
    expect(team.status).toBe(202);
    expect(plan.server.repo.getRun(team.body.run.id)!.status).toBe('completed');

    const paid = await boot({ env: { MAX_DAILY_COST_USD: '0.5' } });
    costs(paid.server, 'api');
    expect((await paid.run({ content: 'Hello', selectedAgents: ['claude'] })).status).toBe(202);
    expect(paid.server.repo.getDailySpend().costUsd).toBeGreaterThanOrEqual(1);
    const blocked = await paid.run({ content: 'Hello again', selectedAgents: ['claude'] });
    expect(blocked.status).toBe(402);
    expect(blocked.body.error?.code).toBe('BUDGET_EXCEEDED');
  });
});
