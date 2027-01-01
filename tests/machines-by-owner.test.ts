import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import { DbClient } from '../src/server/db/client.js';
import { aisHere, updateWords } from '../src/server/machines/ais-here.js';
import { OwnMachines } from '../src/server/machines/by-owner.js';
import { PlaceTrouble } from '../src/server/machines/places/types.js';
import type { VmPlace } from '../src/server/machines/places/vm.js';
import { isElsewhere, lowerSetup, readSetup, writeSetup, writeWall } from '../src/server/machines/setup.js';
import { isClosedOff, type WallCheck } from '../src/shared/machines.js';
import { ground, later } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';
import { npm, vmHere } from './vm-harness.js';

/** What the owner does on the Mac itself: with the real driver, and the stand-in for its program. */

const GOOD: WallCheck = { at: 1, checkedFor: 'home', lines: [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }] };

async function world() {
  await npm();
  const vm = vmHere();
  const g = ground({ isSetUp: false });
  const config = { ...g.config, pretendMachines: false, paths: { ...g.config.paths, machinesDir: vm.dir } };
  const own = new OwnMachines(g.db, config, vm.place);
  /** One of a conversation that works. */
  const used = async (title: string, at = g) => {
    const threadId = at.thread(title);
    const { id } = at.store.claim(threadId, readSetup(at.db, config)!.tag, 1);
    const ref = await vm.place.make({ id, size: SIZE });
    at.store.made(id, ref, SIZE, 1);
    return { id, threadId, ref };
  };
  const setUp = () => writeSetup(g.db, config, { place: 'vm', agents: ['claude'], size: SIZE, wall: GOOD }, 1);
  return { vm, g, config, own, used, setUp };
}

describe('the end of everything', () => {
  it('takes the workspaces, the program and Linux, and switches it off in every conversation', async () => {
    const { vm, g, config, own, used, setUp } = await world();
    await vm.place.prepare();
    setUp();
    const { threadId, ref } = await used('Mine');
    await vm.place.wake(ref);
    await own.removeAll();
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(readSetup(g.db, config)).toBeNull();
    // It was here, and the owner has deleted it. That is not another Mac.
    expect(isElsewhere(g.db, config)).toBe(false);
    expect(g.store.list()).toEqual([]);
    expect(g.store.switchOf(threadId)).toMatchObject({ isOn: false });
    // The app switches off what it had on. There is nothing left that could be on.
    await vm.place.off(ref);
  }, 20_000);

  it('leaves what belongs to another AI-Collab that uses the same folder', async () => {
    const { vm, g, config, own, used, setUp } = await world();
    await vm.place.prepare();
    setUp();
    const mine = await used('Mine');
    const otherPath = path.join(g.root, 'other.db');
    const other = new DbClient(otherPath);
    later(() => other.close());
    const theirs = writeSetup(other, { ...config, paths: { ...config.paths, dbPath: otherPath } }, { place: 'vm', agents: ['claude'], size: SIZE, wall: GOOD }, 1);
    const ref = await vm.place.make({ id: `${theirs.tag}-one`, size: SIZE });
    expect(own.isShared()).toBe(true);
    await own.removeAll();
    expect((await vm.place.list()).map((one) => one.ref)).toEqual([ref]);
    expect(ref).not.toBe(mine.ref);
    expect(vm.place.isReady()).toBe(true);
    expect(readSetup(g.db, config)).toBeNull();
    expect(readSetup(other, { ...config, paths: { ...config.paths, dbPath: otherPath } })).toMatchObject({ tag: theirs.tag });
  }, 20_000);

  it('takes what is left from before an older backup, but never what another AI-Collab has set up', async () => {
    const { vm, g, config, own, setUp } = await world();
    await vm.place.prepare();
    setUp();
    // As after going back to a backup that knew nothing of workspaces.
    g.db.run('DELETE FROM machine_setup');
    expect(own.hasLeftover()).toBe(true);
    const otherPath = path.join(g.root, 'other.db');
    const other = new DbClient(otherPath);
    later(() => other.close());
    writeSetup(other, { ...config, paths: { ...config.paths, dbPath: otherPath } }, { place: 'vm', agents: ['claude'], size: SIZE, wall: GOOD }, 1);
    expect(own.hasLeftover()).toBe(false);
    await own.removeAll();
    // Nor a folder that somebody named by mistake.
    const theirs = path.join(g.root, 'Documents');
    fs.mkdirSync(theirs);
    fs.writeFileSync(path.join(theirs, 'letter.txt'), 'x');
    const wrong = new OwnMachines(g.db, { ...config, paths: { ...config.paths, machinesDir: theirs } }, vmHere({}, { machinesDir: theirs }).place);
    expect(wrong.hasLeftover()).toBe(false);
    await wrong.removeAll();
    expect(fs.readdirSync(theirs)).toEqual(['letter.txt']);
    expect(vm.place.isReady()).toBe(true);
    other.close();
    fs.rmSync(otherPath);
    await own.removeAll();
    expect(fs.existsSync(vm.dir)).toBe(false);
  }, 20_000);

  it('works too when the program does not answer any more', async () => {
    const { vm, g, config, own, used, setUp } = await world();
    await vm.place.prepare();
    setUp();
    await used('Mine');
    vm.goesWrong({ ls: { refuse: true } });
    await own.removeAll();
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(readSetup(g.db, config)).toBeNull();
  }, 20_000);
});

describe('the one of a conversation', () => {
  /** A workspace that was gone back with, with two moments and with a project in it. */
  async function withMoments(w: Awaited<ReturnType<typeof world>>, title: string) {
    const one = await w.used(title);
    const states = w.vm.place.states!;
    const ids = [`${one.id}-s00000001`, `${one.id}-s00000002`];
    for (const id of ids) {
      await states.save(one.ref, id, new AbortController().signal);
      w.g.db.run(`INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, files_json, results_json) VALUES (?, ?, 1, 1, 1, '{}', '[]', '[]')`, id, one.id);
    }
    w.g.db.run(
      `INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, yes_at, made_at) VALUES (?, 'p1', '/shop', 'shop', 'in', 1, 1)`, one.threadId,
    );
    const base = path.join(w.config.dataDir, 'bases', one.threadId);
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'x.pack'), 'x');
    return { ...one, ids, base };
  }

  it('says which project is in it, and whether there is anything to go back to', async () => {
    const w = await world();
    await w.vm.place.prepare();
    w.setUp();
    const mine = await withMoments(w, 'Mine');
    const other = await w.used('Other');
    const all = new Map((await w.own.list()).map((one) => [one.id, one]));
    expect(all.get(mine.id)).toMatchObject({ project: 'shop', hasMoments: true });
    expect(all.get(other.id)).toMatchObject({ project: null, hasMoments: false });
    // A project that is chosen and not in there yet is not in it, nor one that was in another machine.
    w.g.db.run('UPDATE machine_projects SET made_at = 5');
    expect((await w.own.list()).find(({ id }) => id === mine.id)).toMatchObject({ project: null });
  }, 60_000);

  it('is still there after it went back to the beginning, and can be deleted with its moments', async () => {
    const w = await world();
    const { vm, g, own } = w;
    await vm.place.prepare();
    w.setUp();
    const mine = await withMoments(w, 'Mine');
    const other = await w.used('Other');
    for (const { id, ref } of [mine, other]) {
      await vm.place.remove(ref);
      g.store.unmade(id);
    }
    const all = await own.list();
    // The other one has nothing in it and nothing to go back to.
    expect(all.map(({ id }) => id)).toEqual([mine.id]);
    expect(all[0]).toMatchObject({ isOn: false, hasMoments: true, project: null });
    await own.remove(all[0]!);
    expect(await vm.place.states!.list()).toEqual([]);
    expect(await own.list()).toEqual([]);
  }, 60_000);

  it('goes with its moments, with every machine that holds its name, and with what is kept of its project', async () => {
    const w = await world();
    const { vm, g, own } = w;
    await vm.place.prepare();
    w.setUp();
    const mine = await withMoments(w, 'Mine');
    const other = await withMoments(w, 'Other');
    // As when the app is just going back with it.
    await vm.place.states!.back({ id: mine.id, state: mine.ids[0]!, size: SIZE });
    await own.remove(mine);
    expect((await vm.place.list()).map(({ ref }) => ref)).toEqual([other.ref]);
    expect((await vm.place.states!.list()).sort()).toEqual(other.ids);
    expect(g.store.list().map(({ id }) => id)).toEqual([other.id]);
    expect(g.db.all('SELECT thread_id AS id FROM machine_projects')).toEqual([{ id: other.threadId }]);
    expect([mine.base, other.base].map((dir) => fs.existsSync(dir))).toEqual([false, true]);
    expect(g.store.switchOf(mine.threadId)).toMatchObject({ isOn: false });
  }, 60_000);

  it('stays known while the program does not answer, and one part that does not go does not hold up the others', async () => {
    const w = await world();
    const { vm, g, own } = w;
    await vm.place.prepare();
    w.setUp();
    const mine = await withMoments(w, 'Mine');
    const place: VmPlace = { ...vm.place, list: () => Promise.reject(new Error('it does not answer')), isReady: () => false };
    await expect(new OwnMachines(g.db, w.config, place).remove(mine)).rejects.toThrow('it does not answer');
    expect(g.store.get(mine.id)).not.toBeNull();
    vm.goesWrong({ 'snap rm': { nothing: 2 } });
    await expect(own.remove(mine)).rejects.toMatchObject({ why: 'stays_on' });
    expect(await vm.place.list()).toEqual([]);
    expect(await vm.place.states!.list()).toHaveLength(1);
    await own.remove(mine);
    expect(await vm.place.states!.list()).toEqual([]);
  }, 60_000);

  it('with all of them go all moments, but not those of another AI-Collab in the same folder', async () => {
    const w = await world();
    const { vm, g, own, config } = w;
    await vm.place.prepare();
    w.setUp();
    const mine = await withMoments(w, 'Mine');
    const otherPath = path.join(g.root, 'other.db');
    const other = new DbClient(otherPath);
    later(() => other.close());
    const theirs = writeSetup(other, { ...config, paths: { ...config.paths, dbPath: otherPath } }, { place: 'vm', agents: ['claude'], size: SIZE, wall: GOOD }, 1);
    const id = `${theirs.tag}-one`;
    await vm.place.states!.save(await vm.place.make({ id, size: SIZE }), `${id}-s00000001`, new AbortController().signal);
    await own.removeAll();
    expect(await vm.place.states!.list()).toEqual([`${id}-s00000001`]);
    expect((await vm.place.list()).map(({ ref }) => ref)).toEqual([`vm-${id}`]);
    expect(g.db.all('SELECT * FROM machine_projects')).toEqual([]);
    expect(fs.existsSync(mine.base)).toBe(false);
  }, 60_000);
});

describe('making it', () => {
  it('leaves nothing when it is stopped while it looks at the wall, and keeps what was there before', async () => {
    const { vm, g, config, setUp } = await world();
    let stopper = new AbortController();
    const place: VmPlace = {
      ...vm.place,
      checkWall: async (_before, signal) => {
        stopper.abort();
        signal!.throwIfAborted();
        return GOOD;
      },
    };
    const own = new OwnMachines(g.db, config, place);
    const next = { agents: ['claude' as const], size: SIZE };
    await expect(own.make(next, () => {}, stopper.signal)).rejects.toThrow(/abort/i);
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(own.setup()).toBeNull();

    await vm.place.prepare();
    setUp();
    stopper = new AbortController();
    await expect(own.make(null, () => {}, stopper.signal)).rejects.toThrow(/abort/i);
    expect(vm.place.isReady()).toBe(true);
    expect(own.setup()!.wall).toEqual(GOOD);
  }, 20_000);
});

describe('a yes of the owner', () => {
  const VPN: WallCheck = { ...GOOD, lines: [...GOOD.lines, { to: 'vpn', found: 'open', sign: 'work' }] };

  it('counts only where nothing else is open, and a workspace that is on goes off when it is taken back', async () => {
    const { vm, g, own, used, setUp } = await world();
    await vm.place.prepare();
    setUp();
    writeWall(g.db, { ...VPN, lines: [...VPN.lines, { to: 'home_network', found: 'open' }] });
    own.goOn();
    expect(own.setup()!.wall!.yesTo ?? []).toEqual([]);
    writeWall(g.db, VPN);
    own.goOn();
    expect(isClosedOff(own.setup()!.wall)).toBe(true);
    const { ref } = await used('Mine');
    await vm.place.wake(ref);
    await own.takeYesBack();
    expect(isClosedOff(own.setup()!.wall)).toBe(false);
    expect(await vm.place.list()).toEqual([{ ref, isOn: false }]);
  }, 20_000);

  it('is not enough where a check finds something else open: what is on goes off then, also when nobody could look', async () => {
    const { vm, g, config, own, used, setUp } = await world();
    await vm.place.prepare();
    setUp();
    const { ref } = await used('Mine');
    const looks = (checkWall: VmPlace['checkWall']) => new OwnMachines(g.db, config, { ...vm.place, checkWall });
    await vm.place.wake(ref);
    await looks(async () => GOOD).check();
    expect(await vm.place.list()).toEqual([{ ref, isOn: true }]);
    await looks(async () => VPN).check();
    expect(await vm.place.list()).toEqual([{ ref, isOn: false }]);

    writeWall(g.db, GOOD);
    await vm.place.wake(ref);
    const broken = looks(async () => Promise.reject(new PlaceTrouble('does_not_start', 'Nobody could check it.')));
    await expect(broken.check()).rejects.toThrow('Nobody could check it.');
    expect(await vm.place.list()).toEqual([{ ref, isOn: false }]);
    expect(isClosedOff(own.setup()!.wall)).toBe(false);
    // Whoever cannot check it may not be able to switch it off either. Then the first of the two is told.
    broken.place.list = async () => Promise.reject(new Error('It does not answer.'));
    await expect(broken.check()).rejects.toThrow('Nobody could check it.');
  }, 20_000);
});

describe('one workspace', () => {
  it('that the program does not know any more can still be taken off the list', async () => {
    const { vm, g, own, used, setUp } = await world();
    await vm.place.prepare();
    setUp();
    const { id, threadId, ref } = await used('Mine');
    await vm.place.remove(ref);
    expect(await own.list()).toMatchObject([{ id, isOn: false }]);
    await own.remove({ id, threadId, ref });
    expect(g.store.list()).toEqual([]);
  });

  it('is found again after an older backup that knew nothing of workspaces', async () => {
    const { vm, g, config, setUp } = await world();
    await vm.place.prepare();
    const { tag } = setUp();
    // The backup was made before, so the row is gone. The folder still says whose it is.
    g.db.run('DELETE FROM machine_setup');
    expect(setUp().tag).toBe(tag);
    expect(readSetup(g.db, config)).toMatchObject({ tag });
  });
});

describe('who may use one', () => {
  it('changes only from what the owner has seen', async () => {
    const { g, own, setUp } = await world();
    expect(own.change({ agents: ['claude'] })).toBe(false);
    setUp();
    lowerSetup(g.db, { withoutAgents: ['claude'] });
    expect(own.change({ agents: ['claude', 'grok'] }, 'claude')).toBe(false);
    expect(own.setup()!.agents).toEqual([]);
    expect(own.change({ agents: ['grok'] }, '')).toBe(true);
    expect(own.setup()).toMatchObject({ agents: ['grok'], isOn: true });
    // It is still off for whoever has switched it off, until the owner switches it on.
    lowerSetup(g.db, { isOn: false });
    own.change({ size: { ...SIZE, diskGb: 5 } });
    expect(own.setup()!.isOn).toBe(false);
  });

  it('is only an AI that is set up here, and that costs no money for each question', async () => {
    const { config } = ground({ isSetUp: false });
    const health: Record<string, unknown> = {
      claude: { enabled: true, ready: true }, antigravity: { enabled: true, ready: false, authStatus: 'missing' },
      codex: { enabled: true, ready: true }, grok: { enabled: true, ready: true },
    };
    const registry = {
      getHealth: async (id: string) => health[id],
      getCapabilities: (id: string) => ({ machine: id === 'grok' ? 'too_old' : 'yes' }),
      costsMoney: (id: string) => id === 'codex',
    } as unknown as AdapterRegistry;
    expect(await aisHere(config, registry)).toEqual([{ id: 'claude', can: 'yes' }, { id: 'grok', can: 'too_old' }]);
  });

  it('gets words for a program that is too old', () => {
    expect(updateWords([])).toBeNull();
    expect(updateWords(['claude'])).toBe('Claude has to be updated first. A workspace needs Claude 2.1.274 or newer. In the Terminal: claude update');
    expect(updateWords(['claude', 'grok'])).toMatch(/^Claude and Grok have to be updated first\. .*In the Terminal: claude update and then grok update$/);
  });
});
