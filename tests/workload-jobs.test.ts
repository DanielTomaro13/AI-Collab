import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { MachineStore } from '../src/server/machines/store.js';
import { WorkloadService } from '../src/server/workload.js';
import type { MessageKind, MessageStatus, ProviderId, RunStatus } from '../src/shared/types.js';
import type { AgentJob } from '../src/shared/workload.js';
import { jobWords } from '../src/web/lib/ais.js';
import { bootEngine, closeAll } from './engine-harness.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const NOW = Date.UTC(2026, 11, 12, 10);

describe('what one AI did', () => {
  let db: DbClient;
  let repo: Repository;
  let threadId: string;

  beforeEach(() => {
    db = new DbClient(':memory:');
    repo = new Repository(db);
    threadId = repo.createThread({ title: 'Menu prices' }).id;
  });
  afterEach(() => db.close());

  const jobs = (agent: ProviderId = 'grok', limit = 5) => new WorkloadService(repo, () => NOW).listJobs(agent, limit);

  function run({ status = 'completed', partOf }: { status?: RunStatus; partOf?: object } = {}): string {
    return repo.createRun({
      threadId, mode: 'parallel', quality: 'fast', selectedAgents: ['grok'], status,
      configSnapshot: partOf ? { extras: { partOf: { workflow: 'w', of: 2, title: 'Morning briefing', ...partOf } } } : {},
    }).run.id;
  }

  function step(o: {
    ago: number; took?: number | null; agent?: ProviderId; kind?: MessageKind; status?: MessageStatus; runId?: string;
    /** When it got a place after it was created. Null: never. */
    place?: number | null;
  }): string {
    const runId = o.runId ?? run();
    const { id } = repo.createMessage({
      threadId, runId, role: 'assistant', kind: o.kind ?? 'reply', agentId: o.agent ?? 'grok', content: 'Text', status: o.status ?? 'completed',
    });
    const at = NOW - o.ago;
    db.run('UPDATE messages SET created_at = ?, latency_ms = ?, model_id = ? WHERE id = ?', at, o.took === undefined ? MINUTE : o.took, 'model-x', id);
    if (o.place !== undefined) {
      db.run('UPDATE messages SET queued_at = ?, got_place_at = ? WHERE id = ?', at, o.place === null ? null : at + o.place, id);
    }
    return id;
  }
  const short = ({ messageId, status, workingMs }: AgentJob) => ({ messageId, status, workingMs });

  it('is there with its conversation, its kind, its time and its model, newest first', () => {
    const older = step({ ago: 60 * MINUTE, took: 22 * SECOND, kind: 'critique' });
    const newer = step({ ago: 5 * MINUTE });
    step({ ago: MINUTE, agent: 'claude' });
    expect(jobs()).toEqual([
      {
        messageId: newer, threadId, threadTitle: 'Menu prices', kind: 'answer', status: 'completed',
        startedAt: NOW - 5 * MINUTE, workingMs: MINUTE, modelId: 'model-x', byItself: null,
      },
      expect.objectContaining({ messageId: older, kind: 'review', workingMs: 22 * SECOND }),
    ]);
    expect(jobs('codex')).toEqual([]);
  });

  it('says what a task or a workflow did while nobody was there', () => {
    step({ ago: 3 * MINUTE, runId: run({ partOf: { part: 1 } }) });
    step({ ago: 2 * MINUTE, runId: run({ partOf: { part: 2 } }) });
    step({ ago: MINUTE, runId: run({ partOf: { part: 1, of: 1, title: 'News', task: { id: 't', dueAt: 1 } } }) });
    expect(jobs().map(({ byItself }) => byItself)).toEqual(['News', 'Morning briefing', null]);
  });

  it('names what did not end well, also when a restart left it open', () => {
    const failed = step({ ago: 3 * MINUTE, status: 'error', took: 4 * SECOND });
    const leftOpen = step({ ago: 2 * MINUTE, status: 'streaming', took: null });
    const goesOn = step({ ago: MINUTE, status: 'streaming', took: null, runId: run({ status: 'running' }) });
    expect(jobs().map(short)).toEqual([
      { messageId: goesOn, status: 'streaming', workingMs: MINUTE },
      { messageId: leftOpen, status: 'interrupted', workingMs: 0 },
      { messageId: failed, status: 'error', workingMs: 4 * SECOND },
    ]);
  });

  it('counts neither the wait for a place nor the wait for a yes of the owner', () => {
    const runId = run({ status: 'running' });
    const waited = step({ ago: 10 * MINUTE, took: 2 * MINUTE, place: 3 * MINUTE });
    const goesOn = step({ ago: 5 * MINUTE, status: 'streaming', took: null, runId, place: MINUTE });
    db.run(
      `INSERT INTO tool_calls (id, thread_id, run_id, message_id, agent_id, connection_id, connection_name, tool, title, looks,
         args_json, digest, state, asked_at, until_at, decided_at)
       VALUES ('call', ?, ?, ?, 'grok', 'c', 'Notes', 'create_page', 'Create a page', 0, '{}', 'x', 'done', ?, ?, ?)`,
      threadId, runId, goesOn, NOW - 3 * MINUTE, NOW, NOW - 2 * MINUTE,
    );
    expect(jobs()).toMatchObject([
      { messageId: goesOn, startedAt: NOW - 4 * MINUTE, workingMs: 3 * MINUTE },
      { messageId: waited, startedAt: NOW - 7 * MINUTE, workingMs: 2 * MINUTE },
    ]);
  });

  it('says how much of it something was going on in the workspace, also when two things did at once', () => {
    const messageId = step({ ago: 10 * MINUTE, took: 6 * MINUTE });
    const store = new MachineStore(db);
    const machine = store.claim(threadId, 'tag', 1);
    const during = (from: number, to: number) => {
      const { id } = store.startStep({ machineId: machine.id, threadId, runId: 'r', messageId, agent: 'grok', tool: 'workspace_run', why: '', command: 'ls' }, NOW - from);
      store.endStep(id, { state: 'done', exitCode: 0 }, NOW - to);
    };
    during(9 * MINUTE, 7 * MINUTE);
    during(8 * MINUTE, 6 * MINUTE);
    during(5 * MINUTE, 4.5 * MINUTE);
    const [job] = jobs();
    expect(job).toMatchObject({ workingMs: 6 * MINUTE, machineMs: 3.5 * MINUTE });
    expect(jobWords(job!).replaceAll('\u00a0', ' ')).toBe('Answer, 6 min, 3 min 30 s of it in the workspace');
    expect(jobWords({ ...job!, machineMs: undefined }).replaceAll('\u00a0', ' ')).toBe('Answer, 6 min');
  });

  it('leaves out what was no work, and still gives as many as were asked for', () => {
    const real = Array.from({ length: 6 }, (_, n) => step({ ago: (20 + n) * MINUTE }));
    // Waits for a place, never got one, copied from another run, and what nobody works on.
    step({ ago: MINUTE, status: 'streaming', took: null, place: null, runId: run({ status: 'running' }) });
    step({ ago: 2 * MINUTE, status: 'aborted', place: null });
    step({ ago: 3 * MINUTE, took: null });
    step({ ago: 4 * MINUTE, kind: 'interjection' });
    expect(jobs('grok', 5).map(({ messageId }) => messageId)).toEqual(real.slice(0, 5));
    expect(jobs('grok', 20)).toHaveLength(6);
  });
});

describe('GET /api/workload/jobs', () => {
  afterEach(closeAll);

  it('answers with what really ran', async () => {
    const t = await bootEngine();
    const { id } = t.thread({ title: 'Garden plan' });
    for (let n = 0; n < 6; n += 1) await t.finish((await t.start(id, 'parallel', { content: `Question ${n}`, selectedAgents: ['grok'] })).id);
    const ask = async (query: string) => (await t.api<{ jobs: AgentJob[] }>(`/api/workload/jobs?${query}`)).body.jobs;
    const five = await ask('agent=grok');
    expect(five).toHaveLength(5);
    expect(five[0]).toMatchObject({ threadId: id, threadTitle: 'Garden plan', kind: 'answer', status: 'completed', byItself: null });
    expect(await ask('agent=grok&limit=20')).toHaveLength(6);
    expect(await ask('agent=claude')).toEqual([]);
    for (const wrong of ['agent=grok&limit=21', 'agent=nobody', 'limit=5']) {
      expect((await t.api(`/api/workload/jobs?${wrong}`)).status).toBe(400);
    }
  });
});
