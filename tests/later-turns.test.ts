import { afterEach, describe, expect, it } from 'vitest';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import type { AdapterTurnRequest } from '../src/shared/types.js';
import { bootEngine, closeAll, fenced, review, teamPlan } from './engine-harness.js';

/** Turns that are added to a run after it has ended, and what a run falls back to. */

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const forgetEvents = (t: Engine) => {
  const { repo } = t.server;
  for (const { id } of repo.listThreadSummaries()) repo.markRead(id);
  repo.pruneOldEvents(Date.now() + 1000);
  expect(repo.db.all('SELECT 1 FROM run_events')).toEqual([]);
};
const last = (t: Engine, runId: string, kind: Parameters<Engine['messages']>[1]) =>
  t.messages(runId, kind).at(-1)!;

describe('retries in a run whose events are no longer stored', () => {
  async function oldTeamRun(t: Engine) {
    t.h.script = ({ phase, agent }) => {
      if (phase === 'plan') return fenced('', 'ai-collab-plan', teamPlan({ needsRevisionRound: true }));
      if (phase !== 'review' || agent !== 'claude') return undefined;
      return review({
        gaps: ['Food needs a vegan option'],
        patchedSections: [
          { section: 'Food', patch: 'PATCH_FOOD' },
          { section: 'Permits', patch: 'PATCH_PERMITS' },
        ],
      });
    };
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('completed');
    forgetEvents(t);
    return run;
  }

  it('keeps a complete run complete when its final answer is written again', async () => {
    const t = await bootEngine();
    const run = await oldTeamRun(t);
    expect((await t.retry(last(t, run.id, 'team_converge').id)).message?.status).toBe('completed');
    expect(t.server.repo.getRun(run.id)!.status).toBe('completed');
  });

  it('still knows which part each patch was for and which parts were revised', async () => {
    const t = await bootEngine();
    const run = await oldTeamRun(t);
    const [original] = t.of('converge');
    await t.retry(last(t, run.id, 'team_converge').id);
    const again = t.of('converge')[1]!;
    const patches = (prompt: string) => prompt.match(/## Review patches[\s\S]*?<\//)?.[0];
    expect(patches(original!.prompt)).toContain('PATCH_PERMITS');
    expect(patches(again.prompt)).toBe(patches(original!.prompt));

    const revision = await t.retry(last(t, run.id, 'team_revision').id);
    expect(revision.message?.status).toBe('completed');
    expect(t.of('revision').at(-1)!.prompt).toContain('SUBTASK_antigravity');
  });
});

describe('retry of a part after the user changed the plan', () => {
  it('sends the very prompt again, with the part that was taken out and the note', async () => {
    const t = await bootEngine();
    const run = await t.start(t.thread({ planCheck: 'always' }).id, 'collaborate');
    await t.waitFor(() => t.events(run.id, 'team.plan.waiting').length > 0, 'the plan');
    await t.server.engine.decidePlan(run.id, {
      action: 'approve',
      owners: { s2: 'grok' },
      remove: ['s1'],
      note: 'NOTE_FROM_USER',
    });
    await t.finish(run.id);
    const plain = (text: string) => text.replace(/[a-f0-9]{32}/g, 'NONCE');
    const original = t.of('subtask').find((c) => c.prompt.includes('took this subtask out of the plan'))!;
    await t.retry(t.messages(run.id, 'subtask').find((m) => m.stepRoleLabel === 'Role s2')!.id);
    const again = t.of('subtask').at(-1)!;
    expect(plain(again.prompt)).toBe(plain(original.prompt));
    expect(plain(again.system)).toBe(plain(original.system));
  });
});

describe('retries in a council', () => {
  const long = (tag: string) => `${tag} ${'word '.repeat(8000)}${tag}_END`;

  it('fit the context budget and carry the note the user sent', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase, agent }) =>
      phase === 'draft'
        ? long(`DRAFT_${agent}`)
        : phase === 'critique'
          ? fenced(long(`CRITIQUE_${agent}`), 'ai-collab-verdict', { stance: 'kept', confidence: 0.7, top_risk: 'x' })
          : undefined;
    const before = t.h.before;
    t.h.before = async (call) => {
      if (call.phase === 'draft' && call.agent === 'claude') {
        await t.server.engine.interject(call.req.runId, 'NOTE_FROM_USER', 'steer');
      }
      await before(call);
    };
    const run = await t.finish((await t.start(t.thread().id, 'council')).id);

    const budget = t.server.config.contextBudgetTokens * 4;
    for (const kind of ['critique', 'synthesis'] as const) {
      const original = t.of(kind, last(t, run.id, kind).agentId!)[0]!;
      await t.retry(last(t, run.id, kind).id);
      const again = t.of(kind).at(-1)!;
      expect(again.prompt.length).toBeLessThanOrEqual(budget);
      const blocks = (prompt: string) => [...prompt.matchAll(/<(peer_output id="[^"]+"|\w+) nonce/g)].map((m) => m[1]).sort();
      expect(blocks(again.prompt)).toEqual(blocks(original.prompt));
      expect(again.prompt).toContain('NOTE_FROM_USER');
      expect(again.system).toContain('<user_steer');
    }
  });

  it('put only the newest version of each card into a new synthesis', async () => {
    const t = await bootEngine();
    let round = 0;
    t.h.script = ({ phase, agent }) =>
      phase === 'draft' && agent === 'grok' ? `GROK_VERSION_${++round}` : undefined;
    const run = await t.finish((await t.start(t.thread().id, 'council')).id);
    await t.retry(t.messages(run.id, 'reply').find((m) => m.agentId === 'grok')!.id);
    await t.retry(last(t, run.id, 'synthesis').id);
    const { prompt } = t.of('synthesis').at(-1)!;
    expect(prompt).toContain('GROK_VERSION_2');
    expect(prompt).not.toContain('GROK_VERSION_1');
  });
});

describe('the daily limit for paid API use', () => {
  it('also counts for turns that are added to a finished run', async () => {
    const t = await bootEngine({ env: { MAX_DAILY_COST_USD: '1', ANTHROPIC_API_KEY: `sk-ant-${'x'.repeat(40)}` } });
    const { repo, engine, adapters } = t.server;
    let paidTurns = 0;
    (adapters.getApiFallbackAdapter('claude') as unknown as MockProviderAdapter).streamTurn = async function* (
      _req: AdapterTurnRequest,
    ) {
      paidTurns += 1;
      yield { type: 'done', fullText: 'PAID', thinking: '', durationMs: 1 };
    };
    const reply = await t.finish((await t.start(t.thread().id, 'parallel', { selectedAgents: ['claude', 'grok'] })).id);
    const council = await t.finish((await t.start(t.thread().id, 'council')).id);
    t.h.fail = ({ phase, agent }) => phase === 'relay' && agent !== 'antigravity';
    const relay = await t.finish((await t.start(t.thread().id, 'relay')).id);
    t.h.fail = () => false;
    const [card] = t.messages(reply.id, 'reply').filter((m) => m.agentId === 'claude');
    repo.addSpend(5);

    const overApi = await t.retry(card!.id, { forceApiFallback: true });
    expect(overApi).toMatchObject({ status: 402, error: expect.stringContaining('Daily spend limit') });
    expect(paidTurns).toBe(0);
    // Work that stays on subscriptions goes on.
    expect((await t.retry(card!.id)).message?.status).toBe('completed');

    t.server.config.autoApiFallback = true;
    const refused = expect.objectContaining({ code: 'BUDGET_EXCEEDED', status: 402 });
    await expect(engine.retryMessage(card!.id)).rejects.toEqual(refused);
    await expect(engine.addMissingAgent(reply.id, 'claude')).rejects.toEqual(refused);
    await expect(engine.promoteParallelToCouncil(reply.id)).rejects.toEqual(refused);
    await expect(engine.runAnotherRound(council.id)).rejects.toEqual(refused);
    await expect(engine.synthesize(council.id)).rejects.toEqual(refused);
    await expect(engine.resumeRelay(relay.id, 'retry')).rejects.toEqual(refused);
    expect(repo.getRun(relay.id)!.status).toBe('paused_on_error');
    expect(repo.getRun(council.id)!.status).toBe('completed');
  });
});

describe('a team whose lead sent no usable plan', () => {
  it('gives each of four agents a part', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) => (phase === 'plan' ? 'No plan today.' : undefined);
    const selectedAgents = ['claude', 'grok', 'antigravity', 'codex'] as const;
    const run = await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: [...selectedAgents] })).id);
    const plan = JSON.parse(run.planJson!) as ReturnType<typeof teamPlan>;
    expect(new Set(plan.subtasks.map((s) => s.owner)).size).toBe(4);
    expect(plan.sharedArtifactOutline).toHaveLength(4);
  });
});

it('works separate answers out with each of them once, and with no names where they are hidden', async () => {
  const t = await bootEngine();
  t.h.script = ({ phase, agent }) => (phase === 'direct' ? `ANSWER_OF_${agent}` : undefined);
  const threadId = t.thread().id;
  await t.finish((await t.start(threadId, 'parallel', { selectedAgents: ['claude'], content: 'EARLIER' })).id);
  const separate = await t.finish((await t.start(threadId, 'parallel', { selectedAgents: ['claude', 'grok'] })).id);
  const before = t.calls.length;
  const council = await t.server.engine.promoteParallelToCouncil(separate.id);
  expect((await t.finish(council.id)).status).toBe('completed');
  const calls = t.calls.slice(before);
  expect(new Set(calls.map(({ phase }) => phase))).toEqual(new Set(['critique', 'synthesis']));
  for (const { prompt, phase } of calls) {
    expect(prompt.split('ANSWER_OF_grok'), phase).toHaveLength(2);
    expect(prompt).toContain('EARLIER');
    expect(prompt).not.toMatch(/^grok: /m);
  }
});

describe('adding an agent', () => {
  it('leaves the run as it was when it is stopped while the agent is checked', async () => {
    const t = await bootEngine();
    const { engine, adapters, repo } = t.server;
    const run = await t.finish((await t.start(t.thread().id, 'parallel', { selectedAgents: ['claude'] })).id);
    let checked!: () => void;
    const check = new Promise<void>((resolve) => (checked = resolve));
    const isUsable = adapters.isUsable.bind(adapters);
    adapters.isUsable = async (...args) => {
      await check;
      return isUsable(...args);
    };
    const adding = engine.addMissingAgent(run.id, 'codex');
    expect((await engine.stopRun(run.id)).status).toBe('completed');
    checked();
    await adding;
    await engine.waitForIdle();
    expect(repo.getRun(run.id)!.status).toBe('completed');
  });

  it('starts only one of two that were asked for at once', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'parallel', { selectedAgents: ['claude'] })).id);
    const added = await Promise.allSettled([
      t.server.engine.addMissingAgent(run.id, 'codex'),
      t.server.engine.addMissingAgent(run.id, 'codex'),
    ]);
    expect(added.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    await t.server.engine.waitForIdle();
    expect(t.messages(run.id, 'reply').filter((m) => m.agentId === 'codex')).toHaveLength(1);
  });
});
