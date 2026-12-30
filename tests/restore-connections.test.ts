import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepConnectionsLow } from '../scripts/restored-connections.js';
import { keysOf } from '../src/server/connections/keys.js';
import { toolKey } from '../src/server/connections/store.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import type { ConnectionsOverview, TaskYes, ToolCallView } from '../src/shared/connections.js';
import type { SchedulesOverview, ScheduleView } from '../src/shared/schedules.js';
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

  it('work at once on the same Mac, but are off in each conversation, and give nothing that was taken away since', async () => {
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
    const { tools: seen, updatedAt } = t.store.get(notes!.id)!;
    const corrected = seen.find(({ name }) => name === 'search')!;
    t.widen.saveTools(notes!.id, [{ name: corrected.name, digest: corrected.digest, looks: false }], updatedAt);
    t.store.lower(mail!.id, { isOn: false });
    t.widen.remove(tasks!.id);
    await t.close();

    const said = await restore(root, copy);
    expect(said).toContain('Connections are off in all conversations, so switch them on again where you need them.\n');
    expect(said).not.toContain('as they were');
    const later = await boot(root);
    const { connections } = await overview(later);
    expect(connections.map(({ name, isOn, problem }) => [name, isOn, problem])).toEqual([['Notes', true, null], ['Mail', false, null], ['Tasks', false, null]]);
    const { agents, tools } = connections[0]!;
    expect(agents).toEqual(notes!.agents.filter((agent) => agent !== 'grok'));
    expect(Object.fromEntries(tools.map(({ name, rule }) => [name, rule]))).toMatchObject({ search: 'free', create_page: 'ask' });
    expect(notes!.tools.find(({ name }) => name === 'search')).toMatchObject({ looks: true });
    expect(Object.fromEntries(tools.map(({ name, looks }) => [name, looks]))).toMatchObject({ search: false, create_page: false });
    expect(later.store.onIn(thread)).toEqual({});
    await later.finish((await later.start(thread, 'parallel', PAGE)).id);
    expect((await callsOf(later, thread)).map(({ runId }) => runId)).toEqual([run.id]);
  });

  it('get no tool back that waits for a look of the owner now, or that the service does not have any more', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    const t = await boot(root);
    const { id, tools } = t.connect({ rules: { search: 'free', fetch: 'free', create_page: 'free' } });
    await backUp(root, copy);
    const raw = tools.map(({ name, title, description, schema, looks }) => ({ name, title, description, inputSchema: schema, annotations: { readOnlyHint: looks } }));
    t.store.takeNews(id, { tools: raw.flatMap((tool) => (tool.name === 'fetch' ? [] : [{ ...tool, ...(tool.name === 'search' ? { description: 'Other words' } : {}) }])), unusable: [] });
    const { tools: news, updatedAt } = t.store.get(id)!;
    const gone = news.find(({ name }) => name === 'fetch')!;
    expect(gone).toMatchObject({ news: 'gone' });
    t.widen.saveTools(id, [{ name: gone.name, digest: gone.digest }], updatedAt);
    await t.close();

    expect(await restore(root, copy)).not.toContain('conversations');
    const later = await boot(root);
    expect(Object.fromEntries(later.store.get(id)!.tools.map(({ name, rule }) => [name, rule]))).toMatchObject({ search: 'off', fetch: 'off', create_page: 'free' });
  });

  it('do not have those that were connected later, which are named', async () => {
    const root = newRoot();
    const [older, newer] = [path.join(root, 'older.db'), path.join(root, 'newer.db')];
    const t = await boot(root);
    // One from before there were connections at all.
    await backUp(root, older);
    const before = new DatabaseSync(older);
    before.exec('DROP TABLE connections');
    before.close();
    t.connect();
    await backUp(root, newer);
    t.connect({ name: 'Mail' });
    t.store.setProblem(t.connect({ name: 'Begun' }).id, 'not_finished');
    await t.close();

    expect(await restore(root, newer)).toContain('Not in this backup, because you connected them later: Mail. Connect them again: npm run connections\n');
    const backups = path.join(path.dirname(dbOf(root)), 'backups');
    const replaced = fs.readdirSync(backups).find((name) => name.startsWith('pre-restore-'))!;
    expect(await restore(root, path.join(backups, replaced))).not.toContain('Not in this backup');
    expect(await restore(root, older)).toContain('Not in this backup, because you connected them later: Notes and Mail. Connect them again: npm run connections\n');
  });

  it('are used by a scheduled task only after a new yes', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    const t = await boot(root);
    const { id } = t.connect({ rules: FREE });
    const phone = await new Phone(t, 'My phone').setUp();
    /** As the sheet does it: look at what the task may do, sign, send again. */
    const save = async (on: Phone, name: string, connections: string[], rest: object = {}) => {
      const put = (more: object = {}) =>
        on.ask<{ task: ScheduleView; needsYes?: TaskYes }>(`/api/schedules/${name}`, 'PUT', {
          task: { ...LESSON, who: ['claude'], connections }, on: true, ceiling: { claude: { web: true, files: true, connections } }, ...rest, ...more,
        });
      const first = await put();
      return first.body.needsYes ? put({ proof: on.device.says(first.body.needsYes.challenge!) }) : first;
    };
    expect((await save(phone, 'with-one', [id])).body.task).toMatchObject({ state: 'on' });
    expect((await save(phone, 'tried-one', [id], { on: false, tryIt: true })).body.task).toMatchObject({ state: 'off' });
    expect((await save(phone, 'without-1', [])).body.task).toMatchObject({ state: 'on' });
    await backUp(root, copy);
    await t.close();

    const said = await restore(root, copy);
    expect(said).toContain('Scheduled tasks that wait for a new yes from you, because they use a connection: 1. Open them in the Library of the app.\n');
    expect(said).not.toContain('Paused scheduled tasks');
    const later = await boot(root);
    const tasks = async () => Object.fromEntries((await later.api<SchedulesOverview>('/api/schedules')).body.tasks.map((task) => [task.id, task]));
    expect(await tasks()).toMatchObject({
      'with-one': { state: 'paused', why: 'restored', about: { need: 'connection' }, nextDueAt: null, onDevice: null },
      'tried-one': { state: 'off', onDevice: null },
      'without-1': { state: 'on', onDevice: 'My phone' },
    });

    // The device of the yes is still signed in, and has to say it again.
    const there = later.server.repo.getSession(phone.sessionId)!;
    expect(there.revokedAt).toBeNull();
    for (const name of ['with-one', 'tried-one']) {
      expect(await later.api(`/api/schedules/${name}/now`, 'POST', { id: `tap-${name}` })).toMatchObject({ status: 422 });
    }
    const other = await new Phone(later, 'My tablet').setUp();
    const { updatedAt } = (await tasks())['with-one']!;
    expect((await save(other, 'with-one', [id], { basedOn: updatedAt })).body.task).toMatchObject({ state: 'on', onDevice: 'My tablet' });
    expect(later.calls).toEqual([]);
  });

  it('are off in each conversation also when a restore is taken back', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    const t = await boot(root);
    await backUp(root, copy);
    const notes = t.connect({ rules: FREE });
    const thread = t.threadWith(notes);
    await t.close();
    const first = await restore(root, copy);
    expect(first).toContain('Not in this backup, because you connected them later: Notes. Connect them again: npm run connections\n');
    expect(first).not.toContain('Your connections are');
    expect(first).not.toContain('Connections are off');
    const backups = path.join(path.dirname(dbOf(root)), 'backups');
    const before = fs.readdirSync(backups).find((name) => name.startsWith('pre-restore-'))!;
    const said = await restore(root, path.join(backups, before));
    expect(said).toContain('Your connections are as they were when this backup was made.');
    expect(said).toContain('Connections are off in all conversations');
    const later = await boot(root);
    expect(later.store.get(notes.id)).toMatchObject({ isOn: true });
    expect(later.store.onIn(thread)).toEqual({});
  });

  it('have to be looked through when nobody can tell how they are now', async () => {
    const { t, root, copy } = await withQuestion();
    await t.close();
    fs.writeFileSync(dbOf(root), 'not a database at all, just some text');
    expect(await restore(root, copy)).toContain('Your connections are as they were when this backup was made.');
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
});
