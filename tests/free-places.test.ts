import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterTurnRequest, MessageRecord, ProviderId, ThreadSummary } from '../src/shared/types.js';
import type { WorkloadOverview } from '../src/shared/workload.js';
import { bootEngine, closeAll, type Call } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const ONE_PLACE = { MAX_CONCURRENT_PER_PROVIDER: '1' };
const WAIT_MS = 300;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Lets the calls of one agent answer one by one, when the test says so. */
function gate(t: Engine, agent: ProviderId = 'claude') {
  const open: Array<() => void> = [];
  t.h.before = (call: Call) =>
    call.agent === agent && call.phase !== 'service'
      ? new Promise<void>((resolve) => open.push(resolve))
      : undefined;
  return { next: () => open.shift()!(), waiting: () => open.length };
}

const ask = (t: Engine, selectedAgents: ProviderId[] = ['claude']) =>
  t.start(t.thread().id, 'parallel', { selectedAgents });
const answerOf = (t: Engine, runId: string, agent: ProviderId = 'claude'): MessageRecord =>
  t.messages(runId).find((m) => m.agentId === agent)!;
const workload = async (t: Engine, query = '') =>
  (await t.api<WorkloadOverview>(`/api/workload${query}`)).body;
const claudeIn = (overview: WorkloadOverview) => overview.agents.find((a) => a.agentId === 'claude')!;
const places = (t: Engine, runId: string) =>
  t.events(runId, 'message.place').map(({ payload }) => payload);

/** One conversation has the only place of an agent, and another one waits for it. */
async function twoAtOnce(t: Engine) {
  const held = gate(t);
  const first = await ask(t);
  await t.waitFor(() => held.waiting() === 1, 'the first turn');
  const second = await ask(t);
  await t.waitFor(() => answerOf(t, second.id)?.queuedAt, 'the second turn to wait');
  return { held, first, second };
}

describe('a turn that finds no free place', () => {
  const request = (signal: AbortSignal): AdapterTurnRequest => ({
    runId: 'r',
    threadId: 't',
    provider: 'claude',
    systemPrompt: '',
    prompt: 'Hello',
    quality: 'fast',
    signal,
  });

  it('is told that it waits and when it got a place, before its agent starts', async () => {
    const t = await bootEngine({ env: ONE_PLACE });
    const held = gate(t);
    const seen: string[] = [];
    const run = async (name: string, signal = new AbortController().signal) => {
      const onQueue = (waiting: boolean) =>
        seen.push(`${name} ${waiting ? 'waits' : 'has a place'}, ${t.calls.length} started`);
      for await (const ev of t.server.adapters.streamTurn({ request: request(signal), onQueue })) {
        if (ev.type === 'done' || ev.type === 'error') seen.push(`${name} ${ev.type}`);
      }
    };
    const first = run('first');
    await t.waitFor(() => held.waiting() === 1, 'the first turn');
    const stop = new AbortController();
    const second = run('second', stop.signal);
    const third = run('third');
    await t.waitFor(() => seen.length === 2, 'both to wait');
    stop.abort();
    await second;
    held.next();
    await t.waitFor(() => held.waiting() === 1, 'the third turn');
    held.next();
    await Promise.all([first, third]);
    expect(seen).toEqual([
      'second waits, 1 started',
      'third waits, 1 started',
      'second error',
      'first done',
      'third has a place, 1 started',
      'third done',
    ]);
    expect(t.server.adapters.getSemaphoreStats()).toMatchObject({ globalActive: 0, globalQueued: 0 });
  });
});

describe('a step that waits for a free place', () => {
  it('is shown as waiting and does not count as work, also after a reload', async () => {
    const t = await bootEngine({ env: ONE_PLACE });
    const { held, first, second } = await twoAtOnce(t);
    await pause(WAIT_MS);

    const { now } = await workload(t);
    expect(now.map((run) => [run.runId, run.steps[0]!.state, run.steps[0]!.startedAt])).toEqual([
      [first.id, 'working', answerOf(t, first.id).createdAt],
      [second.id, 'queued', null],
    ]);
    for (const query of [`?threadId=${second.threadId}`, `?threadId=${first.threadId}`]) {
      const { workingMs, steps } = claudeIn(await workload(t, query));
      expect(steps).toBe(0);
      expect(workingMs > 0).toBe(query.endsWith(first.threadId));
    }
    const reloaded = await t.api<{ messages: MessageRecord[] }>(`/api/threads/${second.threadId}`);
    expect(reloaded.body.messages.at(-1)).toMatchObject({
      status: 'streaming',
      queuedAt: expect.any(Number),
      gotPlaceAt: null,
    });
    const { threads } = (await t.api<{ threads: ThreadSummary[] }>('/api/threads')).body;
    const statusOf = (id: string) => threads.find((thread) => thread.id === id)!.activeRunStatus;
    expect(statusOf(first.threadId)).toBe('running');
    expect(statusOf(second.threadId)).toBe('queued');

    held.next();
    await t.waitFor(() => held.waiting() === 1, 'the second turn');
    expect((await workload(t)).now[0]!.steps[0]).toMatchObject({
      state: 'working',
      startedAt: answerOf(t, second.id).gotPlaceAt,
    });
    held.next();
    await t.finish(second.id);
  });

  it('took the time from its place on, and tells open pages about both moments', async () => {
    const t = await bootEngine({ env: ONE_PLACE });
    const { held, first, second } = await twoAtOnce(t);
    await pause(WAIT_MS);
    held.next();
    await t.finish(first.id);
    await t.waitFor(() => held.waiting() === 1, 'the second turn');
    held.next();
    await t.finish(second.id);

    const answer = answerOf(t, second.id);
    const { id: messageId, agentId, queuedAt, gotPlaceAt, createdAt, latencyMs, updatedAt } = answer;
    expect(gotPlaceAt! - queuedAt!).toBeGreaterThanOrEqual(WAIT_MS - 5);
    expect(queuedAt! - createdAt).toBeLessThan(WAIT_MS);
    expect(Math.abs(updatedAt - gotPlaceAt! - latencyMs!)).toBeLessThan(50);
    expect(places(t, second.id)).toEqual([
      { messageId, agentId, queuedAt },
      { messageId, agentId, gotPlaceAt },
    ]);
    const { steps, workingMs } = claudeIn(await workload(t, `?threadId=${second.threadId}`));
    expect({ steps, workingMs }).toEqual({ steps: 1, workingMs: latencyMs });

    // The one that had a place at once is stored and measured as before.
    const before = answerOf(t, first.id);
    expect(before).toMatchObject({ queuedAt: null, gotPlaceAt: null });
    expect(before.latencyMs).toBeGreaterThanOrEqual(WAIT_MS - 5);
    expect(places(t, first.id)).toEqual([]);
  });

  it('did no work when it is stopped before, and leaves the place to others', async () => {
    const t = await bootEngine({ env: ONE_PLACE });
    const { held, first, second } = await twoAtOnce(t);
    const third = await ask(t);
    await t.waitFor(() => answerOf(t, third.id)?.queuedAt, 'the third turn to wait');
    await pause(WAIT_MS);
    // One agent is stopped, and then a whole run.
    const { id: messageId } = answerOf(t, second.id);
    const stopped = await t.api<{ cancelled: boolean }>(`/api/runs/${second.id}/stop`, 'POST', {
      agentId: 'claude',
      messageId,
    });
    expect(stopped.body.cancelled).toBe(true);
    await t.finish(second.id);
    await t.api(`/api/runs/${third.id}/stop`, 'POST', {});
    await t.finish(third.id);
    for (const run of [second, third]) {
      expect(answerOf(t, run.id)).toMatchObject({ status: 'aborted', latencyMs: 0, gotPlaceAt: null });
      expect(claudeIn(await workload(t, `?threadId=${run.threadId}`))).toMatchObject({
        steps: 0,
        failed: 0,
        workingMs: 0,
      });
    }

    const last = await ask(t);
    await t.waitFor(() => answerOf(t, last.id)?.queuedAt, 'the last turn to wait');
    held.next();
    await t.waitFor(() => held.waiting() === 1, 'the last turn');
    held.next();
    expect(await t.finish(last.id)).toMatchObject({ status: 'completed' });
    expect(await t.finish(first.id)).toMatchObject({ status: 'completed' });
  });

  it('can be given to another agent, which starts at once', async () => {
    const t = await bootEngine({ env: ONE_PLACE });
    const run = await t.start(t.thread().id, 'collaborate');
    const itemOf = (subtaskId: string) =>
      t.server.repo.listWorkItemsByRun(run.id).find((i) => i.subtaskId === subtaskId);
    // Another conversation takes Claude's only place between the plan and its part.
    const held = gate(t);
    await t.waitFor(() => held.waiting() === 1, 'the plan');
    const other = await ask(t);
    await t.waitFor(() => answerOf(t, other.id)?.queuedAt, 'the other turn to wait');
    held.next();
    const s1 = await t.waitFor(() => {
      const item = itemOf('s1');
      return t.server.repo.getMessage(item?.messageId ?? '')?.queuedAt ? item : undefined;
    }, 'the part to wait');

    const { body } = await t.api(`/api/runs/${run.id}/work-items/${s1.id}/assign`, 'POST', { owner: 'grok' });
    expect(body).toMatchObject({ ok: true, workItem: { owner: 'grok' } });
    await t.waitFor(() => itemOf('s1')?.status === 'completed', 'the part');
    expect(t.of('subtask', 'claude')).toEqual([]);
    expect(t.of('subtask', 'grok').some((c) => c.prompt.includes('_unfinished'))).toBe(false);
    expect(t.server.repo.getMessage(s1.messageId!)).toMatchObject({ status: 'aborted', latencyMs: 0, gotPlaceAt: null });
    for (const id of [run.id, other.id]) await t.server.engine.stopRun(id);
  });

  it('did no work when the server restarts before', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-places-')));
    try {
      const before = await bootEngine({ env: ONE_PLACE, root });
      const { second } = await twoAtOnce(before);
      const { id } = answerOf(before, second.id);
      // As after a crash: nothing was closed.
      const copy = path.join(root, 'copy.db');
      before.server.repo.db.db.exec(`VACUUM INTO '${copy}'`);
      await before.close();
      const data = path.join(root, 'app/data');
      for (const file of fs.readdirSync(data)) if (/\.db(-|$)/.test(file)) fs.rmSync(path.join(data, file));
      fs.renameSync(copy, path.join(data, 'ai-collab.db'));

      const after = await bootEngine({ env: ONE_PLACE, root });
      expect(after.server.repo.getMessage(id)).toMatchObject({
        status: 'interrupted',
        queuedAt: expect.any(Number),
        gotPlaceAt: null,
      });
      const overview = await workload(after, `?threadId=${second.threadId}`);
      expect(claudeIn(overview)).toMatchObject({ steps: 0, failed: 0, workingMs: 0 });
      expect(overview.now).toEqual([]);
    } finally {
      await closeAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
