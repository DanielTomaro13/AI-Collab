import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepConnectionsLow } from '../scripts/restored-connections.js';
import { keysOf } from '../src/server/connections/keys.js';
import { toolKey } from '../src/server/connections/store.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import type { ConnectionsOverview, TaskYes, ToolCallView } from '../src/shared/connections.js';
import type { ScheduleView } from '../src/shared/schedules.js';
import { reasonOf } from '../src/web/lib/tool-calls.js';
import { bootConnected, type ConnectedEngine } from './connected-engine.js';
import { closeAll } from './engine-harness.js';
import { backUp, dbOf, newRoot, removeRoots, restore } from './restore-harness.js';
import { LESSON } from './schedule-harness.js';
import { Phone } from './signed-in-phone.js';
import { STAND_IN_KEY } from './stand-in-service.js';

const services: ConnectedEngine['service'][] = [];
afterEach(async () => {
  await closeAll();
  await Promise.all(services.splice(0).map((service) => service.close()));
  removeRoots();
});

async function boot(root: string): Promise<ConnectedEngine> {
  const t = await bootConnected({ root }, { access: 'key' });
  services.push(t.service);
  return t;
}
const PAGE = { selectedAgents: ['claude' as const], content: 'Write it down [[tool notes_create_page {"title":"Plan"}]]' };
const FREE = { search: 'free', create_page: 'free' } as const;
const overview = async (t: ConnectedEngine) => (await t.api<ConnectionsOverview>('/api/connections')).body;
const callsOf = async (t: ConnectedEngine, thread: string) => (await t.api<{ calls: ToolCallView[] }>(`/api/threads/${thread}/tool-calls`)).body.calls;
const tasksOf = async (t: ConnectedEngine) => (await t.api<{ tasks: ScheduleView[] }>('/api/schedules')).body.tasks;
const giveKey = (t: ConnectedEngine, { id }: ConnectionRecord) =>
  keysOf(t.server.config.dataDir).write(id, { headers: { Authorization: `Bearer ${STAND_IN_KEY}` } });

/** An app in which an agent asks for a yes, and a copy from this moment. */
async function withQuestion() {
  const root = newRoot();
  const copy = path.join(root, 'copy.db');
  const t = await boot(root);
  const notes = t.connect({ service: 'notion' });
  giveKey(t, notes);
  const thread = t.threadWith(notes);
  const run = await t.start(thread, 'parallel', PAGE);
  const question = await t.question(thread);
  expect(await backUp(root, copy)).toContain('The sign-ins of your connections are not in the backup.');
  return { t, root, copy, notes, thread, run, question };
}

describe('the connections in an older backup', { timeout: 60_000 }, () => {
  it('need a sign-in on another Mac, and nothing begins by itself', async () => {
    const { t, copy, thread, run, question } = await withQuestion();
    t.yes(question);
    await t.finish(run.id);
    expect(t.service.calls).toHaveLength(1);
    await t.close();
    expect(fs.readFileSync(copy).includes(STAND_IN_KEY)).toBe(false);

    const other = newRoot();
    fs.mkdirSync(path.dirname(dbOf(other)), { recursive: true });
    expect(await restore(other, copy)).toContain('Notes needs yours again: npm run connections');
    const later = await boot(other);
    const { connections, waiting } = await overview(later);
    expect(connections).toMatchObject([{ name: 'Notes', isOn: true, problem: { kind: 'sign_in' } }]);
    expect(waiting).toEqual([]);
    // The step was done after the backup was made, so nobody may read that it was not.
    const [call] = await callsOf(later, thread);
    expect(call).toMatchObject({ state: 'unknown' });
    expect(reasonOf(call!)).toContain('It may have been done. Look there before you try again.');
    expect(await later.api(`/api/tool-calls/${question.id}/answer`, 'POST', { answer: 'no' })).toMatchObject({ status: 409 });
    expect(later.calls).toEqual([]);

    await later.finish((await later.start(thread, 'parallel', PAGE)).id);
    expect((await callsOf(later, thread)).length).toBe(1);
    expect([t, later].flatMap(({ service }) => service.seen).filter((seen) => seen.endsWith('tools/call'))).toHaveLength(1);
  });

  it('work at once on the same Mac, but give nothing that was taken away since', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    const t = await boot(root);
    const [notes, mail, tasks] = ['Notes', 'Mail', 'Tasks'].map((name) => t.connect({ name, service: 'notion', rules: FREE }));
    for (const one of [notes!, mail!, tasks!]) giveKey(t, one);
    const thread = t.threadWith(notes!, mail!, tasks!);
    const run = await t.start(thread, 'parallel', PAGE);
    await t.finish(run.id);
    const always = { [notes!.id]: notes!.tools.map(toolKey), [mail!.id]: [], [tasks!.id]: [] };
    t.server.repo.db.run('UPDATE threads SET connections_json = ? WHERE id = ?', JSON.stringify(always), thread);
    await backUp(root, copy);
    t.store.lower(notes!.id, { withoutAgents: ['grok'], tools: { create_page: 'ask' } });
    t.store.lower(mail!.id, { isOn: false });
    t.widen.remove(tasks!.id);
    await t.close();

    expect(await restore(root, copy)).not.toContain('connections');
    const later = await boot(root);
    const { connections } = await overview(later);
    expect(connections.map(({ name, isOn, problem }) => [name, isOn, problem])).toEqual([['Notes', true, null], ['Mail', false, null], ['Tasks', false, null]]);
    const { agents, tools } = connections[0]!;
    expect(agents).toEqual(notes!.agents.filter((agent) => agent !== 'grok'));
    expect(Object.fromEntries(tools.map(({ name, rule }) => [name, rule]))).toMatchObject({ search: 'free', create_page: 'ask' });
    // Still on in the conversation, without the "always".
    expect(later.store.onIn(thread)).toEqual({ [notes!.id]: [] });
  });

  it('have to be looked through when nobody can tell how they are now', async () => {
    const { t, root, copy } = await withQuestion();
    await t.close();
    fs.writeFileSync(dbOf(root), 'not a database at all, just some text');
    expect(await restore(root, copy)).toContain('Connections are on again as they were when this backup was made.');
  });

  it('need a sign-in where nobody can read their keys, and are restored all the same', async () => {
    const t = await boot(newRoot());
    const notes = t.connect({ service: 'notion' });
    giveKey(t, notes);
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('no'), { code: 'EACCES' });
    });
    try {
      expect(keepConnectionsLow(t.server.db, t.server.config, t.store.list(), Date.now())).toEqual([expect.stringContaining('Notes needs yours again')]);
    } finally {
      vi.restoreAllMocks();
    }
    expect(t.store.get(notes.id)!.problem).toMatchObject({ kind: 'sign_in' });
  });

  it('do not give a scheduled task back what the owner has taken from it since', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    const t = await boot(root);
    const [notes, mail] = ['Notes', 'Mail'].map((name) => t.connect({ name, rules: FREE }).id) as [string, string];
    const phone = await new Phone(t, 'My phone').setUp();
    /** As the sheet does it: look at what the task may do, sign, send again. */
    const switchOn = async (id: string, connections: string[]) => {
      const basedOn = (await tasksOf(t)).find((task) => task.id === id)?.updatedAt;
      const put = (proof?: object) =>
        phone.ask<{ task: ScheduleView; needsYes?: TaskYes }>(`/api/schedules/${id}`, 'PUT', {
          task: { ...LESSON, who: ['claude'], connections }, on: true, ceiling: { claude: { web: true, files: true, connections } }, basedOn, proof,
        });
      const { body } = await put();
      expect((body.needsYes ? await put(phone.device.says(body.needsYes.challenge!)) : { body }).body.task.state).toBe('on');
    };
    await switchOn('less-task', [notes, mail].sort());
    await switchOn('same-task', [notes]);
    await switchOn('more-task', [notes]);
    await backUp(root, copy);
    await switchOn('less-task', [notes]);
    await switchOn('more-task', [notes, mail].sort());
    await t.close();

    expect(await restore(root, copy)).toContain('Paused scheduled tasks: 1.');
    const later = await boot(root);
    expect(Object.fromEntries((await tasksOf(later)).map(({ id, state, why }) => [id, [state, why]]))).toEqual({
      'less-task': ['paused', 'restored'], 'same-task': ['on', null], 'more-task': ['on', null],
    });
  });
});
