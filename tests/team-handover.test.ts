import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderId, TeamPlan, WorkItemRecord } from '../src/shared/types.js';
import { bootEngine, closeAll, fenced, review, teamPlan, type Call } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;
type Answer = { ok?: boolean; workItem?: WorkItemRecord; error?: { message: string } };

const never = () => new Promise<void>(() => {});
const plain = (text: string) => text.replace(/[a-f0-9]{32}/g, 'NONCE');

const parts = (t: Engine, runId: string) =>
  Object.fromEntries(t.server.repo.listWorkItemsByRun(runId).map((i) => [i.subtaskId, i]));
const assign = (t: Engine, runId: string, itemId: string, owner: ProviderId) =>
  t.api<Answer>(`/api/runs/${runId}/work-items/${itemId}/assign`, 'POST', { owner });
const wrote = (t: Engine, runId: string, subtaskId: string) =>
  t
    .events(runId, 'team.subtask.started')
    .filter((e) => e.payload.subtaskId === subtaskId)
    .map((e) => e.payload.owner);

/** A team in which one agent hangs after some words of the given phase. */
async function hold(t: Engine, agent: ProviderId, phase: Call['phase'] = 'subtask') {
  const text = 'HALF_WRITTEN and then some more of it';
  t.h.script = (call) => (call.phase === phase && call.agent === agent ? text : undefined);
  t.h.during = (call, soFar) =>
    call.phase === phase && call.agent === agent && soFar.length > 12 ? never() : undefined;
}

describe('giving a part to another agent', () => {
  it('stops the turn, hands on what was written and does not count as a failure', async () => {
    const t = await bootEngine();
    await hold(t, 'claude');
    const run = await t.start(t.thread().id, 'collaborate');
    const { s1 } = await t.waitFor(
      () => t.of('subtask', 'grok').length > 0 && !!parts(t, run.id).s1?.messageId && parts(t, run.id),
      'the part to start',
    );
    await t.waitFor(() => t.server.repo.getMessage(s1!.messageId!)!.content.length > 0, 'the first words');

    const res = await assign(t, run.id, s1!.id, 'grok');
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ ok: true, workItem: { id: s1!.id, owner: 'grok' } });
    expect(t.events(run.id, 'team.subtask.reassigned').map((e) => e.payload)).toEqual([
      expect.objectContaining({
        workItemId: s1!.id,
        from: 'claude',
        to: 'grok',
        owner: 'grok',
        by: 'user',
        stoppedMessageId: s1!.messageId,
      }),
    ]);

    const done = await t.finish(run.id);
    expect(done).toMatchObject({ status: 'completed', artifactMd: 'MERGED ANSWER' });
    expect(t.events(run.id, 'run.degraded')).toEqual([]);
    expect(t.server.repo.getMessage(s1!.messageId!)).toMatchObject({ status: 'aborted' });
    expect(parts(t, run.id).s1).toMatchObject({ owner: 'grok', status: 'completed' });

    const taken = t.of('subtask', 'grok').find((c) => c.prompt.includes('_unfinished'))!;
    expect(taken.prompt).toContain('claude_unfinished');
    expect(taken.prompt).toContain('HALF_WRITTEN');
    expect(taken.system).toContain('The user gave you this subtask');
    // The part that waited for it got the new agent's text, and the plan names the new owner.
    const waited = t.of('subtask', 'antigravity')[0]!.prompt;
    expect(waited).toContain('grok_s1');
    expect(waited).not.toContain('HALF_WRITTEN');
    const plan = JSON.parse(done.planJson!) as TeamPlan;
    expect(plan.subtasks.map((s) => s.owner)).toEqual(['grok', 'antigravity', 'grok']);
    // Claude still plans and writes the final answer.
    expect(t.of('converge').map((c) => c.agent)).toEqual(['claude']);

    // The same prompt again, with the draft in it.
    t.h.during = undefined;
    await t.retry(parts(t, run.id).s1!.messageId!);
    const again = t.of('subtask', 'grok').at(-1)!;
    expect(plain(again.system)).toBe(plain(taken.system));
    expect(again.prompt).toContain('claude_unfinished');
    expect(again.prompt).toContain('HALF_WRITTEN');
  });

  it('moves a part that has not started, and starts it with the new agent only', async () => {
    const t = await bootEngine();
    await hold(t, 'claude');
    const run = await t.start(t.thread().id, 'collaborate');
    await t.waitFor(() => t.of('subtask', 'claude').length > 0, 'the first part');
    const { s2 } = parts(t, run.id);
    const res = await assign(t, run.id, s2!.id, 'codex');
    expect(res.body.workItem).toMatchObject({ owner: 'codex', status: 'pending' });
    // Asked twice, as an impatient tap does.
    expect((await assign(t, run.id, s2!.id, 'codex')).status).toBe(202);
    expect(t.events(run.id, 'team.subtask.reassigned')).toHaveLength(1);

    t.h.during = undefined;
    await assign(t, run.id, parts(t, run.id).s1!.id, 'grok');
    await t.finish(run.id);
    expect(wrote(t, run.id, 's2')).toEqual(['codex']);
    expect(t.of('subtask', 'antigravity')).toEqual([]);
    expect(t.of('subtask', 'codex')[0]!.prompt).not.toContain('_unfinished');
  });

  it('follows the last choice when a part is handed over twice', async () => {
    const t = await bootEngine();
    await hold(t, 'claude');
    // Grok never gets anywhere with the part, whether or not its turn has begun.
    t.h.before = ({ agent, prompt }) =>
      agent === 'grok' && prompt.includes('claude_unfinished') ? never() : undefined;
    const run = await t.start(t.thread().id, 'collaborate');
    const s1 = await t.waitFor(
      () => t.of('subtask', 'grok').length > 0 && !!parts(t, run.id).s1?.messageId && parts(t, run.id).s1,
      'the part',
    );
    const { engine } = t.server;
    await Promise.all([
      engine.assignWorkItem(run.id, s1!.id, 'grok'),
      engine.assignWorkItem(run.id, s1!.id, 'antigravity'),
    ]);
    const done = await t.finish(run.id);
    expect(done.status).toBe('completed');
    expect(parts(t, run.id).s1).toMatchObject({ owner: 'antigravity', status: 'completed' });
    expect(wrote(t, run.id, 's1').at(-1)).toBe('antigravity');
    expect(t.events(run.id, 'team.subtask.reassigned').map((e) => [e.payload.from, e.payload.to])).toEqual([
      ['claude', 'grok'],
      ['grok', 'antigravity'],
    ]);
  });

  it.each([
    { moment: 'just before', accepted: true },
    { moment: 'just after', accepted: false },
  ])('is clear when the old agent finishes, and the choice comes $moment that', async ({ accepted }) => {
    const t = await bootEngine();
    const { repo, engine } = t.server;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    // The check of the new agent ends exactly when the text of the old one is complete.
    (engine as unknown as { assertCanTakeOver: () => Promise<void> }).assertCanTakeOver = () =>
      accepted ? finished : finished.then(() => new Promise((r) => setTimeout(r, 1)));
    let release!: () => void;
    let decided!: () => void;
    const decision = new Promise<void>((resolve) => (decided = resolve));
    t.h.before = ({ phase, agent }) =>
      phase === 'review'
        ? decision
        : phase === 'subtask' && agent === 'claude'
          ? new Promise((r) => (release = r))
          : undefined;
    const finalize = repo.finalizeMessage.bind(repo);
    const run = await t.start(t.thread().id, 'collaborate');
    const s1 = await t.waitFor(() => !!parts(t, run.id).s1?.messageId && parts(t, run.id).s1, 'the part');
    repo.finalizeMessage = (id, patch) => {
      if (id === s1!.messageId) finish();
      return finalize(id, patch);
    };
    const choice = engine.assignWorkItem(run.id, s1!.id, 'grok').then(
      () => 'accepted',
      (err: Error) => err.message,
    );
    await t.waitFor(() => t.of('subtask', 'claude').length > 0, 'the turn');
    release();
    expect(await choice).toBe(accepted ? 'accepted' : 'This part is already finished.');
    decided();
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(wrote(t, run.id, 's1')).toEqual(accepted ? ['claude', 'grok'] : ['claude']);
    expect(parts(t, run.id).s1).toMatchObject({ owner: accepted ? 'grok' : 'claude', status: 'completed' });
    // The complete text is not lost: the new agent gets it as the draft.
    if (accepted) expect(t.of('subtask', 'grok').at(-1)!.prompt).toContain('SUBTASK_claude');
  });

  it('stops the part that was chosen when an agent writes two at once', async () => {
    const t = await bootEngine();
    const plan = teamPlan();
    plan.subtasks[2]!.owner = 'claude';
    t.h.script = (call) => (call.phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', plan) : undefined);
    t.h.before = ({ phase, agent }) => (phase === 'subtask' && agent === 'claude' ? never() : undefined);
    const run = await t.start(t.thread().id, 'collaborate');
    const { s1, s3 } = await t.waitFor(
      () => t.of('subtask', 'claude').length === 2 && parts(t, run.id),
      'both parts',
    );
    const stop = (messageId: string) =>
      t.api<{ cancelled: boolean; messageId?: string }>(`/api/runs/${run.id}/stop`, 'POST', { agentId: 'claude', messageId });
    const status = (item: WorkItemRecord | undefined) => t.server.repo.getMessage(item!.messageId!)!.status;
    expect((await stop(s1!.messageId!)).body).toMatchObject({ cancelled: true, messageId: s1!.messageId });
    await t.waitFor(() => status(s1) === 'aborted', 'the first part to stop');
    expect(status(s3)).toBe('streaming');
    // A second tap does not reach the other part.
    expect((await stop(s1!.messageId!)).body.cancelled).toBe(false);
    expect(status(s3)).toBe('streaming');
    await t.api(`/api/runs/${run.id}/stop`, 'POST', {});
    await t.finish(run.id);
  });

  it('gives way to stopping the run', async () => {
    const t = await bootEngine();
    await hold(t, 'claude');
    const run = await t.start(t.thread().id, 'collaborate');
    const s1 = await t.waitFor(() => !!parts(t, run.id).s1?.messageId && parts(t, run.id).s1, 'the part');
    t.h.before = ({ phase }) => (phase === 'subtask' ? never() : undefined);
    await assign(t, run.id, s1!.id, 'grok');
    await t.api(`/api/runs/${run.id}/stop`, 'POST', {});
    expect((await t.finish(run.id)).status).toBe('aborted');
    expect(Object.values(parts(t, run.id)).map((i) => i.status)).not.toContain('running');
    expect(Object.values(parts(t, run.id)).map((i) => i.status)).not.toContain('reassigned');
    const late = await assign(t, run.id, s1!.id, 'antigravity');
    expect(late).toMatchObject({ status: 409, body: { error: { message: expect.stringMatching(/run is over/) } } });
  });

  it('works for a correction after the reviews, and the old text stays when that fails', async () => {
    const t = await bootEngine();
    await hold(t, 'claude', 'revision');
    const script = t.h.script;
    t.h.script = (call) =>
      call.phase === 'review' && call.agent === 'grok'
        ? review({ criticalGap: true, gaps: ['s1 forgets the deposit'] })
        : script(call);
    t.h.fail = ({ phase, agent }) => phase === 'revision' && agent === 'grok';
    const run = await t.start(t.thread().id, 'collaborate');
    await t.waitFor(() => t.of('revision', 'claude').length > 0, 'the revision');
    const s1 = await t.waitFor(() => parts(t, run.id).s1?.status === 'running' && parts(t, run.id).s1, 'the part');
    expect((await assign(t, run.id, s1!.id, 'grok')).status).toBe(202);
    await t.finish(run.id);
    const [taken] = t.of('revision', 'grok');
    expect(taken!.system).toContain("<your_draft> is a teammate's version");
    expect(taken!.prompt).toContain('SUBTASK_claude');
    expect(parts(t, run.id).s1).toMatchObject({ status: 'completed', owner: 'claude' });
    expect(t.of('converge')[0]!.prompt).toContain('SUBTASK_claude');
  });

  it('can bring in an agent that was not part of the team', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) =>
      phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', teamPlan({ subtasks: teamPlan().subtasks.slice(0, 1) })) : undefined;
    t.h.during = (call) => (call.phase === 'subtask' && call.agent === 'claude' ? never() : undefined);
    const run = await t.start(t.thread().id, 'collaborate', { selectedAgents: ['claude', 'grok'] });
    const s1 = await t.waitFor(() => !!parts(t, run.id).s1?.messageId && parts(t, run.id).s1, 'the part');
    expect((await assign(t, run.id, s1!.id, 'codex')).status).toBe(202);
    await t.finish(run.id);
    expect(t.of('review').map((c) => c.agent).sort()).toEqual(['claude', 'grok']);
    expect(t.of('converge')[0]!.system).toContain('Participants: [claude, grok, codex]');
  });
});

describe('a hand-over that is not possible', () => {
  it('is refused in plain words', async () => {
    const t = await bootEngine();
    await hold(t, 'claude');
    const run = await t.start(t.thread().id, 'collaborate');
    await t.waitFor(() => parts(t, run.id).s3?.status === 'completed', 'the third part');
    const { s1, s3 } = parts(t, run.id);
    expect(await assign(t, run.id, s3!.id, 'claude')).toMatchObject({
      status: 409,
      body: { error: { message: 'This part is already finished.' } },
    });
    expect((await assign(t, run.id, 'no-such-part', 'grok')).status).toBe(404);
    expect((await assign(t, 'no-such-run', s1!.id, 'grok')).status).toBe(404);
    expect((await assign(t, run.id, s1!.id, 'nobody' as ProviderId)).status).toBe(400);

    const codex = t.server.adapters.getAdapter('codex') as unknown as { setFaultOptions(o: object): void };
    codex.setFaultOptions({ ready: false, authStatus: 'missing' });
    await t.server.adapters.getHealth('codex', true);
    expect(await assign(t, run.id, s1!.id, 'codex')).toMatchObject({
      status: 409,
      body: { error: { message: 'ChatGPT is not available right now.' } },
    });
    expect(parts(t, run.id).s1).toMatchObject({ owner: 'claude', status: 'running' });

    t.h.during = undefined;
    await assign(t, run.id, s1!.id, 'grok');
    await t.finish(run.id);
    expect((await assign(t, run.id, s1!.id, 'claude')).body.error?.message).toMatch(/run is over/);
  });

  it('points to the plan while that still waits for an answer', async () => {
    const t = await bootEngine();
    const run = await t.start(t.thread({ planCheck: 'always' }).id, 'collaborate');
    const items = await t.waitFor(() => t.server.engine.getPlanWaiting(run.threadId) && parts(t, run.id), 'the plan');
    const res = await assign(t, run.id, items.s1!.id, 'grok');
    expect(res).toMatchObject({ status: 409, body: { error: { message: expect.stringMatching(/plan still waits/) } } });
    await t.api(`/api/runs/${run.id}/plan`, 'POST', { action: 'approve' });
    expect((await t.finish(run.id)).status).toBe('completed');
  });

  it('does not start a paid agent when the money for the run is used up', async () => {
    const t = await bootEngine({ env: { MAX_RUN_COST_USD: '0.5' } });
    await hold(t, 'claude');
    const { adapters, engine } = t.server;
    const transport = adapters.getConfiguredTransport.bind(adapters);
    adapters.getConfiguredTransport = (id) => (id === 'grok' ? 'api' : transport(id));
    const run = await t.start(t.thread().id, 'collaborate');
    const s1 = await t.waitFor(() => !!parts(t, run.id).s1?.messageId && parts(t, run.id).s1, 'the part');
    const live = (engine as unknown as { activeRuns: Map<string, { runCostUsd: number }> }).activeRuns;
    live.get(run.id)!.runCostUsd = 0.6;
    const res = await assign(t, run.id, s1!.id, 'grok');
    expect(res).toMatchObject({ status: 402, body: { error: { message: expect.stringMatching(/spend limit for one run/) } } });
    expect(parts(t, run.id).s1!.owner).toBe('claude');
  });
});

describe('a server that restarts after a hand-over', () => {
  it('leaves no part running, and the run can be read again', async () => {
    const t = await bootEngine();
    await hold(t, 'claude');
    const run = await t.start(t.thread().id, 'collaborate');
    const s1 = await t.waitFor(() => !!parts(t, run.id).s1?.messageId && parts(t, run.id).s1, 'the part');
    t.h.before = ({ phase, agent }) => (phase === 'subtask' && agent === 'codex' ? never() : undefined);
    await assign(t, run.id, s1!.id, 'codex');
    await t.waitFor(() => t.of('subtask', 'codex').length > 0, 'the new agent');
    await t.close();
    const next = await bootEngine({ root: t.root });
    expect(['pending', 'running', 'reassigned']).not.toContain(parts(next, run.id).s1!.status);
    expect((await next.api(`/api/threads/${run.threadId}`)).status).toBe(200);
  });
});
