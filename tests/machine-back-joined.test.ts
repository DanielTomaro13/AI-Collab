import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Place, PlaceStates } from '../src/server/machines/places/types.js';
import { FileChanges } from '../src/server/changes/service.js';
import { AppError } from '../src/shared/errors.js';
import { isWay, note, placeWithoutStates, Talk } from './going-back.js';
import { bootMachines, run } from './machines-engine.js';
import { HandClock, until } from './machines-holding.js';
import { write } from './project-ground.js';
import { closeApps, ShopApp } from './project-whole-way.js';
import { backUp, newRoot, removeRoots, restore } from './restore-harness.js';

/**
 * Going back with everything that belongs to a workspace: the project in it, the card, the folder on the Mac, what was made for
 * the owner, an end of the app in the middle, and an older backup. Server, copies and pretend workspaces are the real ones.
 */

type Real<T> = { [K in keyof T]?: (real: T[K]) => T[K] };
/** Every command that the app gives to what runs the workspaces goes through here. */
const watch = vi.hoisted(() => ({
  step: null as ((name: string, isDone: boolean) => void) | null, instead: {} as Real<PlaceStates>, insteadOfPlace: {} as Real<Place>,
}));
vi.mock('../src/server/machines/places/pretend.js', async (original) => {
  const real = await original<typeof import('../src/server/machines/places/pretend.js')>();
  const watched = <T extends object>(of: T, names: (keyof T & string)[], instead: Real<T>, before = ''): T => ({
    ...of,
    ...Object.fromEntries(names.map((name) => [name, async (...args: unknown[]) => {
      watch.step?.(before + name, false);
      const value = await ((instead[name]?.(of[name]) ?? of[name]) as (...args: unknown[]) => unknown)(...args);
      watch.step?.(before + name, true);
      return value;
    }])),
  });
  return {
    ...real,
    pretendPlace: (o: Parameters<typeof real.pretendPlace>[0]): Place => {
      const place = real.pretendPlace(o);
      return {
        ...watched(place, ['make', 'settings', 'wake', 'off', 'remove', 'bytes', 'sent', 'list'], watch.insteadOfPlace),
        states: watched(place.states!, ['save', 'look', 'back', 'drop', 'list', 'bytes', 'sweep'], watch.instead, 'states.'),
      };
    },
  };
});

afterEach(async () => {
  watch.step = null;
  for (const all of [watch.instead, watch.insteadOfPlace]) for (const name of Object.keys(all)) delete all[name as keyof typeof all];
  vi.restoreAllMocks();
  await closeApps();
  removeRoots();
});

const SHOP = { 'src/cart.js': 'none\n', 'src/price.js': 'one\n', 'README.md': 'A shop.\n' };
const change = (name: string, text: string): string => run(`printf '${text}\\n' > shop/${name}`, 'Changing it');

/** Three answers with the project. What the first one changed was applied, the other two wait on the card. */
async function shop() {
  const app = await ShopApp.start(SHOP);
  await app.choose();
  const one = await app.ask(change('src/price.js', 'two'));
  const { id: applied } = await app.apply();
  const two = await app.ask(`${change('src/cart.js', 'full')} ${run('echo hello > results/page.txt')}`);
  const three = await app.ask(change('src/price.js', 'three'));
  return { app, applied, one: one.messageId, two: two.messageId, three: three.messageId };
}
const talkOf = (app: ShopApp): Talk => new Talk(app.t, app.threadId);
const ON_MAC = { ...SHOP, 'src/price.js': 'two\n' };
const NOW = { ...SHOP, 'src/cart.js': 'full\n', 'src/price.js': 'three\n' };
const WAITS = ['src/cart.js', 'src/price.js'];
const WENT_BACK = 'The person took this computer back to how it was before an earlier question.';

/** What going back leaves alone, whatever it leads to. */
async function expectOwnersThings(app: ShopApp, { applied, two }: { applied: string; two: string }): Promise<void> {
  expect(app.onMac()).toEqual(ON_MAC);
  expect(await app.waiting()).toEqual(WAITS);
  expect((await app.sets()).find(({ id }) => id === applied)).toMatchObject({ status: 'applied', canUndo: true });
  const { made } = app.t.server.machines.answerOf(two)!;
  expect(made).toMatchObject([{ name: 'page.txt' }]);
  const res = await fetch(`${app.t.server.baseUrl}/api/made/${made[0]!.id}`);
  expect([res.status, await res.text()]).toEqual([200, 'hello\n']);
}
/** On the disk is one workspace for this conversation, it is the one of its row, it is off, and of the moments nothing is left over. */
function expectTidy({ t, threadId }: ShopApp): void {
  const record = t.store.ofThread(threadId)!;
  expect(t.areThere()).toEqual(record.ref === null ? [] : [record.ref]);
  expect(t.areOn()).toEqual([]);
  const states = path.join(t.home, 'states');
  const rows = t.server.repo.db.all<{ id: string }>('SELECT id FROM machine_states').map(({ id }) => id);
  expect(fs.existsSync(states) ? fs.readdirSync(states).sort() : []).toEqual(rows.sort());
}

describe('going back with a project', { timeout: 120_000 }, () => {
  it('brings back the copy of then and what it was compared with, and leaves everything of the owner alone', async () => {
    const all = await shop();
    const { app, one, two, three } = all;
    const talk = talkOf(app);
    // Also before the very first answer something can be gone back to, with a project that goes in with it.
    expect((await talk.answer(one)).back).toMatchObject({ answers: 3, steps: 4, project: { name: 'shop', isAnew: true } });
    expect((await talk.answer(two)).back).toMatchObject({ answers: 2, steps: 3, project: { name: 'shop', isAnew: false } });
    expect(app.news()).toMatchObject({ hasMoments: true });
    // An answer stands on how it was before anything went in for it.
    expect(isWay((await talk.answer(one)).back)!.at).toBeLessThan(app.here()!.putIn!.at);

    expect((await talk.back({ to: two })).status).toBe(200);
    expect(app.copy()).toEqual(ON_MAC);
    expect(app.names()).toEqual(['from-you', 'results', 'shop']);
    expect(app.here()).toMatchObject({ state: 'in', isUnseen: false });
    await expectOwnersThings(app, all);

    // Only what is new there now comes onto the card, and nothing is suggested backwards.
    const next = await app.ask(change('new.txt', 'more'));
    expect(next.notices).toEqual([]);
    expect(next.told).toContain(WENT_BACK);
    // A command of an answer that was taken back was never run in this one.
    expect(next.told).toContain("printf 'two\\n' > shop/src/price.js (ended well)");
    expect(next.told.slice(next.told.indexOf('<workspace_state>'), next.told.indexOf('</workspace_state>'))).not.toMatch(/three|full/);
    expect(await app.waiting()).toEqual(['new.txt', ...WAITS]);
    expect(app.onMac()).toEqual(ON_MAC);
    // What waits from before can be applied, and does not come back as a change the other way round.
    expect((await app.apply('src/cart.js')).status).toBe(200);
    expect(app.onMac()).toEqual({ ...ON_MAC, 'src/cart.js': 'full\n' });
    const later = await app.ask(run('cat shop/src/cart.js'));
    expect(later.content).toContain('none');
    expect((await app.file('src/cart.js'))?.kind).toBeUndefined();

    expect((await talk.back({ undo: true })).status).toBe(200);
    expect(app.copy()).toEqual(NOW);
    expect(await talk.answer(three)).toMatchObject({ back: { answers: 1 } });
  });

  it('puts the project in anew where it was not in there yet, also when the question is asked again', async () => {
    const all = await shop();
    const { app, one, three } = all;
    const talk = talkOf(app);
    expect((await talk.back({ to: one })).status).toBe(200);
    expect(app.t.areThere()).toEqual([]);
    expect(app.here()).toMatchObject({ state: 'wanted' });
    await expectOwnersThings(app, all);
    expect((await talk.back({ undo: true })).status).toBe(200);
    expect(app.copy()).toEqual(NOW);
    expect(app.here()).toMatchObject({ state: 'in' });

    const { body } = await talk.back({ to: three, again: true });
    const again = await app.answered(body.run!.id);
    expect(again).toMatchObject({ status: 'completed', notices: [], detail: { project: { name: 'shop' } } });
    expect(app.copy()).toEqual(NOW);

    const first = await ShopApp.start(SHOP);
    await first.choose();
    const only = await first.ask(change('src/price.js', 'two'));
    expect(only.detail?.back).toMatchObject({ answers: 1, project: { name: 'shop', isAnew: true }, canTryAgain: true });
    write(first.mac(), { 'src/cart.js': 'by the owner\n' });
    const { body: went } = await talkOf(first).back({ to: only.messageId, again: true });
    expect(await first.answered(went.run!.id)).toMatchObject({ status: 'completed', notices: ['In: 3 files of “shop”.'] });
    expect(first.copy()).toEqual({ ...SHOP, 'src/cart.js': 'by the owner\n', 'src/price.js': 'two\n' });
  });

  it('says before it what becomes of a project that was taken out since', async () => {
    const { app, three } = await shop();
    const talk = talkOf(app);
    await app.takeOut();
    const last = await app.ask(run('ls'));
    expect(isWay((await talk.answer(three)).back)).toMatchObject({ deletes: 'shop' });
    expect((await talk.answer(three)).back).not.toHaveProperty('project');
    expect((await talk.back({ to: three })).status).toBe(200);
    // It lies there again, and nobody without the right to files may work with it, before the next answer has deleted it.
    expect(app.names()).toContain('shop');
    expect(app.here()).toMatchObject({ state: 'out' });
    expect((await talk.answer(last.messageId)).takenBackAt).toEqual(expect.any(Number));
    expect((await app.ask(run('ls -A'))).content).not.toContain('shop');
    expect(app.names()).not.toContain('shop');
  });

  it('says before it that the project goes in anew when nobody knows any more how it was then', async () => {
    const { app, three } = await shop();
    const talk = talkOf(app);
    expect((await talk.answer(three)).back).toMatchObject({ project: { isAnew: false } });
    app.t.server.repo.db.run('DELETE FROM machine_project_files');
    expect((await talk.answer(three)).back).toMatchObject({ project: { isAnew: true } });
    expect((await talk.back({ to: three })).status).toBe(200);
    expect(app.here()).toMatchObject({ state: 'wanted' });
    const next = await app.ask(run('ls shop'));
    expect(next.notices).toEqual(['In: 3 files of “shop”.']);
    expect(app.onMac()).toEqual(ON_MAC);
  });

  it('keeps the folder on the Mac as it is meanwhile, and does not go back while it is written to', async () => {
    const { app, two } = await shop();
    const talk = talkOf(app);
    const { id, files } = (await app.card())!;
    let tried: number | undefined;
    watch.instead.back = (real) => async (o) => {
      for (const { path: name, digest } of files) await app.t.api(`/api/changes/${id}/file`, 'POST', { path: name, digest, keep: true });
      tried = (await app.t.api(`/api/changes/${id}/apply`, 'POST', { files: files.map((file) => ({ path: file.path, digest: file.digest })) })).status;
      return real(o);
    };
    expect((await talk.back({ to: two })).status).toBe(200);
    expect(tried).toBe(409);
    expect(app.onMac()).toEqual(ON_MAC);
    delete watch.instead.back;
    // After that it can be applied again.
    expect((await app.apply()).status).toBe(200);

    vi.spyOn(FileChanges.prototype, 'assertMayDelete').mockImplementationOnce(() => {
      throw new AppError({ code: 'VALIDATION_ERROR', message: 'Files are being written.', status: 409 });
    });
    const before = talk.now();
    expect(await talk.back({ undo: true })).toMatchObject({ status: 409, body: { error: { message: 'Files are being written.' } } });
    expect(talk.now()).toBe(before);
    expect((await talk.back({ undo: true })).status).toBe(200);
  });

  it('never says that less was sent than there was', async () => {
    const { app, two } = await shop();
    const db = app.t.server.repo.db;
    db.run('UPDATE machines SET sent_bytes = 4000');
    const talk = talkOf(app);
    await talk.back({ to: two });
    expect((await talk.detail()).sentBytes).toBe(4000);
    await talk.back({ undo: true });
    expect((await talk.detail()).sentBytes).toBe(4000);
  });
});

describe('the app ends in the middle of going back', { timeout: 600_000 }, () => {
  /** What stands on the disk at each step, each different one once. */
  function keepSteps(app: ShopApp): { at: string; step: string }[] {
    const kept: { at: string; step: string }[] = [];
    const known = new Set<string>();
    const under = newRoot();
    const keep = (step: string): void => {
      const at = path.join(under, String(kept.length));
      // The index of the log of the database is made anew from the log.
      fs.cpSync(app.root, at, { recursive: true, verbatimSymlinks: true, filter: (from) => !from.endsWith('-shm') });
      const hash = createHash('sha256');
      for (const entry of fs.readdirSync(at, { recursive: true, withFileTypes: true }).sort((a, b) => (a.parentPath + a.name < b.parentPath + b.name ? -1 : 1))) {
        const file = path.join(entry.parentPath, entry.name);
        if (!entry.name.endsWith('.log')) hash.update(path.relative(at, file)).update(entry.isFile() ? fs.readFileSync(file) : '');
      }
      const digest = hash.digest('hex');
      if (known.has(digest)) return fs.rmSync(at, { recursive: true, force: true });
      known.add(digest);
      kept.push({ at, step });
    };
    watch.step = (name, isDone) => keep(`${isDone ? 'after' : 'before'} ${name}`);
    // In the middle of a copy: all of it is there, and it has not got its name yet.
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (watch.step) keep('before a copy gets its name');
      rename(from, to);
    });
    return kept;
  }
  async function startWith(app: ShopApp, at: string): Promise<void> {
    await app.t.close();
    fs.rmSync(app.root, { recursive: true, force: true });
    fs.renameSync(at, app.root);
    await app.boot();
    await app.t.server.machines.settled();
  }

  const copied = ['before a copy gets its name'];
  const ways = [
    {
      to: 'before the second question', wish: (all: { two: string }) => ({ to: all.two }), then: ON_MAC,
      // Off, kept, made from the moment of then, the row leads to it, the old one is gone.
      steps: ['before states.look', 'after off', 'before list', ...copied, 'after states.save', 'before states.back', ...copied, 'after states.back', 'before list', 'after remove'],
    },
    { to: 'the beginning', wish: (all: { one: string }) => ({ to: all.one }), then: null, steps: ['after off', 'before list', ...copied, 'after states.save', 'before list', 'after remove'] },
    { to: 'what was there before going back', wish: () => ({ undo: true }), then: NOW, steps: [...copied, 'after states.back', 'before list', 'after remove'] },
  ];
  for (const { to, steps, wish, then } of ways) {
    it(`to ${to}: it is as it was or as it was then, and both ways are still open`, async () => {
      const all = await shop();
      const { app } = all;
      const isUndo = then === NOW;
      if (isUndo) expect((await talkOf(app).back({ to: all.two })).status).toBe(200);
      const before = isUndo ? ON_MAC : NOW;
      const kept = keepSteps(app);
      expect((await talkOf(app).back(wish(all))).status).toBe(200);
      watch.step = null;
      vi.restoreAllMocks();
      const names = kept.map(({ step }) => step);
      for (const step of new Set(steps)) expect([step, names.filter((name) => name === step).length]).toEqual([step, steps.filter((name) => name === step).length]);

      const ends = new Set<boolean>();
      for (const { at, step } of kept) {
        await startWith(app, at);
        const talk = talkOf(app);
        const hasGone = isUndo ? app.news().wentBackAt === undefined : app.news().wentBackAt !== undefined;
        ends.add(hasGone);
        expectTidy(app);
        const there = hasGone ? then : before;
        expect([step, there === null ? app.t.areThere() : app.copy()]).toEqual([step, there ?? []]);
        expect([step, app.here()?.state]).toEqual([step, there === null ? 'wanted' : 'in']);
        await expectOwnersThings(app, all);
        // The next answer works with it, and only what it changes is new.
        const next = await app.ask(change('new.txt', 'more'));
        expect([step, next.status, next.problem]).toEqual([step, 'completed', null]);
        // Where it goes in anew, what waits on the card goes in with it.
        expect(app.copy()).toEqual({ ...(there ?? NOW), 'new.txt': 'more\n' });
        expect(await app.waiting()).toEqual(['new.txt', ...WAITS]);
        expect(app.onMac()).toEqual(ON_MAC);
        // Before that answer, and from there once more where it was to go.
        expect([step, (await talk.back({ to: next.messageId })).status]).toEqual([step, 200]);
        if (there === null) expect(app.t.areThere()).toEqual([]);
        else expect(app.copy()).toEqual(there);
        const last = await talk.back(hasGone || isUndo ? { undo: true } : wish(all));
        expect([step, last.status]).toEqual([step, 200]);
        expectTidy(app);
      }
      expect([...ends].sort()).toEqual([false, true]);
    });
  }
});

describe('when going back does not work', { timeout: 120_000 }, () => {
  /** Going back has made one and it is on, then there is an error, and it cannot be deleted now. */
  function leaveOne(): void {
    watch.instead.back = (real) => async (o) => {
      const ref = await real(o);
      watch.insteadOfPlace.remove = () => async () => Promise.reject(new Error('it is stuck'));
      fs.writeFileSync(path.join(leftIn.home, ref, 'is-on'), '');
      throw new Error('it broke');
    };
  }
  const leftIn = { home: '' };

  for (const isAfterStart of [false, true]) {
    it(`what is left of it goes before anything else begins, ${isAfterStart ? 'after a new start of the app' : 'with the next question'}`, async () => {
      const all = await shop();
      const { app, two } = all;
      leftIn.home = app.t.home;
      leaveOne();
      expect(await talkOf(app).back({ to: two })).toMatchObject({ status: 409, body: { error: { message: 'Going back did not work. Nothing was changed.' } } });
      const { ref } = app.t.store.ofThread(app.threadId)!;
      expect(app.t.areThere()).toHaveLength(2);
      expect(app.t.areOn()).not.toEqual([]);
      delete watch.instead.back;
      delete watch.insteadOfPlace.remove;
      if (isAfterStart) {
        await app.restart();
        await app.t.server.machines.settled();
        expectTidy(app);
      }
      const seen: string[][] = [];
      watch.step = (name, isDone) => {
        if (name === 'wake' && !isDone) seen.push([...app.t.areThere(), ...app.t.areOn()]);
      };
      const next = await app.ask(run('cat shop/src/price.js'));
      expect(next.content).toContain('three');
      expect(seen).toEqual([[ref]]);
      await expectOwnersThings(app, all);
      expect((await talkOf(app).back({ to: two })).status).toBe(200);
      expect(app.copy()).toEqual(ON_MAC);
    });
  }

  it('a stop from the page ends it, and nothing has changed', async () => {
    const all = await shop();
    const { app, two } = all;
    const talk = talkOf(app);
    let begun = false;
    watch.instead.back = (real) => async (o) => {
      begun = true;
      await until(() => o.signal!.aborted);
      return real(o);
    };
    const going = talk.back({ to: two });
    await until(() => begun);
    expect((await app.t.api(`/api/machines/${talk.id}/stop`, 'POST', {})).status).toBe(200);
    expect((await going).status).toBe(409);
    expectTidy(app);
    expect(app.copy()).toEqual(NOW);
    expect(app.news()).not.toHaveProperty('wentBackAt');
    await expectOwnersThings(app, all);
  });

  it('a question that comes meanwhile is answered after it, in what is there then', async () => {
    const { app, two } = await shop();
    let begun = false;
    let asked = '';
    watch.instead.back = (real) => async (o) => {
      begun = true;
      await until(() => asked !== '');
      return real(o);
    };
    const going = talkOf(app).back({ to: two });
    await until(() => begun);
    const run1 = app.begin(run('cat shop/src/price.js'));
    asked = 'yes';
    expect((await going).status).toBe(200);
    expect(await app.answered(await run1)).toMatchObject({ status: 'completed', content: expect.stringContaining('two') });
  });

  it('a question that comes meanwhile is answered without the workspace when a project comes back that its AI may not read', async () => {
    const app = await ShopApp.start(SHOP);
    app.allow('grok', { files: false, changes: false });
    const first = await app.ask(note('one'));
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    await app.takeOut();
    expect((await talkOf(app).back({ to: first.messageId })).status).toBe(200);
    let asked = '';
    watch.instead.back = (back) => async (o) => {
      asked = await app.begin(run('ls -A'), 'grok');
      await until(() => app.news().machine?.work?.agent === 'grok');
      return back(o);
    };
    expect((await talkOf(app).back({ undo: true })).status).toBe(200);
    delete watch.instead.back;
    const during = await app.answered(asked);
    expect(during).toMatchObject({ status: 'completed', problem: null, detail: null });
    // As it is a moment later.
    const { notices } = await app.ask(run('ls -A'), 'grok');
    expect(notices).toEqual([expect.stringMatching(/^Grok answers without the workspace\./)]);
    expect(during.notices).toEqual(notices);
  });

  it('a moment that cannot be kept keeps no question from being answered', async () => {
    const app = await ShopApp.start(SHOP);
    await app.choose();
    await app.ask(change('src/price.js', 'two'));
    watch.instead.save = () => async () => Promise.reject(new Error('it broke'));
    const off = vi.fn();
    const next = await app.ask(change('src/price.js', 'three'));
    expect(next).toMatchObject({ status: 'completed', detail: { back: { why: 'failed' } } });
    // For an hour nobody tries again, and what is awake stays on for it.
    watch.step = (name) => name === 'off' && off();
    expect(await app.ask(change('src/price.js', 'four'))).toMatchObject({ status: 'completed', detail: { back: { why: 'failed' } } });
    expect(off).not.toHaveBeenCalled();
    expect(app.copy()['src/price.js']).toBe('four\n');
  });

  it('and neither does a full Mac, for which nothing is switched off', async () => {
    let free = 100 * 1024 ** 3;
    const t = await bootMachines({ machines: { freeBytes: async () => free } });
    const talk = await Talk.in(t);
    const one = await talk.ask(note('one'));
    free = 5 * 1024 ** 3 + 1;
    const off = vi.fn();
    watch.step = (name) => name === 'off' && off();
    const two = await talk.ask(note('two'));
    expect(talk.noted()).toBe('two');
    expect((await talk.answer(two)).back).toEqual({ why: 'no_room' });
    expect(off).not.toHaveBeenCalled();
    watch.step = null;
    const before = talk.noted();
    expect((await talk.back({ to: one })).status).toBe(409);
    expect(talk.noted()).toBe(before);
    free = 100 * 1024 ** 3;
    expect((await talk.back({ to: one })).status).toBe(200);
  });
});

describe('after an older backup', { timeout: 120_000 }, () => {
  it('keeps how it is now before it goes back, because the backup knows nothing of that', async () => {
    const all = await shop();
    const { app, two } = all;
    const copy = path.join(app.root, 'copy.db');
    // Back and forth, so the data says that how it is at that moment is kept.
    await talkOf(app).back({ to: two });
    await talkOf(app).back({ undo: true });
    expect(app.t.server.repo.db.get('SELECT same_state FROM machines')).toEqual({ same_state: expect.stringMatching(/-s/) });
    await app.t.close();
    await backUp(app.root, copy);
    await app.boot();
    await app.ask(change('src/price.js', 'four'));
    // Before this one a moment is kept of which the backup knows nothing.
    await app.ask(change('src/price.js', 'since the backup'));
    const onDisk = () => [app.t.areThere(), fs.readdirSync(path.join(app.t.home, 'states')).sort()];
    const there = onDisk();
    await app.t.close();
    await restore(app.root, copy);
    // While they are off everything stays, and nobody goes back.
    for (const _ of ['the first start', 'the second one']) {
      await app.boot();
      expect((await talkOf(app).back({ to: two })).status).toBe(409);
      await app.t.server.machines.settled();
      expect(onDisk()).toEqual(there);
      await app.t.close();
    }
    await app.boot();
    app.t.server.repo.db.run('UPDATE machine_setup SET is_on = 1');
    await app.restart();
    await app.t.server.machines.settled();
    const talk = talkOf(app);
    expect((await talk.back({ to: two })).status).toBe(200);
    expect(app.t.at(app.threadId, 'shop')).toSatisfy(fs.existsSync);
    expect((await talk.back({ undo: true })).status).toBe(200);
    expect(fs.readFileSync(app.t.at(app.threadId, 'shop/src/price.js'), 'utf8')).toBe('since the backup\n');
    expect(app.onMac()).toEqual(ON_MAC);
  });

  it('what the owner sent goes in once more when it is not in there any more', async () => {
    const app = await ShopApp.start({ 'a.js': 'one\n' });
    const copy = path.join(app.root, 'copy.db');
    const talk = (): Talk => new Talk(app.t, app.threadId);
    const stays = await app.t.give(app.threadId, 'menu.txt', 'tea');
    await talk().ask(run('ls'), 'claude', { givenFiles: [stays] });
    const goes = await app.t.give(app.threadId, 'list.txt', 'apples');
    const sent = await talk().ask(run('ls'), 'claude', { givenFiles: [goes] });
    const files = (): string[] => app.t.server.repo.db.all<{ name: string }>('SELECT name FROM machine_files ORDER BY name').map(({ name }) => name);
    const both = files();
    expect(both).toHaveLength(2);
    await backUp(app.root, copy);
    expect((await talk().back({ to: sent })).status).toBe(200);
    await app.t.close();
    await restore(app.root, copy);
    await app.boot();
    expect(files()).toEqual(both.filter((name) => name.includes('menu')));
    app.t.server.repo.db.run('UPDATE machine_setup SET is_on = 1');
    await app.restart();
    expect((await app.ask(run('cat from-you/list.txt from-you/menu.txt'))).content).toMatch(/apples.*tea/s);
  });

  for (const isOn of [true, false]) {
    it(`a workspace that got another name since keeps its work, with workspaces switched ${isOn ? 'on' : 'off'}`, async () => {
      const { app, two } = await shop();
      const old = app.t.refOf(app.threadId);
      expect((await talkOf(app).back({ to: two })).status).toBe(200);
      await app.ask(change('mine.txt', 'mine'));
      const now = app.t.refOf(app.threadId);
      expect(now).not.toBe(old);
      const states = fs.readdirSync(path.join(app.t.home, 'states')).sort();
      // As a backup from before that says it. The command itself has its own test.
      app.t.server.repo.db.run('UPDATE machines SET ref = ?', old);
      app.t.server.repo.db.run('UPDATE machine_setup SET is_on = ?', isOn ? 1 : 0);
      await app.restart();
      await app.t.server.machines.settled();
      expect(app.t.areThere()).toEqual([now]);
      expect(app.t.store.ofThread(app.threadId)!.ref).toBe(now);
      expect(fs.readFileSync(app.t.at(app.threadId, 'shop/mine.txt'), 'utf8')).toBe('mine\n');
      if (!isOn) expect(fs.readdirSync(path.join(app.t.home, 'states')).sort()).toEqual(states);
    });
  }
});

describe('without a project', { timeout: 120_000 }, () => {
  it('the very first question has a way back, also with a file that was sent with it', async () => {
    const t = await bootMachines();
    const talk = await Talk.in(t);
    const file = await t.give(talk.threadId, 'list.txt', 'apples');
    const one = await talk.ask(run('cat from-you/list.txt > note.txt'), 'claude', { givenFiles: [file] });
    expect((await talk.answer(one)).back).toMatchObject({ answers: 1, steps: 1, canTryAgain: true });
    expect((await talk.back({ to: one })).status).toBe(200);
    expect(t.areThere()).toEqual([]);
    const { body } = await talk.back({ undo: true });
    expect(body.at).toEqual(expect.any(Number));
    expect(talk.noted()).toBe('apples');
    const again = await talk.back({ to: one, again: true });
    await t.finish(again.body.run!.id);
    expect(talk.noted()).toBe('apples');
  });

  it('a second try of the same answer can go back again after going back, also when it was the first one', async () => {
    const t = await bootMachines();
    const talk = await Talk.in(t);
    let last = await talk.ask(note('one'));
    for (const [text, before] of [['one', null], ['two', 'one']] as const) {
      if (before !== null) last = await talk.ask(note(text));
      expect((await talk.back({ to: last })).status).toBe(200);
      expect(talk.noted()).toBe(before);
      const { message } = await t.retry(last);
      expect(talk.noted()).toBe(text);
      expect((await talk.answer(message!.id)).back).toMatchObject({ answers: 1, steps: 1 });
      expect((await talk.back({ to: message!.id })).status).toBe(200);
      expect(talk.noted()).toBe(before);
      expect((await talk.back({ undo: true })).status).toBe(200);
      expect(talk.noted()).toBe(text);
    }
  });

  it('the AI is told nothing new until somebody went back, and then exactly that', async () => {
    const told: string[] = [];
    for (const hasStates of [true, false]) {
      const root = newRoot();
      const machines = hasStates ? {} : { place: placeWithoutStates(root) };
      const t = await bootMachines({ root, machines });
      const talk = await Talk.in(t);
      const one = await talk.ask(note('one'));
      await talk.ask(note('two'));
      const calls = (): string => t.calls.map(({ system, prompt }) => `${system}\n${prompt}`).join('\n').replaceAll(t.home, 'HOME').replaceAll(talk.id, 'ID');
      told.push(calls());
      if (!hasStates) continue;
      expect(calls()).not.toContain('took this computer back');
      const blockOf = (): string => t.calls.at(-1)!.system.slice(t.calls.at(-1)!.system.lastIndexOf('<workspace_state>\n'));
      // Back and forth without a question in between is as if nothing had been.
      await talk.back({ to: one });
      await talk.back({ undo: true });
      await talk.ask(note('three'));
      expect(blockOf()).not.toContain(WENT_BACK);
      await talk.back({ to: one });
      await talk.ask(note('four'));
      expect(blockOf()).toMatch(new RegExp(`^<workspace_state>\\n${WENT_BACK} `));
      // Then it stays said, because the conversation still tells of what is gone.
      await talk.back({ undo: true });
      await talk.ask(note('five'));
      expect(blockOf()).toContain(WENT_BACK);
    }
    expect(told[0]!.replace(/\d+ [ap]m|\d+:\d+/gi, '')).toBe(told[1]!.replace(/\d+ [ap]m|\d+:\d+/gi, ''));
  });

  it('what is too old goes within the hour, while the app runs', async () => {
    const clock = new HandClock();
    const t = await bootMachines({ clock });
    const talk = await Talk.in(t);
    await talk.ask(note('one'));
    clock.at += 60_000;
    const two = await talk.ask(note('two'));
    const states = (): string[] => fs.readdirSync(path.join(t.home, 'states'));
    expect(states()).toHaveLength(1);
    clock.at += 15 * 24 * 60 * 60_000;
    t.server.machines.tidy();
    await t.server.machines.settled();
    expect(states()).toEqual([]);
    expect((await talk.answer(two)).back).toEqual({ why: 'gone' });
  });

  it('the exported conversation says which answers were taken back', async () => {
    const t = await bootMachines();
    const talk = await Talk.in(t);
    await talk.ask(note('one'));
    const two = await talk.ask(note('two'));
    const exported = async (): Promise<string> => (await fetch(`${t.server.baseUrl}/api/threads/${talk.threadId}/export`)).text();
    const line = 'Taken back: the workspace was set back to before this answer.';
    expect(await exported()).not.toContain(line);
    await talk.back({ to: two });
    expect((await exported()).split(line)).toHaveLength(2);
  });
});
