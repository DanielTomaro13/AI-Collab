import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pretendPlace } from '../src/server/machines/places/pretend.js';
import { otherName } from '../src/server/machines/states.js';
import { lowerSetup } from '../src/server/machines/setup.js';
import { MACHINE_LIMITS } from '../src/shared/machines.js';
import { answerOf, asleep, change, DAY, MINUTE, moments, NEVER, read, save, write, type Moments } from './machine-moments.js';
import { tempDir, until } from './machines-harness.js';
import { GB } from './machines-holding.js';
import { MADE_UP, SIZE } from './machines-made-up.js';

/** When a workspace is kept as it is, for how long, and what goes when there is too little room. */

const countOf = (at: Moments, what: string): number => at.place.asked.filter((one) => one === what).length;

describe('the pretend place', () => {
  const ONE = 'a1-s00000001';
  async function withOne() {
    const dir = tempDir();
    const place = pretendPlace({ dir, config: MADE_UP });
    const ref = await place.make({ id: 'a1', size: SIZE });
    return { dir, place, states: place.states!, ref, work: place.folders(ref).work };
  }

  it('copies the folder, with links and rights as they are, and makes a new machine from it', async () => {
    const { dir, place, states, ref, work } = await withOne();
    write('note.txt', 'first')(work);
    fs.writeFileSync(path.join(work, 'run.sh'), '', { mode: 0o755 });
    fs.symlinkSync('note.txt', path.join(work, 'link'));
    await states.save(ref, ONE, NEVER);
    write('note.txt', 'second')(work);
    expect(await states.bytes(ONE)).toBeGreaterThan(5);
    const back = await states.back({ id: 'a1', state: ONE, size: SIZE });
    expect(back).toMatch(/^pretend-a1-b[0-9a-f]{8}$/);
    const then = place.folders(back).work;
    expect([read(then), read(work)]).toEqual(['first', 'second']);
    expect(fs.statSync(path.join(then, 'run.sh')).mode & 0o777).toBe(0o755);
    expect(fs.readlinkSync(path.join(then, 'link'))).toBe('note.txt');
    expect(await place.settings(back)).toEqual(await place.settings(ref));
    // A state is no machine, and it goes for itself.
    expect((await place.list()).map((one) => one.ref).sort()).toEqual([ref, back].sort());
    expect(await states.list()).toEqual([ONE]);
    await states.drop(ONE);
    await states.drop(ONE);
    expect(await states.list()).toEqual([]);
    expect(read(then)).toBe('first');
    expect(fs.readdirSync(path.join(dir, 'states'))).toEqual([]);
  });

  it('keeps none that is on, and gives back only what is right', async () => {
    const { place, states, ref } = await withOne();
    await place.wake(ref);
    await expect(states.save(ref, ONE, NEVER)).rejects.toThrow('only while it is off');
    await place.off(ref);
    await states.save(ref, ONE, NEVER);
    await expect(states.save(ref, 'b2-s00000001', NEVER)).rejects.toThrow('no state of that workspace');
    await expect(states.back({ id: 'b2', state: ONE, size: SIZE })).rejects.toThrow('no state of that workspace');
    await expect(states.back({ id: 'a1', state: '../a1-s00000001', size: SIZE })).rejects.toThrow('no state of a workspace');
    await expect(states.back({ id: 'a1', state: 'a1-s0000000f', size: SIZE })).rejects.toMatchObject({ why: 'gone' });
    await expect(states.back({ id: 'a1', state: ONE, size: { ...SIZE, diskGb: 40 } })).rejects.toThrow('not as large');
    expect(await place.list()).toHaveLength(1);
  });

  it('leaves nothing when it is ended in the middle, and tidies up what an ended app has left', async () => {
    const { dir, place, states, ref, work } = await withOne();
    for (let i = 0; i < 200; i += 1) write(`${i}`, 'x')(work);
    const ended = async (what: (signal: AbortSignal) => Promise<unknown>): Promise<void> => {
      const stop = new AbortController();
      const going = expect(what(stop.signal)).rejects.toThrow('It was stopped.');
      await until(() => fs.existsSync(path.join(dir, 'states')) && fs.readdirSync(path.join(dir, 'states')).some((name) => name.includes('.part')));
      stop.abort(new Error('It was stopped.'));
      await going;
    };
    await ended((signal) => states.save(ref, ONE, signal));
    expect(fs.readdirSync(path.join(dir, 'states'))).toEqual([]);
    await states.save(ref, ONE, NEVER);
    await ended((signal) => states.back({ id: 'a1', state: ONE, size: SIZE, signal }));
    expect(await place.list()).toHaveLength(1);
    for (const name of [`${ONE}.part0a`, 'b2-s00000001.part0a']) fs.mkdirSync(path.join(dir, 'states', name));
    await states.sweep('a1');
    expect(fs.readdirSync(path.join(dir, 'states')).sort()).toEqual([ONE, 'b2-s00000001.part0a']);
  });
});

describe('a workspace is kept as it is', { timeout: 60_000 }, () => {
  it('before the first answer of a question, when something was done since the last time, and never while it is on', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    const first = await at.ask({ threadId, does: write('note.txt', 'one') });
    expect(first).toMatchObject({ before: 'empty', found: 'new' });
    expect(at.place.asked).toEqual(['make', 'wake', 'line']);
    // It is awake and has to go off for it. That is what the next question finds.
    at.place.asked.length = 0;
    const isOn: boolean[] = [];
    at.instead.save = async (ref, state, signal) => {
      isOn.push((await at.place.list()).some((one) => one.isOn));
      return at.place.states!.save(ref, state, signal);
    };
    const second = await at.ask({ threadId, does: write('note.txt', 'two') });
    expect(at.place.asked).toEqual(['off', 'save', 'wake', 'line']);
    expect(second).toMatchObject({ found: 'asleep' });
    const [state] = at.states.list();
    expect(state).toMatchObject({ id: second.before, machineId: at.idOf(threadId), size: SIZE, lastAnswer: first.messageId });
    expect(state!.id).toMatch(new RegExp(`^${at.idOf(threadId)}-s[0-9a-f]{8}$`));
    // Asleep: it is kept then, and the next question does not wait for it.
    await at.sleeps();
    expect(at.states.now(at.idOf(threadId))!.same).toMatch(/-s[0-9a-f]{8}$/);
    at.place.asked.length = 0;
    const third = await at.ask({ threadId });
    expect(at.place.asked).toEqual(['wake', 'line']);
    expect(third.before).not.toBe(second.before);
    expect(at.states.get(third.before!)).toMatchObject({ lastAnswer: second.messageId });
    expect(isOn).toEqual([false, false]);
  });

  it('once, however many answers do nothing there, and once for a question that several answer', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    await at.ask({ threadId, does: write('note.txt', 'one') });
    const before = new Set<string | undefined>();
    for (let i = 0; i < 10; i += 1) before.add((await at.ask({ threadId })).before);
    expect(before.size).toBe(1);
    expect(countOf(at, 'save')).toBe(1);
    const relay = await at.ask({ threadId, agents: ['claude', 'grok', 'antigravity', 'claude', 'grok'], does: write('note.txt', 'relay') });
    expect([...before]).toEqual([relay.before]);
    expect(countOf(at, 'save')).toBe(1);
    const all = at.db.all<{ before: string }>('SELECT before_state AS before FROM machine_answers WHERE run_id = (SELECT run_id FROM machine_answers WHERE message_id = ?)', relay.messageId);
    expect(all.map((one) => one.before)).toEqual(Array(5).fill(relay.before));
    await at.ask({ threadId });
    expect(countOf(at, 'save')).toBe(2);
  });

  it('not once more when it has to be started again in the middle of a question', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    await at.ask({ threadId, does: write('note.txt', 'one') });
    const hold = await at.take(threadId);
    const { before } = await hold.wake();
    at.store.touched(hold.machineId);
    await at.pass(MACHINE_LIMITS.startAgainMs + MINUTE);
    hold.passTo({ messageId: 'm-2', agent: 'grok' });
    expect(await hold.wake()).toMatchObject({ before, found: 'asleep' });
    expect(countOf(at, 'save')).toBe(1);
    await hold.release();
  });

  it('with the look every few seconds in the middle of switching it off', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    const first = await at.ask({ threadId, does: write('note.txt', 'one') });
    const id = at.idOf(threadId);
    const off = at.place.off;
    // It is off already, and the program that did it is not through yet.
    at.place.off = async (ref) => {
      await off(ref);
      at.clock.pass(MACHINE_LIMITS.lookAtSpaceMs);
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const second = await at.ask({ threadId, does: write('note.txt', 'two') });
    expect(second.before).toMatch(/-s[0-9a-f]{8}$/);
    expect(read(at.work(threadId))).toBe('two');
    await at.holder.goBack(id, { to: second.messageId });
    expect(read(at.work(threadId))).toBe('one');
    expect(at.states.now(id)!.same).toBe(second.before);
    expect(first.found).toBe('new');
  });

  it('is not needed for the owner who only looks at the files', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    await at.ask({ threadId, does: write('note.txt', 'one') });
    await at.holder.stop(at.idOf(threadId));
    await at.holder.wakeByOwner(at.idOf(threadId));
    expect(countOf(at, 'save')).toBe(0);
    // The next question is another matter.
    expect((await at.ask({ threadId })).before).toMatch(/-s[0-9a-f]{8}$/);
  });

  it('with everything that the app knows about it then', async () => {
    const at = moments();
    const { threadId, id } = await asleep(at, 'first');
    at.store.putIn(id, 'g_1', 'photo.jpg');
    at.store.sawResults(id, [{ name: 'page.html', bytes: 7, changedAt: 3, digest: 'd' }, { name: 'big.zip', bytes: 9, changedAt: 4, digest: null }]);
    at.project.mark = { project: 'p1', name: 'shop', path: '/shop', nr: 2, inside: 'shop', putAt: 5, unseen: [], leaves: [] };
    const state = await save(at, id);
    expect(at.states.get(state)).toMatchObject({ project: at.project.mark, lastAnswer: answerOf(id, 'first'), madeAt: at.store.get(id)!.madeAt });
    const row = at.db.get<{ files: string; results: string }>('SELECT files_json AS files, results_json AS results FROM machine_states WHERE id = ?', state)!;
    expect(JSON.parse(row.files)).toEqual([['g_1', 'photo.jpg']]);
    expect((JSON.parse(row.results) as unknown[]).sort()).toEqual([['big.zip', 9, 4, null], ['page.html', 7, 3, 'd']]);
    expect(at.states.now(id)!.same).toBe(state);
    at.store.touched(id);
    expect(at.states.now(id)!.same).toBeNull();
    expect(threadId).toBe(at.states.now(id)!.threadId);
  });
});

describe('when it cannot be kept', { timeout: 60_000 }, () => {
  /** It is awake after one answer, and something was done in it. */
  async function awake(o: Parameters<typeof moments>[0] = {}) {
    const at = moments(o);
    const threadId = at.thread('The shop');
    await at.ask({ threadId, does: write('note.txt', 'one') });
    at.place.asked.length = 0;
    const ref = at.store.ofThread(threadId)!.ref!;
    return { at, threadId, ref };
  }

  it('because it does not work or takes too long, the question is answered, and for an hour nobody tries again', async () => {
    const { at, threadId } = await awake({ saveMs: 100 });
    at.instead.save = (_ref, _state, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('ended')), { once: true }));
    expect((await at.ask({ threadId, does: write('note.txt', 'two') })).before).toBe('failed');
    expect(at.place.asked).toEqual(['off', 'save', 'wake', 'line']);
    // It stays on for the next one, because nothing would come of it.
    expect((await at.ask({ threadId })).before).toBe('failed');
    expect(at.place.asked).toHaveLength(4);
    delete at.instead.save;
    at.clock.at += MACHINE_LIMITS.saveAgainMs;
    expect((await at.ask({ threadId })).before).toMatch(/-s[0-9a-f]{8}$/);
  });

  it.each<[string, (at: Moments, ref: string) => void, string]>([
    ['the Mac has too little room', (at) => (at.free = 5 * GB + 1), 'no_room'],
    ['all of them would take too much', (at) => at.place.sizes.set('other', 1) && at.db.run('UPDATE machines SET bytes = ? WHERE id = ?', 39 * GB, elsewhere(at)), 'no_room'],
    ['it is too large', (at, ref) => at.place.sizes.set(ref, MACHINE_LIMITS.stateBytes + 1), 'too_large'],
  ])('because %s, it is not even switched off', async (_what, happens, why) => {
    const { at, threadId, ref } = await awake();
    at.place.sizes.set(ref, 1 * GB);
    happens(at, ref);
    const asked = await at.ask({ threadId });
    expect(asked).toMatchObject({ before: why, found: 'awake' });
    expect(at.place.asked).toEqual([]);
  });

  /** A workspace of another conversation, which takes a lot. */
  function elsewhere(at: Moments): string {
    const other = at.store.claim(at.thread('Other'), at.store.list()[0]!.id.split('-')[0]!, 1);
    return other.id;
  }

  it('a stop in the middle of it ends it, and nothing of it stays', async () => {
    const { at, threadId } = await awake();
    let ended = false;
    at.instead.save = async (ref, state, signal) => {
      await at.place.states!.save(ref, state, NEVER);
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      ended = true;
      throw signal.reason;
    };
    const hold = await at.take(threadId);
    const waking = expect(hold.wake()).rejects.toMatchObject({ why: 'stopped' });
    await until(() => at.place.asked.includes('save'));
    await hold.release({ isStopped: true });
    await waking;
    expect(ended).toBe(true);
    // It was no fault, so the next question tries it at once.
    delete at.instead.save;
    expect((await at.ask({ threadId })).before).toMatch(/-s[0-9a-f]{8}$/);
    expect(await at.isTidy()).toBe(false);
    await at.holder.inRow(() => at.states.clean());
    expect(await at.isTidy()).toBe(true);
  });

  it('a question about another one ends what nobody waits for, and one about the same waits', async () => {
    const { at, threadId } = await awake();
    const other = at.thread('Other');
    let begun = 0;
    let go: () => void = () => {};
    at.instead.save = async (ref, state, signal) => {
      begun += 1;
      await new Promise<void>((resolve, reject) => {
        go = resolve;
        signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
      });
      await at.place.states!.save(ref, state, signal);
    };
    at.clock.pass(6 * MINUTE);
    await until(() => begun === 1);
    expect((await at.ask({ threadId: other })).before).toBe('empty');
    expect(at.states.list()).toEqual([]);
    await at.holder.stop(null);
    // Now the question is about the one that is just being kept.
    await at.holder.wakeByOwner(at.idOf(threadId));
    at.clock.pass(6 * MINUTE);
    await until(() => begun === 2);
    const asked = at.ask({ threadId });
    go();
    expect((await asked).before).toMatch(/-s[0-9a-f]{8}$/);
    expect(begun).toBe(2);
  });

  it('the end of the app does not wait for it', async () => {
    const { at } = await awake({ saveMs: 60 * MINUTE });
    at.instead.save = (_ref, _state, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }));
    at.clock.pass(6 * MINUTE);
    await until(() => at.place.asked.includes('save'));
    await at.holder.end();
    expect(at.states.list()).toEqual([]);
    expect(await at.areOn()).toEqual([]);
  });
});

describe('room', { timeout: 60_000 }, () => {
  /** With so many states, each as large as this, the oldest first. */
  async function withStates(at: Moments, count: number, bytes: number) {
    const one = await asleep(at, 'first');
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(await save(at, one.id));
      change(at, one, `change ${ids.length} of ${one.id}`);
    }
    at.db.run('UPDATE machine_states SET bytes = ? WHERE machine_id = ?', bytes, one.id);
    return { ...one, ids };
  }
  const there = (at: Moments): string[] => at.states.list().map(({ id }) => id);

  it('the newest five stay, by when they were last needed, and what Undo needs stays beside them', async () => {
    const at = moments();
    const one = await withStates(at, 6, 1);
    expect(there(at)).toEqual(one.ids.slice(1).reverse());
    expect(await at.isTidy()).toBe(true);
    // An answer that began from the oldest one makes it count again.
    at.store.answerBegins({ messageId: 'again', threadId: one.threadId, runId: 'again', machineId: one.id, agent: 'claude', before: one.ids[1]! }, at.clock.now());
    at.db.run('UPDATE machines SET undo_state = ? WHERE id = ?', one.ids[3]!, one.id);
    at.clock.at += MINUTE;
    const sixth = await save(at, one.id);
    change(at, one, 'more');
    const seventh = await save(at, one.id);
    expect(there(at).sort()).toEqual([one.ids[1]!, one.ids[3]!, one.ids[4]!, one.ids[5]!, sixth, seventh].sort());
  });

  it('after two weeks none is left, and the bases of the project hear which ones still count', async () => {
    const at = moments();
    at.project.mark = { project: 'p1', name: 'shop', path: '/shop', nr: 1, inside: 'shop', putAt: 5, unseen: [], leaves: [] };
    const one = await withStates(at, 2, 1);
    at.clock.at += MACHINE_LIMITS.stateDays * DAY - MINUTE / 2;
    await at.states.tidy();
    expect(there(at)).toEqual([one.ids[1]]);
    expect(at.project.keep.at(-1)).toEqual([one.threadId, [at.project.mark]]);
    at.clock.at += MINUTE;
    await at.states.tidy();
    expect(there(at)).toEqual([]);
    expect(at.project.keep.at(-1)).toEqual([one.threadId, []]);
    expect(await at.isTidy()).toBe(true);
  });

  it('the oldest of all go first, the one for Undo last, and never one that has to stay', async () => {
    const at = moments();
    const a = await withStates(at, 2, 5 * GB);
    const b = await withStates(at, 2, 5 * GB);
    at.db.run('UPDATE machines SET undo_state = ? WHERE id = ?', a.ids[0]!, a.id);
    // 20 GB are taken. Each one that goes gives its room back.
    at.free = 1 * GB;
    const drop = at.place.states!.drop;
    at.instead.drop = async (state) => (await drop(state), void (at.free += 5 * GB));
    expect(await at.states.makeRoom({ free: 5 * GB, keep: [a.ids[1]!] })).toBeNull();
    expect(there(at)).toEqual([b.ids[1], a.ids[1], a.ids[0]].sort((x, y) => there(at).indexOf(x!) - there(at).indexOf(y!)));
    expect(there(at)).not.toContain(b.ids[0]);
    expect(await at.states.makeRoom({ free: 11 * GB, keep: [a.ids[1]!] })).toBeNull();
    expect(there(at).sort()).toEqual([a.ids[0], a.ids[1]].sort());
    // Nothing goes when all of it would not be enough.
    expect(await at.states.makeRoom({ free: 50 * GB })).toBe('mac_full');
    expect(there(at)).toHaveLength(2);
  });

  it('none goes for another one, and for work it ends when the first gave back next to nothing', async () => {
    const at = moments();
    const a = await withStates(at, 2, 5 * GB);
    const b = await withStates(at, 2, 5 * GB);
    // They share their files with the machines.
    const drop = at.place.states!.drop;
    at.instead.drop = async (state) => (await drop(state), void (at.free += GB / 50));
    at.free = 6 * GB;
    at.place.sizes.set(at.store.get(a.id)!.ref!, 2 * GB);
    expect((await at.ask({ threadId: a.threadId })).before).toBe('no_room');
    expect(there(at)).toHaveLength(4);
    at.free = 1 * GB;
    expect(await at.states.makeRoom({ free: 5 * GB })).toBe('mac_full');
    expect(there(at).sort()).toEqual([a.ids[1], ...b.ids].sort());
  });

  it('of one workspace with its states there are never more than 20 GB', async () => {
    const at = moments();
    const other = await withStates(at, 1, 1 * GB);
    const one = await withStates(at, 3, 4 * GB);
    at.place.sizes.set(at.store.get(one.id)!.ref!, 5 * GB);
    const fourth = await save(at, one.id);
    // 5 in it, 5 for the new one, and 12: the oldest of this one goes, and not the older one of the other.
    expect(there(at).sort()).toEqual([other.ids[0], one.ids[1], one.ids[2], fourth].sort());
  });

  it('states go before work does: a question is answered, and what runs goes on', async () => {
    const at = moments();
    const one = await withStates(at, 2, 5 * GB);
    const drop = at.place.states!.drop;
    at.instead.drop = async (state) => (await drop(state), void (at.free += 5 * GB));
    at.free = 1 * GB;
    const threadId = at.thread('Other');
    const hold = await at.take(threadId);
    // The disk of a new one needs 10 GB free.
    expect((await hold.wake()).found).toBe('new');
    expect(there(at)).toEqual([]);
    const more = await save(at, one.id);
    expect(there(at)).toEqual([more]);
    at.db.run('UPDATE machine_states SET bytes = ?', 5 * GB);
    at.free = 1 * GB;
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(there(at)).toEqual([]);
    expect(at.holder.stateOf(hold.machineId)).toBe('working');
    // Without anything that could go it is as it always was.
    at.free = 1 * GB;
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect((hold.signal.reason as { why?: string }).why).toBe('mac_full');
  });

  it('and of the 40 GB for all of them too', async () => {
    const at = moments();
    await withStates(at, 2, 1 * GB);
    const threadId = at.thread('Other');
    const hold = await at.take(threadId);
    await hold.wake();
    const { ref } = at.store.ofThread(threadId)!;
    at.place.sizes.set(ref!, 38.5 * GB);
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(there(at)).toHaveLength(1);
    expect(at.holder.stateOf(hold.machineId)).toBe('working');
    await hold.release();
    await at.holder.stop(null);
    // Also when one is woken that takes nearly all of it.
    at.place.sizes.set(ref!, 40 * GB);
    at.store.measured(hold.machineId, 40 * GB);
    at.db.run('UPDATE machines SET bytes = 0 WHERE id <> ?', hold.machineId);
    await (await at.take(threadId)).wake();
    expect(there(at)).toEqual([]);
  });
});

describe('tidying up', { timeout: 60_000 }, () => {
  it('takes what no row knows and what is not there, and leaves what belongs to others', async () => {
    const at = moments();
    const one = await asleep(at, 'first');
    const good = await save(at, one.id);
    change(at, one, 'second');
    const lost = await save(at, one.id);
    await at.place.states!.drop(lost);
    const { ref } = at.store.get(one.id)!;
    await at.place.states!.save(ref!, `${one.id}-s0000000a`, NEVER);
    const theirs = await at.place.make({ id: 'ffffffff-b2', size: SIZE });
    await at.place.states!.save(theirs, 'ffffffff-b2-s0000000a', NEVER);
    await at.states.tidy();
    expect((await at.place.states!.list()).sort()).toEqual([good, 'ffffffff-b2-s0000000a'].sort());
    expect(at.states.list().map(({ id }) => id)).toEqual([good]);
    expect(at.states.now(one.id)!.same).toBeNull();
  });

  it('deletes nothing while workspaces are switched off, because an older backup may be there', async () => {
    const at = moments();
    const one = await asleep(at, 'first');
    await save(at, one.id);
    at.db.run('DELETE FROM machine_states');
    at.instead.save = async () => Promise.reject(new Error('it broke'));
    at.store.touched(one.id);
    expect(await save(at, one.id)).toBe('failed');
    lowerSetup(at.db, { isOn: false });
    at.db.run(
      `INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, files_json, results_json) VALUES (?, ?, 1, 1, 1, '{}', '[]', '[]')`,
      `${one.id}-s0000000a`, one.id,
    );
    await at.states.tidy();
    await at.states.clean();
    expect(await at.place.states!.list()).toHaveLength(1);
    expect(at.states.list()).toHaveLength(1);
  });

  it('a row goes before what it leads to, and one that does not go is tried again', async () => {
    const at = moments();
    const one = await asleep(at, 'first');
    const state = await save(at, one.id);
    const rows: (string | undefined)[] = [];
    at.instead.drop = async (id) => {
      rows.push(at.states.get(id)?.id);
      throw new Error('it is stuck');
    };
    await expect(at.states.dropAll(one.id)).rejects.toMatchObject({ why: 'stays_on' });
    expect(rows).toEqual([undefined, undefined]);
    expect(await at.place.states!.list()).toEqual([state]);
    delete at.instead.drop;
    await at.states.dropAll(one.id);
    expect(await at.isTidy()).toBe(true);
  });

  it('knows a machine by its id when a backup has another name for it', () => {
    const ID = 'aaaa-1111';
    expect(otherName({ id: ID, ref: `vm-${ID}` }, [`vm-${ID}-b00000001`, 'vm-aaaa-2222'])).toBe(`vm-${ID}-b00000001`);
    expect(otherName({ id: ID, ref: `vm-${ID}` }, [`vm-${ID}`, `vm-${ID}-b00000001`])).toBeNull();
    expect(otherName({ id: ID, ref: `vm-${ID}` }, [`vm-${ID}-b00000001`, `vm-${ID}-b00000002`])).toBeNull();
    expect(otherName({ id: ID, ref: null }, [`vm-${ID}-b00000001`])).toBeNull();
  });
});
