import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkAis } from '../scripts/check-ais.js';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { permitsOf } from '../src/server/linked/permit.js';
import { openWorld, type ConnectionsWorld } from './connections-harness.js';
import { addLinked, CLOUD, GARAGE, removeLinked, STUDY, type LinkedInput } from './linked-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';
import { ollama, others, Reply, startLists, type Lists } from './stand-in-lists.js';

const KEY = 'made-up-key-of-a-company';
const HOW = 'To see to it: npm run ais';
let world: ConnectionsWorld;
let config: AppConfig;
let server: Lists;
beforeEach(async () => {
  world = openWorld();
  config = loadConfig({ AI_COLLAB_DATA_DIR: path.join(world.root, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(world.root, 'sandbox') }, { envFilePath: null, baseEnv: {} });
  server = await startLists(ollama());
});
afterEach(async () => {
  await server.close();
  world.close();
});

function link(input: LinkedInput = {}): string {
  const ai = addLinked(world.db, { ...STUDY, address: server.url, ...input });
  permitsOf(config.dataDir).write(ai.id, { address: ai.address!, place: ai.place, ...(ai.place === 'company' ? { key: KEY } : {}) });
  return ai.id;
}
const one = async () => {
  const { checks, isAnyReady } = await checkAis(config);
  expect(checks).toHaveLength(1);
  return [checks[0]!.status, checks[0]!.summary, isAnyReady];
};

describe('the doctor', () => {
  it('has no line while nothing is linked, and says it when the database cannot be read', async () => {
    expect(await checkAis(config)).toEqual({ checks: [], isAnyReady: false });
    const at = (dbPath: string) => checkAis({ ...config, paths: { ...config.paths, dbPath } });
    fs.writeFileSync(path.join(world.root, 'broken.db'), 'not a database');
    expect((await at(path.join(world.root, 'broken.db'))).checks).toEqual([{ name: 'Linked AIs', status: 'warn', summary: 'could not be looked up in the database' }]);
    new DbClient(path.join(world.root, 'old.db'), { autoMigrate: false }).close();
    for (const name of ['old.db', 'none.db']) expect(await at(path.join(world.root, name))).toEqual({ checks: [], isAnyReady: false });
  });

  it('looks whether an own computer answers and has the model, and asks nothing', async () => {
    link();
    expect(await checkAis(config)).toEqual({ checks: [{ name: 'Linked AI “Study”', status: 'pass', summary: 'answers. On this Mac' }], isAnyReady: true });
    expect(server.asked.map(({ what }) => what).sort()).toEqual(['GET /api/tags', 'GET /api/version', 'POST /api/show']);
    server.answers = ollama([{ name: 'tiny:1b' }]);
    expect(await one()).toEqual(['warn', 'answers, but does not have the model small:8b any more', false]);
    server.answers = { ...ollama([], '0.17.0'), '/api/show': new Reply(404) };
    expect(await one()).toEqual(['warn', 'its Ollama is too old. Update Ollama', false]);
    server.answers = others();
    expect(await one()).toEqual(['warn', 'another program answers there now', false]);
    await server.close();
    expect((await one())[1]).toContain('does not answer now.');
  });

  it('sends nothing to a company, and says when it needs something', async () => {
    server.answers = others(['cloud-fast', 'cloud-deep']);
    const id = link({ ...CLOUD, address: `${server.url}/v1`, placeName: 'Cloud Example (through a program on this Mac)' });
    expect(await one()).toEqual(['pass', 'switched on. Cloud Example (through a program on this Mac). Not looked at, because it is a company', true]);
    const at = (state: 'open_auth' | 'open_quota') =>
      new Repository(world.db).upsertCircuitState({ provider: id as 'own:x', mode: 'linked', state, cooldownUntilMs: null, resetsAtMs: null, consecutiveFailures: 1, lastErrorCode: null });
    at('open_auth');
    expect(await one()).toEqual(['warn', 'needs a new key', false]);
    at('open_quota');
    expect(await one()).toEqual(['warn', 'has no credit left', false]);
    expect(server.asked).toEqual([]);
  });

  it('says of the others why nobody can ask them', async () => {
    link({ isOn: false });
    link({ id: 'own:second0001', name: 'Second', settings: { ...STUDY.settings, testedAt: null } });
    addLinked(world.db, { ...GARAGE });
    // Its file on this Mac names another address than the database.
    const other = link({ id: 'own:third00001', name: 'Third' });
    world.db.run(`UPDATE linked_ais SET address = 'http://127.0.0.1:9' WHERE id = ?`, other);
    const { checks, isAnyReady } = await checkAis(config);
    expect(checks.map(({ status, summary, detail }) => [status, summary, detail])).toEqual([
      ['pass', 'switched off', undefined],
      ['warn', 'was not tested yet, so nobody can ask it', HOW],
      ['warn', 'is not linked on this Mac', HOW],
      ['warn', 'is not linked on this Mac', HOW],
    ]);
    expect(isAnyReady).toBe(false);
    expect(server.asked).toEqual([]);
  });

  it('reports a file that belongs to no linked AI, as after going back to an older backup', async () => {
    const id = link();
    removeLinked(world.db, id as 'own:x');
    permitsOf(config.dataDir).write('own:later00001', { address: 'https://api.example.com/v1', place: 'company', key: KEY });
    const { checks } = await checkAis(config);
    expect(checks).toEqual([{ name: 'Keys of linked AIs', status: 'warn', summary: '2 files in data/linked belong to no linked AI', detail: expect.stringContaining('delete them') }]);
  });

  it('shows no name, place, model or key in a report for others, and does not miss the four when one answers', async () => {
    link({ name: 'My Study' });
    link({ ...CLOUD, name: 'My Cloud' });
    link({ ...GARAGE, id: 'own:second0001', name: 'My Shed', isOn: true, address: 'http://127.0.0.1:9', place: 'this-mac', settings: { ...GARAGE.settings, models: { fast: 'my-own', deep: 'my-own' } } });
    server.answers = ollama([{ name: 'other:1b' }]);
    const words = JSON.stringify(await checkAis(config, { hideNames: true }));
    for (const secret of ['My ', 'small', 'my-own', 'Cloud Example', 'example.com', '127.0.0.1', KEY]) expect(words).not.toContain(secret);

    server.answers = ollama();
    const env = { ...NO_ENV_FILE, PATH: '/usr/bin:/bin', HOME: world.root, PORT: '1', AI_COLLAB_DATA_DIR: config.dataDir, AI_COLLAB_SANDBOX_DIR: path.join(world.root, 'sandbox') };
    const run = (): { checks: { name: string; status: string; summary: string }[] } => {
      try {
        return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'scripts/doctor.ts', '--json', '--redact'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
      } catch (error) {
        return JSON.parse((error as { stdout: string }).stdout);
      }
    };
    const clis = (checks: { name: string; status: string }[]) => checks.filter(({ name }) => /^CLI: (?:claude|antigravity|grok)/.test(name)).map(({ status }) => status);
    // The server of this test answers only while the doctor does not block it, so the company is the one that is ready.
    const { checks } = run();
    expect(checks.filter(({ name }) => name.startsWith('Linked AI'))).toHaveLength(3);
    expect(clis(checks)).toEqual(['pass', 'pass', 'pass']);
    world.db.run('UPDATE linked_ais SET is_on = 0');
    expect(clis(run().checks)).toEqual(['warn', 'warn', 'warn']);
  }, 60_000);
});
