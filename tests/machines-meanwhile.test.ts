import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GONE_WORDS } from '../src/server/machines/ended.js';
import { LOOKING, type Hold } from '../src/server/machines/holder.js';
import { MachineLine } from '../src/server/machines/line.js';
import { NOT_BACK } from '../src/server/machines/states.js';
import { MACHINE_LIMITS } from '../src/shared/machines.js';
import { note, Talk } from './going-back.js';
import { moments, read, write, type Moments } from './machine-moments.js';
import { bootMachines, run } from './machines-engine.js';
import { until } from './machines-harness.js';
import { closeApps, ShopApp } from './project-whole-way.js';

/** What somebody does, on this phone, on another one or on the Mac, while a workspace is in the middle of something. */

afterEach(async () => {
  vi.restoreAllMocks();
  await closeApps();
});

const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));

describe('while the next question gets it ready', { timeout: 60_000 }, () => {
  it('a look at its files is refused, and the answer goes on', async () => {
    const talk = await Talk.in(await bootMachines());
    const { t } = talk;
    await talk.ask(note('one'));
    const { list } = MachineLine.prototype;
    let isAsked = false;
    vi.spyOn(MachineLine.prototype, 'list').mockImplementation(async function (this: MachineLine, ...args) {
      if (!isAsked) {
        isAsked = true;
        // It is still on its way when the workspace goes off, so that it can be kept as it is.
        await until(() => this.ended !== null);
      }
      return list.apply(this, args);
    });
    const looks = t.api<{ error: { problem?: string } }>(`/api/machines/${talk.id}/files?path=`);
    await until(() => isAsked);
    const answer = await talk.ask(note('two'));
    expect(await looks).toMatchObject({ status: 409, body: { error: { problem: 'machine_asleep' } } });
    expect([t.server.repo.getMessage(answer)?.status, talk.noted()]).toEqual(['completed', 'two']);
  });

  it('a file that is being saved comes whole, and the answer waits for that', async () => {
    const talk = await Talk.in(await bootMachines());
    const bytes = 40_000_000;
    await talk.ask(run(`head -c ${bytes} /dev/zero > big.bin`));
    const res = await fetch(`${talk.t.server.baseUrl}/api/machines/${talk.id}/file?path=big.bin`);
    const reader = res.body!.getReader();
    let came = (await reader.read()).value!.length;
    const answer = talk.ask(note('two'));
    for (let part = await reader.read(); !part.done; part = await reader.read()) came += part.value.length;
    expect(came).toBe(bytes);
    const messageId = await answer;
    expect(talk.noted()).toBe('two');
    expect(await talk.answer(messageId)).toMatchObject({ back: { answers: 1 } });
  });

  it('what is tapped while other changes of the project are brought in comes with the question after it', async () => {
    const app = await ShopApp.start({ 'a.txt': 'one\n', 'b.txt': 'one\n' });
    await app.choose();
    await app.ask(run("printf 'mine\\n' > shop/b.txt"));
    for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(app.mac(name), 'new\n');
    await app.ask('What is new?');
    expect(app.here()).toMatchObject({ onMac: { changed: 1, both: ['b.txt'] } });
    await app.change({ bring: true });
    const { fill } = MachineLine.prototype;
    let status = 0;
    vi.spyOn(MachineLine.prototype, 'fill').mockImplementation(async function (this: MachineLine, ...args) {
      if (status === 0) status = await app.change({ over: ['b.txt'] });
      return fill.apply(this, args);
    });
    await app.ask('Go on');
    expect([status, app.copy()]).toEqual([200, { 'a.txt': 'new\n', 'b.txt': 'mine\n' }]);
    await app.ask('And now?');
    expect(app.copy()).toEqual({ 'a.txt': 'new\n', 'b.txt': 'new\n' });
    expect(app.here()).not.toHaveProperty('wish');
  });

  it('it goes on when nobody could say for a moment whether it was off', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    await at.ask({ threadId, does: write('note.txt', 'one') });
    const { list } = at.place;
    let fails = 1;
    at.place.list = async () => {
      if (at.place.asked.at(-1) === 'off' && fails-- > 0) throw new Error('It did not answer in time.');
      return list();
    };
    const hold = await at.take(threadId, { runId: 'run-two' });
    await hold.wake();
    expect(fails).toBeLessThan(1);
    expect(at.holder.stateOf(hold.machineId)).toBe('working');
    await at.pass(MACHINE_LIMITS.lookAtSpaceMs);
    expect([hold.signal.aborted, (await at.areOn()).length, read(at.work(threadId))]).toEqual([false, 1, 'one']);
    await hold.release();
  });
});

describe('deleted on the Mac while a question gets it ready', { timeout: 60_000 }, () => {
  /** As the page on the Mac does it, past the app that runs. */
  async function deletes(at: Moments, id: string): Promise<void> {
    at.store.forget(id);
    for (const { ref } of await at.place.list()) if (ref.includes(id)) await at.place.remove(ref);
  }
  /** Why it did not wake. */
  const wakes = async (hold: Hold): Promise<string> => {
    const said = await hold.wake().then(() => 'awake', words);
    await hold.release();
    return said;
  };

  it.each(['before it is looked for', 'while a new one is made', 'after it was kept as it is'])('%s: that is said, and none is there', async (when) => {
    let meanwhile = async (): Promise<void> => {};
    const at = moments({ mayWake: async () => (await meanwhile(), null) });
    const threadId = at.thread('The shop');
    if (when !== 'while a new one is made') await at.ask({ threadId, does: write('note.txt', 'one') });
    const hold = await at.take(threadId, { runId: 'run-two' });
    const { make, states } = at.place;
    if (when === 'before it is looked for') meanwhile = () => deletes(at, hold.machineId);
    at.place.make = async (o) => {
      at.store.forget(hold.machineId);
      return make(o);
    };
    at.instead.save = async (...args) => {
      await states!.save(...args);
      await deletes(at, hold.machineId);
    };
    expect(await wakes(hold)).toBe(GONE_WORDS);
    expect(await at.place.list()).toEqual([]);
  });
});

describe('deleted while an answer works there', { timeout: 60_000 }, () => {
  it('nobody says that the files are still there', async () => {
    const talk = await Talk.in(await bootMachines());
    const { t } = talk;
    await talk.ask(note('one'));
    const { id } = await t.start(talk.threadId, 'parallel', { selectedAgents: ['claude'], content: run('printf two > note.txt; sleep 30') });
    await until(() => talk.noted() === 'two');
    expect((await t.api<object>(`/api/machines/${talk.id}`, 'DELETE')).status).toBe(200);
    await t.finish(id);
    expect(t.messages(id).findLast(({ role }) => role === 'assistant')).toMatchObject({ status: 'error', errorDetail: GONE_WORDS });
  });
});

describe('the words say who has it', { timeout: 60_000 }, () => {
  it('when the owner wakes one and a question comes for another one', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    await at.ask({ threadId, does: write('note.txt', 'one') });
    const other = at.thread('The other one');
    await at.holder.stop(null);
    let opens = (): void => {};
    let isWaking = false;
    at.place.beforeWake = () => new Promise((resolve) => {
      isWaking = true;
      opens = resolve;
    });
    const waking = at.holder.wakeByOwner(at.idOf(threadId)).then(() => 'awake', words);
    await until(() => isWaking);
    at.place.beforeWake = null;
    const hold = await at.take(other);
    opens();
    expect(await waking).toBe(NOT_BACK.other);
    expect((await hold.wake()).found).toBe('new');
    await hold.release();
  });

  it('when the owner goes back while the app itself looks for changes', async () => {
    const at = moments();
    const threadId = at.thread('The shop');
    const { messageId } = await at.ask({ threadId, does: write('note.txt', 'one') });
    for (const [runId, said] of [[LOOKING, NOT_BACK.looks], ['run-two', NOT_BACK.answers]] as const) {
      const hold = await at.take(threadId, { runId });
      expect(await at.holder.goBack(at.idOf(threadId), { to: messageId }).then(() => 'back', words)).toBe(said);
      await hold.release();
    }
  });
});
