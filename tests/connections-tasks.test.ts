import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskYes, ToolRule } from '../src/shared/connections.js';
import { SCHEDULE_LIMITS, type ScheduledTask, type ScheduleView } from '../src/shared/schedules.js';
import { bootConnected, RAW, useTool, type ConnectedEngine } from './connected-engine.js';
import { closeAll, type Call } from './engine-harness.js';
import { LESSON } from './schedule-harness.js';
import { Phone } from './signed-in-phone.js';
import type { Signing } from './yes-device.js';

/** Scheduled tasks that use connections while nobody is there. */

const MINUTE = 60_000;
const FREE_LOOK = { search: 'free', fetch: 'free', create_page: 'ask' } as const;
/** In UTC, as long as winter lasts. */
const AT_SEVEN: Partial<ScheduledTask> = { rule: { every: 'day', at: '07:00' }, who: ['claude'] };

/** Everything of the notebook, also what changes something. */
const ALL_FREE = { ...FREE_LOOK, create_page: 'free' } as const;
const PLAN = '{"title":"Plan"}';
const WRITE = `[[tool notes_create_page ${PLAN}]]`;

type Saved = { task: ScheduleView; needsYes?: TaskYes; error?: { message: string; problem?: string } };
type World = Awaited<ReturnType<typeof boot>>;

let t: ConnectedEngine;
afterEach(async () => {
  await closeAll();
  await t.service.close();
});

async function boot() {
  const time = { now: Date.parse('2027-01-04T06:00:00Z'), ticks: new Set<() => void>() };
  const clock = { now: () => time.now, every: (_ms: number, tick: () => void) => (time.ticks.add(tick), () => time.ticks.delete(tick)) };
  t = await bootConnected({ clock });
  const phone = await new Phone(t, 'My phone').setUp();
  const put = (id: string, body: object) => phone.ask<Saved>(`/api/schedules/${id}`, 'PUT', body);
  const view = async (id = 'my-task-1') => (await phone.ask<{ tasks: ScheduleView[] }>('/api/schedules')).body.tasks.find((task) => task.id === id)!;
  return {
    phone,
    put,
    view,
    time,
    /** Its 30 days are over, and the app looks what is due. */
    signOut({ sessionId }: Phone): void {
      t.server.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', time.now, sessionId);
      for (const tick of [...time.ticks]) tick();
    },
    /** What the screen sends: the task, and what each agent may use for it. */
    save: (connections: string[], over: Partial<ScheduledTask> = {}, rest: object = {}) => ({
      task: { ...LESSON, ...AT_SEVEN, connections, ...over },
      on: true,
      ceiling: { claude: { web: true, files: true, connections } },
      ...rest,
    }),
    /** Saves as the screen does it: look at what the task may do, sign, send again. */
    async switchOn(body: object, how?: Signing): Promise<{ status: number; body: Saved }> {
      const first = await put('my-task-1', body);
      const { needsYes } = first.body;
      if (!needsYes) return first;
      return put('my-task-1', { ...body, proof: phone.device.says(needsYes.challenge!, how) });
    },
    /** Goes to the next time of the task and waits for its end. */
    async runs(state: string): Promise<ScheduleView> {
      const before = (await view()).history.length;
      const end = ((await view()).nextDueAt ?? time.now) + MINUTE;
      while (time.now < end) {
        time.now = Math.min(end, time.now + MINUTE);
        for (const tick of [...time.ticks]) tick();
      }
      for (let i = 0; i < 500; i++) {
        const now = await view();
        if (now.history.length > before && now.history[0]!.state === state) return now;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Not ${state} but ${JSON.stringify((await view()).history[0])}`);
    },
  };
}

/** Without the one of the app itself. */
const toolsOf = ({ req }: Call): string[] => req.gateway?.tools.map(({ given }) => given).filter((given) => given !== 'app_read_more') ?? [];
const ruleFor = (id: string, tool: string, rule: ToolRule): void => {
  const { tools, updatedAt } = t.store.get(id)!;
  t.widen.saveTools(id, tools.map(({ name, digest, rule: old }) => ({ name, digest, rule: name === tool ? rule : old })), updatedAt);
};

describe('switching on a task that uses a connection', () => {
  it('needs a yes to exactly what it may do while nobody is there', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: { ...FREE_LOOK, create_page: 'free' } });
    const asked = await w.put('my-task-1', w.save([id]));
    expect(asked).toMatchObject({
      status: 403,
      body: { error: { problem: 'needs_yes' }, needsYes: { uses: [{ name: 'Notes', looks: ['Search', 'Open a note'], changes: ['Create page'] }] } },
    });
    // Nothing of it is saved before.
    expect(await w.view()).toBeUndefined();
    expect(t.server.repo.listThreads()).toEqual([]);

    const { status, body } = await w.switchOn(w.save([id]));
    expect(status).toBe(200);
    expect(body.task).toMatchObject({ state: 'on', task: { connections: [id] } });
    expect(Object.keys(t.store.onIn(body.task.threadId!))).toEqual([id]);
  });

  it('is refused with a wrong proof, a used one, and one for another task or for less', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const body = w.save([id]);
    expect((await w.switchOn(body, { flags: 1 })).status).toBe(403);
    expect((await w.switchOn(body, { origin: 'https://other.example.com' })).status).toBe(403);

    const { needsYes } = (await w.put('my-task-1', body)).body;
    const proof = w.phone.device.says(needsYes!.challenge!);
    expect((await w.put('another-1', { ...body, proof })).status).toBe(403);
    ruleFor(id, 'create_page', 'free');
    expect(await w.put('my-task-1', { ...body, proof })).toMatchObject({ status: 403, body: { needsYes: { uses: [{ changes: ['Create page'] }] } } });
    ruleFor(id, 'create_page', 'ask');
    const saved = await w.put('my-task-1', { ...body, proof });
    expect(saved.status).toBe(200);

    await w.put('my-task-1', { ...body, on: false, basedOn: saved.body.task.updatedAt });
    const paused = await w.view();
    expect(paused.state).toBe('paused');
    expect((await w.put('my-task-1', { ...body, basedOn: paused.updatedAt, proof })).status).toBe(403);
    expect((await w.view()).state).toBe('paused');
  });

  it('does not work on a device that cannot say yes', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const other = new Phone(t, 'Another');
    expect(await other.ask<Saved>('/api/schedules/my-task-1', 'PUT', w.save([id]))).toMatchObject({
      status: 403, body: { error: { problem: 'needs_yes', message: 'This device cannot say yes yet. Set it up under Connections.' }, needsYes: { challenge: null } },
    });
  });

  it('does not take over names of tools from a device', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const [, , create] = t.store.get(id)!.tools;
    const ceiling = { claude: { web: true, files: true, connections: [id], tools: [`${id}:create_page#${create!.digest}`] } };
    await w.switchOn({ ...w.save([id]), ceiling });
    const { ceiling_json: stored } = t.server.db.get<{ ceiling_json: string }>('SELECT ceiling_json FROM scheduled_tasks')!;
    expect(JSON.parse(stored).claude.tools.map((name: string) => name.replace(/#.*/, ''))).toEqual([`${id}:search`, `${id}:fetch`]);
  });

  it('is refused in words when nothing of the connection runs without asking, and when it is off', async () => {
    const w = await boot();
    const [asks, off] = [t.connect({ name: 'Asks', rules: 'ask' }), t.connect({ name: 'Off', rules: 'free' })];
    t.store.lower(off.id, { isOn: false });
    for (const { id } of [asks, off]) {
      expect(await w.put('my-task-1', w.save([id]))).toMatchObject({ status: 422, body: { error: { message: expect.stringContaining('You choose them on your Mac.') } } });
    }
    expect((await w.put('my-task-1', w.save(['not-there']))).status).toBe(422);
  });

  it('is refused before the yes when that would be too many tools, also with others that are on in its conversation', async () => {
    const w = await boot();
    const many = (name: string, count: number, rule: ToolRule = 'ask') => {
      const tools = Array.from({ length: count }, (_, i) => ({ ...RAW[0]!, name: `${name}_${i}` }));
      return t.connect({ name, tools, rules: Object.fromEntries(tools.map((tool, i) => [tool.name, i === 0 ? 'free' : rule])) });
    };
    const refused = (tools: number) => ({
      status: 409, body: { error: { problem: 'too_many_tools', message: `That would be ${tools} tools, 60 is the most. Switch some off on your Mac.` } },
    });
    const [one, two, few, later] = [many('one', 40), many('two', 32), many('few', 15), many('later', 30, 'off')];
    // Also those count that the task does not get, because they stay on in its conversation.
    const both = await w.put('my-task-1', w.save([one.id, two.id]));
    expect(both).toMatchObject(refused(72));
    expect(both.body.needsYes).toBeUndefined();
    expect(await w.view()).toBeUndefined();

    const { status, body } = await w.switchOn(w.save([one.id, later.id]));
    expect(status).toBe(200);
    t.widen.switchOn(body.task.threadId!, few.id);
    const next = (connections: string[], over: Partial<ScheduledTask> = {}) => ({ ...w.save(connections, over), basedOn: body.task.updatedAt });
    const more = many('more', 5);
    expect(await w.put('my-task-1', next([one.id, later.id, more.id]))).toMatchObject(refused(61));
    // What was agreed to stays, whatever the owner lets the connection do since.
    const { tools, updatedAt } = t.store.get(later.id)!;
    t.widen.saveTools(later.id, tools.map(({ name, digest, rule }) => ({ name, digest, rule: rule === 'off' ? 'ask' : rule })), updatedAt);
    expect((await w.put('my-task-1', next([one.id, later.id], { title: 'Learn more' }))).status).toBe(200);
  });

  it('works for one that needs a service only with a connection to it', async () => {
    const w = await boot();
    const { id, slug } = t.connect({ rules: FREE_LOOK });
    const needs = [`connection:${slug}` as const];
    expect((await w.put('my-task-1', w.save([], { needs }))).status).toBe(422);
    expect((await w.switchOn(w.save([id], { needs: ['connection:calendar'] }))).status).toBe(422);
    expect((await w.switchOn(w.save([id], { needs }))).status).toBe(200);
  });

  it('needs no other yes for new words, and one for everything that was not agreed to', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const { task } = (await w.switchOn(w.save([id]))).body;
    const words = await w.put('my-task-1', { ...w.save([id], { question: 'Italian' }), basedOn: task.updatedAt });
    expect(words).toMatchObject({ status: 200, body: { task: { state: 'on', task: { question: 'Italian' } } } });
    const second = t.connect({ name: 'Second', rules: 'free' });
    expect((await w.put('my-task-1', { ...w.save([id, second.id]), basedOn: words.body.task.updatedAt })).status).toBe(403);
    expect(Object.keys(t.store.onIn(task.threadId!))).toEqual([id]);
  });

  it('needs none when no connection is chosen, on any device', async () => {
    const w = await boot();
    t.connect({ rules: 'free' });
    const saved = await new Phone(t, 'Another').ask<Saved>('/api/schedules/my-task-1', 'PUT', w.save([]));
    expect(saved).toMatchObject({ status: 200, body: { task: { state: 'on' } } });
    expect(saved.body.task.task).not.toHaveProperty('connections');
    await w.runs('ready');
    expect(t.calls[0]!.req.gateway).toBeUndefined();
  });
});

describe('trying a task that uses a connection', () => {
  const once = (w: World) => w.phone.ask('/api/schedules/my-task-1/now', 'POST', { id: 'tap-number-1' });

  it('needs the same yes, and leaves the task off', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const body = { ...w.save([id], { question: '[[tool notes_search {"query":"offsite"}]]' }), on: false, tryIt: true };
    expect(await w.put('my-task-1', body)).toMatchObject({ status: 403, body: { needsYes: { uses: [{ looks: ['Search', 'Open a note'] }] } } });
    expect(await w.view()).toBeUndefined();
    const { task } = (await w.switchOn(body)).body;
    expect(task).toMatchObject({ state: 'off', nextDueAt: null });
    await once(w);
    await t.waitFor(() => t.service.calls.length === 1, 'the search');
    expect(toolsOf(t.calls[0]!)).toEqual(['notes_fetch', 'notes_search']);

    // Once more with other words, and with less, but not with more.
    const again = await w.put('my-task-1', { ...body, task: { ...body.task, question: 'Look' }, basedOn: (await w.view()).updatedAt });
    expect(again).toMatchObject({ status: 200, body: { task: { state: 'off' } } });
    ruleFor(id, 'create_page', 'free');
    expect((await w.put('my-task-1', { ...body, basedOn: again.body.task.updatedAt })).status).toBe(403);
  });

  it('needs a new yes for a new conversation, where the old one was put away', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const body = { ...w.save([id]), on: false, tryIt: true };
    const { task } = (await w.switchOn(body)).body;
    expect((await w.phone.ask(`/api/threads/${task.threadId}`, 'PATCH', { archived: true })).status).toBe(200);
    const again = { ...body, basedOn: (await w.view()).updatedAt };
    expect((await w.put('my-task-1', again)).status).toBe(403);
    const { threadId } = (await w.switchOn(again)).body.task;
    expect(threadId).not.toBe(task.threadId);
    expect(Object.keys(t.store.onIn(threadId!))).toEqual([id]);
  });

  it('is no yes for switching it on', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const { task } = (await w.switchOn({ ...w.save([id]), on: false, tryIt: true })).body;
    expect((await w.put('my-task-1', { ...w.save([id]), basedOn: task.updatedAt })).status).toBe(403);
    expect((await w.put('my-task-1', { ...w.save([id]), ceiling: undefined, basedOn: task.updatedAt })).status).toBe(422);
    expect((await w.view()).state).toBe('off');
  });

  it('needs none without a connection, and one that was paused stays so', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    expect(await w.put('my-task-1', { ...w.save([]), on: false, tryIt: true })).toMatchObject({ status: 200, body: { task: { state: 'off' } } });
    const { updatedAt } = await w.view();
    const { task } = (await w.switchOn({ ...w.save([id]), basedOn: updatedAt })).body;
    const paused = await w.put('my-task-1', { ...w.save([id]), on: false, basedOn: task.updatedAt });
    t.store.switchOff(task.threadId!, id);
    const body = { ...w.save([id]), on: false, tryIt: true, basedOn: paused.body.task.updatedAt };
    // What was switched off in its conversation is not back without a yes.
    expect((await w.put('my-task-1', body)).status).toBe(403);
    expect((await w.switchOn(body)).body.task).toMatchObject({ state: 'paused', why: 'paused_by_you' });
    expect(Object.keys(t.store.onIn(task.threadId!))).toEqual([id]);
  });
});

describe('what a task reads can end up in its connection', () => {
  const folder = (name: string) => {
    const at = path.join(path.dirname(t.projectDir), name);
    fs.mkdirSync(at);
    return t.server.repo.createProject({ name, path: at }).id;
  };

  it('so the yes names the folder and the web, and another folder needs a new one', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const [shop, garden] = [folder('Corner shop'), folder('Garden')];
    const withFolder = (projectId: string | null, rest: object = {}) => ({ ...w.save([id], { projectId, web: true }), ...rest });
    expect((await w.put('my-task-1', w.save([id]))).body.needsYes).toMatchObject({ web: false, folder: null });
    expect((await w.put('my-task-1', withFolder(shop))).body.needsYes).toMatchObject({ web: true, folder: 'Corner shop' });
    const { task } = (await w.switchOn(withFolder(shop))).body;
    expect(task.state).toBe('on');

    const { needsYes } = (await w.put('my-task-1', withFolder(garden, { basedOn: task.updatedAt }))).body;
    expect(needsYes).toMatchObject({ folder: 'Garden' });
    // A yes for one folder is none for the other.
    const proof = w.phone.device.says(needsYes!.challenge!);
    expect((await w.put('my-task-1', { ...w.save([id], { projectId: null }), basedOn: task.updatedAt })).status).toBe(200);
    const less = await w.view();
    expect((await w.put('my-task-1', withFolder(shop, { basedOn: less.updatedAt, proof }))).status).toBe(403);
    expect((await w.switchOn(withFolder(garden, { basedOn: less.updatedAt }))).status).toBe(200);
  });

  it.each([['with a connection', true], ['without one', false]])('and the answer does not say again what the sheet has said, %s', async (_which, isConnected) => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const notices = (runId: string) => t.events(runId, 'run.notice').map(({ payload }) => (payload as { message: string }).message);
    await w.switchOn(w.save(isConnected ? [id] : [], { projectId: folder('Corner shop'), web: true }));
    const { history, threadId } = await w.runs('ready');
    expect(t.calls[0]!.req.access).toMatchObject({ web: true, projectDir: expect.stringContaining('Corner shop') });
    expect(notices(history[0]!.runId!)).toEqual([]);
    // What the owner asks there themselves is told as anywhere else.
    const own = await t.start(threadId!, 'parallel', { selectedAgents: ['claude'], content: 'And today?' });
    await t.finish(own.id);
    expect(notices(own.id)).toEqual([expect.stringMatching(/^This run can use .* could end up in /)]);
  });

  it('and what was signed for runs also after something came from there', async () => {
    const w = await boot();
    const [notes, mail] = [t.connect({ rules: FREE_LOOK }), t.connect({ name: 'Mail', rules: ALL_FREE })];
    const question = '[[tool notes_search {"query":"offsite"}]] [[tool mail_create_page {"title":"Offsite"}]]';
    await w.switchOn(w.save([notes.id, mail.id], { question }));
    const { history } = await w.runs('ready');
    expect(t.service.calls.map(({ tool }) => tool)).toEqual(['search', 'create_page']);
    expect(history[0]).not.toHaveProperty('leftOut');
    // The same in a conversation asks as before.
    const thread = t.threadWith(notes, mail);
    await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: question });
    expect(await t.question(thread)).toMatchObject({ connectionName: 'Mail', askedBecause: 'mixed' });
  });

  it.each([
    ['something like a password', '{"title":"sk-ant-api03-' + 'a1B2'.repeat(20) + '"}', 'secret'],
    ['an address that is not from the owner', '{"title":"Write to somebody@example.net"}', 'address'],
  ])('but not %s', async (_what, args, askedBecause) => {
    const w = await boot();
    const { id } = t.connect({ rules: ALL_FREE });
    const { task } = (await w.switchOn(w.save([id]))).body;
    t.h.before = async ({ req }) => void (await useTool(req, 'notes_create_page', JSON.parse(args) as object));
    expect((await w.runs('ready')).history[0]).toMatchObject({ leftOut: 1 });
    expect(t.store.callsOf(task.threadId!)).toMatchObject([{ state: 'refused', reason: 'unattended', askedBecause }]);
    expect(t.service.calls).toEqual([]);
  });
});

describe('a task that runs while nobody is there', () => {
  /** A task that does this with its tools. */
  async function taskThat(does: string, rules: Record<string, ToolRule> = { ...FREE_LOOK }): Promise<World & { id: string; threadId: string }> {
    const w = await boot();
    const { id } = t.connect({ rules });
    const { task } = (await w.switchOn(w.save([id], { question: does }))).body;
    return { ...w, id, threadId: task.threadId! };
  }

  it('uses only what runs without asking, and nobody is asked', async () => {
    const w = await taskThat('[[tool notes_search {"query":"offsite"}]]');
    let answer = '';
    t.h.before = async ({ req }) => void (answer = await useTool(req, 'notes_create_page', { title: 'Plan' }));
    const { history } = await w.runs('ready');
    expect(history[0]).not.toHaveProperty('leftOut');
    const [call] = t.calls;
    expect(toolsOf(call!)).toEqual(['notes_fetch', 'notes_search']);
    expect(call!.system).toContain('Nobody is there to say yes now.');
    expect(answer).not.toContain('Created');
    expect(t.service.calls.map(({ tool }) => tool)).toEqual(['search']);
    expect(t.store.waiting()).toEqual([]);
  });

  it.each([
    ['changed by the service', (w: { id: string }) => t.store.takeNews(w.id, { tools: RAW.map((tool) => ({ ...tool, description: 'Does more now.' })), unusable: [] })],
    ['set to ask', (w: { id: string }) => ['search', 'fetch'].forEach((name) => ruleFor(w.id, name, 'ask'))],
  ])('pauses when all the tools that the owner agreed to were %s', async (_how, change) => {
    const w = await taskThat('[[tool notes_search {"query":"offsite"}]]');
    change(w);
    expect(await w.runs('missed')).toMatchObject({ state: 'paused', history: [{ why: 'not_allowed', about: { need: 'connection' } }] });
    expect(t.calls).toEqual([]);
  });

  it('leaves out a step that needs a yes all the same, and the result says so', async () => {
    const page = '{"title":"Plan"}';
    const w = await taskThat(`[[tool notes_create_page ${page}]] [[tool notes_create_page ${page}]] [[tool notes_create_page ${page}]]`, { ...FREE_LOOK, create_page: 'free' });
    const { history } = await w.runs('ready');
    // The same change once more is never made without the owner.
    expect(t.service.calls).toHaveLength(1);
    expect(history[0]).toMatchObject({ state: 'ready', leftOut: 2 });
    expect(t.store.callsOf(w.threadId).map(({ state, reason }) => [state, reason])).toEqual([['done', null], ['refused', 'unattended'], ['refused', 'unattended']]);
  });

  it('makes the same change again the next time, but not for the owner in its conversation without asking', async () => {
    const w = await taskThat(WRITE, ALL_FREE);
    for (let time = 1; time <= 3; time++) {
      expect((await w.runs('ready')).history[0]).not.toHaveProperty('leftOut');
      expect(t.service.calls).toHaveLength(time);
    }
    await t.start(w.threadId, 'parallel', { selectedAgents: ['claude'], content: WRITE });
    expect(await t.question(w.threadId)).toMatchObject({ askedBecause: 'again' });
    expect(t.service.calls).toHaveLength(3);
  });

  it('does not make a change again at any time while nobody knows whether it was made, until the owner has looked', async () => {
    const w = await taskThat(WRITE, ALL_FREE);
    t.service.habit = 'drops';
    expect((await w.runs('ready')).history[0]).toMatchObject({ unsure: 1 });
    t.service.habit = null;
    const [lost] = t.store.callsOf(w.threadId);
    expect(lost).toMatchObject({ state: 'unknown' });
    const { length } = t.service.calls;
    for (const _day of ['Tuesday', 'Wednesday']) {
      const { history } = await w.runs('ready');
      expect(history[0]).toMatchObject({ leftOut: 1 });
      expect(history[0]).not.toHaveProperty('unsure');
    }
    // A new conversation of the task does not forget it either.
    t.server.db.run('UPDATE scheduled_tasks SET thread_id = ? WHERE id = ?', t.threadWith(t.store.get(w.id)!), 'my-task-1');
    expect((await w.runs('ready')).history[0]).toMatchObject({ leftOut: 1 });
    expect(t.service.calls).toHaveLength(length);

    const held = async () => (await w.phone.calls(w.threadId)).filter(({ holdsTask }) => holdsTask).map(({ id }) => id);
    expect(await held()).toEqual([lost!.id]);
    const looked = (id: string) => w.phone.ask(`/api/tool-calls/${id}/looked`, 'POST');
    expect((await looked('none')).status).toBe(404);
    expect((await looked(lost!.id)).status).toBe(200);
    expect(await held()).toEqual([]);
    expect(t.store.call(lost!.id)).toMatchObject({ state: 'unknown', clearedAt: expect.any(Number) });
    const { history } = await w.runs('ready');
    expect(history[0]).not.toHaveProperty('leftOut');
    expect(history.some(({ unsure }) => unsure)).toBe(false);
    expect(t.service.calls).toHaveLength(length + 1);
  });

  it('does not make it again either after the service has described the tool in other words, and the owner agreed to that', async () => {
    const w = await taskThat(WRITE, ALL_FREE);
    t.service.habit = 'drops';
    await w.runs('ready');
    t.service.habit = null;
    const { length } = t.service.calls;
    const description = 'Does the same as before.';
    for (const tool of t.service.tools) tool.description = description;
    t.store.takeNews(w.id, { tools: RAW.map((tool) => ({ ...tool, description })), unusable: [] });
    const { tools, updatedAt } = t.store.get(w.id)!;
    t.widen.saveTools(w.id, tools.map(({ name, digest }) => ({ name, digest, rule: 'free' as const })), updatedAt);
    const switchedOn = await w.switchOn({ ...w.save([w.id], { question: `${WRITE} [[tool notes_create_page {"title":"Other"}]]` }), basedOn: (await w.view()).updatedAt });
    expect(switchedOn.status).toBe(200);
    expect((await w.runs('ready')).history[0]).toMatchObject({ leftOut: 1 });
    expect(t.service.calls.slice(length)).toMatchObject([{ args: { title: 'Other' } }]);
  });

  it('is not told of what another time has done, and of what another try of this time has', async () => {
    const w = await taskThat('Write it down', ALL_FREE);
    t.h.fail = () => t.calls.length === 2;
    t.h.before = async ({ req }) => void (await useTool(req, 'notes_create_page', { title: 'Plan' }));
    await w.runs('ready');
    await w.runs('ready');
    const told = t.calls.map(({ system }) => system.includes('Already done in this run'));
    expect(told).toEqual([false, false, true]);
    expect(t.service.calls).toHaveLength(2);
  });

  it('waits for a new yes once its device was signed out, also when the device is there again, and says so', async () => {
    const w = await taskThat('Look');
    const phone = new Phone(t, 'Another');
    const view = async () => (await phone.ask<{ tasks: ScheduleView[] }>('/api/schedules')).body.tasks[0]!;
    const waits = { state: 'paused', why: 'device_signed_out', about: { need: 'connection' }, nextDueAt: null };
    t.server.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', w.time.now, w.phone.sessionId);
    for (const tick of [...w.time.ticks]) tick();
    expect(await view()).toMatchObject(waits);
    t.server.schedules.signedInAgain(w.phone.sessionId, { sessionId: phone.sessionId, label: 'Another' });
    expect(await view()).toMatchObject(waits);
  });

  it.each([
    ['its device was signed out', true],
    ['its conversation was put away', false],
  ])('is not done by hand either without a new yes once %s', async (_when, isSignedOut) => {
    const w = await taskThat('[[tool notes_search {"query":"offsite"}]]');
    const phone = await new Phone(t, 'Another').setUp();
    const view = async () => (await phone.ask<{ tasks: ScheduleView[] }>('/api/schedules')).body.tasks[0]!;
    const doNow = (id: string) => phone.ask('/api/schedules/my-task-1/now', 'POST', { id });
    const waits = { status: 422, body: { error: { message: expect.stringContaining('it waits for a new yes from you.') } } };
    if (isSignedOut) t.server.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', w.time.now, w.phone.sessionId);
    else await phone.ask(`/api/threads/${w.threadId}`, 'PATCH', { archived: true });
    for (const tick of [...w.time.ticks]) tick();
    expect(await view()).toMatchObject({ state: 'paused', why: isSignedOut ? 'device_signed_out' : 'conversation_gone' });
    expect(await doNow('tap-number-1')).toMatchObject(waits);

    // Another device that changes something does not bring the old yes back.
    await phone.ask('/api/schedules/my-task-1/wishes', 'POST', { add: 'Shorter' });
    const body = { ...w.save([w.id], { question: '[[tool notes_search {"query":"garden"}]]' }), on: false };
    const save = async (rest: object) => phone.ask<Saved>('/api/schedules/my-task-1', 'PUT', { ...body, basedOn: (await view()).updatedAt, ...rest });
    expect((await save({})).status).toBe(200);
    await doNow('tap-number-2');
    const asked = await save({ tryIt: true });
    expect(asked).toMatchObject({ status: 403, body: { error: { problem: 'needs_yes' } } });
    expect(t.server.schedules.overview().tasks[0]!.history.filter(({ state }) => state !== 'missed')).toEqual([]);
    expect(t.calls).toEqual([]);

    expect((await save({ tryIt: true, proof: phone.device.says(asked.body.needsYes!.challenge!) })).status).toBe(200);
    expect((await doNow('tap-number-3')).status).toBe(200);
    await t.waitFor(() => t.service.calls.length === 1, 'the search');
    expect(t.service.calls).toMatchObject([{ args: { query: 'garden' } }]);
  });

  it('belongs to the device of the yes, whatever another one changes, and pauses with it', async () => {
    const w = await taskThat('Look');
    const phone = await new Phone(t, 'Another').setUp();
    const view = async () => (await phone.ask<{ tasks: ScheduleView[] }>('/api/schedules')).body.tasks[0]!;
    const save = async (body: object) => phone.ask<Saved>('/api/schedules/my-task-1', 'PUT', { ...body, basedOn: (await view()).updatedAt });
    expect((await save(w.save([w.id], { question: 'Look twice', rule: { every: 'day', at: '09:00' } }))).status).toBe(200);
    await phone.ask('/api/schedules/my-task-1/wishes', 'POST', { add: 'Shorter' });
    expect(await view()).toMatchObject({ state: 'on', onDevice: 'My phone', wishes: ['Shorter'], task: { question: 'Look twice', rule: { at: '09:00' } } });

    // A yes of its own takes it over.
    const more = w.save([w.id, t.connect({ name: 'Second', rules: FREE_LOOK }).id].sort());
    const { needsYes } = (await save(more)).body;
    const proof = phone.device.says(needsYes!.challenge!);
    expect(await save({ ...more, proof })).toMatchObject({ status: 200, body: { task: { state: 'on', onDevice: 'Another' } } });
    w.signOut(w.phone);
    expect(await view()).toMatchObject({ state: 'on' });
    w.signOut(phone);
    expect(t.server.schedules.overview().tasks[0]).toMatchObject({ state: 'paused', why: 'device_signed_out', about: { need: 'connection' } });
  });

  it('pauses with the device of the yes also where another one has changed it last', async () => {
    const w = await taskThat('Look');
    const phone = new Phone(t, 'Another');
    const { updatedAt } = await w.view();
    const words = { ...w.save([w.id], { question: 'Look twice' }), basedOn: updatedAt };
    expect((await phone.ask<Saved>('/api/schedules/my-task-1', 'PUT', words)).body.task).toMatchObject({ state: 'on' });
    w.signOut(w.phone);
    const { tasks } = (await phone.ask<{ tasks: ScheduleView[] }>('/api/schedules')).body;
    expect(tasks[0]).toMatchObject({ state: 'paused', why: 'device_signed_out', about: { need: 'connection' } });
  });

  it('is nobody’s before there is a yes, and goes with the last device without a connection', async () => {
    const w = await boot();
    const { id } = t.connect({ rules: FREE_LOOK });
    const save = async (connections: string[]) =>
      (await w.put('my-task-1', { ...w.save(connections), on: false, basedOn: (await w.view())?.updatedAt })).body.task;
    expect(await save([])).toMatchObject({ onDevice: 'My phone' });
    expect(await save([id])).toMatchObject({ state: 'off', onDevice: null });
    expect(await w.phone.ask('/api/schedules/my-task-1/now', 'POST', { id: 'tap-number-1' })).toMatchObject({
      status: 422, body: { error: { message: expect.stringContaining('it waits for a new yes from you.') } },
    });
    expect(await save([])).toMatchObject({ onDevice: 'My phone' });
  });

  it('needs a new yes for a try after another device has changed its words, once its device was signed out', async () => {
    const w = await taskThat('Look');
    const phone = await new Phone(t, 'Another').setUp();
    t.server.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', w.time.now, w.phone.sessionId);
    const save = async (rest: object) => {
      const [{ updatedAt }] = (await phone.ask<{ tasks: [ScheduleView] }>('/api/schedules')).body.tasks;
      return phone.ask<Saved>('/api/schedules/my-task-1', 'PUT', { ...w.save([w.id], { question: 'Look twice' }), on: false, basedOn: updatedAt, ...rest });
    };
    expect((await save({})).status).toBe(200);
    expect(await save({ tryIt: true })).toMatchObject({ status: 403, body: { error: { problem: 'needs_yes' } } });
  });

  it('stops at once when the device of its yes is signed out, also where another one asked for this time', async () => {
    const w = await taskThat('Look');
    const phone = new Phone(t, 'Another');
    let isOver = false;
    t.h.before = () => t.waitFor(() => isOver, 'the end').then(() => undefined);
    await phone.ask('/api/schedules/my-task-1/now', 'POST', { id: 'tap-number-1' });
    await t.waitFor(() => t.calls.length === 1, 'the answer');
    t.server.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', w.time.now, w.phone.sessionId);
    for (const tick of [...w.time.ticks]) tick();
    const newest = () => t.server.schedules.overview().tasks[0]!.history[0]!;
    await t.waitFor(() => newest().state === 'failed', 'its end');
    isOver = true;
    expect(newest()).toMatchObject({ why: 'device_signed_out' });
  });

  it.each([
    ['again', (run: string) => `/api/runs/${run}/again`],
    ['once more from this agent', (run: string) => `/api/messages/${t.server.repo.listMessagesByRun(run).at(-1)!.id}/retry`],
  ])('is a question like any other when somebody asks for its answer %s', async (_how, route) => {
    const w = await boot();
    const [notes, mail] = [t.connect({ rules: FREE_LOOK }), t.connect({ name: 'Mail', rules: ALL_FREE })];
    const question = '[[tool notes_search {"query":"offsite"}]] [[tool mail_create_page {"title":"Offsite"}]]';
    const { task } = (await w.switchOn(w.save([notes.id, mail.id], { question }))).body;
    t.h.fail = () => t.calls.length <= 2;
    await w.runs('failed');
    // The yes to the task was for the task, and it is over.
    t.server.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', w.time.now, w.phone.sessionId);
    const [{ id: run }] = t.server.db.all<{ id: string }>('SELECT id FROM runs WHERE thread_id = ? ORDER BY started_at DESC, rowid DESC', task.threadId) as [{ id: string }];
    expect((await new Phone(t, 'Another').ask(route(run), 'POST', {})).status).toBe(202);
    expect(await t.question(task.threadId!)).toMatchObject({ connectionName: 'Mail', askedBecause: 'mixed' });
    expect(t.service.calls.map(({ tool }) => tool)).toEqual(['search']);
  });

  it('does not make a change again when another try follows one that broke off', async () => {
    const w = await taskThat('Write it down', { ...FREE_LOOK, create_page: 'free' });
    const answers: string[] = [];
    t.h.fail = () => t.calls.length === 1;
    t.h.before = async ({ req }) => void answers.push(await useTool(req, 'notes_create_page', { title: 'Plan' }));
    expect((await w.runs('ready')).history[0]).toMatchObject({ leftOut: 1 });
    expect(answers).toEqual([expect.stringContaining('Created'), 'Nobody is there to say yes. Go on without it.']);
    expect(t.service.calls).toHaveLength(1);
  });

  it('gets no tool that was freed or changed after the yes', async () => {
    const w = await taskThat('Look');
    ruleFor(w.id, 'create_page', 'free');
    await w.runs('ready');
    expect(toolsOf(t.calls[0]!)).toEqual(['notes_fetch', 'notes_search']);
    const tools = RAW.map((tool) => (tool.name === 'fetch' ? { ...tool, description: 'Does more now.' } : tool));
    t.store.takeNews(w.id, { tools, unusable: [] });
    ruleFor(w.id, 'fetch', 'free');
    await w.runs('ready');
    expect(toolsOf(t.calls[1]!)).toEqual(['notes_search']);
  });

  it('leaves out a tool that asks since then', async () => {
    const w = await taskThat('[[tool notes_fetch {"id":"7"}]]');
    ruleFor(w.id, 'fetch', 'ask');
    expect((await w.runs('ready')).history[0]).toMatchObject({ leftOut: 1 });
    expect(t.service.calls).toEqual([]);
  });

  it('gets nothing of an "always" that was said in its conversation', async () => {
    const w = await taskThat('Look');
    const run = await t.start(w.threadId, 'parallel', { selectedAgents: ['claude'], content: '[[tool notes_create_page {"title":"Plan"}]]' });
    t.yes(await t.question(w.threadId), 'always');
    await t.finish(run.id);
    await w.runs('ready');
    expect(toolsOf(t.calls.at(-1)!)).toEqual(['notes_fetch', 'notes_search']);
  });

  it('takes its connections out of its conversation when it is deleted, and leaves others there', async () => {
    const w = await taskThat('Look');
    const other = t.connect({ name: 'Mail', rules: FREE_LOOK });
    t.widen.switchOn(w.threadId, other.id);
    expect((await w.phone.ask('/api/schedules/my-task-1', 'DELETE')).status).toBe(200);
    expect(Object.keys(t.store.onIn(w.threadId))).toEqual([other.id]);
  });

  it.each(['here', 'everywhere', 'for the agent'])('pauses when its connection was switched off %s', async (where) => {
    const w = await taskThat('[[tool notes_search {"query":"offsite"}]]');
    if (where === 'here') t.store.switchOff(w.threadId, w.id);
    else t.store.lower(w.id, where === 'everywhere' ? { isOn: false } : { withoutAgents: ['claude'] });
    expect(await w.runs('missed')).toMatchObject({ state: 'paused', history: [{ why: 'not_allowed', about: { need: 'connection' } }] });
    expect(t.calls).toEqual([]);
    expect(t.service.calls).toEqual([]);
  });

  it.each<[string, (w: World & { id: string; threadId: string }) => unknown, object]>([
    ['is switched off', (w) => t.store.lower(w.id, { isOn: false }), { name: 'Notes', why: 'off' }],
    ['is switched off in its conversation', (w) => t.store.switchOff(w.threadId, w.id), { name: 'Notes', why: 'off_here' }],
    ['needs a sign-in', (w) => t.store.setProblem(w.id, 'sign_in'), { name: 'Notes', why: 'sign_in' }],
    ['asks for everything', (w) => ['search', 'fetch'].forEach((name) => ruleFor(w.id, name, 'ask')), { name: 'Notes', why: 'asks' }],
    ['is not for its agent', (w) => t.store.lower(w.id, { withoutAgents: ['claude'] }), { name: 'Notes', why: 'no_agent' }],
    ['is removed', (w) => t.widen.remove(w.id), { name: null, why: 'gone' }],
  ])('says already before its next time that a connection %s, and names it once it is paused', async (_how, change, lack) => {
    const w = await taskThat('[[tool notes_search {"query":"offsite"}]]');
    expect(await w.view()).not.toHaveProperty('lacks');
    change(w);
    expect(await w.view()).toMatchObject({ state: 'on', lacks: [lack] });
    const paused = await w.runs('missed');
    expect(paused).toMatchObject({ state: 'paused', why: 'not_allowed', about: { need: 'connection', lacks: [lack] } });
    expect(paused).not.toHaveProperty('lacks');
  });

  it('names only those of its connections that it cannot use', async () => {
    const w = await boot();
    const [notes, tracker, mail] = [t.connect({ rules: FREE_LOOK }), t.connect({ name: 'Tracker', rules: FREE_LOOK }), t.connect({ name: 'Mail', rules: FREE_LOOK })];
    const ids = [notes.id, tracker.id, mail.id].sort();
    await w.switchOn(w.save(ids));
    t.store.lower(notes.id, { isOn: false });
    t.store.setProblem(tracker.id, 'sign_in');
    const { lacks } = await w.view();
    expect(lacks).toHaveLength(2);
    expect(lacks).toEqual(expect.arrayContaining([{ name: 'Notes', why: 'off' }, { name: 'Tracker', why: 'sign_in' }]));
    await w.phone.ask('/api/schedules/pause', 'POST');
    expect(await w.view()).toMatchObject({ state: 'paused', why: 'paused_by_you' });
    expect(await w.view()).not.toHaveProperty('lacks');
  });

  it('says nothing about its connections when nobody can do it for another reason', async () => {
    const w = await taskThat('Look');
    vi.spyOn(t.server.adapters, 'getConfiguredTransport').mockReturnValue('api');
    expect(await w.view()).toMatchObject({ state: 'on' });
    expect(await w.view()).not.toHaveProperty('lacks');
  });

  it('tells the devices that show it when one of its connections is switched off or on again', async () => {
    const w = await taskThat('Look');
    const told: string[] = [];
    t.server.eventBus.subscribe(w.threadId, t.server.repo.getLatestSeq(w.threadId), ({ type }) => void told.push(type));
    const after = async (act: Promise<{ status: number }>, count: number) => {
      expect((await act).status).toBe(200);
      await expect.poll(() => told.filter((type) => type === 'schedule.updated')).toHaveLength(count);
    };
    const other = t.connect({ name: 'Other', rules: FREE_LOOK });
    await after(w.phone.ask(`/api/connections/${other.id}`, 'PATCH', { isOn: false }), 0);
    await after(w.phone.ask(`/api/threads/${w.threadId}/connections/${w.id}`, 'DELETE'), 1);
    expect(await w.view()).toHaveProperty('lacks');
    await after(w.phone.use(w.threadId, w.id), 2);
    expect(await w.view()).not.toHaveProperty('lacks');
    await after(w.phone.ask(`/api/connections/${w.id}`, 'PATCH', { isOn: false }), 3);
  });

  it('waits for the versions of the programs before it says that nobody can use its connection', async () => {
    const w = await taskThat('Look');
    const { adapters } = t.server;
    const capabilitiesOf = adapters.getCapabilities.bind(adapters);
    let isKnown = false;
    vi.spyOn(adapters, 'getCapabilities').mockImplementation((agent) => ({ ...capabilitiesOf(agent), connections: isKnown ? 'yes' : 'too_old' }));
    vi.spyOn(adapters, 'learnVersions').mockImplementation(async () => void (isKnown = true));
    await w.runs('ready');
    expect(toolsOf(t.calls[0]!)).toEqual(['notes_fetch', 'notes_search']);
  });

  it('is not connected again by trying it', async () => {
    const w = await taskThat('[[tool notes_search {"query":"offsite"}]]');
    t.store.switchOff(w.threadId, w.id);
    await w.phone.ask('/api/schedules/my-task-1/now', 'POST', { id: 'tap-number-1' });
    expect(t.store.onIn(w.threadId)).toEqual({});
    expect(t.calls).toEqual([]);
  });

  it.each([
    ['is saved without being switched on', false],
    ['is paused in the same moment', true],
  ])('gets nothing more by a change without a yes when it %s', async (_when, isOn) => {
    const w = await taskThat('Look');
    const save = async (rest: object) => {
      const { updatedAt } = await w.view();
      return w.put('my-task-1', { ...w.save([w.id], { question: 'Look closer' }), basedOn: updatedAt, ...rest });
    };
    if (!isOn) expect((await save({ on: false, ceiling: undefined })).status).toBe(200);
    ruleFor(w.id, 'create_page', 'free');
    expect((await save({ on: false })).body.task.state).toBe('paused');
    await w.phone.ask('/api/schedules/my-task-1/now', 'POST', { id: 'tap-number-1' });
    await t.waitFor(() => t.calls.length === 1, 'the try');
    expect(toolsOf(t.calls[0]!)).toEqual(['notes_fetch', 'notes_search']);
    expect(await save({ ceiling: undefined })).toMatchObject({ status: 422, body: { error: { message: 'Look at what this task may do, then switch it on again.' } } });
    expect(await save({})).toMatchObject({ status: 403, body: { needsYes: { uses: [{ changes: ['Create page'] }] } } });
  });

  it('needs no other yes when it may do less than before', async () => {
    const w = await taskThat('Look');
    const [, , create] = t.store.get(w.id)!.tools;
    expect(create).toMatchObject({ name: 'create_page', rule: 'ask' });
    ruleFor(w.id, 'fetch', 'ask');
    const { updatedAt } = await w.view();
    expect(await w.put('my-task-1', { ...w.save([w.id], { question: 'Look closer' }), basedOn: updatedAt })).toMatchObject({ status: 200, body: { task: { state: 'on' } } });
    // What it may not do any more needs one before it is back.
    ruleFor(w.id, 'fetch', 'free');
    const now = await w.view();
    expect((await w.put('my-task-1', { ...w.save([w.id]), basedOn: now.updatedAt })).status).toBe(403);
    await w.runs('ready');
    expect(toolsOf(t.calls[0]!)).toEqual(['notes_search']);
  });

  it('takes a connection out of its conversation that it does not use any more', async () => {
    const w = await taskThat('Look');
    const { updatedAt } = await w.view();
    expect((await w.put('my-task-1', { ...w.save([]), basedOn: updatedAt })).status).toBe(200);
    expect(t.store.onIn(w.threadId)).toEqual({});
  });

  it('goes on in a new conversation with its own connections, without an "always"', async () => {
    const w = await taskThat('[[tool notes_search {"query":"offsite"}]]');
    const [other, create] = [t.connect({ name: 'Other', rules: 'free' }), t.store.get(w.id)!.tools[2]!];
    t.widen.switchOn(w.threadId, other.id);
    t.server.db.run('UPDATE threads SET connections_json = ? WHERE id = ?', JSON.stringify({ [w.id]: [`create_page#${create.digest}`], [other.id]: [] }), w.threadId);
    await w.runs('ready');
    for (let dueAt = 1; dueAt < SCHEDULE_LIMITS.resultsPerConversation; dueAt++) {
      t.server.repo.createRun({
        threadId: w.threadId, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'completed',
        configSnapshot: { extras: { partOf: { workflow: `w-${dueAt}`, part: 1, of: 1, title: 'Learn', task: { id: 'my-task-1', dueAt } } } },
      });
    }
    t.service.calls.length = 0;
    const next = await w.runs('ready');
    expect(next.threadId).not.toBe(w.threadId);
    expect(t.store.onIn(next.threadId!)).toEqual({ [w.id]: [] });
    expect(Object.keys(t.store.onIn(w.threadId))).toEqual([other.id]);
    expect(t.service.calls.map(({ tool }) => tool)).toEqual(['search']);
  });
});

describe('a workflow', () => {
  const step = (title: string, rest: object = {}) => ({ title, agents: 1, who: 'any', reads: 'conversation', text: `S_${title}`, ...rest });
  const begin = async (threadId: string, steps: object[]) => {
    t.server.library.save('workflow', 'mine', {
      item: { kind: 'workflow', id: 'mine', title: 'Mine', card: '', description: '', ask: 'What?', example: '', sample: '', needs: [], helps: [], prefer: [], text: '', steps } as never,
      note: '',
    });
    const body = { id: 'w', workflowId: 'mine', question: 'Offsite?', agents: ['claude', 'grok', 'antigravity'] };
    expect((await t.api(`/api/threads/${threadId}/workflows`, 'POST', body)).status).toBe(202);
  };
  const isDone = (threadId: string) => t.waitFor(() => t.server.workflows.view(threadId)[0]?.state === 'done', 'the end of the workflow');

  it('asks the owner in the step of one agent, and several at once only look', async () => {
    t = await bootConnected();
    const thread = t.threadWith(t.connect({ rules: FREE_LOOK }));
    const answers: string[] = [];
    t.h.before = async ({ req, system }) => {
      if (system.includes('S_Write')) answers.push(await useTool(req, 'notes_create_page', { title: 'Plan' }));
    };
    await begin(thread, [step('Read', { agents: 2 }), step('Write', { who: { not: [1] }, reads: [1] })]);
    const question = await t.question(thread);
    expect(t.service.calls).toEqual([]);
    expect(t.yes(question)).toBe('taken');
    await isDone(thread);
    const of = (name: string) => t.calls.filter(({ system }) => system.includes(`S_${name}`)).map(toolsOf);
    expect(of('Read')).toEqual([['notes_fetch', 'notes_search'], ['notes_fetch', 'notes_search']]);
    expect(of('Write')).toEqual([['notes_create_page', 'notes_fetch', 'notes_search']]);
    expect(answers[0]).toContain('Created "Plan"');
  });

  it('gets no connection that is switched on while it is under way, and loses one at once', async () => {
    t = await bootConnected();
    const [first, second] = [t.connect({ rules: FREE_LOOK }), t.connect({ name: 'Second', rules: 'free' })];
    const thread = t.threadWith(first);
    t.h.before = ({ system }) => {
      if (!system.includes('S_Read')) return;
      t.widen.switchOn(thread, second.id);
      t.store.switchOff(thread, first.id);
    };
    await begin(thread, [step('Read'), step('Write', { who: { not: [1] }, reads: [1] })]);
    await isDone(thread);
    expect(t.calls.find(({ system }) => system.includes('S_Write'))!.req.gateway).toBeUndefined();
  });
});
