import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MachineLine } from '../src/server/machines/line.js';
import { tellingWrites } from '../src/server/machines/writes.js';
import type { MachineAnswer, MachineNews } from '../src/shared/machines.js';
import type { AttachmentRecord, ProviderId } from '../src/shared/types.js';
import { useTool } from './connected-engine.js';
import { closeAll } from './engine-harness.js';
import { bootMachines, run } from './machines-engine.js';
import { FOUND, projectStandIn } from './project-in-machine.js';

/** Real answers in a pretend workspace with a project in it. What copies the project and compares it is a stand-in. */

afterEach(closeAll);

async function boot(opts: Parameters<typeof bootMachines>[0] = {}) {
  const p = projectStandIn();
  const t = await bootMachines({ ...opts, machines: { ...opts.machines, project: p.project } });
  const { machines, repo } = t.server;
  const choice = { project: repo.createProject({ name: 'shop', path: t.projectDir }).id, media: false, suggests: true };
  const otherDir = path.join(t.root, 'blog');
  fs.mkdirSync(otherDir);
  const other = { ...choice, project: repo.createProject({ name: 'blog', path: otherDir }).id };
  return {
    ...t, p, machines, choice, other,
    async withProject(): Promise<string> {
      const thread = await t.withMachine();
      await machines.project.choose(thread, choice);
      return thread;
    },
    /** Asks one of them and waits for the end. */
    async ask(thread: string, content: string, agent: ProviderId = 'claude', attachments: AttachmentRecord[] = []) {
      const { id } = await t.start(thread, 'parallel', { selectedAgents: [agent], content, attachments });
      const { status } = await t.finish(id);
      return { id, status, answer: t.messages(id, 'reply')[0]! };
    },
    /** An answer without the engine, for what that does not show. */
    async open(thread: string, o: { agent?: ProviderId; withoutProject?: boolean; runId?: string; signal?: AbortSignal } = {}) {
      const { agent = 'claude', withoutProject, runId = crypto.randomUUID(), signal = new AbortController().signal } = o;
      const { id: messageId } = repo.createMessage({ threadId: thread, runId: null, role: 'assistant', kind: 'reply', agentId: agent, content: '' });
      const turn = await machines.openTurn({ threadId: thread, runId, messageId, agent, signal, ...(withoutProject ? { withoutProject } : {}) });
      // As the engine does it: first the answer ends, and then its run.
      const over = async () => {
        const found = await turn!.close();
        await machines.endRun(runId);
        return found;
      };
      return { messageId, runId, turn: turn!, over };
    },
    same: (thread: string): string | null =>
      repo.db.get<{ same: string | null }>('SELECT same_state AS same FROM machines WHERE thread_id = ?', thread)!.same,
    /** As right after a state of it was saved. */
    isLikeSaved: (thread: string): void => void repo.db.run("UPDATE machines SET same_state = 'empty' WHERE thread_id = ?", thread),
    news: async (thread: string) => (await t.api<{ machine: MachineNews }>(`/api/threads/${thread}`)).body.machine,
  };
}

describe('an answer in a workspace with a project', () => {
  it('has it there before what the owner sent, and what is told of it stays at the answer', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const said = { name: 'shop', files: 1, notes: ['1 file did not go into the workspace.'] };
    t.p.notes = said.notes;
    let sentIsThere: boolean | undefined;
    t.p.during = () => void (sentIsThere = fs.existsSync(t.at(thread, 'from-you', 'menu.csv')));
    const { id, status, answer } = await t.ask(thread, `Look ${run('cat shop/a.txt from-you/menu.csv')}`, 'claude', [t.attached('menu.csv', 'text/csv', 'tea,2\n')]);
    expect(status).toBe('completed');

    expect(sentIsThere).toBe(false);
    expect(answer.content).toContain('one');
    expect(answer.content).toContain('tea,2');
    expect(t.notices(id)).toEqual(said.notes);
    expect((await t.api<MachineAnswer>(`/api/messages/${answer.id}/steps`)).body.project).toEqual(said);
    expect((await t.news(thread)).project).toMatchObject({ name: 'shop', state: 'in' });
    expect((await t.machines.detail(t.store.ofThread(thread)!.id)).project).toMatchObject({ name: 'shop', state: 'in' });
    // Whoever looks sees meanwhile what is done, and nothing of it is left when that is over.
    const whys = t.server.repo.getEventsAfter(thread, 0).filter(({ type }) => type === 'machine.updated')
      .map(({ payload }) => (payload as unknown as MachineNews).machine?.work?.why);
    expect(whys).toContain('Putting in “shop”');
    expect(whys[whys.indexOf('Putting in “shop”') + 1]).toBe('');
  });

  it('has it with the next question as well, and in another conversation there is none', async () => {
    const t = await boot();
    const thread = await t.withProject();
    await t.ask(thread, run('echo two > shop/a.txt'));
    const { answer } = await t.ask(thread, run('cat shop/a.txt'), 'grok');
    expect(answer.content).toContain('two');
    expect(t.machines.answerOf(answer.id)!.project).toEqual({ name: 'shop', files: 1, notes: [] });
    const other = await t.withMachine('A trip');
    const plain = await t.ask(other, run('echo hello'));
    expect(t.machines.answerOf(plain.answer.id)).not.toHaveProperty('project');
    expect(await t.news(other)).not.toHaveProperty('project');
    expect(t.p.ended).toHaveLength(2);
  });

  it('is not asked for when the workspace with the project was lost by itself', async () => {
    const t = await boot();
    const thread = await t.withProject();
    await t.ask(thread, run('echo hello'));
    const ref = t.refOf(thread);
    await t.machines.stop(null);
    fs.rmSync(path.join(t.home, ref), { recursive: true });
    t.calls.length = 0;
    const { answer } = await t.ask(thread, run('echo again'));
    expect(t.calls).toEqual([]);
    expect(answer).toMatchObject({ status: 'error', content: '', errorDetail: expect.stringContaining('Nothing was asked.') });
    expect((await t.news(thread)).project).toMatchObject({ state: 'lost' });
    expect(t.p.held).toEqual([]);
    // Without the project it is answered, in the new one.
    const { over } = await t.open(thread, { withoutProject: true });
    expect(t.p.begun.at(-1)).toMatchObject({ withoutProject: true });
    expect(await over()).toBeNull();
  });

  it('is not asked for when the project cannot go in, and goes on when only a look has failed', async () => {
    const t = await boot();
    const thread = await t.withProject();
    t.p.during = () => {
      throw new Error('No room');
    };
    expect((await t.ask(thread, 'Hello')).answer.status).toBe('error');
    expect(t.calls).toEqual([]);
    expect(t.p.held).toEqual([]);
    t.p.during = null;
    // A look that fails is only told, and nothing else follows from it.
    t.p.notes = ['The app could not look at “shop”.'];
    const { id, answer } = await t.ask(thread, run('echo fine'));
    expect(answer).toMatchObject({ status: 'completed', content: expect.stringContaining('fine') });
    expect(t.notices(id)).toEqual(t.p.notes);
  });

  it('keeps what was said of the project when it ends before the question', async () => {
    const t = await boot();
    const thread = await t.withProject();
    t.p.notes = ['1 file did not go into the workspace.'];
    t.p.after = () => t.machines.stop(null);
    const { answer } = await t.ask(thread, 'Hello', 'claude', [t.attached('menu.csv', 'text/csv', 'tea,2\n')]);
    expect(t.calls).toEqual([]);
    expect(t.machines.answerOf(answer.id)).toMatchObject({ endedBy: 'stopped', project: { name: 'shop', notes: t.p.notes } });
    expect(t.p.held).toEqual([]);
  });
});

describe('the look after an answer', () => {
  it('is told whether there was a step, and brings what was found', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const quiet = await t.open(thread);
    expect(await quiet.over()).toBeNull();
    expect(t.p.ended).toMatchObject([{ hadSteps: false, messageId: quiet.messageId, agent: 'claude' }]);

    const busy = await t.open(thread, { agent: 'grok' });
    await useTool({ gateway: busy.turn.gateway, signal: busy.turn.signal }, 'workspace_run', { command: 'true', why: 'Trying' });
    // Whoever closes it again gets the same, and nobody looks twice.
    expect(await Promise.all([busy.turn.close(), busy.turn.close()])).toEqual([FOUND, FOUND]);
    expect(t.p.ended).toHaveLength(2);
    expect(t.p.ended[1]).toMatchObject({ hadSteps: true, messageId: busy.messageId, agent: 'grok' });
  });

  it('does not take place after a stop, nor in a workspace that does not answer', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const stopped = await t.open(thread);
    expect(await stopped.turn.close({ isStopped: true })).toBeNull();
    await stopped.over();
    const away = await t.open(thread);
    await t.machines.stop(null);
    expect(away.turn.signal.aborted).toBe(true);
    expect(await away.turn.close()).toBeNull();
    expect(t.p.ended).toEqual([]);
    expect(t.p.held).toEqual([]);
  });
});

describe('while an answer works in the project', () => {
  it('nothing is applied in its conversation, until everything has come back', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const seen: Record<string, string[]> = {};
    t.p.during = () => void (seen.before = [...t.p.held]);
    t.h.before = () => void (seen.meanwhile = [...t.p.held]);
    t.p.looks = async () => {
      // What was finished for the owner is fetched beside it, and can be there long before.
      await new Promise((resolve) => setTimeout(resolve, 100));
      seen.after = [...t.p.held];
    };
    await t.ask(thread, run('echo hello'));
    expect(seen).toEqual({ before: [thread], meanwhile: [thread], after: [thread] });
    expect(t.p.held).toEqual([]);
    // Without the project nothing is in the way.
    await t.machines.project.choose(thread, t.choice);
    const { over } = await t.open(thread, { withoutProject: true });
    expect(t.p.held).toEqual([]);
    await over();
  });

  it('it ends when the owner takes the project out or chooses another one', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const first = await t.open(thread);
    await t.machines.project.takeOut(thread);
    expect(first.turn.signal.reason).toMatchObject({ why: 'taken', message: 'You took “shop” out of the workspace.' });
    expect(await first.over()).toBeNull();
    expect(t.machines.answerOf(first.messageId)).toMatchObject({ endedBy: 'taken' });

    await t.machines.project.choose(thread, t.choice);
    const second = await t.open(thread);
    await t.machines.project.choose(thread, t.other);
    expect(second.turn.signal.reason).toMatchObject({ why: 'taken' });
    await second.over();
    expect(t.p.ended).toEqual([]);
  });

  it('it goes on when the owner decides something about the project, but not when that goes in anew', async () => {
    const t = await boot();
    const thread = await t.withProject();
    // Also while it is still going in.
    t.p.during = () => t.machines.project.change(thread, { suggests: false });
    const { turn, over } = await t.open(thread);
    await t.machines.project.change(thread, { suggests: true });
    expect(turn.signal.aborted).toBe(false);
    await t.machines.project.change(thread, { putAgain: true });
    expect(turn.signal.reason).toMatchObject({ why: 'taken' });
    expect(await over()).toBeNull();
  });

  it('others are left alone when a project is taken out', async () => {
    const t = await boot();
    const [thread, other] = [await t.withProject(), await t.withMachine('A trip')];
    await (await t.open(thread)).over();
    const elsewhere = await t.open(other);
    await t.machines.project.takeOut(thread);
    expect(elsewhere.turn.signal.aborted).toBe(false);
    await elsewhere.over();
    // One that was asked without the project does not work in it either.
    await t.machines.project.choose(thread, t.choice);
    const without = await t.open(thread, { withoutProject: true });
    await t.machines.project.choose(thread, t.other);
    expect(without.turn.signal.aborted).toBe(false);
    await without.over();
  });

  it('nobody gets in who may not read files, not even when that was decided while it waited', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const first = await t.open(thread);
    const waits = t.open(thread, { agent: 'grok' });
    await t.waitFor(() => t.machines.overview().waits.length === 1, 'the second one to wait');
    t.p.withoutFiles = ['grok'];
    await first.over();
    // The engine finds out why, and asks this one without the workspace.
    expect((await waits).turn).toBeNull();
    expect(t.p.begun).toHaveLength(1);
  });
});

describe('what the app writes into a workspace itself', () => {
  it('leaves it like none of its states, before the first byte', async () => {
    const t = await boot();
    const thread = await t.withMachine();
    await (await t.open(thread)).over();
    t.isLikeSaved(thread);
    await (await t.open(thread)).over();
    expect(t.same(thread)).toBe('empty');

    await t.machines.project.choose(thread, t.choice);
    let during: string | null = '';
    t.p.during = async ({ woken }) => {
      await woken.line.list('.');
      expect(t.same(thread)).toBe('empty');
      const put = woken.line.put('shop/first.txt', Buffer.from('1'));
      during = t.same(thread);
      await put;
    };
    await (await t.open(thread)).over();
    expect(during).toBeNull();
    expect(t.same(thread)).toBeNull();
  });

  it('counts what the owner sent as well', async () => {
    const t = await boot();
    const thread = await t.withMachine();
    await (await t.open(thread)).over();
    t.isLikeSaved(thread);
    await t.ask(thread, 'Hello', 'claude', [t.attached('menu.csv', 'text/csv', 'tea,2\n')]);
    expect(t.steps(thread)).toEqual([]);
    expect(fs.existsSync(t.at(thread, 'from-you', 'menu.csv'))).toBe(true);
    expect(t.same(thread)).toBeNull();
  });

  it('is everything that is not known to leave it as it is', () => {
    const asked: string[] = [];
    const names = Object.getOwnPropertyNames(MachineLine.prototype).filter((name) => name !== 'constructor');
    const line = Object.fromEntries([...names, 'fill', 'walk', 'later'].map((name) => [name, () => asked.push(name)])) as unknown as MachineLine;
    const writes: string[] = [];
    const told = tellingWrites(line, () => writes.push(asked.at(-1) ?? '')) as unknown as Record<string, () => void>;
    const wrote = [...names, 'fill', 'walk', 'later'].filter((name) => {
      const before = writes.length;
      told[name]!();
      expect(asked.at(-1)).toBe(name);
      return writes.length > before;
    });
    expect(wrote).toEqual(expect.arrayContaining(['put', 'write', 'change', 'run', 'fill', 'later']));
    for (const name of ['look', 'read', 'list', 'pieces', 'walk']) expect(wrote).not.toContain(name);
  });
});

describe('"Look for changes now"', () => {
  it('wakes the workspace, looks and lets it go again', async () => {
    const t = await boot();
    const thread = await t.withProject();
    await (await t.open(thread)).over();
    await t.machines.stop(null);
    t.isLikeSaved(thread);
    let view: MachineNews | undefined;
    t.p.looks = async () => void (view = await t.news(thread));
    expect(await t.machines.project.lookNow(thread)).toEqual({ isNew: false });
    expect(view!.machine).toMatchObject({ state: 'working' });
    expect(view!.machine).not.toHaveProperty('work');
    expect(t.same(thread)).toBe('empty');
    expect(t.p.held).toEqual([]);
    expect((await t.news(thread)).machine).toMatchObject({ state: 'awake' });
    fs.writeFileSync(t.at(thread, 'shop', 'a.txt'), 'two\n');
    expect(await t.machines.project.lookNow(thread)).toEqual({ isNew: true });
  });

  it('waits for nobody, and nothing is applied meanwhile', async () => {
    const t = await boot();
    const [thread, other] = [await t.withProject(), await t.withMachine('A trip')];
    const first = await t.open(thread);
    await expect(t.machines.project.lookNow(thread)).rejects.toMatchObject({ status: 409, message: 'The workspace is in use. Try again when it is done.' });
    await first.over();
    const elsewhere = await t.open(other);
    await expect(t.machines.project.lookNow(thread)).rejects.toMatchObject({ status: 409, message: 'Another workspace is in use. One is awake at a time.' });
    await elsewhere.over();
    let held: string[] = [];
    t.p.looks = () => void (held = [...t.p.held]);
    await t.machines.project.lookNow(thread);
    expect(held).toEqual([thread]);
    expect(t.p.held).toEqual([]);
  });

  it('ends with words when the project is taken out, or there is no workspace', async () => {
    const t = await boot();
    const thread = await t.withProject();
    await expect(t.machines.project.lookNow(thread)).rejects.toMatchObject({ status: 404 });
    await (await t.open(thread)).over();
    t.p.looks = () => t.machines.project.takeOut(thread);
    await expect(t.machines.project.lookNow(thread)).rejects.toThrow('You took “shop” out of the workspace.');
    expect(t.p.held).toEqual([]);
    t.p.looks = null;
    await expect(t.machines.project.lookNow(thread)).rejects.toMatchObject({ status: 404, message: 'There is no project in the workspace.' });
    expect(t.areOn()).toEqual([]);
    await t.machines.switchOff(thread);
    await expect(t.machines.project.lookNow(thread)).rejects.toThrow('Switch the workspace on first.');
    await expect(t.machines.project.choose(thread, t.choice)).rejects.toThrow('Switch the workspace on first.');
  });
});

describe('the end of a workspace', () => {
  it('is known to the project only after it is really gone', async () => {
    const t = await boot();
    expect(t.p.asked).toEqual(['tidy']);
    const thread = await t.withProject();
    await (await t.open(thread)).over();
    const { id } = t.store.ofThread(thread)!;
    t.p.asked.length = 0;
    await t.machines.fresh(id);
    expect(t.p.asked).toEqual(['fresh']);
    await (await t.open(thread, { withoutProject: true })).over();
    t.p.asked.length = 0;
    await t.machines.remove(t.store.ofThread(thread)!.id);
    expect(t.p.asked).toEqual(['gone']);
    expect(t.areThere()).toEqual([]);
    expect(await t.news(thread)).not.toHaveProperty('project');
  });

  it('comes with the end of the conversation', async () => {
    const t = await boot();
    const thread = await t.withProject();
    t.p.asked.length = 0;
    expect((await t.api(`/api/threads/${thread}`, 'DELETE')).status).toBe(200);
    expect(t.p.asked).toContain('gone');
    expect(t.p.stateOf(thread)).toBeUndefined();
  });
});
