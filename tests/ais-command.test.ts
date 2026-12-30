import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { permitsOf } from '../src/server/linked/permit.js';
import { LinkedStore } from '../src/server/linked/store.js';
import { openWorld, type ConnectionsWorld } from './connections-harness.js';
import { addLinked, CLOUD, GARAGE, STUDY, type LinkedInput } from './linked-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';

let world: ConnectionsWorld;
beforeEach(() => {
  world = openWorld();
});
afterEach(() => world.close());
const KEY = 'made-up-key-of-a-company';
const dataDir = () => path.join(world.root, 'data');

const command = async (...args: string[]) => {
  const env = { ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: world.root, AI_COLLAB_DATA_DIR: dataDir(), AI_COLLAB_SANDBOX_DIR: path.join(world.root, 'sandbox') };
  return promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'scripts/ais.ts', ...args], { env }).then(
    ({ stdout }) => ({ ok: true, text: stdout }),
    (err: { stderr: string }) => ({ ok: false, text: err.stderr }),
  );
};
function link(input: LinkedInput): void {
  const ai = addLinked(world.db, input);
  permitsOf(dataDir()).write(ai.id, { address: ai.address!, place: ai.place, ...(ai.place === 'company' ? { key: KEY } : {}) });
}
const areOn = () => new LinkedStore(world.db).all().map(({ isOn }) => isOn);

describe('npm run ais', () => {
  it('lists what is linked and how it stands, without a key', async () => {
    expect((await command('list')).text).toContain('No other AI is linked yet.\n\nOther AIs that you linked');
    link(STUDY);
    link({ ...GARAGE, isOn: false });
    link({ ...CLOUD, isOn: false, settings: { ...CLOUD.settings, testedAt: null } });
    addLinked(world.db, { ...STUDY, id: 'own:backup0001', name: 'From a backup' });
    expect((await command('list')).text).toBe(
      'Study (@study)\n  Switched on. On this Mac\n  small:8b\n\n' +
        'Garage (@garage)\n  Switched off. On another computer of yours (mini.local)\n  local\n\n' +
        'Cloud Example (@cloud-example)\n  Not tested yet. Cloud Example (api.example.com)\n  cloud-fast, with Deep cloud-deep\n\n' +
        'From a backup (@from-a-backup)\n  Not linked on this Mac. It comes from a backup, and nobody can ask it until you link it here.\n  small:8b\n',
    );
  });

  it('switches one off by its name or by what @ calls it, or all of them', async () => {
    for (const input of [STUDY, GARAGE, { ...STUDY, id: 'own:third00001' as const, name: 'The third' }]) link(input);
    expect(await command('off', 'STUDY')).toEqual({ ok: true, text: expect.stringContaining('Nobody can ask "Study" any more') });
    expect(await command('off', '@the-third')).toEqual({ ok: true, text: expect.stringContaining('"The third"') });
    expect(areOn()).toEqual([false, true, false]);
    expect(await command('off', 'Kitchen')).toEqual({ ok: false, text: 'No linked AI is called "Kitchen".\n' });
    expect((await command('off')).ok).toBe(false);
    expect(areOn()).toEqual([false, true, false]);
    expect((await command('off', 'all')).text).toMatch(/^Nobody can ask "[^"]+", "[^"]+" and "[^"]+" any more, and answers that they are writing now stop\. /);
    expect(areOn()).toEqual([false, false, false]);
  });

  it('names what it can do, and cannot add anything', async () => {
    expect((await command('--help')).text).toContain('npm run ais -- off all');
    expect(await command('add', 'http://127.0.0.1:11434')).toEqual({ ok: false, text: expect.stringContaining('Unknown command "add".') });
    expect(await command('on', 'Study')).toEqual({ ok: false, text: expect.stringContaining('Unknown command "on".') });
  });
});
