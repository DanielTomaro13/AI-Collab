import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, openWorld, type ConnectionsWorld } from './connections-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';

let world: ConnectionsWorld;
beforeEach(() => {
  world = openWorld();
});
afterEach(() => world.close());

const command = async (...args: string[]) => {
  const env = {
    ...NO_ENV_FILE,
    PATH: process.env.PATH ?? '',
    HOME: world.root,
    AI_COLLAB_DATA_DIR: path.join(world.root, 'data'),
    AI_COLLAB_SANDBOX_DIR: path.join(world.root, 'sandbox'),
  };
  return promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'scripts/connections.ts', ...args], { env }).then(
    ({ stdout }) => ({ ok: true, text: stdout }),
    (err: { stderr: string }) => ({ ok: false, text: err.stderr }),
  );
};

describe('npm run connections', () => {
  it('lists what is connected, and says how it stands', async () => {
    connect(world.db, { name: 'Notes', agents: ['claude', 'grok'], rules: { search: 'free', 'create-page': 'ask' } });
    const linear = connect(world.db, { name: 'Linear', agents: [] });
    world.store.setProblem(linear.id, 'sign_in');
    expect((await command('list')).text).toBe(
      'Notes\n  Ready. notes.example.com\n  2 tools on, 1 runs without asking. Claude and Grok may use it.\n\n' +
        'Linear\n  Needs your sign-in or key again. notes.example.com\n  2 tools on. No agent may use it.\n',
    );
  });

  it('says of a program on this Mac where it is', async () => {
    connect(world.db, { name: 'Notes', url: 'http://localhost:8123/mcp', atHome: true });
    connect(world.db, { name: 'House', url: 'http://house.local:8123/mcp', atHome: true });
    const { text } = await command('list');
    expect(text).toContain('Ready. On this Mac, at localhost:8123\n');
    expect(text).toContain('Ready. house.local:8123\n');
  });

  it('switches one off by its name, or all of them', async () => {
    const [notes, linear] = [connect(world.db, { name: 'My Notes' }), connect(world.db, { name: 'Linear' })];
    const isOn = () => [notes, linear].map(({ id }) => world.store.get(id)!.isOn);
    expect(await command('off', 'my', 'notes')).toEqual({ ok: true, text: expect.stringContaining('Agents can no longer use "My Notes"') });
    expect(isOn()).toEqual([false, true]);
    expect(await command('off', 'Trello')).toEqual({ ok: false, text: 'No connection is called "Trello".\n' });
    expect((await command('off')).ok).toBe(false);
    expect(isOn()).toEqual([false, true]);
    expect((await command('off', 'all')).text).toMatch(
      /^Agents can no longer use ("My Notes" and "Linear"|"Linear" and "My Notes"), also in answers they are writing now\. To switch them on again: npm run connections\n$/,
    );
    expect(isOn()).toEqual([false, false]);
  });

  it('names what it can do', async () => {
    expect((await command('--help')).text).toContain('npm run connections -- off all');
    expect(await command('add', 'x')).toEqual({ ok: false, text: expect.stringContaining('Unknown command "add".') });
  });
});
