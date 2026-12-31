import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineAnswer } from '../src/shared/machines.js';
import { closeAll } from './engine-harness.js';
import { isWay, note, placeWithoutStates, Talk } from './going-back.js';
import { bootMachines, run, type MachineEngine } from './machines-engine.js';
import { until } from './machines-holding.js';
import { newRoot, removeRoots } from './restore-harness.js';

/** What a phone is told about going back in a workspace, and what comes of its taps. */

let t: MachineEngine;
let talk: Talk;
beforeEach(async () => {
  t = await bootMachines();
  talk = await Talk.in(t);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeAll();
});

const GONE = 'Going back to here is not possible any more.';
/** Refused with these words, and nothing is different. */
async function expectRefused(what: () => ReturnType<Talk['back']>, status: number, message: string, problem?: string): Promise<void> {
  const before = talk.now();
  const { status: got, body } = await what();
  expect([got, body.error?.message, body.error?.problem]).toEqual([status, message, problem]);
  expect(talk.now()).toBe(before);
}

describe('going back', { timeout: 60_000 }, () => {
  it('leads to before an answer, and an undo brings back what came after it', async () => {
    const [one, two, three] = [await talk.ask(note('one')), await talk.ask(`${run('true')} ${note('two')}`), await talk.ask(note('three'))];
    const startedAt = (id: string): number => t.server.repo.db.get<{ at: number }>('SELECT started_at AS at FROM machine_answers WHERE message_id = ?', id)!.at;
    expect((await talk.answer(three)).back).toEqual({ at: startedAt(three), answers: 1, steps: 1, canTryAgain: true });
    expect((await talk.answer(two)).back).toEqual({ at: startedAt(two), answers: 2, steps: 3, canTryAgain: false });
    expect((await talk.answer(one)).back).toEqual({ at: startedAt(one), answers: 3, steps: 4, canTryAgain: false });
    const { moments } = await talk.detail();
    expect(moments).toEqual({
      list: [
        { to: three, title: expect.stringContaining('three'), agent: 'claude', at: startedAt(three), answers: 1, steps: 1 },
        { to: two, title: expect.stringMatching(/^\S.*…$/), agent: 'claude', at: startedAt(two), answers: 2, steps: 3 },
        { to: one, title: expect.stringContaining('one'), agent: 'claude', at: startedAt(one), answers: 3, steps: 4 },
      ],
      bytes: expect.any(Number),
    });
    expect(moments!.bytes).toBeGreaterThan(0);
    expect(talk.news()).not.toHaveProperty('wentBackAt');

    const { status, body } = await talk.back({ to: two });
    expect([status, body]).toEqual([200, { at: startedAt(two) }]);
    expect(talk.noted()).toBe('one');
    const wentBackAt = talk.news().wentBackAt!;
    const { undo, takenBackAt, back } = await talk.answer(three);
    expect([takenBackAt, undo, back]).toEqual([wentBackAt, { at: wentBackAt, answers: 0 }, undefined]);
    expect(await talk.answer(two)).not.toHaveProperty('undo');
    expect(await talk.answer(two)).toMatchObject({ takenBackAt: wentBackAt });
    expect(await talk.answer(one)).toMatchObject({ back: { answers: 1, steps: 1, canTryAgain: false } });
    expect((await talk.detail()).moments).toMatchObject({ list: [{ to: one }], wentBackAt, undo: { at: wentBackAt, answers: 0 } });

    expect(await talk.back({ undo: true })).toMatchObject({ status: 200, body: { at: wentBackAt } });
    expect(talk.noted()).toBe('three');
    expect(await talk.answer(three)).toMatchObject({ back: { answers: 1, steps: 1, canTryAgain: true } });
    expect(await talk.answer(three)).not.toHaveProperty('takenBackAt');
    expect((await talk.detail()).moments).toMatchObject({ list: [{ to: three }, { to: two }, { to: one }] });
    expect(talk.news()).not.toHaveProperty('wentBackAt');
    await expectRefused(() => talk.back({ undo: true }), 409, GONE);
  });

  it('counts what an undo takes back in its turn, and every open screen hears of both', async () => {
    const [, two] = [await talk.ask(note('one')), await talk.ask(note('two'))];
    await talk.back({ to: two });
    const last = await talk.ask(note('instead'));
    expect(await talk.answer(two)).toMatchObject({ undo: { answers: 1 } });
    expect((await talk.detail()).moments).toMatchObject({ undo: { answers: 1 } });
    const before = talk.news().wentBackAt!;
    await talk.back({ undo: true });
    expect(talk.noted()).toBe('two');
    expect(await talk.answer(last)).toMatchObject({ takenBackAt: expect.any(Number), undo: { answers: 1 } });
    const told = t.server.repo.getEventsAfter(talk.threadId, 0, 10_000).filter(({ type }) => type === 'machine.updated').at(-1)!.payload;
    expect(told).toMatchObject({ wentBackAt: expect.any(Number) });
    expect((told as { wentBackAt: number }).wentBackAt).toBeGreaterThan(before);
  });

  it('says nothing where it is as it was then, and why where nothing was kept', async () => {
    const quiet = await talk.ask('Only words');
    expect(await talk.answer(quiet)).not.toHaveProperty('back');
    expect((await talk.detail()).moments).toEqual({ list: [], bytes: 0 });
    const one = await talk.ask(note('one'));
    // Both stand on the same moment, and only the second one did something.
    expect((await talk.detail()).moments!.list.map(({ to }) => to)).toEqual([one]);
    // Without it the first one leads there.
    const listed = async () => (await talk.detail()).moments!.list.map(({ to }) => to);
    for (const why of ['no_room', 'too_large', 'failed']) {
      t.server.repo.db.run('UPDATE machine_answers SET before_state = ? WHERE message_id = ?', why, one);
      expect((await talk.answer(one)).back).toEqual({ why });
      expect(await listed()).toEqual([quiet]);
      await expectRefused(() => talk.back({ to: one }), 409, GONE);
      await expectRefused(() => talk.back({ to: one, again: true }), 409, GONE);
    }
    t.server.repo.db.run('UPDATE machine_answers SET before_state = ? WHERE message_id = ?', `${talk.id}-s00000000`, one);
    expect((await talk.answer(one)).back).toEqual({ why: 'gone' });
    expect(await listed()).toEqual([quiet]);
    // An answer from before anything was kept, also when how it is now is kept meanwhile.
    t.server.repo.db.run('UPDATE machine_answers SET before_state = NULL WHERE message_id = ?', one);
    for (const same of [null, 'empty']) {
      t.server.repo.db.run('UPDATE machines SET same_state = ?', same);
      expect(await talk.answer(one)).not.toHaveProperty('back');
      expect(await listed()).toEqual(same === null ? [quiet] : []);
    }
  });

  it('has no undo any more when how it was then had to go', async () => {
    const [, two] = [await talk.ask(note('one')), await talk.ask(note('two'))];
    await talk.back({ to: two });
    const { undo_state: undo } = t.server.repo.db.get<{ undo_state: string }>('SELECT undo_state FROM machines')!;
    t.server.repo.db.run('DELETE FROM machine_states WHERE id = ?', undo);
    expect(await talk.answer(two)).toMatchObject({ takenBackAt: expect.any(Number) });
    expect(await talk.answer(two)).not.toHaveProperty('undo');
    expect((await talk.detail()).moments).toMatchObject({ wentBackAt: expect.any(Number) });
    expect((await talk.detail()).moments).not.toHaveProperty('undo');
    await expectRefused(() => talk.back({ undo: true }), 409, GONE);
  });

  it('names a moment by its question, in one line and with every sign to be seen', async () => {
    await talk.ask(`${note('one')}\nfirst line\n\nsecond \u202eline ${'long '.repeat(40)}`);
    const { title } = (await talk.detail()).moments!.list[0]!;
    expect([...title].length).toBeLessThanOrEqual(80);
    expect(title).not.toMatch(/[\n\u202e]/);
    expect(title.endsWith('…')).toBe(true);
    // A picture without words has none.
    t.server.repo.db.run("UPDATE messages SET content = '' WHERE role = 'user'");
    expect((await talk.detail()).moments!.list[0]!.title).toBe('');
  });

  it('is one for every step of a Relay, and leads to before its question', async () => {
    await talk.ask(note('one'));
    const { id } = await t.start(talk.threadId, 'relay', {
      relayConfig: [{ agentId: 'claude', role: 'Writes' }, { agentId: 'grok', role: 'Checks' }], content: run('echo more >> note.txt'),
    });
    await t.finish(id);
    const steps = t.messages(id).filter(({ role }) => role === 'assistant').map((message) => message.id);
    const backs = await Promise.all(steps.map(async (step) => (await talk.answer(step)).back));
    expect(backs[0]).toEqual({ at: expect.any(Number), answers: 2, steps: 2, isRelay: true, canTryAgain: false });
    expect(backs[1]).toEqual(backs[0]);
    expect((await talk.detail()).moments!.list).toMatchObject([{ to: steps[0], isRelay: true, agent: 'claude' }, {}]);
    expect(await talk.back({ to: steps[1] })).toMatchObject({ status: 200, body: { at: isWay(backs[0])!.at } });
    expect(talk.noted()).toBe('one');
    for (const step of steps) expect((await talk.answer(step)).takenBackAt).toBe(talk.news().wentBackAt);
  });
});

describe('a tap that is refused', { timeout: 60_000 }, () => {
  it('leaves everything as it is', async () => {
    const [one, two] = [await talk.ask(note('one')), await talk.ask(note('two'))];
    const other = await Talk.in(t, 'Another one');
    const elsewhere = await other.ask(note('there'));
    const bad = 'There is no such moment to go back to.';
    for (const body of [{}, { to: 1 }, { to: '' }, { undo: false }, { to: two, again: false }, { to: two, undo: true }, { undo: true, again: true }, { to: two, state: 'empty' }, [two]]) {
      await expectRefused(() => talk.back(body), 400, bad);
    }
    await expectRefused(() => talk.back({ to: elsewhere }), 409, GONE);
    await expectRefused(() => talk.back({ to: 'nothing' }), 409, GONE);
    await expectRefused(() => talk.back({ undo: true }), 409, GONE);
    await expectRefused(() => talk.back({ to: one, again: true }), 409, 'Only the newest question can be asked again. Nothing was changed.');
    await expectRefused(() => talk.back({ to: elsewhere, again: true }), 409, GONE);
    await expectRefused(() => talk.back({ to: two }, 'none'), 404, 'This workspace is not there any more.');
    await t.api(`/api/threads/${talk.threadId}/machine`, 'DELETE');
    await expectRefused(() => talk.back({ to: two }), 409, 'Switch the workspace on first.');
    await t.lower({ isOn: false });
    await expectRefused(() => talk.back({ to: two }), 409, 'Set up a workspace on your Mac first: npm run workspaces', 'machine_needs_mac');
  });

  it('is one to an empty workspace that was made later', async () => {
    const one = await talk.ask(note('one'));
    await talk.ask(note('two'));
    expect(talk.news().machine).not.toHaveProperty('isEmpty');
    expect((await t.api(`/api/machines/${talk.id}/fresh`, 'POST', {})).status).toBe(200);
    expect(talk.news().machine).toHaveProperty('isEmpty', true);
    await talk.ask(note('new'));
    expect(talk.news().machine).not.toHaveProperty('isEmpty');
    expect((await talk.answer(one)).back).toEqual({ why: 'gone' });
    await expectRefused(() => talk.back({ to: one }), 409, GONE);
    expect(talk.noted()).toBe('new');
  });

  it('is one while an answer is written, here or elsewhere', async () => {
    const one = await talk.ask(note('one'));
    const other = await Talk.in(t, 'Another one');
    for (const [writes, words] of [
      [talk, 'An answer is being written. Stop it or wait for it.'], [other, 'Another workspace is in use. One is awake at a time.'],
    ] as const) {
      const { id } = await t.start(writes.threadId, 'parallel', { selectedAgents: ['claude'], content: run('sleep 60') });
      await until(() => t.steps(writes.threadId).some(({ state }) => state === 'running'));
      const { status, body } = await talk.back({ to: one });
      expect([status, body.error]).toMatchObject([409, { message: words, problem: 'machine_in_use' }]);
      expect(talk.noted()).toBe('one');
      await t.api(`/api/runs/${id}/stop`, 'POST', {});
      await t.finish(id);
    }
  });

  it('is one of a device that is not signed in', async () => {
    await closeAll();
    t = await bootMachines({ env: { AI_COLLAB_DEV_NO_AUTH: 'false' } });
    expect((await t.api('/api/machines/none/back', 'POST', { undo: true })).status).toBe(401);
  });

  it('is one where nobody could go back, and then there is nothing to say about it', async () => {
    await closeAll();
    const root = newRoot();
    try {
      t = await bootMachines({ root, machines: { place: placeWithoutStates(root) } });
      talk = await Talk.in(t);
      const one = await talk.ask(note('one'));
      const answer: MachineAnswer = await talk.answer(one);
      expect(Object.keys(answer).sort()).toEqual(['made', 'sentBytes', 'steps']);
      expect(await talk.detail()).not.toHaveProperty('moments');
      expect(Object.keys(talk.news()).sort()).toEqual(['machine', 'wait']);
      await expectRefused(() => talk.back({ to: one }), 409, 'Going back did not work. Nothing was changed.');
      await closeAll();
    } finally {
      removeRoots();
    }
  });
});

describe('two equal taps', { timeout: 60_000 }, () => {
  it('are one, also when the question is asked again', async () => {
    const [, two] = [await talk.ask(note('one')), await talk.ask(note('two'))];
    const both = await Promise.all([talk.back({ to: two }), talk.back({ to: two })]);
    expect(both.map(({ status }) => status)).toEqual([200, 200]);
    expect(both[0]!.body).toEqual(both[1]!.body);
    expect((await talk.detail()).moments).toMatchObject({ undo: { answers: 0 } });
    await talk.back({ undo: true });

    const runs = (): number => t.server.repo.listRuns(talk.threadId).length;
    const before = runs();
    const again = await Promise.all([talk.back({ to: two, again: true }), talk.back({ to: two, again: true })]);
    expect(again.map(({ status }) => status)).toEqual([200, 200]);
    expect(again[0]!.body.run!.id).toBe(again[1]!.body.run!.id);
    expect(runs()).toBe(before + 1);
    await t.finish(again[0]!.body.run!.id);
  });
});

describe('Go back and try again', { timeout: 60_000 }, () => {
  it('asks the question again after that, with the files that were sent with it', async () => {
    await talk.ask(note('one'));
    const file = await t.give(talk.threadId, 'list.txt', 'apples');
    const two = await talk.ask(run('cat from-you/list.txt; cat note.txt; printf two > note.txt'), 'grok', { givenFiles: [file] });
    const { status, body } = await talk.back({ to: two, again: true });
    expect(status).toBe(200);
    expect(body).toMatchObject({ at: expect.any(Number), run: { threadId: talk.threadId, selectedAgents: ['grok'], mode: 'parallel' } });
    expect((await t.finish(body.run!.id)).status).toBe('completed');
    const [message] = t.messages(body.run!.id).filter(({ role }) => role === 'assistant');
    expect(message!.content).toContain('apples');
    expect(message!.content).toContain('one');
    expect(message!.id).not.toBe(two);
    // The older answer stays, with what became of it, and that can still be undone.
    expect(await talk.answer(two)).toMatchObject({ takenBackAt: expect.any(Number), undo: { answers: 1 } });
    expect((await talk.answer(message!.id)).back).toMatchObject({ answers: 1, canTryAgain: true });
  });

  it('is also there after an answer that was stopped, and never while one is written', async () => {
    const { id } = await t.start(talk.threadId, 'parallel', { selectedAgents: ['claude'], content: `${note('half')} ${run('sleep 60')}` });
    await until(() => talk.noted() === 'half' && t.steps(talk.threadId).at(-1)?.command === 'sleep 60');
    const messageId = t.messages(id).findLast(({ role }) => role === 'assistant')!.id;
    expect((await talk.answer(messageId)).back).toMatchObject({ canTryAgain: false });
    await t.api(`/api/runs/${id}/stop`, 'POST', {});
    await t.finish(id);
    expect((await talk.answer(messageId)).back).toMatchObject({ canTryAgain: true });
  });

  it('went back all the same when the question cannot be asked', async () => {
    const [, two] = [await talk.ask(note('one')), await talk.ask(note('two'))];
    vi.spyOn(t.server.engine, 'startRun').mockRejectedValueOnce(new Error('Nobody is there.'));
    expect(await talk.back({ to: two, again: true })).toMatchObject({ status: 200, body: { at: expect.any(Number), run: null } });
    expect(talk.noted()).toBe('one');
    expect(await talk.answer(two)).toMatchObject({ undo: { answers: 0 } });
  });

  it('asks nothing when it does not go back', async () => {
    const two = await talk.ask(note('two'));
    vi.spyOn(t.server.machines, 'goBack').mockRejectedValueOnce(new Error('No.'));
    expect((await talk.back({ to: two, again: true })).status).toBe(500);
    expect(t.server.repo.listRuns(talk.threadId)).toHaveLength(1);
  });
});
