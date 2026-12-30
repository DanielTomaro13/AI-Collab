import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import { WorkloadService, dayStarts } from '../src/server/workload.js';
import type { MessageKind, MessageStatus, ProviderId, RunMode, RunStatus } from '../src/shared/types.js';
import { countWords, measureWork, type AgentWork, type WorkloadOverview } from '../src/shared/workload.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** A Tuesday at noon, in the time zone the tests run in. */
const NOON = new Date(2026, 5, 16, 12).getTime();

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-workload-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('the length of work', () => {
  it('counts steps that overlap once and still adds up by kind', () => {
    const { workingMs, byKind } = measureWork([
      { kind: 'part', start: 0, end: 100 },
      { kind: 'review', start: 50, end: 150 },
      { kind: 'part', start: 300, end: 400 },
    ]);
    expect(workingMs).toBe(250);
    expect(byKind).toEqual({ part: 175, review: 75 });
  });

  it('is zero without steps, for empty steps and for steps outside of the period', () => {
    expect(measureWork([])).toEqual({ workingMs: 0, byKind: {} });
    expect(measureWork([{ kind: 'part', start: 5, end: 5 }]).workingMs).toBe(0);
    expect(measureWork([{ kind: 'part', start: 50, end: 10 }]).workingMs).toBe(0);
  });

  it('counts a step inside another one and the same step twice only once', () => {
    const outer = { kind: 'part', start: 0, end: 100 } as const;
    expect(measureWork([outer, outer, { kind: 'part', start: 20, end: 40 }]).workingMs).toBe(100);
  });

  it('counts words, not the signs of Markdown', () => {
    expect(countWords('## Two weeks\n\n- **plan** it — now\n---')).toBe(5);
    expect(countWords('')).toBe(0);
  });
});

describe('who did how much', () => {
  let repo: Repository;
  let now: number;
  let threadId: string;

  beforeEach(() => {
    const db = new DbClient(path.join(tempDir(), 'test.db'));
    db.migrate();
    cleanups.unshift(() => db.close());
    repo = new Repository(db);
    now = NOON;
    threadId = repo.createThread({ title: 'Shop launch' }).id;
  });

  const service = () => new WorkloadService(repo, () => now);
  const today = () => service().getOverview({ days: 1 });
  const of = (overview: WorkloadOverview, id: ProviderId): AgentWork =>
    overview.agents.find((a) => a.agentId === id)!;

  function addRun(
    opts: { mode?: RunMode; status?: RunStatus; plan?: unknown; lead?: ProviderId; relay?: unknown; thread?: string } = {},
  ): string {
    const id = crypto.randomUUID();
    repo.db.run(
      `INSERT INTO runs (id, thread_id, mode, quality, selected_agents, moderator_agent, config_snapshot, status, started_at, plan_json)
       VALUES (?, ?, ?, 'fast', '["claude"]', ?, ?, ?, ?, ?)`,
      id,
      opts.thread ?? threadId,
      opts.mode ?? 'collaborate',
      opts.lead ?? null,
      JSON.stringify(opts.relay ? { relayConfig: opts.relay } : {}),
      opts.status ?? 'completed',
      now - HOUR,
      opts.plan ? JSON.stringify(opts.plan) : null,
    );
    return id;
  }

  function addStep(opts: {
    agent?: string | null;
    kind?: MessageKind;
    status?: MessageStatus;
    /** Milliseconds before now. */
    ago: number;
    took?: number | null;
    /** How long it waited for a free place. Null while it still waits, or when it never got one. */
    waited?: number | null;
    run?: string;
    thread?: string;
    content?: string;
    role?: string;
    label?: string;
    activity?: unknown;
    tokens?: [number, number];
  }): string {
    const { id } = repo.createMessage({
      threadId: opts.thread ?? threadId,
      runId: opts.run ?? null,
      role: 'assistant',
      kind: opts.kind ?? 'subtask',
      agentId: 'claude',
      status: opts.status ?? 'completed',
      content: opts.content ?? 'Three short words',
      stepRoleLabel: opts.label ?? null,
    });
    repo.db.run(
      `UPDATE messages SET agent_id = ?, role = ?, created_at = ?, latency_ms = ?, updated_at = ?,
         input_tokens = ?, output_tokens = ? WHERE id = ?`,
      opts.agent === undefined ? 'claude' : opts.agent,
      opts.role ?? 'assistant',
      now - opts.ago,
      opts.took === undefined ? MINUTE : opts.took,
      // Something touched the message long after it was written.
      now,
      opts.tokens?.[0] ?? null,
      opts.tokens?.[1] ?? null,
      id,
    );
    if (opts.waited !== undefined) {
      repo.db.run(
        'UPDATE messages SET queued_at = created_at, got_place_at = created_at + ? WHERE id = ?',
        opts.waited,
        id,
      );
    }
    if (opts.activity !== undefined) {
      repo.db.run(
        'UPDATE messages SET activity_json = ? WHERE id = ?',
        typeof opts.activity === 'string' ? opts.activity : JSON.stringify(opts.activity),
        id,
      );
    }
    return id;
  }

  it('answers with every agent, normal shares and empty days when there is nothing yet', () => {
    const overview = service().getOverview({ days: 7 });
    expect(overview.agents.map((a) => a.agentId)).toEqual(['antigravity', 'claude', 'grok', 'codex']);
    expect(overview.agents.every((a) => a.steps === 0 && a.workingMs === 0 && a.words === 0)).toBe(true);
    expect(overview.days).toHaveLength(7);
    expect(overview.days.every((d) => Object.keys(d.workingMs).length === 0)).toBe(true);
    expect(overview.now).toEqual([]);
    expect(overview.shares).toEqual({ antigravity: 'normal', claude: 'normal', grok: 'normal', codex: 'normal' });
  });

  it('sums up time, words, tokens, tools and kinds of work', () => {
    addStep({ ago: 30 * MINUTE, took: 2 * MINUTE, kind: 'team_plan', tokens: [100, 20] });
    addStep({
      ago: 20 * MINUTE,
      took: 3 * MINUTE,
      tokens: [200, 50],
      activity: [
        { kind: 'web_search', detail: 'prices', outcome: 'used' },
        { kind: 'read_file', detail: 'plan.md', outcome: 'refused' },
      ],
    });
    addStep({ ago: 10 * MINUTE, took: 90 * SECOND, agent: 'grok', kind: 'team_review', activity: 'not json' });
    const overview = today();
    expect(of(overview, 'claude')).toEqual({
      agentId: 'claude',
      steps: 2,
      failed: 0,
      workingMs: 5 * MINUTE,
      words: 6,
      inputTokens: 300,
      outputTokens: 70,
      toolUses: 1,
      byKind: {
        plan: { steps: 1, workingMs: 2 * MINUTE },
        part: { steps: 1, workingMs: 3 * MINUTE },
      },
    });
    expect(of(overview, 'grok')).toMatchObject({ steps: 1, workingMs: 90 * SECOND, toolUses: 0 });
  });

  it('does not count time twice when an agent did two things at once', () => {
    addStep({ ago: 20 * MINUTE, took: 10 * MINUTE });
    addStep({ ago: 15 * MINUTE, took: 10 * MINUTE, kind: 'team_answer' });
    addStep({ ago: 20 * MINUTE, took: 10 * MINUTE, agent: 'grok' });
    const overview = today();
    const claude = of(overview, 'claude');
    expect(claude).toMatchObject({ steps: 2, workingMs: 15 * MINUTE });
    expect(claude.byKind.part!.workingMs + claude.byKind.question!.workingMs).toBe(15 * MINUTE);
    expect(overview.days[0]!.workingMs).toEqual({ claude: 15 * MINUTE, grok: 10 * MINUTE });
  });

  it('counts a step that goes on until now, and one a restart left open not at all', () => {
    addStep({ ago: 4 * MINUTE, took: null, status: 'streaming', run: addRun({ status: 'running' }) });
    addStep({ ago: 3 * HOUR, took: null, status: 'streaming', agent: 'grok', run: addRun({ status: 'failed' }) });
    const overview = today();
    expect(of(overview, 'claude')).toMatchObject({ steps: 0, failed: 0, workingMs: 4 * MINUTE });
    expect(of(overview, 'grok')).toMatchObject({ steps: 1, failed: 1, workingMs: 0 });
  });

  it('counts steps that failed or were stopped, with the time they took', () => {
    addStep({ ago: 30 * MINUTE, took: 40 * SECOND, status: 'error' });
    addStep({ ago: 20 * MINUTE, took: 20 * SECOND, status: 'aborted' });
    // Nobody knows when the restart cut this one off.
    addStep({ ago: 15 * MINUTE, took: null, status: 'interrupted' });
    // The retry is a step of its own.
    addStep({ ago: 10 * MINUTE, took: MINUTE });
    expect(of(today(), 'claude')).toMatchObject({ steps: 4, failed: 3, workingMs: 2 * MINUTE });
  });

  it('counts a step that a restart cut off up to the last event of its run', () => {
    const run = addRun({ status: 'running' });
    addStep({ ago: 20 * MINUTE, took: null, status: 'streaming', run });
    addStep({ ago: 18 * MINUTE, waited: 3 * MINUTE, took: null, status: 'streaming', run, agent: 'grok' });
    addStep({ ago: 18 * MINUTE, waited: null, took: null, status: 'streaming', run, agent: 'antigravity' });
    repo.appendEvent({ threadId, runId: run, type: 'message.delta', payload: {}, createdAt: now - 5 * MINUTE });
    repo.appendEvent({ threadId, runId: addRun(), type: 'run.completed', payload: {}, createdAt: now });
    repo.reconcileStaleRunsOnBoot('after-the-restart');

    expect(of(today(), 'claude')).toMatchObject({ steps: 1, failed: 1, workingMs: 15 * MINUTE });
    expect(of(today(), 'grok')).toMatchObject({ steps: 1, failed: 1, workingMs: 10 * MINUTE });
    expect(of(today(), 'antigravity')).toMatchObject({ steps: 0, workingMs: 0 });
  });

  it('counts from the moment the agent got a free place', () => {
    addStep({ ago: 30 * MINUTE, waited: 10 * MINUTE, took: 5 * MINUTE });
    // Runs while the one above waits.
    addStep({ ago: 25 * MINUTE, took: 2 * MINUTE, kind: 'team_review' });
    const run = addRun({ status: 'running' });
    addStep({ ago: 9 * MINUTE, waited: 6 * MINUTE, took: null, status: 'streaming', run });
    expect(of(today(), 'claude')).toMatchObject({
      steps: 2,
      workingMs: 10 * MINUTE,
      byKind: { part: { workingMs: 8 * MINUTE }, review: { workingMs: 2 * MINUTE } },
    });
  });

  it('leaves out what an agent waits for a yes of the owner, from the start and also when it goes on', () => {
    const run = addRun({ status: 'running' });
    const message = addStep({ ago: 10 * MINUTE, took: null, status: 'streaming', run });
    addStep({ ago: 10 * MINUTE, took: null, status: 'streaming', run, agent: 'grok' });
    repo.db.run(
      `INSERT INTO tool_calls (id, thread_id, run_id, message_id, agent_id, connection_id, connection_name, tool, title, looks, args_json, digest, state, asked_at, until_at)
       VALUES ('ask', ?, ?, ?, 'claude', 'notes', 'Notes', 'create_page', 'Create page', 0, '{}', 'd', 'waiting', ?, ?)`,
      threadId, run, message, now - 9 * MINUTE, now + MINUTE,
    );
    expect(of(today(), 'claude')).toMatchObject({ workingMs: MINUTE, byKind: { part: { workingMs: MINUTE } } });
    expect(today().days[0]!.workingMs).toEqual({ claude: MINUTE, grok: 10 * MINUTE });

    repo.db.run("UPDATE tool_calls SET state = 'done', decided_at = ?, ended_at = ?", now, now);
    now += 2 * MINUTE;
    expect(of(today(), 'claude').workingMs).toBe(3 * MINUTE);
    expect(today().now[0]!.steps).toMatchObject([
      { agentId: 'claude', startedAt: now - 12 * MINUTE, waitedMs: 9 * MINUTE },
      { agentId: 'grok', startedAt: now - 12 * MINUTE },
    ]);
  });

  it('leaves out steps that wait for a free place or never got one', () => {
    const run = addRun({ status: 'running' });
    addStep({ ago: 9 * MINUTE, waited: null, took: null, status: 'streaming', run });
    addStep({ ago: 8 * MINUTE, waited: null, took: 0, status: 'aborted' });
    addStep({ ago: 7 * MINUTE, waited: null, took: null, status: 'interrupted' });
    const overview = today();
    expect(of(overview, 'claude')).toMatchObject({ steps: 0, failed: 0, workingMs: 0, words: 0, byKind: {} });
    expect(overview.days[0]!.workingMs).toEqual({});
  });

  it('counts a wait over midnight on the day of the work', () => {
    const midnight = dayStarts(1, now)[0]!;
    // Asked for at 23:50, started at 00:10.
    addStep({ ago: now - midnight + 10 * MINUTE, waited: 20 * MINUTE, took: 5 * MINUTE });
    expect(service().getOverview({ days: 7 }).days.slice(-2).map((d) => d.workingMs)).toEqual([{}, { claude: 5 * MINUTE }]);
    expect(of(today(), 'claude')).toMatchObject({ steps: 1, workingMs: 5 * MINUTE });
  });

  it('is not moved by a star or an edit', () => {
    const id = addStep({ ago: 2 * 24 * HOUR, took: MINUTE });
    repo.starMessage(id, true);
    expect(of(today(), 'claude').steps).toBe(0);
    expect(of(service().getOverview({ days: 7 }), 'claude')).toMatchObject({ steps: 1, workingMs: MINUTE });
  });

  it('leaves out copies of earlier answers, agents it does not know and messages of people', () => {
    addStep({ ago: MINUTE, took: null });
    addStep({ ago: MINUTE, agent: 'someone-new' });
    addStep({ ago: MINUTE, agent: null });
    addStep({ ago: MINUTE, role: 'user', kind: 'prompt' });
    expect(today().agents.reduce((n, a) => n + a.steps, 0)).toBe(0);
  });

  it('splits work at midnight', () => {
    const midnight = dayStarts(1, now)[0]!;
    // From 23:50 to 00:20.
    addStep({ ago: now - midnight + 10 * MINUTE, took: 30 * MINUTE });
    expect(of(today(), 'claude')).toMatchObject({ steps: 1, workingMs: 20 * MINUTE });

    const week = service().getOverview({ days: 7 });
    expect(week.days.map((d) => d.day)).toEqual([
      '2026-06-10', '2026-06-11', '2026-06-12', '2026-06-13', '2026-06-14', '2026-06-15', '2026-06-16',
    ]);
    expect(week.days.at(-2)!.workingMs).toEqual({ claude: 10 * MINUTE });
    expect(week.days.at(-1)!.workingMs).toEqual({ claude: 20 * MINUTE });
    expect(of(week, 'claude').workingMs).toBe(30 * MINUTE);
  });

  it('leaves out what ended before the period', () => {
    const midnight = dayStarts(1, now)[0]!;
    addStep({ ago: now - midnight + 10 * MINUTE, took: 10 * MINUTE });
    expect(of(today(), 'claude')).toMatchObject({ steps: 0, workingMs: 0, words: 0 });
  });

  it('reports one conversation from its start, without days', () => {
    const other = repo.createThread({ title: 'Other' }).id;
    addStep({ ago: 40 * 24 * HOUR, took: MINUTE });
    addStep({ ago: MINUTE, took: MINUTE, thread: other });
    const overview = service().getOverview({ threadId, since: now - 50 * 24 * HOUR });
    expect(of(overview, 'claude')).toMatchObject({ steps: 1, workingMs: MINUTE });
    expect(overview.days).toEqual([]);
    expect(overview.since).toBe(now - 50 * 24 * HOUR);
  });

  it('counts the words of a text that is still growing again each time', () => {
    const id = addStep({ ago: MINUTE, took: null, status: 'streaming', run: addRun({ status: 'running' }) });
    const work = service();
    expect(of(work.getOverview({ days: 1 }), 'claude').words).toBe(3);
    repo.db.run("UPDATE messages SET content = 'Now there are five words' WHERE id = ?", id);
    expect(of(work.getOverview({ days: 1 }), 'claude').words).toBe(5);
  });

  it('finds the steps of a period and of a conversation with an index', () => {
    const plans: string[] = [];
    const all = repo.db.all.bind(repo.db);
    vi.spyOn(repo.db, 'all').mockImplementation(((sql: string, ...params: never[]) => {
      plans.push(...all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail));
      return all(sql, ...params);
    }) as typeof repo.db.all);
    service().getOverview({ days: 30 });
    expect(plans.join('\n')).toContain('m USING INDEX idx_messages_answers_created (created_at>?)');
    service().getOverview({ threadId, since: 0 });
    expect(plans.join('\n')).toContain('m USING INDEX idx_messages_thread_created (thread_id=?)');
    expect(plans.filter((p) => /^SCAN (?!json_each)/.test(p))).toEqual([]);
  });

  describe('now', () => {
    const plan = {
      goal: 'Launch the shop',
      execution: 'team',
      successCriteria: [],
      subtasks: [
        { id: 's1', title: 'Budget', owner: 'claude', role: 'Planner', instructions: 'Do it', dependsOn: [] },
        { id: 's2', title: 'Marketing', owner: 'grok', role: 'Writer', instructions: 'Do it', dependsOn: ['s1'] },
      ],
    };

    it('says who works on which part and who waits for whom', () => {
      const run = addRun({ status: 'running', plan, lead: 'claude' });
      addStep({ ago: 9 * MINUTE, run, kind: 'team_plan' });
      const draft = addStep({ ago: 2 * MINUTE, run, took: null, status: 'streaming' });
      const budget = repo.createWorkItem({
        runId: run, subtaskId: 's1', title: 'Budget', owner: 'claude', role: 'Planner', instructions: '', status: 'running', messageId: draft,
      });
      const marketing = repo.createWorkItem({
        runId: run, subtaskId: 's2', title: 'Marketing', owner: 'grok', role: 'Writer', instructions: '',
      });
      const [active, ...others] = today().now;
      expect(others).toEqual([]);
      expect(active).toMatchObject({ runId: run, threadId, threadTitle: 'Shop launch', mode: 'collaborate', status: 'running' });
      expect(active!.steps).toEqual([
        {
          agentId: 'claude', kind: 'part', title: 'Budget', state: 'working', startedAt: now - 2 * MINUTE,
          messageId: draft, workItemId: budget.id, waitsFor: [],
        },
        {
          agentId: 'grok', kind: 'part', title: 'Marketing', state: 'waiting', startedAt: null,
          messageId: null, workItemId: marketing.id, waitsFor: [{ agentId: 'claude', title: 'Budget' }],
        },
        {
          agentId: 'claude', kind: 'merge', title: null, state: 'waiting', startedAt: null,
          messageId: null, workItemId: null, waitsFor: [],
        },
      ]);

      repo.updateWorkItem(budget.id, { status: 'completed' });
      expect(today().now[0]!.steps.find((s) => s.title === 'Marketing')!.waitsFor).toEqual([]);
    });

    it('tells an agent that waits for a free place from one that works', () => {
      const run = addRun({ status: 'running', plan, lead: 'claude' });
      const waits = addStep({ ago: 5 * MINUTE, run, waited: null, took: null, status: 'streaming' });
      addStep({ ago: 5 * MINUTE, run, agent: 'grok', waited: MINUTE, took: null, status: 'streaming' });
      const { id } = repo.createWorkItem({
        runId: run, subtaskId: 's1', title: 'Budget', owner: 'claude', role: 'Planner', instructions: '', status: 'running', messageId: waits,
      });
      expect(today().now[0]!.steps.slice(0, 2)).toMatchObject([
        { agentId: 'claude', title: 'Budget', state: 'queued', startedAt: null, messageId: waits, workItemId: id },
        { agentId: 'grok', state: 'working', startedAt: now - 4 * MINUTE },
      ]);
    });

    it('tells an agent that waits for a yes of the owner from one that works', () => {
      const run = addRun({ status: 'running' });
      const message = addStep({ ago: 5 * MINUTE, run, took: null, status: 'streaming' });
      addStep({ ago: 5 * MINUTE, run, agent: 'grok', took: null, status: 'streaming' });
      const ask = (id: string, state: string) =>
        repo.db.run(
          `INSERT INTO tool_calls (id, thread_id, run_id, message_id, agent_id, connection_id, connection_name, tool, title, looks, args_json, digest, state, asked_at)
           VALUES (?, ?, ?, ?, 'claude', 'notes', 'Notes', 'create_page', 'Create page', 0, '{}', 'd', ?, ?)`,
          id, threadId, run, message, state, now,
        );
      ask('before', 'done');
      const waits = () => today().now[0]!.steps.slice(0, 2).map(({ agentId, waitsForYes }) => [agentId, waitsForYes ?? false]);
      expect(waits()).toEqual([['claude', false], ['grok', false]]);
      ask('now', 'waiting');
      expect(waits()).toEqual([['claude', true], ['grok', false]]);
    });

    it('lists the steps of a relay that come next', () => {
      const relay = [
        { agentId: 'grok', role: 'Draft', instructions: '' },
        { agentId: 'claude', role: 'Edit', instructions: '' },
        { agentId: 'codex', role: 'Shorten', instructions: '' },
      ];
      const run = addRun({ mode: 'relay', status: 'running', relay });
      repo.updateRunStatus(run, 'running', { currentRound: 2 });
      addStep({ ago: 5 * MINUTE, run, agent: 'grok', kind: 'relay_step', label: 'Draft' });
      addStep({ ago: MINUTE, run, kind: 'relay_step', label: 'Edit', took: null, status: 'streaming' });
      expect(today().now[0]!.steps).toMatchObject([
        { agentId: 'claude', title: 'Edit', state: 'working' },
        { agentId: 'codex', title: 'Shorten', state: 'waiting', waitsFor: [{ agentId: 'claude', title: 'Edit' }] },
      ]);
    });

    it('shows runs that wait for the owner, and no finished ones', () => {
      addRun({ status: 'completed' });
      const other = repo.createThread({ title: 'Other' }).id;
      const run = addRun({ status: 'waiting_steer', plan, lead: 'claude', thread: other });
      expect(today().now).toMatchObject([{ runId: run, status: 'waiting_steer', threadTitle: 'Other', steps: [] }]);
    });

    it('leaves out an agent it does not know', () => {
      const run = addRun({ mode: 'parallel', status: 'running' });
      addStep({ ago: MINUTE, run, agent: 'someone-new', took: null, status: 'streaming' });
      addStep({ ago: MINUTE, run, agent: 'grok', kind: 'reply', took: null, status: 'streaming' });
      expect(today().now[0]!.steps.map((s) => s.agentId)).toEqual(['grok']);
    });

    it('survives a plan it cannot read', () => {
      const run = addRun({ status: 'running', lead: 'claude' });
      repo.db.run("UPDATE runs SET plan_json = '{' WHERE id = ?", run);
      repo.createWorkItem({ runId: run, subtaskId: 's1', title: 'Budget', owner: 'grok', role: 'Planner', instructions: '' });
      expect(today().now[0]!.steps).toMatchObject([{ agentId: 'grok', waitsFor: [] }, { agentId: 'claude', kind: 'merge' }]);
    });
  });
});

describe('days', () => {
  it('start at midnight also when the clocks change', () => {
    const before = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    try {
      const starts = dayStarts(7, new Date(2026, 2, 31, 9).getTime());
      expect(starts.map((ms) => new Date(ms).getHours())).toEqual(Array(8).fill(0));
      const lengths = starts.slice(1).map((ms, i) => (ms - starts[i]!) / HOUR);
      // 29 March 2026 has 23 hours there.
      expect(lengths).toEqual([24, 24, 24, 24, 23, 24, 24]);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe('the routes', () => {
  async function boot(noAuth = 'true'): Promise<RunningServer> {
    const root = tempDir();
    const server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: path.join(root, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
        AI_COLLAB_DEV_NO_AUTH: noAuth,
        LOG_LEVEL: 'error',
        CAFFEINATE_MODE: 'off',
        ROUTER_LLM_ENABLED: 'false',
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      skipPidLock: true,
      skipCaffeinate: true,
      skipStartupQr: true,
      skipSignalHandlers: true,
      pushSender: async () => {},
    });
    cleanups.unshift(() => server.shutdown());
    return server;
  }

  it('answer for a period or a conversation, and refuse anything else', async () => {
    const server = await boot();
    const get = async (query: string) => {
      const res = await fetch(`${server.baseUrl}/api/workload${query}`);
      return { status: res.status, body: (await res.json()) as WorkloadOverview };
    };
    expect((await get('')).body.days).toHaveLength(7);
    expect((await get('?days=1')).body.days).toHaveLength(1);
    expect((await get('?days=30')).body.days).toHaveLength(30);

    const thread = server.repo.createThread({ title: 'One' });
    const { run } = server.repo.createRun({
      threadId: thread.id, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'running',
    });
    server.repo.createMessage({
      threadId: thread.id, runId: run.id, role: 'assistant', kind: 'reply', agentId: 'claude', status: 'streaming',
    });
    const { body } = await get(`?threadId=${thread.id}`);
    expect(body).toMatchObject({ since: thread.createdAt, days: [], now: [{ runId: run.id, steps: [{ agentId: 'claude', state: 'working' }] }] });

    for (const query of ['?days=0', '?days=2', '?days=abc', '?days=', '?threadId=', `?days=7&threadId=${thread.id}`]) {
      expect((await get(query)).status, query).toBe(400);
    }
    expect((await get('?threadId=nope')).status).toBe(404);
  });

  it('store how much an agent should do', async () => {
    const server = await boot();
    const put = async (provider: string, body: string) => {
      const res = await fetch(`${server.baseUrl}/api/workload/share/${provider}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      return { status: res.status, body: (await res.json()) as Pick<WorkloadOverview, 'shares'> };
    };
    const saved = await put('claude', '{"share":"less"}');
    expect(saved.status).toBe(200);
    expect(saved.body.shares).toEqual({ antigravity: 'normal', claude: 'less', grok: 'normal', codex: 'normal' });
    expect(server.repo.getWorkShare('claude')).toBe('less');
    expect((await put('claude', '{"share":"all"}')).status).toBe(400);
    expect((await put('claude', '{')).status).toBe(400);
    expect((await put('nobody', '{"share":"less"}')).status).toBe(400);
    expect(server.repo.getWorkShare('claude')).toBe('less');
  });

  it('ask for a signed-in device', async () => {
    const server = await boot('false');
    expect((await fetch(`${server.baseUrl}/api/workload`)).status).toBe(401);
    const put = await fetch(`${server.baseUrl}/api/workload/share/claude`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{"share":"less"}',
    });
    expect(put.status).toBe(401);
    expect(server.repo.getWorkShare('claude')).toBe('normal');
  });
});
