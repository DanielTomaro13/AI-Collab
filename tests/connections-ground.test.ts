import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import { splitAddress } from '../src/server/connections/address.js';
import { openServiceWith } from '../src/server/connections/client.js';
import { keysOf } from '../src/server/connections/keys.js';
import { MAC_PAGE_PORT, OWN_PORTS } from '../src/server/connections/safe-fetch.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import { Widen } from '../src/server/connections/store-widen.js';
import { NO_CONNECTIONS } from '../src/server/connections/types.js';
import { checkProof } from '../src/server/security/owner-yes.js';
import type { WaitingMessage } from '../src/shared/waiting.js';
import { connect } from './connections-harness.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { STAND_IN_KEY, startStandInService } from './stand-in-service.js';

/** What the connections stand on, and that none of it shows by itself. */

afterEach(closeAll);

/** Each of them moves to the tests of its part when that part is built. */
const NOT_BUILT: Array<[method: string, route: string]> = [
  ['GET', '/api/connections'],
  ['PATCH', '/api/connections/c1'],
  ['POST', '/api/connections/use'],
  ['DELETE', '/api/threads/THREAD/connections/c1'],
  ['GET', '/api/threads/THREAD/tool-calls'],
  ['GET', '/api/tool-calls/t1'],
  ['POST', '/api/tool-calls/t1/answer'],
  ['POST', '/api/yes-key'],
];

describe('what is not built yet', () => {
  it.each(NOT_BUILT)('%s %s is not there', async (method, route) => {
    const t = await bootEngine();
    const res = await t.api<{ error: { code: string } }>(route.replace('THREAD', t.thread().id), method, method === 'GET' ? undefined : {});
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('lets nobody say yes from a device', () => {
    const proof = { clientData: '', authData: '', signature: '' };
    const key = { credentialId: 'a', spki: '', alg: -7 as const, rpId: 'localhost', at: 0 };
    const act = { do: 'answer' as const, call: 'c', digest: 'd', answer: 'once' as const };
    expect(checkProof(key, act, proof, { sessionId: 's', origins: ['http://localhost'], now: 0 })).toBe('proof_wrong');
  });

  it('starts no conversation with a connection that this device was not allowed', async () => {
    const t = await bootEngine();
    const { id } = connect(t.server.db);
    const refused = await t.api<{ error: { problem: string } }>('/api/threads', 'POST', { connections: [id] });
    expect(refused).toMatchObject({ status: 403, body: { error: { problem: 'switch_on_again' } } });
    expect(t.server.repo.listThreadSummaries()).toEqual([]);
    const plain = await t.api<{ thread: object }>('/api/threads', 'POST', { connections: [] });
    expect(plain.status).toBe(201);
    expect(plain.body.thread).not.toHaveProperty('connections');
  });
});

describe('the app and its connections', () => {
  it('opens nothing by itself', async () => {
    const t = await bootEngine();
    expect([...OWN_PORTS].filter((port) => port !== MAC_PAGE_PORT && port !== t.server.config.port)).toEqual([]);
    const { id } = t.thread();
    const run = await t.start(id, 'parallel', { selectedAgents: ['claude'] });
    await t.finish(run.id);
    expect([...OWN_PORTS].filter((port) => port !== MAC_PAGE_PORT && port !== t.server.config.port)).toEqual([]);
    expect(t.server.repo.getRun(run.id)!.configSnapshot.access).not.toHaveProperty('connections');
    expect(await NO_CONNECTIONS.open({} as never)).toBeNull();
  });

  it('closes at the start what an earlier start left open, and closes the way to them at the end', async () => {
    const t = await bootEngine();
    const notes = connect(t.server.db);
    const { id } = t.thread();
    const add = (state: 'waiting' | 'running', call: string) =>
      new ConnectionStore(t.server.db).insertCall({
        id: call, threadId: id, runId: 'r', messageId: 'm', agentId: 'claude', connectionId: notes.id, connectionName: 'Notes',
        tool: 'create-page', title: 'Create page', looks: false, argsJson: '{}', digest: 'd', state, askedAt: 1,
      });
    add('waiting', 'one');
    add('running', 'two');
    const stop = vi.spyOn(t.server.connections, 'stop');
    await t.server.shutdown();
    const again = await bootEngine({ root: t.root });
    expect(stop).toHaveBeenCalledOnce();
    expect(new ConnectionStore(again.server.db).callsOf(id).map(({ state, reason }) => [state, reason])).toEqual([
      ['stopped', 'restarted'],
      ['unknown', 'lost'],
    ]);
  });

  it('does not send a message for later without a connection that it was left with', async () => {
    const t = await bootEngine();
    const { db, repo } = t.server;
    const notes = connect(db);
    const { id } = t.thread();
    new Widen(db).switchOn(id, notes.id);
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    t.h.before = ({ phase, prompt }) => (phase === 'direct' && !prompt.includes('Later') ? held : undefined);
    const run = await t.start(id, 'parallel', { selectedAgents: ['claude'] });
    expect(repo.getRun(run.id)!.configSnapshot.access).toMatchObject({
      agents: { claude: { connections: [notes.id] } },
      connections: [{ id: notes.id, name: 'Notes' }],
    });
    const body = { id: 'wait-1', content: 'Later', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'], quality: 'fast', waitsFor: 'answer' };
    expect((await t.api(`/api/threads/${id}/waiting`, 'POST', body)).status).toBe(202);
    new ConnectionStore(db).switchOff(id, notes.id);
    finish();
    await t.finish(run.id);
    const problem = await vi.waitFor(async () => {
      const { waiting } = (await t.api<{ waiting: WaitingMessage | null }>(`/api/threads/${id}/waiting`)).body;
      expect(waiting?.problem).toBeTruthy();
      return waiting!.problem;
    }, 8_000);
    expect(problem).toBe('Notes cannot be used in this conversation any more.');
  });

  it('have their keys nowhere but in the files for keys', async () => {
    const service = await startStandInService({ access: 'key', habit: 'tells-key' });
    try {
      const t = await bootEngine({ env: { LOG_LEVEL: 'debug' } });
      const { db, config, logger } = t.server;
      const { target, keys } = splitAddress(`${service.url}?key=${STAND_IN_KEY}`);
      const { id } = new Widen(db).add({ slug: 'notes', name: 'Notes', service: null, kind: 'web', target: { ...target, atHome: true }, fromPlugin: null });
      keysOf(config.dataDir).write(id, keys);
      const store = new ConnectionStore(db);
      const client = await openServiceWith(config)(store.get(id)!, new AbortController().signal);
      store.takeNews(id, await client.listTools(new AbortController().signal));
      const { text } = await client.call('fetch', { id: '7' }, { signal: new AbortController().signal, onSent() {} });
      const problem = await client.call('none', {}, { signal: new AbortController().signal, onSent() {} }).catch((err: unknown) => err);
      await client.close();
      expect(service.calls[0]!.key).toBe(STAND_IN_KEY);
      logger.error('A step', { connection: store.get(id), text, problem });

      const answers = await Promise.all(['/api/threads', '/api/access', '/api/providers/health'].map((route) => t.api(route)));
      expect(JSON.stringify([store.get(id), text, answers])).not.toContain(STAND_IN_KEY);
      const files = fs.readdirSync(config.dataDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
      const withKey = files.map(({ parentPath, name }) => path.join(parentPath, name)).filter((file) => fs.readFileSync(file).includes(STAND_IN_KEY));
      expect(files.map(({ name }) => name)).toEqual(expect.arrayContaining(['ai-collab.db', 'server.log']));
      expect(withKey.map((file) => path.relative(config.dataDir, file))).toEqual([`connections/${id}.json`]);
    } finally {
      await service.close();
    }
  });

  it('keeps the key of a device only for as long as it is signed in', async () => {
    const t = await bootEngine();
    const { repo } = t.server;
    const key = { credentialId: 'a', spki: 'b', alg: -7 as const, rpId: 'my-mac.example.net', at: 1 };
    const session = repo.createSession({ tokenHash: 'h', deviceLabel: 'iPhone', expiresAt: Date.now() + 60_000 });
    expect(repo.yesKeyOf(session.id)).toBeNull();
    repo.setYesKey(session.id, key);
    expect(repo.yesKeyOf(session.id)).toEqual(key);
    expect(repo.yesKeyOf(session.id, Date.now() + 61_000)).toBeNull();
    repo.revokeSession(session.id);
    expect(repo.yesKeyOf(session.id)).toBeNull();
  });
});

describe('what is set up for them', () => {
  it('waits ten minutes for a yes, or as long as the owner wants within reason', () => {
    const waitOf = (value?: string) =>
      loadConfig(value === undefined ? {} : { TOOL_YES_TIMEOUT_MS: value }, { envFilePath: null, baseEnv: {} }).toolYesTimeoutMs;
    expect(waitOf()).toBe(600_000);
    expect([waitOf('1000'), waitOf('1800000')]).toEqual([1_000, 1_800_000]);
    for (const value of ['999', '1800001', 'soon']) expect(() => waitOf(value)).toThrow();
    expect(fs.readFileSync('.env.example', 'utf8')).toMatch(/^#? ?TOOL_YES_TIMEOUT_MS=600000$/m);
  });

  it('comes with every rule file for the protected area when the app is built', () => {
    const { scripts } = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
    expect(scripts['build:server']).toContain('cp src/server/sandbox/*.sb dist/src/server/sandbox/');
    expect(fs.readdirSync(path.resolve('src/server/sandbox')).filter((name) => name.endsWith('.sb'))).toContain('connection.sb');
  });
});
