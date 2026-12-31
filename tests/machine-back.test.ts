import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { tidyMachines } from '../src/server/machines/keeper.js';
import { PlaceTrouble, type PlaceStates } from '../src/server/machines/places/types.js';
import type { ProjectMark } from '../src/server/machines/project/types.js';
import { lowerSetup } from '../src/server/machines/setup.js';
import { NOT_BACK } from '../src/server/machines/states.js';
import { MACHINE_LIMITS, type MachineSize } from '../src/shared/machines.js';
import { answerOf, asleep, change, MINUTE, moments, NEVER, read, save, write, type Moments } from './machine-moments.js';
import { until } from './machines-harness.js';
import { GB, later, setupOf } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';
import { npm, vmHere } from './vm-harness.js';

/** A workspace is made like it was before a question, and that can be undone. */

const countOf = (at: Moments, what: string): number => at.place.asked.filter((one) => one === what).length;
const noteOf = (at: Moments, threadId: string): string | null => read(at.work(threadId));

interface Shop {
  threadId: string;
  id: string;
  /** What was written after nothing, after "first", after "second". */
  messages: string[];
  states: string[];
}
/** It has "third" in it. Kept are "first" and "second", and the answers say so. Asleep, without a program. */
async function shop(at: Moments): Promise<Shop> {
  const one = await asleep(at, 'first');
  const messages = [answerOf(one.id, 'first')];
  const states: string[] = [];
  for (const text of ['second', 'third']) {
    states.push(await save(at, one.id));
    messages.push(change(at, one, text));
  }
  at.clock.at += MINUTE;
  return { ...one, messages, states };
}
const allOf = (at: Moments, { id }: { id: string }) => ({
  row: at.db.get('SELECT * FROM machines WHERE id = ?', id),
  files: at.store.filesIn(id), results: at.store.seenResults(id),
  answers: at.db.all('SELECT message_id, taken_back_at FROM machine_answers ORDER BY rowid'),
});
const takenBack = (at: Moments): string[] =>
  at.db.all<{ id: string }>('SELECT message_id AS id FROM machine_answers WHERE taken_back_at IS NOT NULL ORDER BY rowid').map(({ id }) => id);

describe('going back', { timeout: 60_000 }, () => {
  it('to before a question, with real answers, and the next question finds it like that', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    await at.ask({ threadId, does: write('note.txt', 'one') });
    const second = await at.ask({ threadId, does: write('note.txt', 'two') });
    const third = await at.ask({ threadId, agents: ['claude', 'grok'], does: write('note.txt', 'three') });
    const id = at.idOf(threadId);
    expect(at.states.takes(id, second.before!)).toEqual({ answers: 3, steps: 3 });
    const { at: when } = await at.holder.goBack(id, { to: second.messageId });
    expect(when).toBe(at.db.get<{ at: number }>('SELECT started_at AS at FROM machine_answers WHERE message_id = ?', second.messageId)!.at);
    expect(noteOf(at, threadId)).toBe('one');
    expect(await at.areOn()).toEqual([]);
    expect(await at.isTidy()).toBe(true);
    expect(takenBack(at)).toEqual([second.messageId, ...third.messageIds]);
    const wentBackAt = at.clock.now();
    expect(at.states.now(id)).toMatchObject({ same: second.before, wentBackAt });
    // It is kept already, so the next question does not wait, and it leads back to the same moment.
    at.place.asked.length = 0;
    const fourth = await at.ask({ threadId, does: write('note.txt', 'four') });
    expect(fourth).toMatchObject({ before: second.before, found: 'asleep' });
    expect(at.place.asked).toEqual(['wake', 'line']);
    // Undo: what came since is taken back, and what was taken back counts again.
    expect(await at.holder.goBack(id, { undo: true })).toEqual({ at: wentBackAt });
    expect(noteOf(at, threadId)).toBe('three');
    expect(takenBack(at)).toEqual([fourth.messageId]);
  });

  it('brings everything back that the app knew then, and Undo everything of now', async () => {
    const at = moments();
    const one = await asleep(at, 'first');
    const mark = (nr: number): ProjectMark => ({ project: 'p1', name: 'shop', path: '/shop', nr, inside: 'shop', putAt: 5, unseen: [], leaves: [] });
    at.store.putIn(one.id, 'g_1', 'photo.jpg');
    at.store.sawResults(one.id, [{ name: 'page.html', bytes: 7, changedAt: 3, digest: 'd' }, { name: 'big.zip', bytes: 9, changedAt: 4, digest: null }]);
    at.project.mark = mark(1);
    await save(at, one.id);
    const { madeAt } = at.store.get(one.id)!;
    const to = change(at, one, 'second');
    const small: MachineSize = { ...SIZE, processors: 1 };
    // As after a loss: another machine, with something else in it.
    at.db.run('UPDATE machines SET size_json = ?, made_at = made_at + 5, sent_bytes = 70 WHERE id = ?', JSON.stringify(small), one.id);
    at.store.putIn(one.id, 'g_2', 'letter.pdf');
    at.store.sawResults(one.id, [{ name: 'page.html', bytes: 8, changedAt: 9, digest: 'e' }]);
    at.project.mark = mark(2);
    const before = allOf(at, one);

    await at.holder.goBack(one.id, { to });
    expect(at.store.get(one.id)).toMatchObject({ size: SIZE, madeAt, sentBytes: 70 });
    expect(at.store.filesIn(one.id)).toEqual(new Map([['g_1', 'photo.jpg']]));
    expect([...at.store.seenResults(one.id).values()].sort((a, b) => a.bytes - b.bytes)).toEqual([
      { name: 'page.html', bytes: 7, changedAt: 3, digest: 'd' }, { name: 'big.zip', bytes: 9, changedAt: 4, digest: null },
    ]);
    expect(at.project.backTo).toEqual([[one.threadId, mark(1), madeAt]]);
    expect(at.states.now(one.id)).toMatchObject({ lastAnswer: answerOf(one.id, 'first') });

    at.clock.at += MINUTE;
    await at.holder.goBack(one.id, { undo: true });
    expect(noteOf(at, one.threadId)).toBe('second');
    expect(at.project.backTo.at(-1)).toEqual([one.threadId, mark(2), madeAt + 5]);
    const after = allOf(at, one);
    expect({ files: after.files, results: after.results, answers: after.answers }).toEqual({ files: before.files, results: before.results, answers: before.answers });
    expect(at.store.get(one.id)).toMatchObject({ madeAt: madeAt + 5, sentBytes: 70 });
    // Nothing was done in between, so it is as if nobody had gone back.
    expect(at.states.now(one.id)).toMatchObject({ undo: null, wentBackAt: null, lastAnswer: answerOf(one.id, 'second') });
    await expect(at.holder.goBack(one.id, { undo: true })).rejects.toThrow(NOT_BACK.gone);
  });

  it('to the beginning makes no machine, and Undo works after another question as well', async () => {
    const at = moments();
    const { threadId, id, messages } = await shop(at);
    at.db.run('UPDATE machines SET sent_bytes = 70 WHERE id = ?', id);
    await at.holder.goBack(id, { to: messages[0]! });
    expect(at.store.get(id)).toMatchObject({ ref: null, size: null, bytes: 0, sentBytes: 70 });
    expect(await at.place.list()).toEqual([]);
    expect(takenBack(at)).toEqual(messages);
    expect(at.project.backTo.at(-1)).toMatchObject([threadId, null, expect.any(Number)]);
    // There at once again, or once more to where it already is: nothing happens.
    expect(countOf(at, 'back')).toBe(0);
    const asked = await at.ask({ threadId, does: write('new.txt', 'new') });
    expect(asked).toMatchObject({ before: 'empty', found: 'lost' });
    expect(at.store.get(id)!.sentBytes).toBe(70);
    await at.holder.goBack(id, { undo: true });
    expect([noteOf(at, threadId), read(at.work(threadId), 'new.txt')]).toEqual(['third', null]);
    expect(takenBack(at)).toEqual([asked.messageId]);
    // Something was done in between, so that can be brought back too.
    await at.holder.goBack(id, { undo: true });
    expect([noteOf(at, threadId), read(at.work(threadId), 'new.txt')]).toEqual([null, 'new']);
    expect(await at.isTidy()).toBe(true);
  });

  it('to the beginning and back without a question in between leaves no trace', async () => {
    const at = moments();
    const one = await shop(at);
    const before = allOf(at, one);
    await at.holder.goBack(one.id, { to: one.messages[0]! });
    await at.holder.goBack(one.id, { undo: true });
    expect(noteOf(at, one.threadId)).toBe('third');
    expect(allOf(at, one).answers).toEqual(before.answers);
    expect(at.states.now(one.id)).toMatchObject({ undo: null, wentBackAt: null });
  });

  it('twice, and then the first one still says when', async () => {
    const at = moments();
    const { id, messages } = await shop(at);
    await at.holder.goBack(id, { to: messages[2]! });
    const first = at.clock.now();
    at.clock.at += MINUTE;
    await at.holder.goBack(id, { to: messages[1]! });
    at.clock.at += MINUTE;
    await at.holder.goBack(id, { undo: true });
    expect(takenBack(at)).toEqual([messages[2]]);
    expect(at.states.now(id)).toMatchObject({ undo: null, wentBackAt: first });
  });

  it('also when the workspace was lost meanwhile, because the moments stay', async () => {
    const at = moments();
    const { threadId, id, messages } = await shop(at);
    await at.place.remove(at.store.get(id)!.ref!);
    await at.holder.goBack(id, { to: messages[2]! });
    expect(noteOf(at, threadId)).toBe('second');
    expect(at.states.now(id)).toMatchObject({ undo: 'empty' });
  });
});

describe('it is refused, and nothing changes', { timeout: 60_000 }, () => {
  it('to what is not of this workspace, was never kept, was made up, or is over', async () => {
    const at = moments();
    const one = await shop(at);
    const other = await shop({ ...at, thread: () => at.thread('Other') });
    const mine = allOf(at, one);
    const answer = (messageId: string, before: string | null): string => {
      at.store.answerBegins({ messageId, threadId: one.threadId, runId: messageId, machineId: one.id, agent: 'claude', before }, at.clock.now());
      return messageId;
    };
    for (const [messageId, before] of [['theirs', other.states[0]!], ['theirs-empty', 'empty']] as const) {
      at.store.answerBegins({ messageId, threadId: other.threadId, runId: messageId, machineId: other.id, agent: 'claude', before }, at.clock.now());
    }
    const wrong = [
      'theirs', 'theirs-empty', 'nobody', answer('not-mine', other.states[0]!), answer('made-up', `${one.id}-s0000000f`), answer('unknown', null),
      answer('no-room', 'no_room'), answer('too-large', 'too_large'), answer('failed', 'failed'),
    ];
    for (const to of wrong) await expect(at.holder.goBack(one.id, { to }), to).rejects.toMatchObject({ message: NOT_BACK.gone, status: 409 });
    await expect(at.holder.goBack(one.id, { undo: true })).rejects.toThrow(NOT_BACK.gone);
    // The machine was made after this question, so what was empty then was another one.
    expect(at.states.target(one.id, { to: one.messages[0]! })).toMatchObject({ state: 'empty' });
    at.db.run('UPDATE machines SET made_at = ? WHERE id = ?', at.clock.now(), one.id);
    await expect(at.holder.goBack(one.id, { to: one.messages[0]! })).rejects.toThrow(NOT_BACK.gone);
    expect(allOf(at, one).row).toMatchObject({ ref: (mine.row as { ref: string }).ref });
    expect(countOf(at, 'back')).toBe(0);
    expect(takenBack(at)).toEqual([]);
  });

  it('to a moment that made room for another workspace, or that was taken back', async () => {
    const at = moments();
    const { id, messages, states } = await shop(at);
    const other = await asleep(at, 'other');
    at.db.run('UPDATE machine_states SET bytes = ?', 10 * GB);
    // 20 GB in it and 20 GB in its states: one of them goes for the state of the other one.
    at.store.measured(id, 20 * GB - 1);
    at.place.sizes.set(at.store.get(id)!.ref!, 20 * GB - 1);
    at.place.sizes.set(at.store.get(other.id)!.ref!, 1 * GB);
    await save(at, other.id);
    expect(at.states.get(states[0]!)).toBeNull();
    await expect(at.holder.goBack(id, { to: messages[1]! })).rejects.toThrow(NOT_BACK.gone);
    at.place.sizes.clear();
    await at.holder.goBack(id, { to: messages[2]! });
    await expect(at.holder.goBack(id, { to: messages[2]! })).rejects.toThrow(NOT_BACK.gone);
  });

  it('while an answer is written, here or elsewhere, and that one goes on', async () => {
    const at = moments();
    const one = await shop(at);
    const before = allOf(at, one);
    const other = at.thread('Other');
    const elsewhere = await at.take(other);
    await elsewhere.wake();
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toMatchObject({ message: NOT_BACK.other, problem: 'machine_in_use' });
    expect(elsewhere.signal.aborted).toBe(false);
    expect(at.holder.stateOf(elsewhere.machineId)).toBe('working');
    await elsewhere.release();
    const here = await at.take(one.threadId);
    // The owner hears that at once, also while something else takes its time.
    const takesTime = (): (() => void) => {
      let end: () => void = () => {};
      const isOver = new Promise<void>((resolve) => (end = resolve));
      void at.holder.inRow(() => isOver);
      return end;
    };
    const first = takesTime();
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toThrow(NOT_BACK.answers);
    first();
    await here.release();
    // One that comes between the tap and its turn counts too.
    const second = takesTime();
    const going = expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toThrow(NOT_BACK.answers);
    const hold = await at.take(one.threadId);
    second();
    await going;
    await hold.release();
    expect(allOf(at, one).answers).toEqual(before.answers);
    expect(countOf(at, 'back')).toBe(0);
  });

  it.each<[string, (at: Moments, threadId: string) => void, object]>([
    ['the wall is not looked at', () => {}, { why: 'closed', message: 'Look at it on your Mac.' }],
    ['workspaces are switched off', (at) => void lowerSetup(at.db, { isOn: false }), { why: 'taken' }],
    ['the workspace of the conversation is switched off', (at, threadId) => at.store.switchThread(threadId, { isOn: false, knowsYou: false }), { message: NOT_BACK.off }],
    ['the Mac is nearly full', (at) => void (at.free = 1 * GB), { why: 'mac_full' }],
  ])('while %s, and no machine is made for it', async (what, happens, why) => {
    const at = moments(what.startsWith('the wall') ? { mayWake: async () => 'Look at it on your Mac.' } : {});
    const one = await shop(at);
    const before = allOf(at, one);
    happens(at, one.threadId);
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toMatchObject(why);
    expect(countOf(at, 'back') + countOf(at, 'make')).toBe(1);
    expect(allOf(at, one)).toEqual(before);
  });

  it('when how it is now cannot be kept, or there is no room for what was', async () => {
    const at = moments();
    const one = await shop(at);
    const { ref } = at.store.get(one.id)!;
    const go = () => at.holder.goBack(one.id, { to: one.messages[1]! });
    at.place.sizes.set(ref!, MACHINE_LIMITS.stateBytes + 1);
    await expect(go()).rejects.toThrow(NOT_BACK.tooLarge);
    at.place.sizes.set(ref!, 2 * GB);
    at.free = 6 * GB;
    // The one that it is about could make room, but it is never the one that goes.
    const [target] = one.states;
    at.db.run('UPDATE machine_states SET bytes = ? WHERE id = ?', 5 * GB, target!);
    await expect(go()).rejects.toThrow(NOT_BACK.noRoom);
    expect(at.states.get(target!)).not.toBeNull();
    at.free = 4 * GB;
    await expect(go()).rejects.toMatchObject({ why: 'mac_full' });
    expect(at.states.get(target!)).not.toBeNull();
    at.free = 100 * GB;
    at.instead.save = async () => Promise.reject(new Error('it broke'));
    await expect(go()).rejects.toThrow(NOT_BACK.failed);
    // It failed a moment ago. The owner asked for it, so it is tried all the same.
    delete at.instead.save;
    await at.holder.inRow(() => at.states.save(one.id, NEVER, { isAsked: true }));
    // How it is now is kept already. What was needs its own room.
    at.db.run('UPDATE machine_states SET bytes = ? WHERE id = ?', 96 * GB, target!);
    await expect(go()).rejects.toThrow(NOT_BACK.noRoom);
    expect(at.states.get(target!)).not.toBeNull();
    expect(countOf(at, 'back')).toBe(0);
    expect([noteOf(at, one.threadId), at.store.get(one.id)!.ref]).toEqual(['third', ref]);
    expect(takenBack(at)).toEqual([]);
  });

  it('for lack of room, and then nothing that was kept is gone, here or elsewhere', async () => {
    const at = moments();
    const [one, other] = [await shop(at), await shop(at)];
    const [target] = one.states;
    at.db.run('UPDATE machine_states SET bytes = ?', 2 * GB);
    at.place.sizes.set(at.store.get(one.id)!.ref!, 1 * GB);
    at.store.measured(one.id, 1 * GB);
    const kept = (): string[] => at.states.list().map(({ id }) => id).sort();
    const before = [allOf(at, one), allOf(at, other), kept()];
    // Too little to begin, for how it is now, and for how it was then.
    for (const [free, bytes, why] of [[4, 2, { why: 'mac_full' }], [5.5, 0, { message: NOT_BACK.noRoom }], [7, 6, { message: NOT_BACK.noRoom }]] as const) {
      at.free = free * GB;
      at.db.run('UPDATE machine_states SET bytes = ? WHERE id = ?', bytes * GB, target!);
      await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toMatchObject(why);
      expect([allOf(at, one), allOf(at, other), kept()]).toEqual(before);
    }
  });

  it('when it was kept with an older version, or the program does not know it any more', async () => {
    const at = moments();
    const one = await shop(at);
    at.instead.look = async () => Promise.reject(new PlaceTrouble('old_rules', 'older'));
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toThrow(NOT_BACK.older);
    delete at.instead.look;
    expect(countOf(at, 'save')).toBe(2);
    await at.place.states!.drop(one.states[0]!);
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toThrow(NOT_BACK.gone);
    expect(at.states.get(one.states[0]!)).toBeNull();
  });
});

describe('the machine changes only when all is well', { timeout: 60_000 }, () => {
  it('and not while the old one is still on, because nobody could switch it off', async () => {
    const at = moments();
    const one = await shop(at);
    await save(at, one.id);
    await at.ask({ threadId: one.threadId });
    const { ref } = at.store.get(one.id)!;
    at.place.stuck.add(ref!);
    later(() => at.place.stuck.clear());
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toThrow(NOT_BACK.failed);
    expect(countOf(at, 'back')).toBe(0);
    expect((await at.place.list()).map((there) => there.ref)).toEqual([ref]);
  });

  it('and the new one goes when anything about it is wrong', async () => {
    const at = moments();
    const one = await shop(at);
    const { ref } = at.store.get(one.id)!;
    // It says that it did not work, and has left one.
    at.instead.back = async (o) => {
      await at.place.states!.back(o);
      throw new PlaceTrouble('does_not_start', 'not as it was asked for');
    };
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toThrow(NOT_BACK.failed);
    expect((await at.place.list()).map((there) => there.ref)).toEqual([ref]);
    expect(noteOf(at, one.threadId)).toBe('third');
    expect(await at.isTidy()).toBe(true);
    expect((await at.ask({ threadId: one.threadId })).found).toBe('asleep');
  });

  it.each<[string, (at: Moments, id: string) => Promise<void>, string]>([
    ['a stop', (at, id) => at.holder.stop(id), 'stopped'],
    ['the end of the app', (at) => at.holder.end(), 'app'],
  ])('and %s in the middle of it ends it', async (_what, happens, why) => {
    const at = moments();
    const one = await shop(at);
    const { ref } = at.store.get(one.id)!;
    let isEnding: Promise<void> = Promise.resolve();
    at.instead.back = async (o) => {
      const fresh = await at.place.states!.back({ ...o, signal: undefined });
      isEnding = happens(at, one.id);
      return fresh;
    };
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toMatchObject({ why });
    await isEnding;
    expect((await at.place.list()).map((there) => there.ref)).toEqual([ref]);
    expect(at.states.now(one.id)!.wentBackAt).toBeNull();
  });

  it('and nothing comes of it when workspaces were switched off on the Mac meanwhile', async () => {
    const at = moments();
    const one = await shop(at);
    const { ref } = at.store.get(one.id)!;
    at.instead.back = async (o) => {
      const fresh = await at.place.states!.back(o);
      lowerSetup(at.db, { isOn: false });
      return fresh;
    };
    await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toMatchObject({ why: 'taken' });
    expect((await at.place.list()).map((there) => there.ref)).toEqual([ref]);
  });

  it('and one that was deleted on the Mac meanwhile does not come back, nor one whose place another one has taken', async () => {
    for (const isForgotten of [true, false]) {
      const at = moments();
      const one = await shop(at);
      const { ref } = at.store.get(one.id)!;
      let now = '';
      at.instead.back = async (o) => {
        const fresh = await at.place.states!.back(o);
        await at.place.remove(ref!);
        if (isForgotten) at.store.forget(one.id);
        else at.store.made(one.id, (now = await at.place.make({ id: `${one.id}-other`, size: SIZE })), SIZE, at.clock.now());
        return fresh;
      };
      await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toThrow(NOT_BACK.failed);
      expect((await at.place.list()).map((there) => there.ref)).toEqual(isForgotten ? [] : [now]);
      expect(at.store.get(one.id)?.ref).toBe(isForgotten ? undefined : now);
    }
  });

  it('two taps are one, and a question that comes meanwhile waits and finds it as it was', async () => {
    const at = moments();
    const one = await shop(at);
    const to = { to: one.messages[1]! };
    const both = [at.holder.goBack(one.id, to), at.holder.goBack(one.id, { ...to })];
    await until(() => at.place.asked.includes('look'));
    const asked = at.ask({ threadId: one.threadId });
    expect(new Set((await Promise.all(both)).map((went) => went.at)).size).toBe(1);
    expect(countOf(at, 'back')).toBe(1);
    expect(await asked).toMatchObject({ before: one.states[0], found: 'asleep' });
    expect(noteOf(at, one.threadId)).toBe('first');
  });

  it('the oldest of five can be the one, and it stays', async () => {
    const at = moments();
    const one = await asleep(at, '0');
    const messages: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      await save(at, one.id);
      messages.push(change(at, one, String(i)));
    }
    const oldest = at.states.list().at(-1)!;
    await at.holder.goBack(one.id, { to: messages[0]! });
    expect(noteOf(at, one.threadId)).toBe('0');
    // All five, and the one for Undo beside them.
    expect(at.states.list()).toHaveLength(6);
    expect(at.states.now(one.id)!.same).toBe(oldest.id);
    await at.holder.goBack(one.id, { undo: true });
    expect(noteOf(at, one.threadId)).toBe('5');
  });

  it('all five that are kept can be gone back to', async () => {
    const at = moments();
    const one = await asleep(at, '0');
    const messages: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      await save(at, one.id);
      messages.push(change(at, one, String(i)));
    }
    await expect(at.holder.goBack(one.id, { to: messages[0]! })).rejects.toThrow(NOT_BACK.gone);
    for (const i of [6, 5, 4, 3, 2]) {
      at.clock.at += MINUTE;
      await at.holder.goBack(one.id, { to: messages[i - 1]! });
      expect(noteOf(at, one.threadId)).toBe(String(i - 1));
    }
  });
});

describe('when the app ends in the middle of it', { timeout: 120_000 }, () => {
  const COUNTED = ['list', 'off', 'remove', 'make', 'bytes', 'settings'] as const;
  const OF_STATES: (keyof PlaceStates)[] = ['save', 'look', 'back', 'drop', 'list', 'bytes', 'sweep'];

  /** From the command with this number on the app is gone. `isDone`: that one still came to its end, and nobody heard of it. */
  function endsAt(at: Moments, nr: number, isDone: boolean): { count: () => number; isOver: Promise<void>; startAgain: () => void } {
    let count = 0;
    let over: () => void = () => {};
    const isOver = new Promise<void>((resolve) => (over = resolve));
    const counted = (what: (...args: never[]) => Promise<unknown>) => async (...args: never[]): Promise<unknown> => {
      count += 1;
      if (count < nr) return what(...args);
      if (count === nr && isDone) await what(...args);
      over();
      return new Promise(() => {});
    };
    const place = at.place as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
    const before = Object.fromEntries(COUNTED.map((name) => [name, place[name]!]));
    for (const name of COUNTED) place[name] = counted(place[name]!);
    const instead = at.instead as Record<string, unknown>;
    for (const name of OF_STATES) instead[name] = counted(at.place.states![name] as (...args: never[]) => Promise<unknown>);
    return {
      count: () => count, isOver,
      startAgain: () => {
        Object.assign(place, before);
        for (const name of OF_STATES) delete instead[name];
      },
    };
  }

  /** The second one was kept so long ago that it goes too, at the end. */
  async function shopWithOld(at: Moments): Promise<Shop> {
    const one = await shop(at);
    at.db.run('UPDATE machine_states SET saved_at = 1, bytes = 1 WHERE id = ?', one.states[1]!);
    at.db.run('UPDATE machine_answers SET started_at = 1 WHERE before_state = ?', one.states[1]!);
    return one;
  }
  type Go = (at: Moments, one: Shop) => Promise<unknown>;
  const GOING: [string, Go, string | null][] = [
    ['going back', (at, one) => at.holder.goBack(one.id, { to: one.messages[1]! }), 'first'],
    ['going back to the beginning', (at, one) => at.holder.goBack(one.id, { to: one.messages[0]! }), null],
  ];
  it.each(GOING)('%s, whenever that is: one right machine is there afterwards, and nothing unknown', async (_what, go, goal) => {
    // What it takes when nothing ends it.
    const whole = moments();
    const counting = endsAt(whole, Infinity, false);
    await go(whole, await shopWithOld(whole));
    expect(whole.place.asked).toContain('drop');
    const commands = counting.count();
    counting.startAgain();
    expect(commands).toBeGreaterThan(8);

    let changed = 0;
    for (let nr = 1; nr <= commands; nr += 1) {
      for (const isDone of [false, true]) {
        const at = moments();
        const one = await shopWithOld(at);
        const end = endsAt(at, nr, isDone);
        // The counting begins with the way back here, so the last numbers are never reached.
        const isThrough = await Promise.race([go(at, one).then(() => true), end.isOver.then(() => false)]);
        end.startAgain();
        if (isThrough) continue;
        const next = await at.startAgain();
        const where = `${nr} ${isDone}`;
        expect(await next.isTidy(), where).toBe(true);
        const hasGone = next.states.now(one.id)!.wentBackAt !== null;
        const noteNow = (): string | null => (next.store.get(one.id)!.ref === null ? null : noteOf(next, one.threadId));
        expect(noteNow(), where).toBe(hasGone ? goal : 'third');
        expect(next.states.now(one.id)!.same !== null || !hasGone, where).toBe(true);
        if (hasGone) changed += 1;
        else await go(next, one);
        expect(noteNow(), where).toBe(goal);
        await next.holder.goBack(one.id, { undo: true });
        expect(noteNow(), where).toBe('third');
        expect(await next.isTidy(), where).toBe(true);
      }
    }
    expect(changed).toBeGreaterThan(0);
  });

  it('with the real driver a machine that is on and a half state are left, and both go', async () => {
    await npm();
    const vm = vmHere();
    await vm.place.prepare();
    const at = moments();
    const setup = setupOf(at)!;
    const threadId = at.thread('The shop');
    const { id } = at.store.claim(threadId, setup.tag, 1);
    const ref = await vm.place.make({ id, size: SIZE });
    at.store.made(id, ref, SIZE, 1);
    const [good, half] = [`${id}-s00000001`, `${id}-s00000002`];
    await vm.place.states!.save(ref, good, NEVER);
    vm.goesWrong({ 'snap create': { hang: 1 }, create: { late: 1 } });
    const end = new AbortController();
    const all = [vm.place.states!.save(ref, half, end.signal), vm.place.states!.back({ id, state: good, size: SIZE, signal: end.signal })];
    const ended = Promise.allSettled(all);
    later(async () => (end.abort(), ended));
    const snapshots = `${vm.dir}/m/snapshots`;
    await until(() => Object.keys(JSON.parse(fs.readFileSync(`${vm.dir}/m/machines.json`, 'utf8')) as object).length === 2 && fs.existsSync(`${snapshots}/vm-${half}`));
    const next = vm.another();
    expect((await next.list()).filter(({ isOn }) => isOn)).toHaveLength(1);
    await tidyMachines({ place: next, store: at.store, setup, logger: at.logger });
    expect(await next.list()).toEqual([{ ref, isOn: false }]);
    end.abort(new Error('It is over.'));
    await ended;
    const left = fs.readdirSync(snapshots).filter((name) => name.startsWith('.capture-') || name === `vm-${half}`);
    expect(left).toHaveLength(2);
    await next.states!.sweep(setup.tag);
    expect(fs.readdirSync(snapshots).filter((name) => left.includes(name))).toEqual([]);
    expect(await next.states!.list()).toEqual([good]);
  });
});

describe('nobody goes back but the owner', { timeout: 60_000 }, () => {
  it('not after a stop, a crash of the machine, a full Mac, the end of the app, or a second try', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    await at.ask({ threadId, does: write('note.txt', 'one') });
    const id = at.idOf(threadId);
    const breaks: ((runId: string) => Promise<unknown>)[] = [
      () => at.holder.stop(id),
      async () => {
        at.free = 1 * GB;
        await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
        at.free = 100 * GB;
      },
      async () => {
        const helper = at.holder.lineOf(id)!.line;
        await helper.close();
        await until(() => helper.ended !== null);
        await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
      },
    ];
    for (const [i, happens] of breaks.entries()) {
      const hold = await at.take(threadId, { runId: `r${i}` });
      const { folders } = await hold.wake();
      at.store.touched(id);
      write('note.txt', `begun ${i}`)(folders.work);
      await happens(`r${i}`);
      expect(hold.signal.aborted, String(i)).toBe(true);
      expect(noteOf(at, threadId)).toBe(`begun ${i}`);
      await hold.release();
    }
    await at.ask({ threadId, runId: 'r2', does: write('note.txt', 'again') });
    await at.holder.end();
    const next = await at.startAgain();
    expect(noteOf(next, threadId)).toBe('again');
    expect(countOf(at, 'back')).toBe(0);
  });
});

describe('with the workspace go its moments', { timeout: 60_000 }, () => {
  it.each([true, false])('and every machine that holds its name (fresh: %s)', async (isFresh) => {
    const at = moments();
    const one = await shop(at);
    const other = await asleep(at, 'other');
    const theirs = await save(at, other.id);
    // As when the app ended in the middle of going back.
    await at.place.states!.back({ id: one.id, state: one.states[0]!, size: SIZE });
    const dropped: string[] = [];
    at.instead.drop = async (state) => (dropped.push(state), at.place.states!.drop(state));
    await at.holder.remove(one.id, { isFresh });
    expect(dropped).toEqual([...one.states].reverse());
    expect((await at.place.list()).map(({ ref }) => ref)).toEqual([at.store.get(other.id)!.ref]);
    expect(await at.place.states!.list()).toEqual([theirs]);
    expect(at.store.get(one.id)?.ref).toBe(isFresh ? null : undefined);
    if (isFresh) await expect(at.holder.goBack(one.id, { to: one.messages[1]! })).rejects.toThrow(NOT_BACK.gone);
  });

  it('it is still there when one of them cannot be deleted, and then it can be tried again', async () => {
    const at = moments();
    const one = await shop(at);
    at.instead.drop = async () => Promise.reject(new Error('it is stuck'));
    await expect(at.holder.remove(one.id)).rejects.toThrow('could not be deleted');
    expect(at.store.get(one.id)).not.toBeNull();
    delete at.instead.drop;
    await at.holder.remove(one.id);
    expect(await at.place.states!.list()).toEqual([]);
    expect(await at.place.list()).toEqual([]);
  });
});

describe('the one that a row means', { timeout: 60_000 }, () => {
  it('is found under its other name after a restore, with everything in it', async () => {
    const at = moments();
    const one = await shop(at);
    const old = at.store.get(one.id)!.ref!;
    await at.holder.goBack(one.id, { to: one.messages[2]! });
    // The backup is from before that.
    at.db.run('UPDATE machines SET ref = ? WHERE id = ?', old, one.id);
    const asked = await at.ask({ threadId: one.threadId });
    expect(asked.found).toBe('asleep');
    expect(noteOf(at, one.threadId)).toBe('second');
    expect(asked.before).not.toBe(one.states[1]);
    expect(await at.isTidy()).toBe(true);
  });

  it('is the only one that stays, also when the other one is on', async () => {
    const at = moments();
    const one = await shop(at);
    const left = await at.place.states!.back({ id: one.id, state: one.states[0]!, size: SIZE });
    await at.place.wake(left);
    await at.ask({ threadId: one.threadId });
    expect((await at.place.list()).map(({ ref }) => ref)).toEqual([at.store.get(one.id)!.ref]);
    expect(noteOf(at, one.threadId)).toBe('third');
  });
});
