import { afterEach, describe, expect, it } from 'vitest';
import type { PlanDecision, RunRecord, TeamPlan, WorkItemRecord } from '../src/shared/types.js';
import { BenchClient } from '../bench/client.js';
import { loadConfig } from '../src/server/config.js';
import { AGENTS, bootEngine, closeAll, fenced, teamPlan } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;
interface ThreadDetail {
  runs: RunRecord[];
  workItems: WorkItemRecord[];
  planWaiting: { runId: string; deadlineMs: number | null; participants: string[] } | null;
}

/** Starts a team run and returns once its plan waits for an answer. */
async function startWaiting(t: Engine, threadId = t.thread({ planCheck: 'always' }).id): Promise<RunRecord> {
  const run = await t.start(threadId, 'collaborate');
  await t.waitFor(() => t.events(run.id, 'team.plan.waiting').length > 0, 'the plan');
  return run;
}

const answer = (t: Engine, runId: string, decision: PlanDecision | Record<string, unknown>) =>
  t.api<{ run: RunRecord; error?: { message: string } }>(`/api/runs/${runId}/plan`, 'POST', decision);

const detail = async (t: Engine, threadId: string) =>
  (await t.api<ThreadDetail>(`/api/threads/${threadId}`)).body;

const approvals = (t: Engine, runId: string) => t.events(runId, 'team.plan.approved').map((e) => e.payload);

describe('when a team plan waits', () => {
  it.each([
    ['always', 'fast', true],
    ['always', 'deep', true],
    ['deep', 'deep', true],
    ['deep', 'fast', false],
    ['never', 'deep', false],
  ] as const)('planCheck %s with a %s run -> waits: %s', async (planCheck, quality, waits) => {
    const t = await bootEngine({ planTimeoutMs: 30 });
    const run = await t.start(t.thread({ planCheck }).id, 'collaborate', { quality });
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(t.events(run.id, 'team.plan.waiting')).toHaveLength(waits ? 1 : 0);
    expect(approvals(t, run.id)).toHaveLength(waits ? 1 : 0);
  });

  it('never waits without a team', async () => {
    const t = await bootEngine();
    const thread = t.thread({ planCheck: 'always' });
    await t.finish((await t.start(thread.id, 'parallel')).id);
    await t.finish((await t.start(thread.id, 'council')).id);
    await t.finish((await t.start(thread.id, 'collaborate', { selectedAgents: ['claude'] })).id);
    t.h.script = ({ phase }) =>
      phase === 'plan'
        ? fenced('', 'ai-collab-plan', teamPlan({ execution: 'solo', soloAgent: 'grok' }))
        : undefined;
    const solo = await t.finish((await t.start(thread.id, 'collaborate')).id);
    expect(solo.status).toBe('completed');
    const types = t.server.repo.getEventsAfter(thread.id, 0).map((e) => e.type);
    expect(types).not.toContain('team.plan.waiting');
  });

  it('never holds up a benchmark, where nobody could answer', async () => {
    const t = await bootEngine();
    const client = new BenchClient(t.server.baseUrl, 'unused');
    const threadId = await client.createThread('Benchmark');
    expect(t.server.repo.getThread(threadId)!.planCheck).toBe('never');
    const run = await t.start(threadId, 'collaborate', { quality: 'deep' });
    expect((await t.finish(run.id)).status).toBe('completed');
  });

  it('shows the plan, tells the phone and survives a reload', async () => {
    const t = await bootEngine();
    const session = t.server.repo.createSession({
      tokenHash: 'hash',
      deviceLabel: 'Phone',
      expiresAt: Date.now() + 60_000,
    });
    t.server.repo.upsertPushSubscription({
      sessionId: session.id,
      endpoint: 'https://push.example.com/send/1',
      p256dh: 'key',
      auth: 'auth',
    });
    const before = Date.now();
    const run = await startWaiting(t);
    expect(t.server.repo.getRun(run.id)!.status).toBe('waiting_steer');
    const [waiting] = t.events(run.id, 'team.plan.waiting');
    const deadlineMs = waiting!.payload.deadlineMs as number;
    expect((waiting!.payload.workItems as WorkItemRecord[]).map((w) => w.title)).toEqual(['Budget', 'Food', 'Permits']);
    expect(deadlineMs).toBeGreaterThanOrEqual(before + 300_000);
    expect(deadlineMs).toBeLessThanOrEqual(Date.now() + 300_000);

    const page = await detail(t, run.threadId);
    expect(page.planWaiting).toEqual({ runId: run.id, deadlineMs, participants: AGENTS });
    expect(page.runs[0]!.status).toBe('waiting_steer');
    expect(JSON.parse(page.runs[0]!.planJson!)).toMatchObject({ goal: teamPlan().goal });
    expect(page.workItems.every((w) => w.status === 'pending')).toBe(true);
    expect(t.of('subtask')).toEqual([]);

    const push = await t.waitFor(() => t.pushes[0], 'the push message');
    expect(push.body).toBe("Your team's plan is ready to check");

    expect((await answer(t, run.id, { action: 'approve' })).body.run.status).toBe('running');
    expect((await detail(t, run.threadId)).planWaiting).toBeNull();
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(approvals(t, run.id)).toMatchObject([{ by: 'user', solo: false }]);
    expect(t.of('subtask')).toHaveLength(3);
  });
});

describe('while the user is busy with the plan', () => {
  const hold = (t: Engine, runId: string) =>
    t.api<{ ok?: boolean; error?: { message: string } }>(`/api/runs/${runId}/plan/hold`, 'POST', {});

  it('the team waits for as long as it takes, on every device', async () => {
    const t = await bootEngine({ planTimeoutMs: 80 });
    const run = await startWaiting(t);
    expect((await hold(t, run.id)).status).toBe(200);
    expect((await hold(t, run.id)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(approvals(t, run.id)).toEqual([]);

    expect(await detail(t, run.threadId)).toMatchObject({
      planWaiting: { runId: run.id, deadlineMs: null, participants: AGENTS },
      runs: [{ status: 'waiting_steer' }],
    });
    const told = t.events(run.id, 'team.plan.waiting').map((e) => e.payload);
    expect(told).toHaveLength(2);
    expect(told[1]).toEqual({ ...told[0], deadlineMs: null });

    expect((await answer(t, run.id, { action: 'approve' })).status).toBe(200);
    expect((await t.finish(run.id)).status).toBe('completed');
  });

  it('says so when the team has already started', async () => {
    const t = await bootEngine({ planTimeoutMs: 30 });
    const run = await startWaiting(t);
    await t.finish(run.id);
    const late = await hold(t, run.id);
    expect(late.status).toBe(409);
    expect(late.body.error!.message).toMatch(/^The time to answer was up/);
  });
});

describe('changing the plan', () => {
  it('gives parts to other agents, leaves parts out and tells everyone the note', async () => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    const res = await answer(t, run.id, {
      action: 'approve',
      owners: { s2: 'grok' },
      remove: ['s1'],
      note: 'NOTE_FROM_USER keep it cheap',
    });
    expect(res.status).toBe(200);
    const done = await t.finish(run.id);
    expect(done.status).toBe('completed');

    expect(t.of('subtask').map((c) => c.agent)).toEqual(['grok', 'grok']);
    const plan = JSON.parse(done.planJson!) as TeamPlan;
    expect(plan.subtasks.map(({ id, owner, dependsOn }) => ({ id, owner, dependsOn }))).toEqual([
      { id: 's2', owner: 'grok', dependsOn: [] },
      { id: 's3', owner: 'grok', dependsOn: [] },
    ]);
    const [approved] = approvals(t, run.id);
    expect(approved).toMatchObject({ by: 'user', solo: false, plan });
    const items = t.server.repo.listWorkItemsByRun(run.id);
    expect(items.map((w) => [w.subtaskId, w.owner, w.status])).toEqual([
      ['s1', 'claude', 'skipped'],
      ['s2', 'grok', 'completed'],
      ['s3', 'grok', 'completed'],
    ]);
    // The author of the food part is told why the budget is missing, and the merge that it is.
    expect(t.of('subtask')[0]!.prompt).toMatch(/took this subtask out of the plan/);
    expect(t.of('converge')[0]!.prompt).toMatch(/Budget/);
    for (const call of [...t.of('subtask'), ...t.of('review'), ...t.of('converge')]) {
      expect(call.prompt, call.phase).toContain('NOTE_FROM_USER keep it cheap');
    }
    const note = t.messages(run.id, 'interjection');
    expect(note.map((m) => [m.role, m.content])).toEqual([['user', 'NOTE_FROM_USER keep it cheap']]);
  });

  it.each([
    ['choosing one agent', { action: 'solo', note: 'NOTE_FROM_USER short please' }],
    ['removing every part', { action: 'approve', remove: ['s1', 's2', 's3'], note: 'NOTE_FROM_USER short please' }],
  ])('lets the lead answer alone after %s', async (_name, decision) => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    expect((await answer(t, run.id, decision)).status).toBe(200);
    const done = await t.finish(run.id);
    expect(done).toMatchObject({ status: 'completed', artifactMd: 'DIRECT_claude' });
    expect(t.of('subtask')).toEqual([]);
    expect(t.of('direct').map((c) => c.agent)).toEqual(['claude']);
    expect(t.of('direct')[0]!.prompt).toContain('NOTE_FROM_USER short please');
    expect(approvals(t, run.id)).toMatchObject([{ by: 'user', solo: true, plan: { execution: 'solo' } }]);
    expect(t.server.repo.listWorkItemsByRun(run.id).every((w) => w.status === 'skipped')).toBe(true);
  });

  it('refuses what does not fit the plan and keeps waiting', async () => {
    const t = await bootEngine();
    const thread = t.thread({ planCheck: 'always' });
    const run = await t.start(thread.id, 'collaborate', { selectedAgents: ['claude', 'grok'] });
    await t.waitFor(() => t.events(run.id, 'team.plan.waiting').length > 0, 'the plan');
    for (const [decision, message] of [
      [{ action: 'approve', owners: { s1: 'antigravity' } }, /Antigravity is not part of this team/],
      [{ action: 'approve', owners: { s9: 'grok' } }, /The plan has no such part any more/],
      [{ action: 'approve', remove: ['nope'] }, /The plan has no such part any more/],
      [{ action: 'approve', owners: { s1: 'nobody' } }, /owners/],
      [{ action: 'later' }, /action/],
      [{}, /action/],
    ] as const) {
      const res = await answer(t, run.id, decision);
      expect(res.status).toBe(400);
      expect(res.body.error?.message).toMatch(message);
    }
    expect((await detail(t, thread.id)).planWaiting?.runId).toBe(run.id);
    expect((await answer(t, run.id, { action: 'approve' })).status).toBe(200);
    expect((await t.finish(run.id)).status).toBe('completed');
  });

  it('checks a note for secrets before anyone sees it', async () => {
    const t = await bootEngine({ env: { SECRET_GUARD_MODE: 'block' } });
    const run = await startWaiting(t);
    const key = `sk-ant-api03-${'a1B2'.repeat(20)}`;
    const refused = await answer(t, run.id, { action: 'approve', note: `use ${key}` });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(t.messages(run.id, 'interjection')).toEqual([]);
    expect((await detail(t, run.threadId)).planWaiting?.runId).toBe(run.id);
    expect((await answer(t, run.id, { action: 'approve', note: 'without it then' })).status).toBe(200);
    expect((await t.finish(run.id)).status).toBe('completed');
  });
});

describe('when nobody answers', () => {
  it('starts with the plan as it was', async () => {
    const t = await bootEngine({ planTimeoutMs: 40 });
    const run = await startWaiting(t);
    expect((await t.finish(run.id)).status).toBe('completed');
    expect(approvals(t, run.id)).toMatchObject([{ by: 'timeout', solo: false }]);
    expect(t.of('subtask')).toHaveLength(3);
    const late = await answer(t, run.id, { action: 'approve' });
    expect(late.status).toBe(409);
    expect(late.body.error?.message).toMatch(/time to answer was up/i);
  });

  it('allows ten seconds to one hour', () => {
    const limit = (value?: string) =>
      loadConfig(value === undefined ? {} : { PLAN_APPROVAL_TIMEOUT_MS: value }, { envFilePath: null, baseEnv: {} })
        .planApprovalTimeoutMs;
    expect(limit()).toBe(300_000);
    expect(limit('')).toBe(300_000);
    expect(limit('10000')).toBe(10_000);
    expect(limit('3600000')).toBe(3_600_000);
    for (const bad of ['0', '9999', '3600001', '-1', 'soon']) expect(() => limit(bad), bad).toThrow();
  });
});

describe('two things at the same moment', () => {
  it('takes one answer only', async () => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    const answers = await Promise.all([
      answer(t, run.id, { action: 'approve', note: 'FIRST' }),
      answer(t, run.id, { action: 'solo', note: 'SECOND' }),
      answer(t, run.id, { action: 'approve' }),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409]);
    for (const { status, body } of answers) {
      if (status === 409) expect(body.error?.message).toBe('This plan was already answered.');
    }
    await t.finish(run.id);
    expect(approvals(t, run.id)).toHaveLength(1);
    expect(t.messages(run.id, 'interjection').length).toBeLessThanOrEqual(1);
    const again = await answer(t, run.id, { action: 'approve' });
    expect([again.status, again.body.error?.message]).toEqual([409, 'This plan was already answered.']);
  });

  it('lets an answer that came before the deadline win, although its note is still being checked', async () => {
    const t = await bootEngine({ planTimeoutMs: 60 });
    t.server.hooks.onBeforeTurn('slow-check', async (ctx) => {
      if (ctx.metadata?.planDecision) await new Promise((r) => setTimeout(r, 150));
      return { action: 'allow' };
    });
    const run = await startWaiting(t);
    expect((await answer(t, run.id, { action: 'approve', remove: ['s3'], note: 'just in time' })).status).toBe(200);
    await t.finish(run.id);
    expect(approvals(t, run.id)).toMatchObject([{ by: 'user' }]);
    expect(t.of('subtask')).toHaveLength(2);
  });

  it('starts once when answer and deadline fall together', async () => {
    const t = await bootEngine({ planTimeoutMs: 40 });
    const outcomes = new Set<string>();
    for (const timerFirst of [false, true, false, true]) {
      const run = await startWaiting(t);
      const deadlineMs = t.server.engine.getPlanWaiting(run.threadId)?.deadlineMs ?? Date.now();
      // Blocks the event loop, so timer and answer are both due when it is free again.
      while (Date.now() <= deadlineMs);
      if (timerFirst) await new Promise((r) => setTimeout(r, 0));
      const result = await t.server.engine
        .decidePlan(run.id, { action: 'approve', remove: ['s3'] })
        .then(() => 'user', (err: { status?: number }) => (err.status === 409 ? 'timeout' : 'other'));
      expect((await t.finish(run.id)).status).toBe('completed');
      expect(approvals(t, run.id)).toMatchObject([{ by: result }]);
      expect(t.server.repo.listWorkItemsByRun(run.id).filter((w) => w.status === 'completed')).toHaveLength(
        result === 'user' ? 2 : 3,
      );
      outcomes.add(result);
    }
    expect([...outcomes].sort()).toEqual(['timeout', 'user']);
  });

  it.each(['stop first', 'answer first', 'stop while the note is checked'])('ends as stopped: %s', async (order) => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    const { engine } = t.server;
    const note = order.startsWith('stop while') ? 'NOTE' : undefined;
    const decide = () =>
      engine.decidePlan(run.id, { action: 'approve', note }).then(() => 200, (err: { status?: number }) => err.status);
    let stop: Promise<unknown>;
    let decided: Promise<number | undefined>;
    if (order === 'stop first') {
      stop = engine.stopRun(run.id);
      decided = decide();
    } else {
      decided = decide();
      stop = engine.stopRun(run.id);
    }
    await stop;
    expect(await decided).toBe(order === 'answer first' ? 200 : 409);
    const done = await t.finish(run.id);
    expect(done.status).toBe('aborted');
    expect(approvals(t, run.id)).toEqual([]);
    expect(t.of('subtask')).toEqual([]);
    expect(t.server.repo.listWorkItemsByRun(run.id).every((w) => w.status === 'skipped')).toBe(true);
    expect(t.server.repo.getActiveRun(run.threadId) ?? null).toBeNull();
  });
});

describe('while a plan waits', () => {
  it('can be stopped, and the plan cannot be answered afterwards', async () => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    expect((await t.api(`/api/runs/${run.id}/stop`, 'POST', {})).status).toBe(200);
    expect((await t.finish(run.id)).status).toBe('aborted');
    expect((await detail(t, run.threadId)).planWaiting).toBeNull();
    const late = await answer(t, run.id, { action: 'approve' });
    expect([late.status, late.body.error?.message]).toEqual([
      409,
      'This run was stopped, so its plan can no longer be answered.',
    ]);
    // The conversation is free for the next message.
    const next = await t.start(run.threadId, 'parallel', { selectedAgents: ['claude'] });
    expect((await t.finish(next.id)).status).toBe('completed');
  });

  it('the conversation can be deleted', async () => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    expect((await t.api(`/api/threads/${run.threadId}`, 'DELETE')).status).toBe(200);
    await t.server.engine.waitForRun(run.id);
    expect(t.server.engine.getPlanWaiting(run.threadId)).toBeNull();
    expect(t.of('subtask')).toEqual([]);
    expect((await answer(t, run.id, { action: 'approve' })).status).toBe(404);
  });

  it('a restart ends the run and says what to do', async () => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    const next = await bootEngine({ root: t.root });
    const after = await detail(next, run.threadId);
    expect(after.planWaiting).toBeNull();
    expect(after.runs[0]).toMatchObject({
      status: 'interrupted',
      errorMessage: 'AI-Collab restarted while the plan was waiting for your answer. Send your message again.',
    });
    expect(after.workItems.every((w) => w.status === 'skipped')).toBe(true);
    const late = await answer(next, run.id, { action: 'approve' });
    expect(late.status).toBe(409);
    const again = await next.start(run.threadId, 'parallel', { selectedAgents: ['claude'] });
    expect((await next.finish(again.id)).status).toBe('completed');
  });

  it('the server shuts down without waiting for the answer', async () => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    const started = Date.now();
    await t.close();
    expect(Date.now() - started).toBeLessThan(5000);
    const next = await bootEngine({ root: t.root });
    expect(['aborted', 'interrupted']).toContain(next.server.repo.getRun(run.id)!.status);
  });

  it('takes a message to the team like a note', async () => {
    const t = await bootEngine();
    const run = await startWaiting(t);
    await t.server.engine.interject(run.id, 'STEER_WHILE_WAITING', 'steer');
    expect((await answer(t, run.id, { action: 'approve' })).status).toBe(200);
    await t.finish(run.id);
    for (const call of t.of('subtask')) expect(call.prompt).toContain('STEER_WHILE_WAITING');
  });

  it('answers a run without a plan clearly', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'parallel')).id);
    const res = await answer(t, run.id, { action: 'approve' });
    expect([res.status, res.body.error?.message]).toEqual([409, 'This run has no plan that waits for your answer.']);
    expect((await answer(t, 'missing', { action: 'approve' })).status).toBe(404);
  });
});
