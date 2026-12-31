import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { networkEnvOf } from '../src/server/adapters/cli-env.js';
import type { AppConfig } from '../src/server/config.js';
import { createMachines } from '../src/server/machines/index.js';
import { placeFor } from '../src/server/machines/places/index.js';
import type { Place } from '../src/server/machines/places/types.js';
import { readSetup, writeSetup } from '../src/server/machines/setup.js';
import type { NetworkNow } from '../src/server/machines/wall-check.js';
import { isClosedOff, type WallCheck } from '../src/shared/machines.js';
import { ground, later } from './machines-holding.js';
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

  it('starts nothing with a hole in the wall, and says which', async () => {
    const { machines, vm, id, wallNow } = await joined();
    vm.goesWrong({});
    await expect(machines.wake(id)).rejects.toThrow(/It can reach this Mac|does not reach the internet|finds no name server/);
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
