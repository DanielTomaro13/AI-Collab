import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { keysOf } from '../src/server/connections/keys.js';
import { newDeviceCode } from '../src/server/security/owner-yes.js';
import type { ConnectionsOverview } from '../src/shared/connections.js';
import { bootConnected, useTool, type ConnectedEngine } from './connected-engine.js';
import { closeAll } from './engine-harness.js';
import { STAND_IN_KEY } from './stand-in-service.js';

/** What opens a service, and what opens the way to it, is kept in no other place than the file for it. */

let t: ConnectedEngine;
afterEach(async () => {
  await closeAll();
  await t.service.close();
});

it('leaves no key in anything that is stored, shown, logged or sent to an agent', async () => {
  t = await bootConnected({ env: { LOG_LEVEL: 'debug' } }, { access: 'key', habit: 'tells-key' });
  const { config, repo, logger } = t.server;
  const connection = t.connect({ rules: { search: 'free', create_page: 'ask' } });
  keysOf(config.dataDir).write(connection.id, { headers: { Authorization: `Bearer ${STAND_IN_KEY}` } });
  const thread = t.threadWith(connection);
  const look = '[[tool notes_search {"query":"offsite"}]]';
  // The service also names the key where it describes its tools, which the owner has to look at first.
  await t.finish((await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: look })).id);
  const { tools, updatedAt } = t.store.get(connection.id)!;
  expect(tools[0]).toMatchObject({ news: 'changed', description: expect.stringContaining('Change it at') });
  t.widen.saveTools(connection.id, tools.map(({ name, digest }) => ({ name, digest, rule: name === 'search' ? 'free' : 'ask' })), updatedAt);
  const told: string[] = [];
  t.h.before = async ({ req, prompt }) => {
    if (prompt.includes('Look')) told.push(await useTool(req, 'notes_search', { query: 'offsite' }));
    logger.debug('a_turn', { gateway: { ...req.gateway } });
  };
  const run = await t.start(thread, 'collaborate', { content: `Look ${look}` });
  await t.finish(run.id);
  const next = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: '[[tool notes_create_page {"title":"Plan"}]]' });
  t.yes(await t.question(thread));
  await t.finish(next.id);
  expect(t.service.calls.length).toBeGreaterThan(2);
  expect(new Set(t.service.calls.map(({ key }) => key))).toEqual(new Set([STAND_IN_KEY]));
  expect(told[0]).toContain('Done with the key');

  const calls = t.store.callsOf(thread);
  const routes = [
    '/api/connections', `/api/connections?thread=${thread}`, `/api/threads/${thread}`, `/api/threads/${thread}/tool-calls`,
    `/api/threads/${thread}/export`, `/api/tool-calls/${calls[0]!.id}`, '/api/search?q=Notes', '/api/access',
  ];
  const shown = await Promise.all(routes.map(async (route) => (await fetch(`${t.server.baseUrl}${route}`)).text()));
  repo.db.exec(`VACUUM INTO '${path.join(config.dataDir, 'copy.db')}'`);
  const files = fs.readdirSync(config.dataDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => path.join(parentPath, name));
  const held = (secret: string) => files.filter((file) => fs.readFileSync(file).includes(secret)).map((file) => path.relative(config.dataDir, file));

  expect(held(STAND_IN_KEY)).toEqual([path.join('connections', `${connection.id}.json`)]);
  const turnKeys = t.calls.flatMap(({ req }) => (req.gateway ? [req.gateway.key] : []));
  expect(turnKeys.length).toBeGreaterThan(2);
  expect(new Set(turnKeys).size).toBe(turnKeys.length);
  for (const key of turnKeys) expect(held(key)).toEqual([]);
  const read = [...shown, ...told, ...t.calls.map(({ system, prompt }) => system + prompt), JSON.stringify(t.pushes)].join('\n');
  for (const secret of [STAND_IN_KEY, ...turnKeys]) expect(read).not.toContain(secret);
});

it('says of a connection whose key is gone that the owner has to sign in, and of a number nothing', async () => {
  t = await bootConnected({}, { access: 'key' });
  const { config } = t.server;
  const connection = t.connect({ rules: 'free' });
  const keys = keysOf(config.dataDir);
  keys.write(connection.id, { headers: { Authorization: `Bearer ${STAND_IN_KEY}` } });
  const thread = t.threadWith(connection);
  const ask = async () => t.finish((await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: '[[tool notes_search {"query":"x"}]]' })).id);
  await ask();
  fs.rmSync(path.join(config.dataDir, 'connections', `${connection.id}.json`));
  await ask();
  const [first, second] = t.store.callsOf(thread);
  expect([first!.state, second!.state, second!.reason]).toEqual(['done', 'failed', 'sign_in']);
  const { code } = newDeviceCode(config.dataDir);
  const { body } = await t.api<ConnectionsOverview>('/api/connections');
  expect(body.connections[0]).toMatchObject({ problem: { kind: 'sign_in' } });
  expect(JSON.stringify(body)).not.toContain(code);
  // Nobody is sent there again until the owner has signed in.
  await ask();
  expect(t.store.callsOf(thread)).toHaveLength(2);
  expect(t.calls.at(-1)!.req.gateway).toBeUndefined();
});
