import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkWorkspaces } from '../scripts/check-workspaces.js';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import { DbClient } from '../src/server/db/client.js';
import type { VmPlace, VmTestOptions } from '../src/server/machines/places/vm.js';
import { whenWords } from '../src/server/machines/mac-page-workspace-views.js';
import { lowerSetup, writeSetup, writeWall } from '../src/server/machines/setup.js';
import type { WallCheck } from '../src/shared/machines.js';
import { ground } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';
import { NO_ENV_FILE } from './no-env-file.js';
import { npm, vmHere } from './vm-harness.js';

const GOOD: WallCheck = { at: 1, checkedFor: 'home', lines: [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }] };
const HOW = 'To see to it: npm run workspaces';

async function world({ tests, isTooOld = false }: { tests?: VmTestOptions; isTooOld?: boolean } = {}) {
  await npm();
  const vm = vmHere(tests);
  const g = ground({ isSetUp: false });
  const config = { ...g.config, pretendMachines: false, paths: { ...g.config.paths, machinesDir: vm.dir } };
  const registry = {
    getHealth: async () => ({ enabled: true, ready: true }),
    getCapabilities: (id: string) => ({ machine: isTooOld && id === 'claude' ? 'too_old' : 'yes' }),
    costsMoney: () => false,
  } as unknown as AdapterRegistry;
  const look = (place: Partial<VmPlace> = {}) => checkWorkspaces(config, registry, { place: { ...vm.place, ...place } });
  const setUp = async () => {
    await vm.place.prepare();
    return writeSetup(g.db, config, { place: 'vm', agents: ['claude', 'grok'], size: SIZE, wall: GOOD }, 1);
  };
  return { vm, g, config, registry, look, setUp };
}

describe('the doctor', () => {
  it('has no line while nothing is set up, and makes nothing by looking', async () => {
    const { vm, g, config, registry, look } = await world();
    expect(await look()).toEqual([]);
    expect(fs.existsSync(vm.dir)).toBe(false);
    const at = (dbPath: string) => checkWorkspaces({ ...config, paths: { ...config.paths, dbPath } }, registry);
    expect(await at(path.join(g.root, 'none.db'))).toEqual([]);
    new DbClient(path.join(g.root, 'old.db'), { autoMigrate: false }).close();
    expect(await at(path.join(g.root, 'old.db'))).toEqual([]);
    fs.writeFileSync(path.join(g.root, 'broken.db'), 'not a database');
    expect(await at(path.join(g.root, 'broken.db'))).toEqual([{ name: 'Workspaces', status: 'warn', summary: 'could not be looked up in the database', detail: HOW }]);
  });

  it('says how they stand, and starts none', async () => {
    const { vm, g, look, setUp } = await world();
    const { tag } = await setUp();
    const threadId = g.thread('A secret plan');
    const { id } = g.store.claim(threadId, tag, 1);
    g.store.made(id, await vm.place.make({ id, size: SIZE }), SIZE, 1);
    const before = vm.calls().length;
    const checks = await look();
    expect(checks).toMatchObject([
      { name: 'Workspaces', status: 'pass', summary: expect.stringMatching(/^switched on for Claude and Grok\. Closed off, tried /) },
      { name: 'Workspaces, space', status: 'pass', summary: expect.stringMatching(/^one conversation has one\. All of it takes /) },
    ]);
    expect(JSON.stringify(checks)).not.toContain('secret plan');
    expect(vm.calls().slice(before).map(({ args }) => args[0])).toEqual(['ls']);
    lowerSetup(g.db, { isOn: false });
    expect((await look())[0]).toMatchObject({ status: 'pass', summary: 'switched off' });
  });

  it('says what keeps them closed, without the addresses at home', async () => {
    const { g, look, setUp } = await world();
    await setUp();
    writeWall(g.db, { ...GOOD, lines: [...GOOD.lines, { to: 'home_network', found: 'open', tried: '192.168.1.1' }] });
    const [first] = await look();
    expect(first).toMatchObject({ status: 'warn', summary: 'stay closed', detail: expect.stringContaining('The workspace can reach your home network, so it stays closed.') });
    expect(first!.detail).toBe(`The workspace can reach your home network, so it stays closed.\n${HOW}`);
  });

  it('says when their program is missing, not allowed any more, or does not answer', async () => {
    let from = '0.8.7';
    const { vm, look, setUp } = await world({ tests: { read: async () => JSON.stringify({ microsandbox: { from } }) } });
    await setUp();
    vm.goesWrong({ ls: { refuse: true } });
    expect(await look()).toMatchObject([{ status: 'pass' }, { name: 'Workspaces, program', status: 'warn', summary: 'does not answer' }]);
    fs.writeFileSync(path.join(vm.dir, 'allowed.json'), JSON.stringify({ from, at: 1 }));
    from = '0.9.0';
    expect((await look())[0]).toMatchObject({ status: 'warn', summary: 'stay closed, because their program may not be used any more', detail: expect.stringContaining('npm run deploy:mac') });
    expect(await look({ isReady: () => false })).toMatchObject([{ status: 'warn', summary: 'need their program again' }]);
  });

  it('names the day of the last look at the version when nobody can look now', async () => {
    let isAway = false;
    const read = async () => {
      if (isAway) throw new Error('offline');
      return '{"microsandbox":{"from":"0.8.7"}}';
    };
    const { vm, look, setUp } = await world({ tests: { read } });
    await setUp();
    const words = async () => (await look())[0]!;
    expect((await words()).summary).not.toContain('looked');
    isAway = true;
    const lookedAt = (at: number) => fs.writeFileSync(path.join(vm.dir, 'allowed.json'), JSON.stringify({ from: '0.8.7', at }));
    lookedAt(Date.now() - 60 * 60_000);
    expect((await words()).summary).not.toContain('looked');
    const day = Date.now() - 9 * 24 * 60 * 60_000;
    lookedAt(day);
    expect(await words()).toMatchObject({ status: 'pass', summary: expect.stringContaining(`Whether their program is still allowed was last looked up ${whenWords(day)}, and cannot be now`) });
    isAway = false;
    expect((await words()).summary).not.toContain('looked');
  });

  it('says when this Mac cannot do it now, or when they belong to another one', async () => {
    const { g, look, setUp } = await world();
    await setUp();
    expect((await look({ check: async () => ({ isPossible: false, why: 'virtualization' }) }))[0]).toMatchObject({ status: 'warn', summary: 'are not possible now' });
    g.db.run("UPDATE machine_setup SET home = '/another/folder'");
    expect(await look()).toEqual([{
      name: 'Workspaces', status: 'warn', summary: 'were set up, but not on this Mac or not in this folder, so nobody can use one', detail: 'Make them again: npm run workspaces',
    }]);
  });

  it('names a program of an AI that is too old, and the second lock as it is', async () => {
    const { vm, look, setUp } = await world({ isTooOld: true });
    await setUp();
    const withLock = (secondLock: 'on' | 'missing') => look({ prepared: () => ({ ...vm.place.prepared()!, secondLock, said: 'not permitted' }) });
    expect(await withLock('on')).toMatchObject([{}, { name: 'Workspaces, second lock', status: 'pass' }, { name: 'Workspaces, AIs', status: 'warn', detail: expect.stringContaining('claude update') }, {}]);
    expect((await withLock('missing'))[1]).toMatchObject({ status: 'warn', detail: expect.stringContaining('not permitted') });
  });

  it('counts what belongs to no conversation', async () => {
    const { vm, look, setUp } = await world();
    const { tag } = await setUp();
    await vm.place.make({ id: `${tag}-left`, size: SIZE });
    expect((await look()).slice(1)).toMatchObject([{ summary: expect.stringMatching(/^no conversation has one\./) }, { name: 'Workspaces, left over', status: 'warn', summary: '1 belongs to no conversation' }]);
  });
});

describe('npm run db:backup', () => {
  it('says that a workspace is not in it, only when there are any', async () => {
    const { g, config, setUp } = await world();
    const env = { ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: g.root, AI_COLLAB_DATA_DIR: config.dataDir };
    const backUp = (name: string) =>
      execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'scripts/backup-db.ts', path.join(g.root, name)], { env, encoding: 'utf8' });
    expect(backUp('one.db')).not.toMatch(/workspace/i);
    await setUp();
    expect(backUp('two.db')).toContain('What is in your workspaces is not in the backup. After you go back to it they are off, and on another Mac you make them again: npm run workspaces\n');
  }, 30_000);
});
