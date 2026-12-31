import { afterEach, describe, expect, it } from 'vitest';
import { MACHINE_PROMPT_HASH } from '../src/server/machines/texts.js';
import type { RunRecord } from '../src/shared/types.js';
import type { WaitingMessage } from '../src/shared/waiting.js';
import { bootEngine, closeAll, type Call } from './engine-harness.js';
import { bootMachines, run, type MachineEngine } from './machines-engine.js';

/** What stays as it was beside workspaces, and what else in the app has to know about them. */

afterEach(closeAll);

describe('a conversation in which the workspace is off', () => {
  /** What an agent got, and what is kept of the run, without what differs from one question to the next anyway. */
  const plain = (what: unknown, ...names: string[]): unknown =>
    JSON.parse(names.reduce((text, name) => text.replaceAll(name, 'ID'), JSON.stringify(what))
      .replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'X').replaceAll(/"(\w*(?:At|Ms))":\d+/g, '"$1":0'));
  const given = ({ req, ...call }: Call) => ({ ...call, req: { ...req, signal: undefined, gateway: req.gateway?.tools } });

  async function asked(t: Awaited<ReturnType<typeof bootEngine>>, thread: string) {
    const from = t.calls.length;
    const { id } = await t.start(thread, 'parallel', { selectedAgents: ['claude'] });
    const done = await t.finish(id);
    const { configSnapshot, resultMeta } = done as RunRecord & { resultMeta?: unknown };
    return plain({
      calls: t.calls.slice(from).map(given), configSnapshot, resultMeta,
      events: t.server.repo.listEventsForRun(id).map(({ type, payload }) => ({ type, payload })),
    }, id, thread);
  }

  it('is asked and written down as if there were none, wherever they are set up', async () => {
    const without = await bootEngine();
    const t = await bootMachines();
    const usual = await asked(without, without.thread().id);
    expect(await asked(t, t.thread().id)).toEqual(usual);
    // It was switched on here once, and off again.
    const off = await t.withMachine('Engine test');
    await t.server.machines.switchOff(off);
    expect(await asked(t, off)).toEqual(usual);
    const on = await t.withMachine('Engine test');
    expect(await asked(t, on)).not.toEqual(usual);
    expect(JSON.stringify(usual)).not.toMatch(/machine|workspace_run/i);
  });
});

describe('a message that waits', () => {
  /** Behind an answer that goes on until `finish`. */
  async function behind(t: MachineEngine, thread: string) {
    let finish = () => {};
    t.h.before = ({ prompt }) => (prompt.includes('FIRST') && !prompt.includes('LATER') ? new Promise((resolve) => (finish = resolve)) : undefined);
    const first = await t.start(thread, 'parallel', { content: 'FIRST', selectedAgents: ['claude'] });
    await t.waitFor(() => t.calls.length > 0, 'the first question');
    const body = { id: 'wait-1', content: `LATER ${run('echo later > later.txt')}`, mode: 'parallel', routing: 'manual', selectedAgents: ['claude'], quality: 'fast', waitsFor: 'answer' };
    expect((await t.api(`/api/threads/${thread}/waiting`, 'POST', body)).status).toBe(202);
    return async () => {
      finish();
      await t.finish(first.id);
    };
  }

  it('is answered in the workspace that was on when it was written', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const finish = await behind(t, thread);
    await finish();
    const sent = await t.waitFor(() => t.server.repo.getRunByIdempotencyKey(thread, 'wait-1'), 'the message to be sent');
    expect(await t.finish(sent.id)).toMatchObject({ status: 'completed' });
    expect(t.accessOf(sent.id).machine).toEqual({ knowsYou: false });
    expect(t.steps(thread)).toMatchObject([{ state: 'done' }]);
  });

  it('stays unsent when the workspace was switched off meanwhile', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const finish = await behind(t, thread);
    await t.server.machines.switchOff(thread);
    await finish();
    await expect.poll(async () => (await t.api<{ waiting: WaitingMessage | null }>(`/api/threads/${thread}/waiting`)).body.waiting?.problem)
      .toBe('The workspace was switched off.');
    expect(t.server.repo.getRunByIdempotencyKey(thread, 'wait-1')).toBeFalsy();
  });
});

describe('a scheduled task', () => {
  const task = (t: MachineEngine, threadId: string, json: object) =>
    t.server.repo.db.run(
      `INSERT INTO scheduled_tasks (id, title, task_json, state, thread_id, created_at, updated_at) VALUES ('t', 'Morning briefing', ?, 'on', ?, 1, 1)`,
      JSON.stringify(json), threadId,
    );

  it('keeps a workspace out of its conversation when it uses a folder or a connection', async () => {
    const t = await bootMachines();
    const { id } = t.thread();
    const put = async () => (await t.api<{ error?: { message: string } }>(`/api/threads/${id}/machine`, 'PUT', {})).body.error?.message;
    task(t, id, { projectId: null, connections: ['c1'] });
    expect(await put()).toBe('Your scheduled task “Morning briefing” uses a folder or a connection in this conversation.');
    t.server.repo.db.run(`UPDATE scheduled_tasks SET task_json = '{"projectId":null}'`);
    expect(await put()).toBeUndefined();
  });
});

describe('a conversation whose workspace is gone', () => {
  it('begins with an empty one, and the prompt has a hash of its own only with one', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const ask = async () => {
      const { id } = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: run('ls; echo here > a.txt') });
      await t.finish(id);
      return t.server.repo.getRun(id)!.configSnapshot.machinePromptHash;
    };
    expect(await ask()).toBe(MACHINE_PROMPT_HASH);
    const { id } = t.store.ofThread(thread)!;
    expect((await t.api(`/api/machines/${id}`, 'DELETE')).status).toBe(200);
    expect(await ask()).toBeUndefined();
    await t.api(`/api/threads/${thread}/machine`, 'PUT', {});
    expect(await ask()).toBe(MACHINE_PROMPT_HASH);
    expect(t.steps(thread).map(({ tail }) => tail)).toEqual([expect.not.stringContaining('a.txt')]);
    expect(t.areThere()).toHaveLength(1);
  });
});
