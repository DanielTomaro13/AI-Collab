import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { programDirs } from '../src/server/connections/program-files.js';
import { ServiceError, type ConnectionTarget, type OpenService } from '../src/server/connections/types.js';
import { DbClient } from '../src/server/db/client.js';
import { checkConnections } from '../scripts/check-connections.js';
import { connect, CREATE, offers, openWorld, SEARCH, type ConnectionsWorld } from './connections-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';
import { startStandInService } from './stand-in-service.js';

let world: ConnectionsWorld;
let config: AppConfig;
beforeEach(() => {
  world = openWorld();
  config = loadConfig(
    { AI_COLLAB_DATA_DIR: path.join(world.root, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(world.root, 'sandbox') },
    { envFilePath: null, baseEnv: {} },
  );
});
afterEach(() => world.close());

const answers = (list: () => Promise<ReturnType<typeof offers>> = async () => offers(SEARCH, CREATE)): OpenService => async () => ({
  listTools: list, call: async () => ({ text: '', isError: false }), close: async () => {},
});
const fails = (kind: ConstructorParameters<typeof ServiceError>[0], words: string): OpenService => () => Promise.reject(new ServiceError(kind, words));
/** The same as `connect`, for something that lies on this Mac. */
function connectHere(name: string, target: ConnectionTarget): string {
  const { id } = world.widen.add({ slug: name, name, service: null, kind: 'url' in target ? 'web' : 'program', target, fromPlugin: null });
  const { tools, updatedAt } = world.store.takeNews(id, offers(SEARCH, CREATE))!;
  world.widen.saveTools(id, tools.map((tool) => ({ name: tool.name, digest: tool.digest, rule: 'ask' })), updatedAt);
  world.widen.turnOn(id);
  return id;
}
const check = (o: Parameters<typeof checkConnections>[1] = {}) => checkConnections(config, { open: answers(), ...o });

describe('the doctor', () => {
  it('has no line while nothing is connected, and says it when the database cannot be read', async () => {
    expect(await check()).toEqual([]);
    fs.writeFileSync(path.join(world.root, 'broken.db'), 'not a database');
    const paths = { ...config.paths, dbPath: path.join(world.root, 'broken.db') };
    expect(await checkConnections({ ...config, paths })).toEqual([{ name: 'Connections', status: 'warn', summary: 'could not be looked up in the database' }]);
    const old = new DbClient(path.join(world.root, 'old.db'), { autoMigrate: false });
    old.close();
    expect(await checkConnections({ ...config, paths: { ...paths, dbPath: path.join(world.root, 'old.db') } })).toEqual([]);
  });

  it('says of each one whether it works now', async () => {
    const service = await startStandInService();
    try {
      connectHere('Notes', { url: service.url, atHome: true });
      const lines = await checkConnections(config);
      expect(lines).toEqual([{ name: 'Connection “Notes”', status: 'pass', summary: 'works; 2 tools on, for no agent' }]);
    } finally {
      await service.close();
    }
    const [line] = await checkConnections(config);
    expect(line).toEqual({ name: 'Connection “Notes”', status: 'warn', summary: 'does not work now: The service could not be reached.', detail: 'To see to it: npm run connections' });
  });

  it('names a missing sign-in, news and what is switched off', async () => {
    const { id } = connect(world.db, { name: 'Notes', agents: ['claude', 'grok'], rules: { search: 'free', 'create-page': 'ask' } });
    const only = async (o?: Parameters<typeof check>[0]) => (await check(o))[0]!;
    expect((await only({ open: fails('sign_in', 'x') })).summary).toBe('needs your sign-in or key again');
    expect(await only()).toEqual({ name: 'Connection “Notes”', status: 'pass', summary: 'works; 2 tools on, 1 runs without asking, for Claude and Grok' });
    world.store.takeNews(id, offers(SEARCH, { ...CREATE, description: 'Something else.' }));
    expect(await only()).toMatchObject({ status: 'warn', detail: 'Notes changed 1 tool. It is off until you have looked at it. To see to it: npm run connections' });
    expect(JSON.stringify(await only({ hideNames: true }))).not.toContain('Notes');
    world.store.lower(id, { isOn: false });
    expect(await only({ open: fails('away', 'Nobody asks it.') })).toEqual({ name: 'Connection “Notes”', status: 'pass', summary: 'switched off' });
  });

  it('says why a program cannot start', async () => {
    const target = { package: '@example/files', version: '1.4.2', entry: 'node_modules/.bin/files', args: [], internet: false, variables: [] };
    const id = connectHere('Files', target);
    const only = async (why: string | null = null) => (await check({ boxProblem: async () => why }))[0]!;
    expect((await only()).summary).toContain('is not installed on this Mac any more');
    const entry = path.join(programDirs(config, id).code, target.entry);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '');
    expect((await only()).summary).toMatch(/^works; /);
    expect((await only('only macOS has this protection')).summary).toBe('does not work now: Programs need the protection of macOS, and it does not work here (only macOS has this protection)');
  });
});

it('the backup says that sign-ins are not part of it, when there are any', () => {
  const env = {
    ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: world.root,
    AI_COLLAB_DATA_DIR: path.join(world.root, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(world.root, 'sandbox'),
  };
  const backup = () => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'scripts/backup-db.ts'], { env, encoding: 'utf8' });
  expect(backup()).not.toContain('sign-ins');
  connect(world.db);
  expect(backup()).toContain('The sign-ins of your connections are not in the backup.');
});
