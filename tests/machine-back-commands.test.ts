import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { checkWorkspaces } from '../scripts/check-workspaces.js';
import { keepMachinesOff, readMachines } from '../scripts/restored-machines.js';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import { DbClient } from '../src/server/db/client.js';
import { tidyMachines } from '../src/server/machines/keeper.js';
import { lowerSetup, writeSetup } from '../src/server/machines/setup.js';
import { MachineStore } from '../src/server/machines/store.js';
import { asleep, moments, read, save } from './machine-moments.js';
import { ground, setupOf, type Ground } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';
import { NO_ENV_FILE } from './no-env-file.js';
import { newRoot, removeRoots } from './restore-harness.js';
import { npm, vmHere, type VmHere } from './vm-harness.js';

/** The commands and the start of the app, where a workspace got another name by going back, or has moments that go with it. */

afterEach(removeRoots);

const start = (at: Ground, place = at.place as Parameters<typeof tidyMachines>[0]['place']) =>
  tidyMachines({ place, store: at.store, setup: setupOf(at)!, logger: at.logger });

describe('a workspace that has another name than its row says', { timeout: 60_000 }, () => {
  for (const isOn of [true, false]) {
    it(`keeps its work at the next start, with workspaces switched ${isOn ? 'on' : 'off'}`, async () => {
      const at = moments();
      const one = await asleep(at, 'mine');
      const old = at.store.get(one.id)!.ref!;
      const state = await save(at, one.id);
      const now = await at.place.states!.back({ id: one.id, state, size: SIZE });
      await at.place.remove(old);
      if (!isOn) lowerSetup(at.db, { isOn: false });
      await start(at);
      expect(at.store.get(one.id)).toMatchObject({ ref: now });
      expect((await at.place.list()).map(({ ref }) => ref)).toEqual([now]);
      expect(read(at.work(one.threadId))).toBe('mine');
      // Once more changes nothing.
      await start(at);
      expect(at.store.get(one.id)!.ref).toBe(now);
      await at.states.tidy();
      expect(at.states.list().map(({ id }) => id)).toEqual([state]);
    });
  }

  it('is not looked for where nobody can go back, and never taken from two', async () => {
    const at = moments();
    const one = await asleep(at, 'mine');
    const old = at.store.get(one.id)!.ref!;
    const state = await save(at, one.id);
    const both = [await at.place.states!.back({ id: one.id, state, size: SIZE }), await at.place.states!.back({ id: one.id, state, size: SIZE })];
    await at.place.remove(old);
    lowerSetup(at.db, { isOn: false });
    await start(at);
    expect(at.store.get(one.id)!.ref).toBeNull();
    // While they are off nothing is deleted, so somebody can still look which one it is.
    expect((await at.place.list()).map(({ ref }) => ref).sort()).toEqual(both.sort());

    const plain = ground();
    const { states: _none, ...place } = plain.place;
    const threadId = plain.thread('Another one');
    const { id } = plain.store.claim(threadId, setupOf(plain)!.tag, 1);
    plain.store.made(id, `pretend-${id}`, SIZE, 1);
    await plain.place.make({ id, size: SIZE });
    plain.db.run('UPDATE machines SET ref = ? WHERE id = ?', `old-${id}`, id);
    await start(plain, place as never);
    expect(plain.store.get(id)!.ref).toBeNull();
  });

  it('gets that name in an older backup, but only where the backup knows of a machine', () => {
    const root = newRoot();
    const threads = ['a', 'b', 'c'];
    const open = (name: string): { db: DbClient; store: MachineStore; ids: string[] } => {
      const db = new DbClient(path.join(root, name));
      writeSetup(db, ground().config, { place: 'pretend', agents: ['claude'], size: SIZE, wall: null }, 1);
      const store = new MachineStore(db);
      const ids = threads.map((thread) => {
        db.run("INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, 'x', 1, 1)", thread);
        const { id } = store.claim(thread, 'tag', 1);
        db.run('UPDATE machines SET id = ? WHERE id = ?', `m-${thread}`, id);
        return `m-${thread}`;
      });
      return { db, store, ids };
    };
    const [now, backup] = [open('now.db'), open('backup.db')];
    const { ids } = now;
    for (const id of [ids[0]!, ids[1]!]) backup.store.made(id, `${id}-old`, SIZE, 1);
    for (const id of [ids[0]!, ids[2]!]) now.store.made(id, `${id}-new`, SIZE, 1);
    keepMachinesOff(backup.db, readMachines(now.db));
    const refs = ids.map((id) => backup.store.get(id)!.ref);
    now.db.close();
    backup.db.close();
    expect(refs).toEqual(['m-a-new', 'm-b-old', null]);
  });
});

describe('the commands for workspaces', { timeout: 60_000 }, () => {
  async function world(): Promise<{ vm: VmHere; g: Ground; config: Ground['config']; id: string; threadId: string }> {
    await npm();
    const vm = vmHere();
    const g = ground({ isSetUp: false });
    const config = { ...g.config, pretendMachines: false, paths: { ...g.config.paths, machinesDir: vm.dir } };
    await vm.place.prepare();
    const wall = { at: Date.now(), checkedFor: 'home', lines: [{ to: 'internet' as const, found: 'open' as const }, { to: 'this_mac' as const, found: 'closed' as const }] };
    const { tag } = writeSetup(g.db, config, { place: 'vm', agents: ['claude'], size: SIZE, wall }, 1);
    const threadId = g.thread('Price list');
    const { id } = g.store.claim(threadId, tag, 1);
    g.store.made(id, await vm.place.make({ id, size: SIZE }), SIZE, 1);
    return { vm, g, config, id, threadId };
  }

  it('do not take one under another name for one that is left over', async () => {
    const { vm, g, config, id } = await world();
    const registry = {
      getHealth: async () => ({ enabled: true, ready: true }), getCapabilities: () => ({ machine: 'yes' }), costsMoney: () => false,
    } as unknown as AdapterRegistry;
    const names = async (): Promise<string> => JSON.stringify(await checkWorkspaces(config, registry, { place: vm.place }));
    const well = await names();
    expect(well).toContain('one conversation has one');
    g.db.run('UPDATE machines SET ref = ? WHERE id = ?', `${g.store.get(id)!.ref}-b00000000`, id);
    expect(await names()).toBe(well);
    g.db.run("UPDATE machines SET ref = 'another' WHERE id = ?", id);
    g.db.run("UPDATE machines SET id = 'another' WHERE id = ?", id);
    expect(await names()).not.toBe(well);
  });

  it('say before a delete what else goes', async () => {
    const { vm, g, id, threadId } = await world();
    const env = {
      ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: g.root, AI_COLLAB_DATA_DIR: g.config.dataDir,
      AI_COLLAB_SANDBOX_DIR: path.join(g.root, 'sandbox'), AI_COLLAB_WORKSPACES_DIR: vm.dir,
    };
    const command = (...args: string[]): Promise<string> =>
      promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'scripts/workspaces.ts', ...args], { env }).then(
        ({ stdout }) => stdout, (err: { stderr: string }) => err.stderr,
      );
    expect(await command('delete', 'Price list')).toBe(
      'Everything in the workspace of "Price list" goes. This cannot be undone. To do it: npm run workspaces -- delete "Price list" --yes\n',
    );
    g.db.run(
      `INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, files_json, results_json) VALUES (?, ?, 1, 9, 1, '{}', '[]', '[]')`, `${id}-s00000000`, id,
    );
    g.db.run(
      `INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, yes_at, media, suggests, inside, made_at, nr, leaves_json, unseen_json)
       VALUES (?, 'p', '/work/shop', 'shop', 'in', 1, 0, 1, 'shop', 1, 1, '[]', '[]')`, threadId,
    );
    const also = 'The copy of “shop” goes too. Your folder on the Mac stays as it is. The moments you can go back to go too.';
    expect(await command('delete', 'Price list')).toContain(`"Price list" goes. ${also} This cannot be undone.`);
    expect(await command('delete', 'all')).toContain(`with everything in it. ${also} The program and Linux`);
  });
});
