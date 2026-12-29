import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { ApiFailure, type BenchClient, type ThreadDetail } from '../bench/client.js';
import { generateExam } from '../bench/exam.js';
import { buildPlan } from '../bench/plan.js';
import { buildReport } from '../bench/report.js';
import { parseEntries, runPlan, type ItemResult } from '../bench/runner.js';
import { REPO_DIR, resolveBenchSettings } from '../bench/server.js';
import type { SuiteId } from '../bench/types.js';
import type { MessageRecord, ProviderHealth, ProviderId, RouteDecision, RunRecord } from '../src/shared/types.js';
import { benchHarness, E2E_TIMEOUT_MS, type StandInAnswer } from './bench-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';

const SHORT_PAUSE_MS = 2000;

const rightAnswers = (count: number): StandInAnswer[] =>
  generateExam('alpha')
    .slice(0, count)
    .map((q) => ({ find: q.prompt.slice(0, 120), reply: `ANSWER: ${q.key.value}` }));

const outcomes = (items: readonly ItemResult[]): string[] => items.map((i) => i.outcome);

describe('benchmark runs with failing or missing providers', () => {
  const { bench, standIns, calls, checkout, inside, leftovers, environment } = benchHarness();
  const withShortPause = (): string =>
    checkout('adapters/circuit-breaker.ts', 'INFRA_COOLDOWN_MS = 60_000', `INFRA_COOLDOWN_MS = ${SHORT_PAUSE_MS}`);
  const exam = (modes: string, limit: number, concurrency = 1): string[] => [
    '--suite', 'exam', '--modes', modes, '--limit', String(limit), '--seed', 'alpha', '--concurrency', String(concurrency), '--yes',
  ];

  it('waits for a paused provider to come back instead of using up the remaining tasks', async () => {
    const env = standIns(rightAnswers(6), { failFirst: { claude: 3 }, delayMs: 20 });
    const { results, stderr } = await bench(
      [...exam('single:claude', 6), '--providers', 'claude', '--server-dir', withShortPause()], env);
    expect(results!.items.map((i) => i.errorCode ?? i.outcome)).toEqual([
      'CLI_EXIT_NONZERO', 'CLI_EXIT_NONZERO', 'CLI_EXIT_NONZERO', 'pass', 'pass', 'pass',
    ]);
    expect(calls('claude')).toBe(6);
    expect(stderr).toMatch(/claude is paused by the app after repeated failures.*Waiting/);
  }, E2E_TIMEOUT_MS);

  it('sends one task first after a pause when several run at once', async () => {
    const env = standIns(rightAnswers(8), { failFirst: { claude: 3 }, delayMs: 20 });
    const { results } = await bench(
      [...exam('single:claude', 8, 3), '--providers', 'claude', '--server-dir', withShortPause()], env);
    const errors = results!.items.filter((i) => i.outcome === 'infra');
    expect(errors.map((i) => i.errorCode)).toEqual(errors.map(() => 'CLI_EXIT_NONZERO'));
    expect(errors.length).toBeLessThanOrEqual(3);
    expect(results!.items.filter((i) => i.outcome === 'pass')).toHaveLength(8 - errors.length);
  }, E2E_TIMEOUT_MS);

  it('gives up on a provider that fails again after every pause', async () => {
    const env = standIns(rightAnswers(8), { failFirst: { claude: 1000 }, delayMs: 20 });
    const { results } = await bench(
      [...exam('single:claude', 8), '--providers', 'claude', '--server-dir', withShortPause()], env);
    expect(outcomes(results!.items)).toEqual(['infra', 'infra', 'infra', 'infra', 'infra', 'skipped', 'skipped', 'skipped']);
    expect(results!.items.at(-1)!.detail).toMatch(/claude is not available: kept failing.*CLI_EXIT_NONZERO/);
    expect(calls('claude')).toBe(5);
  }, E2E_TIMEOUT_MS);

  it('never scores a team that lost a member as Council or Collaborate', async () => {
    const env = standIns(rightAnswers(2), { failFirst: { grok: 3 }, delayMs: 20 });
    const { results } = await bench(
      [...exam('council,collaborate,parallel', 2), '--providers', 'claude,grok', '--server-dir', withShortPause()], env);
    const items = results!.items;
    const teams = items.filter((i) => i.row === 'council' || i.row === 'collaborate');
    const incomplete = teams.filter((i) => i.outcome === 'infra');
    expect(incomplete.length).toBeGreaterThan(0);
    for (const i of incomplete) {
      expect(i).toMatchObject({ errorCode: 'TEAM_INCOMPLETE' });
      expect(i.detail).toContain('grok');
    }
    for (const i of teams.filter((t) => t.outcome !== 'infra')) {
      expect(i.outcome).toBe('pass');
      expect(i.resolvedMode).toBe(i.row);
      expect([...i.agentsUsed].sort()).toEqual(['claude', 'grok']);
    }
    // Each agent answers for itself here, so claude still counts when grok fails.
    expect(outcomes(items.filter((i) => i.row === 'parallel/claude'))).toEqual(['pass', 'pass']);
    const grok = items.filter((i) => i.row === 'parallel/grok' && i.outcome === 'infra');
    expect(grok.map((i) => i.errorCode)).toEqual(grok.map(() => 'CLI_EXIT_NONZERO'));
  }, E2E_TIMEOUT_MS);

  it('does not stop at the price that subscription CLIs report', async () => {
    const env = standIns(rightAnswers(2), { costUsd: 1.2, delayMs: 20 });
    const { results } = await bench([...exam('council,single', 2), '--providers', 'claude,grok'], env);
    expect(results!.items).toHaveLength(6);
    expect(new Set(outcomes(results!.items))).toEqual(new Set(['pass']));
  }, E2E_TIMEOUT_MS);

  it('asks before real calls when another provider is the mock one', async () => {
    const env = { ...standIns(rightAnswers(3)), AI_COLLAB_DEFAULT_TRANSPORT: 'mock', CLAUDE_TRANSPORT: 'cli' };
    const args = ['--suite', 'exam', '--modes', 'single', '--limit', '1', '--providers', 'claude,grok', '--seed', 'alpha'];
    const refused = await bench(args, env);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('Add --yes to start');
    expect(calls('claude')).toBe(0);

    const questions: string[] = [];
    const agreed = await bench(args, env, { confirm: async (question) => questions.push(question) > 0 });
    expect(agreed.code).toBe(0);
    expect(questions).toHaveLength(1);
    expect(calls('claude')).toBe(1);
    expect(agreed.results!.mock).toBe(true);
  }, E2E_TIMEOUT_MS);

  it('leaves tasks that need a second provider out of the estimate', async () => {
    const env = { ...standIns(rightAnswers(2)), GROK_BIN: inside('missing') };
    const { stderr, results } = await bench(
      ['--suite', 'exam', '--modes', 'single,council,collaborate', '--limit', '2', '--providers', 'claude,grok', '--seed', 'alpha', '--yes'], env);
    expect(stderr).toMatch(/Total +2 +2 +2\n/);
    expect(stderr).toContain('4 tasks need at least two providers that are ready');
    expect(results!.callEstimate).toEqual({ usual: 2, max: 2 });
    expect(outcomes(results!.items.filter((i) => i.row === 'council' || i.row === 'collaborate'))).toEqual(Array(4).fill('skipped'));
  }, E2E_TIMEOUT_MS);

  function startCommand(args: string[], env: Record<string, string>) {
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.join(REPO_DIR, 'scripts', 'bench.ts'), '--out', inside('out'), ...args],
      { cwd: REPO_DIR, env: { ...NO_ENV_FILE, ...environment(env) }, stdio: 'ignore' },
    );
    const ended = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    return { child, ended };
  }
  const until = async (condition: () => boolean): Promise<void> => {
    while (!condition()) await sleep(20);
  };

  it('deletes its folder when the terminal closes and when it is stopped twice while starting', async () => {
    const env = { AI_COLLAB_DEFAULT_TRANSPORT: 'mock' };
    const closed = startCommand(['--suite', 'exam', '--modes', 'council', '--concurrency', '1', '--seed', 'alpha'], env);
    await until(() => fs.existsSync(inside('out', 'results.json')));
    closed.child.kill('SIGHUP');
    expect(await closed.ended).toBe(130);
    expect(fs.readFileSync(inside('out', 'report.md'), 'utf8')).toContain('stopped early');
    expect(leftovers()).toEqual([]);

    for (const delayMs of [0, 150, 400]) {
      const starting = startCommand(['--suite', 'exam', '--modes', 'council'], env);
      await until(() => leftovers().length > 0);
      await sleep(delayMs);
      starting.child.kill('SIGINT');
      await sleep(30);
      starting.child.kill('SIGINT');
      // The second signal can also end a command that is already leaving. What counts is the folder.
      expect([130, null]).toContain(await starting.ended);
      await sleep(200);
      expect(leftovers(), `after ${delayMs} ms`).toEqual([]);
    }
  }, E2E_TIMEOUT_MS);
});

type Circuit = Partial<ProviderHealth>;

/** Answers the benchmark's HTTP calls from memory, with the provider states that a test sets. */
class ScriptedClient {
  readonly started: string[] = [];
  circuits: Partial<Record<ProviderId, Circuit>> = {};
  private readonly threads = new Map<string, ThreadDetail>();

  constructor(
    private readonly onStart: (prompt: string, client: ScriptedClient) => {
      agents: ProviderId[];
      mode?: RunRecord['mode'];
      source?: RouteDecision['source'];
      messages?: Array<Partial<MessageRecord>>;
      status?: RunRecord['status'];
    },
  ) {}

  asClient(): BenchClient {
    return this as unknown as BenchClient;
  }

  async health(): Promise<ProviderHealth[]> {
    return (['claude', 'grok', 'antigravity'] as const).map(
      (provider) =>
        ({ provider, enabled: true, ready: true, authStatus: 'ok', circuitState: 'closed', cooldownUntilMs: null, resetsAtMs: null, ...this.circuits[provider] }) as ProviderHealth,
    );
  }

  async createThread(): Promise<string> {
    const id = `thread-${this.threads.size}`;
    this.threads.set(id, { runs: [], rounds: [], messages: [] } as unknown as ThreadDetail);
    return id;
  }

  async getThread(id: string): Promise<ThreadDetail> {
    return this.threads.get(id)!;
  }

  async startRun(threadId: string, body: { content: string; mode?: RunRecord['mode'] }): Promise<RunRecord> {
    this.started.push(body.content);
    const { agents, mode, source, messages, status } = this.onStart(body.content, this);
    const thread = this.threads.get(threadId)!;
    const run = {
      id: `${threadId}-run-${thread.runs.length}`,
      mode: mode ?? body.mode ?? 'parallel',
      status: status ?? 'completed',
      selectedAgents: agents,
      configSnapshot: { routing: { source: source ?? 'manual', agents, resolvedMode: mode ?? 'parallel', reason: 'Scripted' } },
      errorCode: null, errorMessage: null, finishedAt: Date.now(),
    } as unknown as RunRecord;
    thread.runs.push(run);
    thread.messages.push(
      ...(messages ?? agents.map((agentId) => ({ agentId }))).map(
        (m, i) =>
          ({
            id: `${run.id}-${i}`, runId: run.id, role: 'assistant', kind: 'reply', status: 'completed', content: 'ANSWER: 1', errorCode: null,
            errorDetail: null, latencyMs: 1, createdAt: Date.now(), modelId: 'm', inputTokens: null, outputTokens: null, cachedTokens: null, estimatedCostUsd: null, ...m,
          }) as MessageRecord,
      ),
    );
    return run;
  }

  async stopRun(): Promise<void> {}
}

describe('team and budget checks with scripted provider states', () => {
  const run = (client: ScriptedClient, suite: SuiteId, mode: string, limit: number, team: ProviderId[] = ['claude', 'grok']) =>
    runPlan({
      client: client.asClient(),
      plan: buildPlan({ suites: [suite], entries: parseEntries([mode], team), runs: 1, seed: 'alpha', limit }),
      availability: new Map(team.map((id) => [id, null])),
      quality: 'fast',
      concurrency: 1,
      timeoutMs: 5000,
      signal: new AbortController().signal,
    });

  it('does not judge a route that was chosen while a provider was missing', async () => {
    const alone = new ScriptedClient(() => ({ agents: ['claude'], source: 'single_healthy' }));
    const items = await run(alone, 'teamwork', 'auto', 6);
    expect(new Set(items.map((i) => i.errorCode))).toEqual(new Set(['TEAM_INCOMPLETE']));
    expect(new Set(outcomes(items))).toEqual(new Set(['infra']));

    const pausedDuringStart = new ScriptedClient((_, client) => {
      client.circuits = { grok: { circuitState: 'open_infra', ready: false, cooldownUntilMs: Date.now() + 1, lastErrorCode: 'CLI_EXIT_NONZERO' } };
      return {
        agents: ['claude', 'antigravity'], source: 'heuristic', mode: 'council',
        messages: [{ agentId: 'claude' }, { agentId: 'antigravity' }, { agentId: 'claude', kind: 'synthesis' }],
      };
    });
    const [first] = await run(pausedDuringStart, 'pelican', 'auto', 1, ['claude', 'grok', 'antigravity']);
    expect(first).toMatchObject({ outcome: 'infra', errorCode: 'TEAM_INCOMPLETE' });
    expect(first!.detail).toContain('grok');
  });

  it('accepts one model when Auto chose it while everyone was ready', async () => {
    const client = new ScriptedClient(() => ({ agents: ['claude'], source: 'heuristic' }));
    const [item] = await run(client, 'exam', 'auto', 1);
    expect(item!.outcome).toBe('fail');
  });

  it('repeats a task that the app refused before any model was asked', async () => {
    const refused = { status: 'failed' as const, messages: [{ agentId: 'claude' as const, status: 'error' as const, content: '', errorCode: 'PROVIDER_UNAVAILABLE' }] };
    const once = new ScriptedClient((_, client) => ({ agents: ['claude'], ...(client.started.length === 1 ? refused : {}) }));
    const [item] = await run(once, 'exam', 'single:claude', 1, ['claude']);
    expect(item!.outcome).toBe('fail');
    expect(once.started).toHaveLength(2);

    const always = new ScriptedClient(() => ({ agents: ['claude'], ...refused }));
    const [never] = await run(always, 'exam', 'single:claude', 1, ['claude']);
    expect(never).toMatchObject({ outcome: 'infra', errorCode: 'PROVIDER_UNAVAILABLE' });
    expect(always.started).toHaveLength(3);
  });

  it('skips a task with the reason when a provider pause is long', async () => {
    const client = new ScriptedClient(() => ({ agents: ['claude', 'grok'], mode: 'council' }));
    client.circuits = { grok: { circuitState: 'open_infra', ready: false, cooldownUntilMs: Date.now() + 600_000, lastErrorCode: 'CLI_TIMEOUT_WALL' } };
    const items = await run(client, 'exam', 'council', 3);
    expect(outcomes(items)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(items[0]!.detail).toMatch(/grok is paused by the app after repeated failures \(CLI_TIMEOUT_WALL\)/);
    expect(client.started).toEqual([]);
  });

  it('says why an agent has no reply of its own in Parallel', async () => {
    const client = new ScriptedClient((_, c) => {
      c.circuits = { grok: { circuitState: 'open_infra', ready: false, cooldownUntilMs: Date.now() + 1, lastErrorCode: 'CLI_EXIT_NONZERO' } };
      return { agents: ['claude'], mode: 'parallel' };
    });
    const [claude, grok] = await run(client, 'exam', 'parallel', 1);
    expect(claude!.outcome).toBe('fail');
    expect(grok).toMatchObject({ outcome: 'infra', errorCode: 'PROVIDER_PAUSED' });
    expect(grok!.detail).toMatch(/not asked.*paused by the app after repeated failures \(CLI_EXIT_NONZERO\)/);
  });

  it('carries on after a limit for one run and ends at the daily limit', async () => {
    const perRun = new ScriptedClient(() => ({
      agents: ['claude'], status: 'failed',
      messages: [{ agentId: 'claude', status: 'error', content: '', errorCode: 'BUDGET_EXCEEDED', errorDetail: 'Run spend cap ($2.00) exceeded.' }],
    }));
    expect(outcomes(await run(perRun, 'exam', 'single:claude', 3))).toEqual(['infra', 'infra', 'infra']);

    const daily = new ScriptedClient(() => {
      throw new ApiFailure(402, 'BUDGET_EXCEEDED', 'Daily spend limit ($10.00) reached.');
    });
    const items = await run(daily, 'exam', 'single', 2);
    expect(outcomes(items)).toEqual(['infra', 'skipped', 'skipped', 'skipped']);
    expect(items[1]!.detail).toContain('Daily spend limit ($10.00) reached.');
    expect(daily.started).toHaveLength(1);
  });

  it('turns both spending caps off only while no paid API is used', () => {
    const env = { MAX_RUN_COST_USD: '1.5', AI_COLLAB_DATA_DIR: '/nonexistent/data' };
    expect(resolveBenchSettings(env, '/nonexistent/.env').env).toMatchObject({ MAX_RUN_COST_USD: '0', MAX_DAILY_COST_USD: '0' });
    expect(resolveBenchSettings({ ...env, GROK_TRANSPORT: 'api' }, '/nonexistent/.env').env.MAX_RUN_COST_USD).toBe('1.5');
  });

  it('says in the report which judged team answers were not made by the full team as planned', async () => {
    const client = new ScriptedClient((prompt) => ({
      agents: ['claude', 'grok'],
      mode: 'council',
      status: 'completed_degraded',
      messages: [
        { agentId: 'claude' }, { agentId: 'grok' },
        { agentId: 'grok', kind: 'critique', status: 'error', content: '', errorCode: 'CLI_EXIT_NONZERO' },
        { agentId: 'claude', kind: 'synthesis', content: `ANSWER: ${prompt.length}` },
      ],
    }));
    const items = await run(client, 'exam', 'council', 2);
    expect(outcomes(items).every((o) => o === 'fail' || o === 'invalid')).toBe(true);
    const report = buildReport({
      version: 1, mock: false, interrupted: false, startedAt: '', finishedAt: '', callEstimate: { usual: 0, max: 0 }, items,
      settings: { suites: ['exam'], modes: ['council'], providers: {}, runs: 1, seed: 'alpha', limit: 2, quality: 'fast', concurrency: 1, timeoutSeconds: 5, serverCommit: null, serverModified: false },
    });
    expect(report).toContain('2 x council: judged although a step failed');
  });
});
