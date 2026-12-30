import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TurnText } from '../src/shared/library.js';
import { DbClient } from '../src/server/db/client.js';
import { startServer } from '../src/server/index.js';
import { bootEngine, closeAll } from './engine-harness.js';

/** What the library, workflows and scheduled tasks stand on, and that none of it shows by itself. */

afterEach(closeAll);

/** Each of them moves to the tests of its part when that part is built. */
const NOT_BUILT: Array<[method: string, route: string]> = [
  ['GET', '/api/library'],
  ['PUT', '/api/library/role/editor'],
  ['DELETE', '/api/library/role/editor'],
  ['POST', '/api/threads/THREAD/workflows'],
  ['POST', '/api/workflows/w1'],
  ['GET', '/api/schedules'],
  ['PUT', '/api/schedules/s1'],
  ['DELETE', '/api/schedules/s1'],
  ['POST', '/api/schedules/s1/now'],
  ['POST', '/api/schedules/s1/wishes'],
  ['POST', '/api/schedules/s1/seen'],
  ['POST', '/api/schedules/pause'],
  ['POST', '/api/schedules/go-on'],
];

describe('what is not built yet', () => {
  it.each(NOT_BUILT)('%s %s is not there', async (method, route) => {
    const t = await bootEngine();
    const res = await t.api<{ error: { code: string } }>(route.replace('THREAD', t.thread().id), method, method === 'GET' ? undefined : {});
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('does nothing by itself: no timer, and an empty place in each conversation', async () => {
    const timers: number[] = [];
    const t = await bootEngine({ clock: { now: () => Date.now(), every: (ms) => (timers.push(ms), () => {}) } });
    const { id } = t.thread();
    const { body } = await t.api<Record<string, unknown>>(`/api/threads/${id}`);
    const nothing = { library: { role: null, skills: [] }, workflows: [], task: null };
    expect(body).toMatchObject(nothing);
    expect(await t.api(`/api/threads/${id}/extras`)).toMatchObject({ status: 200, body: nothing });
    expect((await t.api('/api/threads/none/extras')).status).toBe(404);
    expect(timers).toEqual([]);
    expect(t.server.library.list()).toEqual([]);
  });
});

describe('the one sentence for the devices of the owner', () => {
  const subscribe = (t: Awaited<ReturnType<typeof bootEngine>>) =>
    t.api('/api/push/subscribe', 'POST', { endpoint: 'https://web.push.apple.com/device-1', p256dh: 'key', auth: 'secret' });

  it('comes from whoever runs a workflow, once, and not from each of its parts', async () => {
    const t = await bootEngine();
    await subscribe(t);
    const { id } = t.thread();
    const step: TurnText = { kind: 'step', name: 'Read', short: '', text: 'READ_IT' };
    const ask = async (extras?: object) => {
      const run = await t.start(id, 'parallel', { selectedAgents: ['claude'], ...(extras ? { extras } : {}) });
      await t.finish(run.id);
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await ask({ texts: [step], partOf: { workflow: 'w', part: 1, of: 2, title: 'Two readers' } });
    expect(t.pushes).toEqual([]);
    await ask({ texts: [step] });
    expect(t.pushes.map(({ body }) => body)).toEqual(['Claude has answered']);

    await t.server.pushService.tell(id, 'Your workflow is ready.');
    expect(t.pushes.at(-1)).toMatchObject({ title: 'AI-Collab', body: 'Your workflow is ready.', url: `/t/${id}`, threadId: id });
    expect(t.pushLifetimes.at(-1)).toBe(86_400);
  });
});

describe('what the database keeps', () => {
  it('is empty at first, takes one title of a kind once, and refuses what is not JSON', async () => {
    const t = await bootEngine();
    const { db } = t.server;
    expect(db.all('SELECT * FROM library_items')).toEqual([]);
    const add = (kind: string, id: string, title: string | null, item: string | null = null) =>
      db.run(
        'INSERT INTO library_items (kind, id, title_key, item_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)',
        kind,
        id,
        title,
        item,
      );
    add('role', 'a', 'editor');
    add('skill', 'a', 'editor');
    add('role', 'b', null);
    add('role', 'c', null);
    expect(() => add('role', 'd', 'editor')).toThrow(/UNIQUE/);
    expect(() => add('role', 'a', 'other')).toThrow(/UNIQUE/);
    expect(() => add('role', 'e', null, '{')).toThrow(/CHECK/);
  });

  it('is added to the data of an earlier version, whose conversations have nothing chosen', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-ground-')));
    try {
      const before = path.join(root, 'migrations');
      fs.mkdirSync(before);
      const all = path.resolve('src/server/db/migrations');
      for (const file of fs.readdirSync(all).filter((name) => name < '012')) fs.copyFileSync(path.join(all, file), path.join(before, file));
      const dbPath = path.join(root, 'app/data/ai-collab.db');
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const old = new DbClient(dbPath, { migrationsDir: before });
      old.run("INSERT INTO threads (id, title, created_at, updated_at) VALUES ('old', 'Old one', 1, 1)");
      old.close();
      const now = new DbClient(dbPath);
      expect(now.get("SELECT title, library_json FROM threads WHERE id = 'old'")).toEqual({ title: 'Old one', library_json: null });
      now.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('what a device sends', () => {
  it('names things of the library, and never brings along words, limits or a workflow of its own', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    const text = { kind: 'role', id: 'own', name: 'OWN_WORDS', short: '', text: 'OWN_WORDS' };
    const extras = { texts: [text], ceiling: {}, unattended: true, partOf: { workflow: 'w', part: 1, of: 1, title: 'OWN_WORDS' } };
    const own = { extras, ...extras, configSnapshot: { extras }, library: { role: text }, library_json: JSON.stringify({ role: text }) };
    const question = { content: 'LEASE', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'], ...own };
    const send = async <T>(method: string, route: string, body: unknown) => {
      const res = await t.api<T>(route, method, body);
      expect(res.status, route).toBeLessThan(300);
      await t.waitFor(() => !t.server.repo.listRuns(id).some(({ status }) => status === 'running'), 'the answers');
      return res.body;
    };
    await send('PATCH', `/api/threads/${id}`, own);
    await send('POST', '/api/threads', own);
    const { run } = await send<{ run: { id: string } }>('POST', `/api/threads/${id}/runs`, question);
    await t.finish(run.id);
    await send('POST', `/api/messages/${t.messages(run.id, 'reply')[0]!.id}/retry`, own);
    await send('POST', `/api/runs/${run.id}/add-agent`, { agentId: 'grok', ...own });
    await send('POST', `/api/runs/${run.id}/again`, { agentId: 'antigravity', ...own });
    await send('POST', `/api/threads/${id}/waiting`, { ...question, id: 'later', waitsFor: 'answer' });
    await t.waitFor(() => t.server.repo.listRuns(id).length === 3, 'the message that waited');

    const tables = t.server.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
    const stored = JSON.stringify(tables.map(({ name }) => t.server.db.all(`SELECT * FROM "${name}"`)));
    expect(stored).toContain('LEASE');
    expect(stored).not.toMatch(/OWN_WORDS|extras/);
    expect(JSON.stringify(t.calls.map(({ system, prompt }) => [system, prompt]))).not.toContain('OWN_WORDS');
  });
});

describe('without a signed-in device', () => {
  it('a conversation tells nothing of what is chosen in it', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-ground-')));
    const server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: path.join(root, 'app/data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
        LOG_LEVEL: 'error',
        CAFFEINATE_MODE: 'off',
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      skipPidLock: true,
      skipCaffeinate: true,
      skipStartupQr: true,
      skipSignalHandlers: true,
    });
    try {
      const { id } = server.repo.createThread();
      const asked = [['GET', '', undefined], ['GET', '/extras', undefined], ['PATCH', '', '{"role":"editor"}']] as const;
      for (const [method, place, body] of asked) {
        const res = await fetch(`${server.baseUrl}/api/threads/${id}${place}`, { method, body, headers: { 'Content-Type': 'application/json' } });
        expect(res.status, method).toBe(401);
      }
    } finally {
      await server.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
