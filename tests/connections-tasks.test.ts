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

  it.each(['here', 'everywhere', 'for the agent'])('pauses when its connection was switched off %s', async (where) => {
    const w = await taskThat('[[tool notes_search {"query":"offsite"}]]');
    if (where === 'here') t.store.switchOff(w.threadId, w.id);
    else t.store.lower(w.id, where === 'everywhere' ? { isOn: false } : { withoutAgents: ['claude'] });
    expect(await w.runs('missed')).toMatchObject({ state: 'paused', history: [{ why: 'not_allowed', about: { need: 'connection' } }] });
    expect(t.calls).toEqual([]);
    expect(t.service.calls).toEqual([]);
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
