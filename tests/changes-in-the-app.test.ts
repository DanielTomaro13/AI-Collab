import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import type { ChangeRows, ChangeSet } from '../src/shared/changes.js';
import { addProject, good, makeRoot, openChanges, openRun, openSet, readFiles, runWith, script, suggest, type Edit } from './changes-harness.js';
import { bootEngine, closeAll } from './engine-harness.js';

/** Suggested changes in the running app, and the commands on the Mac that go with them. */

const FILES = { 'cart.js': 'one\ntwo\nthree\n', 'total.js': 'const total = 1;\n' };
const EDITS: Record<string, Edit> = { 'cart.js': { old: 'two', text: '2' }, 'total.js': { old: 'const total = 1;', text: 'const total = 2;' } };
const AFTER = { 'cart.js': 'one\n2\nthree\n', 'total.js': 'const total = 2;\n' };

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await closeAll();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** Data of an app that is not running, with changes that wait. */
async function prepare(edits = EDITS) {
  const root = makeRoot();
  roots.push(root);
  const c = openChanges(root);
  const shop = addProject(c, 'shop', FILES);
  const thread = c.repo.createThread({ title: 'Fix the cart' }).id;
  await runWith(c, thread, shop, edits);
  return { root, c, shop, thread, set: openSet(c, thread) };
}

/** Leaves the set half written, as after a crash of the Mac. */
async function halfWritten(p: Awaited<ReturnType<typeof prepare>>): Promise<void> {
  const { renameSync } = fs;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    renameSync(from, to);
    renameSync(p.shop.path, `${p.shop.path}-away`);
  });
  await p.c.service.apply(p.set.id, good(p.c, p.set));
  vi.restoreAllMocks();
  fs.renameSync(`${p.shop.path}-away`, p.shop.path);
  expect(readFiles(p.shop.path)).not.toMatchObject(FILES);
}

type Sets = { changeSets: ChangeSet[] };
type Refused = { error: { code: string; message: string; files?: unknown } };

describe('the pages of the app', () => {
  it('get, look at, apply and undo changes', async () => {
    const { root, c, set, thread } = await prepare();
    c.db.close();
    const t = await bootEngine({ root });
    const list = await t.api<Sets>(`/api/threads/${thread}/changes`);
    expect(list).toMatchObject({ status: 200, body: { changeSets: [{ id: set.id, status: 'open', blocked: null }] } });
    expect(JSON.stringify(list.body)).not.toContain(root);
    expect((await t.api('/api/threads/none/changes')).status).toBe(404);

    const rows = await t.api<ChangeRows>(`/api/changes/${set.id}/file?path=cart.js&from=0`);
    expect(rows.body).toMatchObject({ digest: set.files[0]!.digest });
    expect(rows.body.rows.map((row) => row.kind)).toEqual(['same', 'removed', 'added', 'same']);
    expect((await t.api(`/api/changes/${set.id}/file?path=nothing.js`)).status).toBe(404);
    for (const query of ['', '?path=cart.js&from=-1', '?path=cart.js&from=x']) {
      expect((await t.api(`/api/changes/${set.id}/file${query}`)).status, query).toBe(400);
    }

    const files = set.files.map(({ path: name, digest }) => ({ path: name, digest }));
    expect(await t.api<Refused>(`/api/changes/${set.id}/apply`, 'POST', { files })).toMatchObject({
      status: 409, body: { error: { code: 'CHANGES_OUTDATED', files: [{ path: 'cart.js', why: 'not_seen' }, { path: 'total.js', why: 'not_seen' }] } },
    });
    for (const body of [{}, { files: [] }, { files: [{ path: 'cart.js' }] }]) {
      expect((await t.api(`/api/changes/${set.id}/apply`, 'POST', body)).status).toBe(400);
    }
    for (const file of files) {
      const looked = await t.api<{ changeSet: ChangeSet }>(`/api/changes/${set.id}/file`, 'POST', { ...file, keep: true });
      expect(looked.body.changeSet.files.find((one) => one.path === file.path)!.seen).toBe(true);
    }
    const applied = await t.api<Sets>(`/api/changes/${set.id}/apply`, 'POST', { files });
    expect(applied.body.changeSets).toMatchObject([{ status: 'applied', canUndo: true }]);
    expect(readFiles(t.projectDir)).toEqual(AFTER);
    expect((await t.api<Sets>(`/api/changes/${set.id}/undo`, 'POST', {})).body.changeSets).toMatchObject([{ status: 'undone' }]);
    expect(readFiles(t.projectDir)).toEqual(FILES);
    expect((await t.api(`/api/changes/none/recover`, 'POST', {})).status).toBe(404);
    expect((await t.api<Sets>(`/api/changes/${set.id}/recover`, 'POST', {})).body.changeSets).toHaveLength(1);
    expect((await t.api(`/api/changes/${set.id}`, 'DELETE', {})).status).toBe(409);
    // No file and no path is part of what is kept for the pages that listen.
    const events = t.server.repo.db.all<{ payload_json: string }>("SELECT payload_json FROM run_events WHERE event_type = 'changes.updated'");
    expect(events.length).toBeGreaterThan(3);
    expect(new Set(events.map((event) => Object.keys(JSON.parse(event.payload_json) as object).join()))).toEqual(new Set(['files']));
  });

  it('throw waiting changes away', async () => {
    const { root, c, set, thread } = await prepare();
    c.db.close();
    const t = await bootEngine({ root });
    expect(await t.api(`/api/changes/${set.id}`, 'DELETE', {})).toEqual({ status: 200, body: { changeSets: [] } });
    expect((await t.api<Sets>(`/api/threads/${thread}/changes`)).body.changeSets).toEqual([]);
    expect(readFiles(t.projectDir)).toEqual(FILES);
  });

  it('get nothing without being connected', async () => {
    const { root, c, set, thread } = await prepare();
    c.db.close();
    const t = await bootEngine({ root, env: { AI_COLLAB_DEV_NO_AUTH: 'false' } });
    for (const [route, method] of [
      [`/api/threads/${thread}/changes`, 'GET'], [`/api/changes/${set.id}/file?path=cart.js`, 'GET'],
      [`/api/changes/${set.id}/file`, 'POST'], [`/api/changes/${set.id}/apply`, 'POST'],
      [`/api/changes/${set.id}/undo`, 'POST'], [`/api/changes/${set.id}/recover`, 'POST'], [`/api/changes/${set.id}`, 'DELETE'],
    ] as const) {
      expect((await t.api(route, method, method === 'GET' ? undefined : {})).status, `${method} ${route}`).toBe(401);
    }
    expect(openChangesCount(root)).toBe(2);
  });
});

function openChangesCount(root: string): number {
  const db = new DbClient(path.join(root, 'app/data/ai-collab.db'), { autoMigrate: false });
  try {
    return db.get<{ n: number }>('SELECT COUNT(*) AS n FROM changed_files')!.n;
  } finally {
    db.close();
  }
}

describe('a start of the app', () => {
  it('puts half written files back and deletes the copies of before', async () => {
    const p = await prepare();
    await halfWritten(p);
    await openRun(p.c, p.c.repo.createThread().id, addProject(p.c, 'blog', { 'a.md': 'a\n' }));
    p.c.db.close();
    const t = await bootEngine({ root: p.root });
    expect(readFiles(t.projectDir)).toEqual(FILES);
    expect(fs.existsSync(copiesDirFor(t.server.config.sandboxDir))).toBe(false);
    expect((await t.api<Sets>(`/api/threads/${p.thread}/changes`)).body.changeSets).toMatchObject([
      { id: p.set.id, status: 'open', note: { what: 'put_back', files: [] } },
    ]);
  });
});

describe('deleting a conversation in the app', () => {
  it('is refused before anything is stopped while files are not put right, and works afterwards', async () => {
    const p = await prepare();
    await halfWritten(p);
    fs.renameSync(p.shop.path, `${p.shop.path}-away`);
    p.c.db.close();
    // The harness makes an empty folder with the same name, in which nothing can be put right.
    const t = await bootEngine({ root: p.root });
    fs.rmSync(t.projectDir, { recursive: true });
    fs.renameSync(`${p.shop.path}-away`, p.shop.path);
    const stuck = p.set.id;
    t.server.repo.db.run("UPDATE change_sets SET status = 'applying', note_json = ? WHERE id = ?", '{"what":"stuck","files":[]}', stuck);
    expect(await t.api<Refused>(`/api/threads/${p.thread}`, 'DELETE', {})).toMatchObject({
      status: 409, body: { error: { code: 'CHANGES_WAITING' } },
    });
    const found = await t.api<{ results: unknown[] }>('/api/search?q=cart');
    expect(JSON.stringify(found.body)).toContain(p.thread);
    await t.api(`/api/changes/${stuck}/recover`, 'POST', {});
    expect(readFiles(t.projectDir)).toEqual(FILES);
    expect((await t.api(`/api/threads/${p.thread}`, 'DELETE', {})).status).toBe(200);
    expect(openChangesCount(p.root)).toBe(0);
  });
});

describe('the message when agents are done', () => {
  it('says how many files wait', async () => {
    const t = await bootEngine();
    const session = t.server.repo.createSession({ tokenHash: 'h', deviceLabel: 'Phone', expiresAt: Date.now() + 60_000 });
    t.server.repo.upsertPushSubscription({ sessionId: session.id, endpoint: 'https://push.example.com/a', p256dh: 'k', auth: 'a' });
    const thread = t.thread();
    const run = await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] });
    t.server.repo.db.run(
      "INSERT INTO change_sets (id, thread_id, run_id, folder_path, folder_name, status, created_at) VALUES ('s', ?, ?, '/srv/shop', 'shop', 'open', 1)",
      thread.id, run.id,
    );
    t.server.repo.db.run("INSERT INTO changed_files (set_id, path, kind, after_text, digest) VALUES ('s', 'secret-plan.js', 'new', 'x', 'd')");
    await t.finish(run.id);
    await t.waitFor(() => t.pushes[0], 'the push message');
    expect(t.pushes[0]!.body).toBe('Claude has answered. 1 file is waiting for you.');
  });
});

describe('npm run projects', () => {
  it('lists what was applied and puts it back, also when the conversation is gone', async () => {
    const { root, c, set, thread, shop } = await prepare();
    expect(await script(root, ['applied'])).toEqual({ ok: true, said: 'No changes by agents are in your folders.\n' });
    await c.service.apply(set.id, good(c, set));
    c.repo.deleteThread(thread);
    c.db.close();
    const list = await script(root, ['applied']);
    expect(list.said).toContain(`${set.number}  shop, `);
    expect(list.said).toContain('2 files, from a deleted conversation');
    expect(list.said).toContain(shop.path);
    expect(await script(root, ['undo'])).toMatchObject({ ok: false, said: expect.stringContaining('Give the number') });
    expect(await script(root, ['undo', '99'])).toMatchObject({ ok: false, said: expect.stringContaining('no changes with the number 99') });
    fs.writeFileSync(path.join(shop.path, 'cart.js'), 'mine\n');
    const refused = await script(root, ['undo', String(set.number)]);
    expect(refused).toEqual({ ok: false, said: 'Some files were changed after that. Nothing was put back.\n  cart.js\n' });
    fs.writeFileSync(path.join(shop.path, 'cart.js'), AFTER['cart.js']);
    expect(await script(root, ['undo', String(set.number)])).toEqual({ ok: true, said: '2 files in “shop” are as before.\n' });
    expect(readFiles(shop.path)).toEqual(FILES);
    expect(fs.existsSync(path.join(root, 'app/data/server.pid'))).toBe(false);
  }, 60_000);

  it('asks the app when it is running', async () => {
    const { root, c, set, thread } = await prepare();
    await c.service.apply(set.id, good(c, set));
    c.db.close();
    const t = await bootEngine({ root, env: { AI_COLLAB_DEV_NO_AUTH: 'false' } });
    // The app of the test holds no lock, so another program with the name of the server does.
    const entry = path.join(root, 'src/server/index.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "console.log('up'); setInterval(() => {}, 1000);");
    const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(child);
    await new Promise((resolve) => child.stdout.once('data', resolve));
    fs.writeFileSync(t.server.config.paths.pidLockPath, `${child.pid}\n`);
    const port = new URL(t.server.baseUrl).port;
    fs.appendFileSync(path.join(t.projectDir, 'cart.js'), 'four\n');
    expect(await script(root, ['undo', String(set.number)], port)).toEqual({
      ok: false, said: 'Some files were changed after that. Nothing was put back.\n  cart.js\n',
    });
    fs.writeFileSync(path.join(t.projectDir, 'cart.js'), AFTER['cart.js']);
    expect(await script(root, ['undo', String(set.number)], port)).toMatchObject({ ok: true });
    expect(readFiles(t.projectDir)).toEqual(FILES);
    expect(t.server.repo.db.all("SELECT 1 FROM run_events WHERE thread_id = ? AND event_type = 'changes.updated'", thread).length).toBeGreaterThan(1);
    expect(fs.readFileSync(t.server.config.paths.pidLockPath, 'utf8')).toBe(`${child.pid}\n`);
  }, 60_000);

  it('gives up what cannot be put right, and nothing else', async () => {
    const p = await prepare();
    await halfWritten(p);
    fs.renameSync(p.shop.path, `${p.shop.path}-away`);
    p.c.db.close();
    expect((await script(p.root, ['applied'])).said).toContain('stuck while it was written');
    expect((await script(p.root, ['undo', String(p.set.number)])).ok).toBe(false);
    const given = await script(p.root, ['give-up', String(p.set.number)]);
    expect(given).toEqual({
      ok: true,
      said: 'Given up. Nothing was written. Some of these files in “shop” may be changed and others not:\n  cart.js\n  total.js\n',
    });
    fs.renameSync(`${p.shop.path}-away`, p.shop.path);
    const c = openChanges(p.root);
    expect(openSet(c, p.thread)).toMatchObject({ note: { what: 'given_up', files: ['cart.js', 'total.js'] } });
    c.db.close();
  }, 60_000);

  it('puts it right instead when that is possible', async () => {
    const p = await prepare();
    await halfWritten(p);
    p.c.db.close();
    expect((await script(p.root, ['give-up', String(p.set.number)])).said).toContain('could be put back after all');
    expect(readFiles(p.shop.path)).toEqual(FILES);
  }, 60_000);

  it('undoes nothing after an older backup was restored that was made in the middle of writing', async () => {
    const p = await prepare({ ...EDITS, 'later.js': 'later\n' });
    const files = good(p.c, p.set, ['cart.js', 'total.js']);
    const backup = path.join(p.root, 'backup.db');
    const durably = p.c.db.durably.bind(p.c.db);
    vi.spyOn(p.c.db, 'durably').mockImplementation((work) => {
      if (!fs.existsSync(backup) && p.c.service.list(p.thread).some((set) => set.status === 'applying')) {
        p.c.db.exec(`VACUUM INTO '${backup}'`);
      }
      return durably(work);
    });
    await p.c.service.apply(p.set.id, files);
    p.c.db.close();
    expect((await script(p.root, ['--from', backup, '--yes'], '0', 'scripts/restore-db.ts')).ok).toBe(true);
    const c = openChanges(p.root);
    await c.service.recover();
    expect(readFiles(p.shop.path)).toEqual(AFTER);
    expect(c.service.list(p.thread).map((set) => [set.id, set.status, set.files.length])).toEqual([[p.set.id, 'open', 3]]);
    const run = await openRun(c, p.thread, p.shop);
    expect(openSet(c, p.thread).files.map((file) => file.path)).toEqual(['later.js']);
    expect(await suggest(run, 'claude', { 'a.js': 'a\n' })).toMatchObject({ changed: ['a.js'] });
    await run.close();
    c.db.close();
  }, 60_000);

  it('puts half written files back before an older backup is restored', async () => {
    const p = await prepare();
    const backup = path.join(p.root, 'backup.db');
    p.c.db.exec(`VACUUM INTO '${backup}'`);
    await halfWritten(p);
    fs.renameSync(p.shop.path, `${p.shop.path}-away`);
    p.c.db.close();
    const restore = () => script(p.root, ['--from', backup, '--yes'], '0', 'scripts/restore-db.ts');
    // The database with the half written set, to do the same once more.
    const data = path.join(p.root, 'app/data/ai-collab.db');
    fs.copyFileSync(data, `${data}.kept`);
    const away = await restore();
    expect(away.ok).toBe(true);
    expect(away.said).toContain('could not be put right. Some files may be changed and others not:\n  shop: 2 files\n');
    fs.renameSync(`${p.shop.path}-away`, p.shop.path);
    fs.renameSync(`${data}.kept`, data);
    const back = await restore();
    expect(back.ok).toBe(true);
    expect(back.said).not.toContain('shop');
    expect(readFiles(p.shop.path)).toEqual(FILES);
    expect(fs.readdirSync(path.join(p.root, 'app/data')).filter((name) => name.includes('.pid'))).toEqual([]);
  }, 60_000);

  it('says which changes can no longer be undone after an older backup was restored', async () => {
    const p = await prepare();
    await p.c.service.apply(p.set.id, good(p.c, p.set));
    await runWith(p.c, p.thread, p.shop, { 'later.js': 'later\n' });
    const backup = path.join(p.root, 'backup.db');
    p.c.db.exec(`VACUUM INTO '${backup}'`);
    const set = openSet(p.c, p.thread);
    await p.c.service.apply(set.id, good(p.c, set));
    p.c.db.close();
    const { ok, said } = await script(p.root, ['--from', backup, '--yes'], '0', 'scripts/restore-db.ts');
    expect(ok).toBe(true);
    expect(said).toContain('the app can no longer undo them:\n  shop: 1 file\n');
    expect(readFiles(p.shop.path)).toEqual({ ...AFTER, 'later.js': 'later\n' });
  }, 60_000);
});
