import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord, RunRecord, TeamPlan, WorkItemRecord } from '../src/shared/types.js';
import { buildTeamSections, withPartEvent } from '../src/web/lib/team.js';
import { bootEngine, closeAll, fenced, review, teamPlan } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const never = () => new Promise<void>(() => {});
const stored = (t: Engine, run: RunRecord) => t.server.repo.listWorkItemsByRun(run.id);
const byPart = (items: WorkItemRecord[]) =>
  Object.fromEntries(items.map((i) => [i.subtaskId, [i.owner, i.status, i.messageId]]));

/** The parts of a run on a page that has been open since the start. */
const onScreen = (t: Engine, run: RunRecord) =>
  t.server.repo
    .listEventsForRun(run.id)
    .reduce<WorkItemRecord[]>(
      (items, { type, payload }) =>
        type === 'team.plan'
          ? (payload.workItems as WorkItemRecord[])
          : type.startsWith('team.subtask.')
            ? withPartEvent(items, type, payload)
            : items,
      [],
    );

/** What the last announcement that the run is over says about it. */
const announced = (t: Engine, run: RunRecord) => t.events(run.id, 'run.completed').at(-1)!.payload.run as RunRecord;

describe('a part whose agent failed', () => {
  it('has its new owner in the plan and in the prompt as well', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'antigravity';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    const items = stored(t, run);
    expect(byPart(items).s2!.slice(0, 2)).toEqual(['claude', 'completed']);
    const plan = JSON.parse(run.planJson!) as TeamPlan;
    expect(plan.subtasks.map((s) => s.owner)).toEqual(items.map((i) => i.owner));

    const { prompt } = t.of('subtask', 'claude').at(-1)!;
    expect(prompt).toContain('- claude: Role s2 (Food)');
    expect(prompt).not.toContain('"owner": "antigravity"');
  });
});

describe('the roles in a plan', () => {
  it('differ, so that every draft is shown with its own part', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) => (phase === 'plan' ? 'No plan today.' : undefined);
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'grok';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    const { sections, otherDrafts } = buildTeamSections(stored(t, run), t.messages(run.id));
    expect(new Set(sections.map((s) => s.role)).size).toBe(3);
    expect(otherDrafts).toEqual([]);
    expect(sections.map((s) => s.takenOverFrom)).toEqual([null, null, 'grok']);
  });

  it('keep their words and their length limit', async () => {
    const t = await bootEngine();
    const role = 'R'.repeat(80);
    const [a, b, c] = teamPlan().subtasks;
    const subtasks = [{ ...a!, role }, { ...b!, role }, { ...c!, role: 'Cook' }];
    t.h.script = ({ phase }) => (phase === 'plan' ? fenced('PLAN', 'ai-collab-plan', teamPlan({ subtasks })) : undefined);
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(stored(t, run).map((i) => i.role)).toEqual([role, `${'R'.repeat(76)} 2`, 'Cook']);
  });
});

describe('a page that is open during a run', () => {
  it('ends with the same parts as one that is loaded afterwards', async () => {
    const t = await bootEngine();
    t.h.script = (call) =>
      call.phase === 'review' && call.agent === 'grok'
        ? review({ criticalGap: true, gaps: ['s1 forgets the deposit'] })
        : undefined;
    t.h.before = ({ phase, agent }) => (phase === 'revision' && agent === 'claude' ? never() : undefined);
    t.h.fail = ({ phase, agent }) => phase === 'revision' && agent === 'grok';
    const run = await t.start(t.thread().id, 'collaborate');
    const s1 = await t.waitFor(
      () => t.of('revision', 'claude').length > 0 && stored(t, run).find((i) => i.subtaskId === 's1'),
      'the correction',
    );
    expect(byPart(onScreen(t, run))).toEqual(byPart(stored(t, run)));
    // The new agent fails, so the part goes back to the one who wrote the text that stays.
    await t.server.engine.assignWorkItem(run.id, s1.id, 'grok');
    await t.finish(run.id);
    expect(byPart(stored(t, run)).s1!.slice(0, 2)).toEqual(['claude', 'completed']);
    expect(byPart(onScreen(t, run))).toEqual(byPart(stored(t, run)));
  });

  it('hears who leads now and what is stored of a run that was stopped', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'plan' && agent === 'claude';
    t.h.before = ({ phase }) => (phase === 'review' ? never() : undefined);
    const { id } = await t.start(t.thread().id, 'collaborate');
    await t.waitFor(() => t.of('review').length > 0, 'the reviews');
    await t.api(`/api/runs/${id}/stop`, 'POST', {});
    const run = await t.finish(id);
    expect(run.status).toBe('aborted');
    expect(run.artifactMd).toContain('SUBTASK_');
    expect(t.events(id, 'team.plan')[0]!.payload.lead).toBe(run.moderatorAgent);
    expect(announced(t, run)).toEqual(run);
  });
});

describe('a server that is gone all at once', () => {
  /** Starts on the data of a server that is still open and never got to close anything. */
  const restart = (t: Engine) => bootEngine({ root: t.root });

  it('closes everything that was open and says so', async () => {
    const t = await bootEngine();
    t.h.before = ({ phase }) => (phase === 'review' ? never() : undefined);
    const { id } = await t.start(t.thread().id, 'collaborate');
    await t.waitFor(() => t.of('review').length === 3, 'the reviews');
    const next = await restart(t);
    expect(next.server.repo.getRun(id)).toMatchObject({
      status: 'interrupted',
      errorMessage: 'AI-Collab restarted before the answer was finished.',
    });
    expect(next.server.repo.listRounds(id).map((r) => r.status)).toEqual(['completed', 'completed', 'interrupted']);
    expect(next.messages(id, 'team_review').map((m) => m.status)).toEqual(['interrupted', 'interrupted', 'interrupted']);
    expect(next.events(id, 'run.interrupted')).toHaveLength(1);
  });

  it.each(['completed', 'completed_degraded'] as const)(
    'leaves a run %s that only repeated one step',
    async (status) => {
      const t = await bootEngine();
      if (status === 'completed_degraded') t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'grok';
      const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
      expect(run.status).toBe(status);
      t.h.before = () => never();
      const [review] = t.messages(run.id, 'team_review');
      const again = await t.server.engine.retryMessage(review!.id);
      expect(t.server.repo.getRun(run.id)!.status).toBe('running');

      const { repo } = (await restart(t)).server;
      const { status: after, finishedAt, errorMessage, artifactMd } = repo.getRun(run.id)!;
      expect({ status: after, finishedAt, errorMessage, artifactMd }).toEqual({
        status,
        finishedAt: run.finishedAt,
        errorMessage: run.errorMessage,
        artifactMd: 'MERGED ANSWER',
      });
      expect(repo.getMessage(again.id)!.status).toBe('interrupted');
    },
  );
});

describe('a disk that is full while agents write', () => {
  /** What of a run still looks as if somebody works on it. */
  const open = (t: Engine, id: string) => [
    ...t.messages(id).filter((m) => m.status === 'streaming'),
    ...t.server.repo.listRounds(id).filter((r) => r.status === 'running'),
    ...t.server.repo.listWorkItemsByRun(id).filter((w) => w.status === 'running' || w.status === 'pending'),
  ];

  it.each([
    ['parallel', 3],
    ['council', 3],
    // The third part waits for the first one.
    ['collaborate', 2],
  ] as const)('can be stopped once there is room again (%s)', async (mode, agents) => {
    const t = await bootEngine();
    const { db } = t.server.repo;
    let goOn = () => {};
    const waits = new Promise<void>((resolve) => (goOn = resolve));
    t.h.before = ({ phase }) => (phase === 'plan' ? undefined : waits);
    const thread = t.thread();
    const { id } = await t.start(thread.id, mode);
    await t.waitFor(() => t.calls.filter((c) => c.phase !== 'plan').length === agents, 'the agents');
    const full = vi.spyOn(db, 'run').mockImplementation(() => {
      throw new Error('database or disk is full');
    });
    goOn();
    await t.waitFor(() => t.server.engine.getActiveRunIds().length === 0, 'the work to end');
    full.mockRestore();
    expect(t.server.repo.getRun(id)!.status).toBe('running');
    expect(open(t, id)).not.toEqual([]);

    const { status, body } = await t.api<{ run: RunRecord }>(`/api/runs/${id}/stop`, 'POST', {});
    expect([status, body.run.status]).toEqual([200, 'aborted']);
    expect(open(t, id)).toEqual([]);
    // An open page hears of each card that is over.
    const written = t.messages(id).filter((m) => m.role === 'assistant' && m.status === 'aborted');
    expect(written).toHaveLength(agents);
    const told = t.events(id, 'message.done').map((e) => e.payload.message as MessageRecord);
    expect(told.filter((m) => m.status === 'aborted').map((m) => m.id).sort()).toEqual(written.map((m) => m.id).sort());

    t.h.before = () => {};
    const next = await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] });
    expect((await t.finish(next.id)).status).toBe('completed');
  });

  it('shows the finished parts of a team on an open page once it is stopped', async () => {
    const t = await bootEngine();
    let goOn = () => {};
    const waits = new Promise<void>((resolve) => (goOn = resolve));
    t.h.before = ({ phase }) => (phase === 'review' ? waits : undefined);
    const { id } = await t.start(t.thread().id, 'collaborate');
    await t.waitFor(() => t.of('review').length === 3, 'the reviews');
    const full = vi.spyOn(t.server.repo.db, 'run').mockImplementation(() => {
      throw new Error('database or disk is full');
    });
    goOn();
    await t.waitFor(() => t.server.engine.getActiveRunIds().length === 0, 'the work to end');
    full.mockRestore();
    await t.api(`/api/runs/${id}/stop`, 'POST', {});
    const { artifactMd } = t.server.repo.getRun(id)!;
    expect(artifactMd).toContain('SUBTASK_claude');
    expect(t.events(id, 'run.completed').at(-1)!.payload).toMatchObject({ status: 'aborted', run: { artifactMd } });
  });

  it('leaves no card open for ever that an ended run still has', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'parallel')).id);
    const [stuck, ...whole] = t.messages(run.id, 'reply');
    t.server.repo.db.run(`UPDATE messages SET status = 'streaming' WHERE id = ?`, stuck!.id);
    const { repo } = (await bootEngine({ root: t.root })).server;
    expect(repo.getRun(run.id)).toEqual(run);
    expect(repo.getMessage(stuck!.id)).toMatchObject({ status: 'interrupted', content: stuck!.content });
    expect(whole.map((m) => repo.getMessage(m.id))).toEqual(whole);
  });

  it('counts a card that was left open only until it was last written to', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'parallel')).id);
    const [stuck] = t.messages(run.id, 'reply');
    // It got its last words after two seconds, and the run was stopped eight hours later.
    const start = run.finishedAt! - 8 * 3_600_000;
    t.server.repo.db.run(
      `UPDATE messages SET status = 'streaming', latency_ms = NULL, created_at = ?,
         queued_at = NULL, got_place_at = NULL, updated_at = ? WHERE id = ?`,
      start,
      start + 2_000,
      stuck!.id,
    );
    const { repo } = (await bootEngine({ root: t.root })).server;
    expect(repo.getMessage(stuck!.id)).toMatchObject({ status: 'interrupted', latencyMs: 2_000 });
  });
});
