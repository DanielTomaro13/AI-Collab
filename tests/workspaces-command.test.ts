import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { readSetup, writeSetup } from '../src/server/machines/setup.js';
import { MachineStore } from '../src/server/machines/store.js';
import type { WallCheck } from '../src/shared/machines.js';
import { SIZE } from './machines-made-up.js';
import { NO_ENV_FILE } from './no-env-file.js';
import { npm, shortDir, vmHere, type VmHere } from './vm-harness.js';

const GOOD: WallCheck = { at: Date.now(), checkedFor: 'home', lines: [{ to: 'internet', found: 'open' }, { to: 'this_mac', found: 'closed' }] };

let vm: VmHere;
let env: Record<string, string>;
let config: AppConfig;
let db: DbClient;
beforeEach(async () => {
  await npm();
  vm = vmHere();
  const dir = shortDir();
  env = {
    ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: dir,
    AI_COLLAB_DATA_DIR: path.join(dir, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(dir, 'sandbox'), AI_COLLAB_WORKSPACES_DIR: vm.dir,
  };
  config = loadConfig(env, { envFilePath: null, baseEnv: {} });
  db = new DbClient(config.paths.dbPath);
});
afterEach(() => db.close());

const command = async (...args: string[]) =>
  promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'scripts/workspaces.ts', ...args], { env }).then(
    ({ stdout }) => ({ ok: true, text: stdout }),
    (err: { stderr: string }) => ({ ok: false, text: err.stderr }),
  );
async function setUp(): Promise<void> {
  await vm.place.prepare();
  writeSetup(db, config, { place: 'vm', agents: ['claude', 'grok'], size: SIZE, wall: GOOD }, 1);
}
const setup = () => readSetup(db, config);
async function used(title: string): Promise<{ id: string; threadId: string; ref: string }> {
  const store = new MachineStore(db);
  const { id: threadId } = new Repository(db).createThread({ title });
  store.switchThread(threadId, { isOn: true, knowsYou: false });
  const { id } = store.claim(threadId, setup()!.tag, Date.now());
  const ref = await vm.place.make({ id, size: SIZE });
  store.made(id, ref, SIZE, Date.now());
  return { id, threadId, ref };
}

describe('npm run workspaces', { timeout: 60_000 }, () => {
  it('says what there is, and makes nothing by looking', async () => {
    expect((await command('list')).text).toContain('Workspaces are not set up on this Mac yet.\n\nWorkspaces: a computer of their own');
    expect(fs.existsSync(vm.dir)).toBe(false);
    for (const words of [['check'], ['off', 'all'], ['delete', 'all', '--yes']]) {
      expect(await command(...words)).toEqual({ ok: false, text: 'Workspaces are not set up on this Mac yet. To do that: npm run workspaces\n' });
    }
    await setUp();
    expect((await command('list')).text).toMatch(/^Switched on for Claude and Grok\nUp to \d+ GB of disk each, [^\n]+\nClosed off\. Tried [^\n]+\nAll of it takes [^\n]+\n\nNo conversation has one yet\.\n$/);
    await used('Price list');
    expect((await command('list')).text).toMatch(/\n\nPrice list\n {2}Takes less than 0\.1 GB\. Last used [^\n]+\n$/);
  });

  it('shows a name without signs that would tell the Terminal something', async () => {
    await setUp();
    await used('Price \u001b[2J\u001b]0;x\u0007list\r\u202e');
    const { text } = await command('list');
    expect(text).toContain('\n\nPrice [2J]0;xlist\n');
    expect(text).not.toMatch(/[^\P{Cc}\n]|\u202e/u);
  });

  it('switches one off, or all of them', async () => {
    await setUp();
    const [one, other] = [await used('Price list'), await used('Holidays')];
    await vm.place.wake(one.ref);
    expect(await command('off', 'price', 'LIST')).toEqual({ ok: true, text: 'The workspace of "Price list" is off. You can switch it on again in the conversation.\n' });
    expect((await vm.place.list()).filter(({ isOn }) => isOn)).toEqual([]);
    expect(new MachineStore(db).switchOf(one.threadId)!.isOn).toBe(false);
    expect(new MachineStore(db).switchOf(other.threadId)!.isOn).toBe(true);
    expect(setup()!.isOn).toBe(true);
    expect(await command('off', 'Kitchen')).toEqual({ ok: false, text: expect.stringContaining('No conversation with a workspace is called "Kitchen".') });
    expect((await command('off')).ok).toBe(false);
    expect((await command('off', 'all')).text).toContain('no AI can use one');
    expect(setup()!.isOn).toBe(false);
  });

  it('deletes only after a clear yes, and asks which when two have the same name', async () => {
    await setUp();
    const one = await used('Price list');
    await used('Price list');
    const twice = await command('delete', 'Price list', '--yes');
    expect(twice).toEqual({ ok: false, text: expect.stringContaining('2 conversations are called "Price list". Give the number instead') });
    expect((await command('list')).text).toContain(`Its number: ${one.id}`);
    expect(await command('delete', one.id)).toEqual({ ok: false, text: expect.stringContaining(`-- delete "${one.id}" --yes`) });
    expect(await vm.place.list()).toHaveLength(2);
    expect((await command('delete', one.id, '--yes')).text).toBe('The workspace of "Price list" was deleted.\n');
    expect(await vm.place.list()).toHaveLength(1);
    expect((await command('delete', 'all')).text).toContain('The workspace of one conversation goes, with everything in it. The program and Linux go too. Together that is less than 0.1 GB. This cannot be undone.');
    expect(fs.existsSync(vm.dir)).toBe(true);
    expect(await command('delete', 'all', '--yes')).toEqual({ ok: true, text: 'Everything was deleted.\n' });
    expect(fs.existsSync(vm.dir)).toBe(false);
    expect(setup()).toBeNull();
  });

  it('ends with an error when nobody could look whether they are closed off', async () => {
    await setUp();
    vm.goesWrong({ create: { refuse: true } });
    const { ok, text } = await command('check');
    expect(ok).toBe(false);
    expect(text).toContain('Nobody could check whether the workspace is closed off, so it stays closed.');
    expect(setup()!.wall!.checkedFor).toBe('');
    expect((await command('list')).text).toContain('Nobody has checked yet');
  });

  it('names what it can do, and cannot set anything up', async () => {
    expect((await command('--help')).text).toContain('npm run workspaces -- delete all');
    expect(await command('on', 'all')).toEqual({ ok: false, text: expect.stringContaining('Unknown command "on".') });
  });
});
