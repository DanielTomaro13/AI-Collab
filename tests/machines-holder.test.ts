import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { MachineEnded, WithoutMachine } from '../src/server/machines/ended.js';
import { Holder, sizeFor, type Hold, type HolderDeps } from '../src/server/machines/holder.js';
import { lowerSetup, writeSetup, writeWall } from '../src/server/machines/setup.js';
import { MACHINE_LIMITS } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';
import { GB, ground, setupOf, type Ground } from './machines-holding.js';
import { goesOn, isAlive, numbersIn, until } from './machines-harness.js';
import { SIZE } from './machines-made-up.js';

const MINUTE = 60_000;

interface Held extends Ground {
  holder: Holder;
  told: string[];
  wentOff: string[];
  take(threadId: string, o?: { runId?: string; agent?: ProviderId; signal?: AbortSignal }): Promise<Hold>;
  idOf(threadId: string): string;
  /** Lets a look happen that is due, and waits for what follows. */
  pass(ms: number): Promise<void>;
}

function held(o: Partial<HolderDeps> = {}): Held {
  const all = ground();
  const told: string[] = [];
  const wentOff: string[] = [];
  const holder = new Holder({
    place: all.place, store: all.store, clock: all.clock, logger: all.logger, setup: () => setupOf(all),
    freeBytes: () => all.freeBytes(), changed: (ids) => told.push(...ids), wentOff: (id) => wentOff.push(id), ...o,
  });
  return {
    ...all, holder, told, wentOff,
    // Written by tests while they run.
    get free() { return all.free; },
    set free(bytes: number) { all.free = bytes; },
    take: (threadId, { runId = `run-${threadId}`, agent = 'claude', signal = new AbortController().signal } = {}) =>
      holder.take({ threadId, runId, messageId: `m-${runId}`, agent }, signal),
    idOf: (threadId) => all.store.ofThread(threadId)!.id,
    async pass(ms) {
      all.clock.pass(ms);
      await holder.settled();
    },
  };
}
const endOf = (hold: Hold): string => (hold.signal.reason as MachineEnded | undefined)?.why ?? 'none';
const whyOf = (what: Promise<unknown>): Promise<string> => what.then(() => 'none', (error: MachineEnded) => error.why);

describe('one is awake and used at a time', { timeout: 60_000 }, () => {
  it('makes one with the first question and finds it again', async () => {
    const at = held();
    const thread = at.thread('Price list');
    const first = await at.take(thread);
    const { line, folders, found } = await first.wake();
    expect(found).toBe('new');
    await line.write('list.txt', 'apples');
    expect(at.holder.stateOf(first.machineId)).toBe('working');
    expect(at.store.get(first.machineId)).toMatchObject({ threadId: thread, title: 'Price list', size: SIZE });
    expect(at.place.asked).toEqual(['make', 'wake', 'line']);
    await first.release();
    expect(at.holder.stateOf(first.machineId)).toBe('awake');
    const second = await at.take(thread);
    expect((await second.wake()).found).toBe('awake');
    expect(at.place.asked).toHaveLength(3);
    expect(fs.readFileSync(path.join(folders.work, 'list.txt'), 'utf8')).toBe('apples');
  });

  it('lets the second one wait, tells who is in front, and gives it in order', async () => {
    const at = held();
    const [a, b, c] = ['A', 'B', 'C'].map((title) => at.thread(title)) as [string, string, string];
    const first = await at.take(a);
    await first.wake();
    const got: string[] = [];
    const second = at.take(b).then((hold) => (got.push('B'), hold));
    const third = at.take(c, { agent: 'grok' }).then((hold) => (got.push('C'), hold));
    await sleep(20);
    expect(got).toEqual([]);
    expect(at.holder.waits().map(({ threadId }) => threadId)).toEqual([b, c]);
    expect(at.holder.using()).toMatchObject({ threadId: a, agent: 'claude' });
    at.told.length = 0;
    await first.release();
    // Both hear that somebody else is in front of them now.
    expect(at.told).toEqual(expect.arrayContaining([a, b, c]));
    const now = await second;
    expect(got).toEqual(['B']);
    expect((await now.wake()).found).toBe('new');
    // The first one is off before the second is on.
    expect(at.place.asked).toEqual(['make', 'wake', 'line', 'off', 'make', 'wake', 'line']);
    expect(await at.areOn()).toEqual([at.store.get(at.idOf(b))!.ref]);
    await now.release();
    await (await third).release();
    expect(got).toEqual(['B', 'C']);
  });

  it('forgets who does not want to wait any more', async () => {
    const at = held();
    const first = await at.take(at.thread('A'));
    const stop = new AbortController();
    const waits = at.take(at.thread('B'), { signal: stop.signal });
    const without = at.take(at.thread('C'), { runId: 'goes-on' });
    stop.abort(new Error('stopped'));
    await expect(waits).rejects.toThrow('stopped');
    expect(at.holder.goOnWithout('goes-on')).toBe(true);
    await expect(without).rejects.toBeInstanceOf(WithoutMachine);
    expect(at.holder.goOnWithout('goes-on')).toBe(false);
    expect(at.holder.waits()).toEqual([]);
    await first.release();
    expect(at.holder.using()).toBeNull();
  });

  it('starts one again between two answers when it has been awake for long, and never while one is written', async () => {
    const at = held();
    const thread = at.thread('A');
    const first = await at.take(thread);
    await first.wake();
    await at.pass(MACHINE_LIMITS.startAgainMs + MINUTE);
    expect(at.holder.stateOf(first.machineId)).toBe('working');
    // The next answer of the same run, as in a Relay.
    first.passTo({ messageId: 'm-2', agent: 'grok' });
    expect((await first.wake()).found).toBe('asleep');
    expect(at.place.asked).toEqual(['make', 'wake', 'line', 'off', 'wake', 'line']);
    expect((await first.wake()).found).toBe('awake');
    await first.release();
  });

  it('keeps nothing and goes back nowhere where nobody has brought what keeps states', async () => {
    const at = held();
    const thread = at.thread('A');
    const first = await at.take(thread);
    await first.wake();
    at.store.touched(first.machineId);
    await first.release();
    const second = await at.take(thread);
    // It stays awake, and nothing is said about how it was.
    const woken = await second.wake();
    expect(Object.keys(woken).sort()).toEqual(['folders', 'found', 'line']);
    expect(woken.found).toBe('awake');
    await second.release();
    await at.pass(6 * MINUTE);
    expect(at.place.asked).toEqual(['make', 'wake', 'line', 'off']);
    expect(await at.place.states!.list()).toEqual([]);
    const { ref } = at.store.get(first.machineId)!;
    await expect(at.holder.goBack(first.machineId, { undo: true })).rejects.toThrow('Going back did not work. Nothing was changed.');
    expect(await at.place.list()).toEqual([{ ref, isOn: false }]);
  });

  it('makes an empty one when the one it knew is gone', async () => {
    const at = held();
    const thread = at.thread('A');
    const first = await at.take(thread);
    await first.wake();
    await first.release();
    await at.holder.stop(null);
    const { ref } = at.store.get(first.machineId)!;
    await at.place.remove(ref!);
    const second = await at.take(thread);
    expect((await second.wake()).found).toBe('lost');
    await second.release();
  });

  it('never leaves on what somebody else has switched on', async () => {
    const at = held();
    const first = await at.take(at.thread('A'));
    await first.wake();
    await first.release();
    await at.holder.stop(null);
    await at.place.wake(at.store.get(first.machineId)!.ref!);
    const second = await at.take(at.thread('B'));
    await second.wake();
    expect(await at.areOn()).toEqual([at.store.get(second.machineId)!.ref]);
    await second.release();
  });
});

describe('stop', { timeout: 60_000 }, () => {
  it('ends what runs from outside, and it stays off however many calls come too late', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    const { line, folders } = await hold.wake();
    await line.run('w_1', `${goesOn('works')} & wait`, { waitMs: 0 });
    const { works } = await numbersIn(folders.work, ['works']);
    const stopped = at.holder.stop(hold.machineId);
    expect(endOf(hold)).toBe('stopped');
    const call = (i: number): Promise<unknown> => (i % 2 ? hold.wake() : line.run(`w_${i + 10}`, 'echo late'));
    const late = Promise.allSettled(Array.from({ length: 100 }, (_, i) => call(i)));
    await stopped;
    expect((await late).filter((_, i) => i % 2).every(({ status }) => status === 'rejected')).toBe(true);
    const later = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => call(i + 100)));
    expect(later.every(({ status }) => status === 'rejected')).toBe(true);
    await expect(hold.wake()).rejects.toThrow('You stopped the workspace.');
    await at.holder.settled();
    expect(isAlive(works!)).toBe(false);
    expect(await at.areOn()).toEqual([]);
    expect(at.place.asked.filter((what) => what === 'line')).toHaveLength(1);
    expect(at.holder.stateOf(hold.machineId)).toBe('asleep');
    expect(at.wentOff).toEqual([hold.machineId]);
    // Nothing that comes after an end changes who has it.
    await hold.release();
    expect(at.holder.using()).toBeNull();
  });

  it('is quick also with a helper that does not answer', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    const { line } = await hold.wake();
    line.sync = () => new Promise(() => {});
    const before = performance.now();
    await at.holder.stop(null);
    expect(performance.now() - before).toBeLessThan(3_000);
    expect(await at.areOn()).toEqual([]);
  });

  it('ends one that is just being switched on', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    let goOn = (): void => {};
    at.place.beforeWake = () => new Promise((resolve) => (goOn = resolve));
    const waking = whyOf(hold.wake());
    while (!at.place.asked.includes('wake')) await sleep(5);
    expect(at.holder.stateOf(hold.machineId)).toBe('waking');
    const stopped = at.holder.stop(hold.machineId);
    goOn();
    await stopped;
    expect(await waking).toBe('stopped');
    expect(await at.areOn()).toEqual([]);
    expect(at.place.asked).not.toContain('line');
  });

  it('everything also ends what waits, and one ends only its own', async () => {
    const at = held();
    const [a, b, c] = ['A', 'B', 'C'].map((title) => at.thread(title)) as [string, string, string];
    const first = await at.take(a);
    await first.wake();
    const second = at.take(b);
    const third = whyOf(at.take(c));
    await at.holder.stop(at.idOf(c));
    expect(await third).toBe('stopped');
    expect(endOf(first)).toBe('none');
    const fourth = whyOf(at.take(c));
    // The next one in the row gets its turn only when the first one is off.
    await at.holder.stop(at.idOf(a));
    const now = await second;
    await now.wake();
    expect(await at.areOn()).toEqual([at.store.get(at.idOf(b))!.ref]);
    await at.holder.stop(null);
    expect([endOf(now), await fourth]).toEqual(['stopped', 'stopped']);
    expect(at.holder.waits()).toEqual([]);
    expect(at.holder.using()).toBeNull();
    expect(await at.areOn()).toEqual([]);
  });

  it('says that one does not answer when it is still on, and switches it off as soon as that works', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    await hold.wake();
    const { ref } = at.store.get(hold.machineId)!;
    at.place.stuck.add(ref!);
    await at.holder.stop(null);
    expect(at.holder.stateOf(hold.machineId)).toBe('away');
    at.place.stuck.clear();
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(at.holder.stateOf(hold.machineId)).toBe('asleep');
    expect(await at.areOn()).toEqual([]);
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(at.clock.looksAgain).toBe(false);
  });

  it('switches off after an answer that was stopped, and after each one where programs can hide', async () => {
    const at = held();
    const thread = at.thread('A');
    const first = await at.take(thread);
    await first.wake();
    await first.release({ isStopped: true });
    expect(await at.areOn()).toEqual([]);
    at.place.kind = 'vm';
    writeWall(at.db, { at: 1, checkedFor: 'home', lines: [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }] });
    const second = await at.take(thread);
    const { line } = await second.wake();
    line.way = 'marks';
    await second.release();
    expect(await at.areOn()).toEqual([]);
    expect(at.holder.using()).toBeNull();
  });

  it('comes to an end with the app', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    await hold.wake();
    const waits = whyOf(at.take(at.thread('B')));
    await at.holder.end();
    expect([endOf(hold), await waits, await whyOf(at.take(at.thread('C')))]).toEqual(['app', 'app', 'app']);
    expect(await at.areOn()).toEqual([]);
    // A look at the files that was asked for in the last moment.
    expect(await whyOf(at.holder.wakeByOwner(hold.machineId))).toBe('app');
    expect(await at.areOn()).toEqual([]);
    expect(at.clock.looksAgain).toBe(false);
  });
});

describe('the look every few seconds', { timeout: 60_000 }, () => {
  it('lets one fall asleep that nobody uses, and a look at its files keeps it awake', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    await hold.wake();
    await at.pass(20 * MINUTE);
    expect(at.holder.stateOf(hold.machineId)).toBe('working');
    await hold.release();
    await at.pass(4 * MINUTE);
    expect(at.holder.lineOf(hold.machineId)).not.toBeNull();
    await at.pass(4 * MINUTE);
    expect(at.holder.stateOf(hold.machineId)).toBe('awake');
    await at.pass(MACHINE_LIMITS.sleepAfterMs);
    expect(at.holder.stateOf(hold.machineId)).toBe('asleep');
    expect(at.holder.lineOf(hold.machineId)).toBeNull();
    expect(await at.areOn()).toEqual([]);
  });

  it('starts nothing on a Mac that is nearly full, and stops what runs there', async () => {
    const at = held();
    const thread = at.thread('A');
    const hold = await at.take(thread);
    await hold.wake();
    at.free = 3.4 * GB;
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(endOf(hold)).toBe('mac_full');
    expect((hold.signal.reason as Error).message).toBe('Your Mac has 3 GB left. The workspace needs 5.');
    expect(await at.areOn()).toEqual([]);
    const next = await at.take(thread);
    at.place.asked.length = 0;
    await expect(next.wake()).rejects.toThrow('Your Mac has 3 GB left.');
    expect(at.place.asked).toEqual([]);
    await next.release();
  });

  it('keeps all of them together below what they may take', async () => {
    const at = held();
    const [a, b] = [at.thread('A'), at.thread('B')];
    const first = await at.take(a);
    await first.wake();
    at.place.sizes.set(at.store.get(first.machineId)!.ref!, 30 * GB);
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    await first.release();
    const second = await at.take(b);
    await second.wake();
    // What is left for the second one, and not the 20 of the set-up.
    expect(at.store.get(second.machineId)!.size!.diskGb).toBe(10);
    at.place.sizes.set(at.store.get(second.machineId)!.ref!, 10.5 * GB);
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(endOf(second)).toBe('all_full');
    const again = await at.take(b);
    expect(await whyOf(again.wake())).toBe('all_full');
    await again.release();
  });

  it('counts what left it, over several starts and beside the right answer', async () => {
    const at = held();
    const thread = at.thread('A');
    const runId = 'run-1';
    const hold = await at.take(thread, { runId });
    await hold.wake();
    const answer = (messageId: string): void =>
      at.store.answerBegins({ messageId, threadId: thread, runId, machineId: hold.machineId, agent: 'claude' }, at.clock.now());
    hold.passTo({ messageId: 'm1', agent: 'claude' });
    answer('m1');
    at.place.sentNow = 100;
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    at.place.sentNow = 150;
    await hold.count();
    hold.passTo({ messageId: 'm2', agent: 'claude' });
    answer('m2');
    at.place.sentNow = 170;
    await hold.release({ isStopped: true });
    expect(at.store.answer('m1')!.sentBytes).toBe(150);
    // The counter begins again with each start.
    at.place.sentNow = 0;
    const again = await at.take(thread, { runId });
    await again.wake();
    at.place.sentNow = 30;
    await again.count();
    await again.release();
    expect(at.store.get(hold.machineId)!.sentBytes).toBe(200);
  });

  it('knows what was sent, also when there is so much on the disk that nobody can count it in time', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    await hold.wake();
    at.place.bytes = () => new Promise(() => {});
    at.place.sentNow = 100;
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(at.store.get(hold.machineId)!.sentBytes).toBe(100);
    await hold.release({ isStopped: true });
  });

  it('switches one off that nobody uses when somebody at the Mac has switched all of them off', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    await hold.wake();
    await hold.release();
    lowerSetup(at.db, { isOn: false });
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(await at.areOn()).toEqual([]);
    // Nor does it wake again, and one that is just waking does not stay.
    at.place.asked.length = 0;
    expect(await whyOf(at.holder.wakeByOwner(hold.machineId))).toBe('taken');
    expect(at.place.asked).toEqual([]);
    writeSetup(at.db, at.config, { place: 'pretend', agents: ['claude'], size: SIZE, wall: null }, 1);
    at.place.beforeWake = async () => lowerSetup(at.db, { isOn: false });
    expect(await whyOf(at.holder.wakeByOwner(hold.machineId))).toBe('taken');
    expect(await at.areOn()).toEqual([]);
  });

  it('notices a machine that went away by itself', async () => {
    const at = held();
    const hold = await at.take(at.thread('A'));
    const { line } = await hold.wake();
    await line.close();
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect(endOf(hold)).toBe('away');
    expect(await at.areOn()).toEqual([]);
  });

  it.each([
    ['a hole was found there', (at: Held) => writeWall(at.db, { at: 2, checkedFor: 'home', lines: [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }, { to: 'home_network', found: 'open' }] }), 'closed', 'The workspace can reach your home network, so it stays closed.'],
    ['all of them were switched off there', (at: Held) => lowerSetup(at.db, { isOn: false }), 'taken', 'You took the workspace away. The files are still there.'],
  ])('says why one is gone that was switched off on the Mac: %s', async (_what, onMac, why, words) => {
    const at = held();
    at.place.kind = 'vm';
    writeWall(at.db, { at: 1, checkedFor: 'home', lines: [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }] });
    const hold = await at.take(at.thread('A'));
    const { line } = await hold.wake();
    onMac(at);
    await line.close();
    // The answer that works there notices it first, long before the next look.
    await at.holder.stop(hold.machineId, new MachineEnded('away'));
    expect(endOf(hold)).toBe(why);
    expect((hold.signal.reason as MachineEnded).message).toBe(words);
  });
});

describe('what the owner does', { timeout: 60_000 }, () => {
  it('wakes one for a look at the files, but takes it from nobody', async () => {
    const at = held();
    const thread = at.thread('A');
    const hold = await at.take(thread);
    await hold.wake();
    await hold.release();
    await at.holder.stop(null);
    await at.holder.wakeByOwner(hold.machineId);
    expect(at.holder.stateOf(hold.machineId)).toBe('awake');
    await at.pass(MACHINE_LIMITS.sleepAfterMs);
    expect(at.holder.stateOf(hold.machineId)).toBe('asleep');
  });

  it('deletes one with everything in it, or gives an empty one in its place', async () => {
    const at = held();
    const thread = at.thread('A');
    const hold = await at.take(thread);
    await (await hold.wake()).line.write('list.txt', 'apples');
    await at.holder.remove(hold.machineId, { isFresh: true });
    expect(endOf(hold)).toBe('stopped');
    expect(await at.place.list()).toEqual([]);
    expect(at.store.get(hold.machineId)).toMatchObject({ ref: null, bytes: 0 });
    const next = await at.take(thread);
    const { line } = await next.wake();
    expect((await line.list('')).entries.map(({ name }) => name).sort()).toEqual(['from-you', 'results']);
    await next.release();
    await at.holder.remove(hold.machineId);
    expect(await at.place.list()).toEqual([]);
    expect(at.store.list()).toEqual([]);
  });

  it('starts nothing while something on the Mac has to be looked at first', async () => {
    let words: string | null = 'The program that runs the workspace needs an update first.';
    const at = held({ mayWake: async () => words });
    const thread = at.thread('A');
    const hold = await at.take(thread);
    await expect(hold.wake()).rejects.toThrow('needs an update first');
    expect(at.place.asked).toEqual([]);
    words = null;
    expect((await hold.wake()).found).toBe('new');
    await hold.release();
  });

  it('asks that again before the next question, also in one that is still awake', async () => {
    let words: string | null = null;
    const at = held({ mayWake: async () => words });
    const thread = at.thread('A');
    const first = await at.take(thread);
    await first.wake();
    await first.release();
    const second = await at.take(thread);
    expect((await second.wake()).found).toBe('awake');
    await second.release();

    words = 'A VPN is on, so the workspace stays closed.';
    const third = await at.take(thread);
    await expect(third.wake()).rejects.toThrow('A VPN is on');
    await third.release();
    await at.holder.settled();
    expect((await at.place.list()).filter(({ isOn }) => isOn)).toEqual([]);
    words = null;
    const fourth = await at.take(thread);
    expect((await fourth.wake()).found).toBe('asleep');
    await fourth.release();
  });

  it('stops one at once, also while a look at the network before the next question takes long', async () => {
    let look: () => Promise<string | null> = async () => null;
    const at = held({ mayWake: () => look() });
    const thread = at.thread('A');
    for (const end of ['stop', 'app'] as const) {
      look = async () => null;
      const first = await at.take(thread);
      await first.wake();
      await first.release();
      let isAsked = false;
      look = () => ((isAsked = true), new Promise(() => {}));
      const second = await at.take(thread);
      const woken = whyOf(second.wake());
      expect(await until(() => isAsked)).toBe(true);
      const stopped = end === 'stop' ? second.release({ isStopped: true }) : at.holder.end();
      expect(await Promise.race([stopped.then(() => 'off'), sleep(5_000, 'still on')])).toBe('off');
      expect(await woken).toBe(end === 'stop' ? 'stopped' : 'app');
      expect(await at.areOn()).toEqual([]);
    }
  });

  it('does not go on in one that is awake when all of them were switched off during that look', async () => {
    let look: () => Promise<string | null> = async () => null;
    const at = held({ mayWake: () => look() });
    const thread = at.thread('A');
    const first = await at.take(thread);
    await first.wake();
    await first.release();
    look = async () => (lowerSetup(at.db, { isOn: false }), null);
    const second = await at.take(thread);
    expect(await whyOf(second.wake())).toBe('taken');
    expect(await at.areOn()).toEqual([]);
    await second.release();
  });
});

it('gives a disk only what there is room for', () => {
  expect(sizeFor(SIZE, 100 * GB, 0)).toEqual(SIZE);
  expect(sizeFor(SIZE, 17.5 * GB, 0).diskGb).toBe(12);
  expect(sizeFor(SIZE, 100 * GB, 33 * GB).diskGb).toBe(7);
  expect(() => sizeFor(SIZE, 9 * GB, 0)).toThrow('Your Mac has too little free space for a new workspace. It needs 10 GB.');
  expect(() => sizeFor(SIZE, 100 * GB, 36 * GB)).toThrow('Your workspaces take up nearly all of the 40 GB they may.');
});
