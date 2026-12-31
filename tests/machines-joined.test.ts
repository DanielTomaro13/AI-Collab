import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { networkEnvOf } from '../src/server/adapters/cli-env.js';
import type { AppConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { createLogger } from '../src/server/logger.js';
import { createMachines } from '../src/server/machines/index.js';
import { placeFor } from '../src/server/machines/places/index.js';
import type { Place } from '../src/server/machines/places/types.js';
import { readSetup, writeSetup } from '../src/server/machines/setup.js';
import { MachineStore } from '../src/server/machines/store.js';
import type { NetworkNow } from '../src/server/machines/wall-check.js';
import { isClosedOff, MACHINE_LIMITS, type WallCheck } from '../src/shared/machines.js';
import { openMac } from './mac-page-visitor.js';
import { ground, HandClock, later } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';
import { NETWORK, npm, vmHere, type VmHere } from './vm-harness.js';

/** The app with the real driver, and the stand-in for its program. */
async function joined({ wall = null, from = '0.8.7' }: { wall?: WallCheck | null; from?: string } = {}) {
  await npm();
  const network: NetworkNow = { ...NETWORK, own: ['127.0.0.1'] };
  const read: string[] = [];
  const vm: VmHere = vmHere({
    networkNow: async () => network, waitMs: 300,
    read: async () => (read.push('read'), JSON.stringify({ microsandbox: { from } })),
  });
  await vm.place.prepare();
  vm.goesWrong({ wall: 'closed' });
  const g = ground({ isSetUp: false });
  const config: AppConfig = { ...g.config, pretendMachines: false, paths: { ...g.config.paths, machinesDir: vm.dir } };
  const setup = writeSetup(g.db, config, { place: 'vm', agents: ['claude'], size: SIZE, wall }, g.clock.now());
  // Here the helper runs on this computer, so its folders are here too.
  const place: Place = { ...vm.place, folders: () => ({ work: path.join(vm.root, 'work'), outputs: path.join(vm.root, 'outputs') }) };
  const machines = createMachines({ ...g, config, place, publish: () => {}, freeBytes: async () => 100 * 1024 ** 3 });
  later(() => machines.end());
  const { id } = g.store.claim(g.thread('Mine'), setup.tag, g.clock.now());
  return { vm, g, machines, id, network, read, wallNow: () => readSetup(g.db, config)!.wall, tries: () => vm.calls().filter(({ args }) => args[0] === 'create').length };
}

describe('the app and the real place', () => {
  it('a set-up gets the driver of its own folder', () => {
    const { config, logger } = ground({ isSetUp: false });
    const dir = path.join(config.dataDir, 'vm');
    const place = placeFor('vm', dir, config, logger);
    expect(place.kind).toBe('vm');
    expect(place.mayStart && place.checkWall && place.lookAtVersion).toBeTruthy();
    // To ask for it makes nothing yet.
    expect(fs.existsSync(dir)).toBe(false);
    expect(placeFor('pretend', path.join(config.dataDir, 'pretend'), config, logger).kind).toBe('pretend');
  });

  it('hands over where a company proxy is, and no sign-in', () => {
    expect(networkEnvOf({ HTTPS_PROXY: 'http://proxy.example.invalid', CLAUDE_CODE_CLIENT_KEY: 'made-up', NO_PROXY: '' })).toEqual({ HTTPS_PROXY: 'http://proxy.example.invalid' });
  });

  it('tries the wall before the first start, keeps what came out, and does not try it again', async () => {
    const { machines, id, wallNow, tries } = await joined();
    const before = tries();
    await machines.wake(id);
    expect(isClosedOff(wallNow())).toBe(true);
    expect(machines.overview()).toMatchObject({ setup: { place: 'vm' }, machines: [{ id, state: 'awake' }] });
    // One to try it from, and the one of the conversation.
    expect(tries()).toBe(before + 2);
    await machines.stop(id);
    await machines.wake(id);
    expect(tries()).toBe(before + 2);
  });

  it('uses none that is still awake once a VPN came on, and tries the wall again first', async () => {
    const { machines, vm, id, network, wallNow, tries } = await joined();
    await machines.wake(id);
    const before = tries();
    await machines.wake(id);
    expect(tries()).toBe(before);
    Object.assign(network, { vpn: 'work', sign: 'home with work' });
    await expect(machines.wake(id)).rejects.toThrow('A VPN is on');
    expect(tries()).toBe(before + 1);
    expect(isClosedOff(wallNow())).toBe(false);
    expect((await vm.place.list()).filter(({ isOn }) => isOn)).toEqual([]);
  });

  it('starts nothing with a hole in the wall, and says which', async () => {
    const { machines, vm, id, wallNow } = await joined();
    vm.goesWrong({});
    await expect(machines.wake(id)).rejects.toThrow(/The workspace can reach your Mac|does not reach the internet|finds no name server/);
    expect(isClosedOff(wallNow())).toBe(false);
    expect(wallNow()!.lines.length).toBeGreaterThan(0);
    expect((await vm.place.list()).filter(({ isOn }) => isOn)).toEqual([]);
  });

  it('a check from the page keeps the yes of the owner, and one that fails leaves nothing that counts', async () => {
    const { machines, vm, wallNow } = await joined({ wall: { at: 1, checkedFor: 'before', lines: [], yesTo: ['work'] } });
    expect(isClosedOff((await machines.check()).setup!.wall)).toBe(true);
    expect(wallNow()!.yesTo).toEqual(['work']);
    vm.goesWrong({ create: { refuse: true } });
    await expect(machines.check()).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Nobody could check') });
    expect(wallNow()).toMatchObject({ checkedFor: '', yesTo: ['work'] });
    expect(isClosedOff(wallNow())).toBe(false);
    // The next start tries it itself.
    vm.goesWrong({ wall: 'closed' });
    expect(isClosedOff((await machines.check()).setup!.wall)).toBe(true);
  });

  it('says itself what stands in the way of a start', async () => {
    const { machines, vm, id } = await joined({ from: '0.8.8' });
    await expect(machines.wake(id)).rejects.toThrow(/update/);
    expect((await vm.place.list()).filter(({ isOn }) => isOn)).toEqual([]);
    const other = await joined();
    await other.machines.wake(other.id);
    await other.machines.stop(other.id);
    const file = path.join(other.vm.dir, 'm', 'machines.json');
    const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { config: { network: { policy: { rules: unknown[] } } } }>;
    for (const one of Object.values(kept)) one.config.network.policy.rules.splice(3, 1);
    fs.writeFileSync(file, JSON.stringify(kept));
    await expect(other.machines.wake(other.id)).rejects.toThrow('older rules');
  });

  it('looks from time to time whether the program is still allowed, but not while workspaces are off', async () => {
    const [on, off] = [await joined(), await joined()];
    await off.machines.lower({ isOn: false });
    off.machines.tidy();
    on.machines.tidy();
    await expect.poll(() => on.read.length).toBe(1);
    expect(off.read).toEqual([]);
  });
});

describe('the page on the Mac and the app, each in a process of its own', () => {
  it('go one way together: set up there, used here, taken away on either side, and gone', async () => {
    await npm();
    const network: NetworkNow = { ...NETWORK, own: ['127.0.0.1'] };
    const vm = vmHere({ networkNow: async () => network, waitMs: 300 });
    const mac = await openMac({
      workspacesDir: vm.dir,
      workspaces: {
        place: vm.place, look: async () => [{ id: 'claude', can: 'yes' }, { id: 'grok', can: 'yes' }], isAppRunning: async () => true, isBuilt: () => true, macMemoryMb: 16_384,
      },
    });
    later(() => mac.close());
    // The app was there first and knows nothing yet.
    const db = new DbClient(mac.config.paths.dbPath);
    later(() => db.close());
    const clock = new HandClock(Date.now());
    const app = createMachines({
      db, config: mac.config, clock, logger: createLogger('error', undefined, { stdoutWriter: () => {} }), publish: () => {},
      place: vm.place, freeBytes: async () => 100 * 1024 ** 3,
    });
    later(() => app.end());
    expect(app.overview()).toMatchObject({ setup: null, machines: [] });

    await vm.place.prepare();
    vm.goesWrong({ wall: 'closed' });
    const v = await mac.visitor.press('Workspaces');
    await v.press('Make it for Claude and Grok');
    expect(v.title).toBe('Your workspaces are ready');
    expect(app.overview().setup).toMatchObject({ isOn: true, agents: ['claude', 'grok'] });
    expect(isClosedOff(app.overview().setup!.wall)).toBe(true);

    const store = new MachineStore(db);
    const { id: threadId } = new Repository(db).createThread({ title: 'Price list for the market' });
    store.switchThread(threadId, { isOn: true, knowsYou: false });
    const { id } = store.claim(threadId, readSetup(db, mac.config)!.tag, Date.now());
    await app.wake(id);
    const page = () => v.open(`${mac.page.url}workspaces`);
    expect((await page()).text).toMatch(/Price list for the market Switched on now/);

    // Taken away on the phone, and the Mac says so.
    await app.lower({ withoutAgents: ['grok'] });
    expect((await page()).text).toMatch(/Who may use one Claude /);
    // Switched off on the Mac. The app sees it with its next look and starts none again.
    await v.press('Switch all off');
    expect((await vm.place.list()).some(({ isOn }) => isOn)).toBe(false);
    expect(app.overview().setup!.isOn).toBe(false);
    clock.pass(MACHINE_LIMITS.lookAtSpaceMs);
    await expect.poll(() => app.overview().machines).toMatchObject([{ id, state: 'off' }]);
    await expect(app.wake(id)).rejects.toMatchObject({ status: 409 });

    await v.open(`${mac.page.url}workspaces/delete`);
    await v.press('Delete everything');
    expect(app.overview()).toMatchObject({ setup: null, machines: [] });
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(new Repository(db).getThread(threadId)).toMatchObject({ title: 'Price list for the market' });
  });
});
