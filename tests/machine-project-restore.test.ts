import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { keepProjectsOut, readProjects } from '../scripts/restored-machines.js';
import { DbClient } from '../src/server/db/client.js';
import { writeSetup } from '../src/server/machines/setup.js';
import { MachineStore } from '../src/server/machines/store.js';
import { configOf } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';
import { backUp, dbOf, newRoot, removeRoots, restore } from './restore-harness.js';

/** What a backup says about projects in workspaces, and what counts of it after a restore. The workspaces themselves stay as they are. */

const open: DbClient[] = [];
afterEach(() => {
  for (const db of open.splice(0)) if (!db.isClosed) db.close();
  removeRoots();
});

const NOTE = 'A copy of a project can still be in them. Start fresh deletes it.\n';

interface Row {
  state: string;
  yes_at: number | null;
  media: number;
  suggests: number;
  inside: string | null;
  made_at: number | null;
  put_json: string | null;
  pack: string | null;
  leaves_json: string;
  wish_json: string | null;
  part_json: string | null;
  unseen_json: string;
  look_json: string | null;
  folder_name: string;
}

function at(dbPath: string, o?: { migrationsDir?: string; autoMigrate?: boolean }): DbClient {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DbClient(dbPath, o);
  open.push(db);
  return db;
}
function inData<T>(root: string, work: (db: DbClient) => T): T {
  const db = at(dbOf(root));
  try {
    return work(db);
  } finally {
    db.close();
  }
}
/** A conversation with a workspace that was made. */
function withMachine(db: DbClient, thread = 't1', { ref = `made-${thread}`, madeAt = 5 }: { ref?: string; madeAt?: number } = {}): string {
  db.run("INSERT OR IGNORE INTO threads (id, title, created_at, updated_at) VALUES (?, 'Price list', 1, 1)", thread);
  const store = new MachineStore(db);
  const { id } = store.claim(thread, 'tag', madeAt);
  store.made(id, ref, SIZE, madeAt);
  return id;
}
/** As it is while the project is in there: with a yes, a base, a wish, and an answer that nobody has looked after. */
function withProject(db: DbClient, thread = 't1', o: { name?: string; inside?: string; madeAt?: number | null; state?: string; leaves?: string[] } = {}): void {
  const { name = 'shop', inside = name, madeAt = 5, state = 'in', leaves = [] } = o;
  db.run('DELETE FROM machine_projects WHERE thread_id = ?', thread);
  db.run(
    `INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, yes_at, media, suggests, inside, made_at, put_json, pack, nr, leaves_json,
       wish_json, part_json, unseen_json, look_json)
     VALUES (?, ?, ?, ?, ?, 4, 1, 1, ?, ?, '{"at":5}', 'pack-1', 3, ?, '{"bring":true,"over":[]}', '["src"]', '[{"runId":"r","messageId":"a","agent":"claude"}]', '{}')`,
    thread, `p-${name}`, `/work/${name}`, name, state, inside, madeAt, JSON.stringify(leaves),
  );
  db.run("INSERT INTO machine_project_files (thread_id, path, from_nr, digest, bytes, mode, at) VALUES (?, 'a.ts', 1, 'd', 1, 420, 0)", thread);
  db.run("INSERT INTO machine_project_versions (thread_id, path, digest, by_json, fate, bytes, seen_at) VALUES (?, 'a.ts', 'e', '[]', 'offered', 1, 6)", thread);
}
const projects = (db: DbClient): Row[] => db.all<Row>('SELECT * FROM machine_projects ORDER BY thread_id');
const OUT = {
  state: 'out', yes_at: null, media: 0, suggests: 0, put_json: null, pack: null, wish_json: null, part_json: null, unseen_json: '[]', look_json: null,
};

describe('a project in a workspace, after going back to a backup', { timeout: 90_000 }, () => {
  it('has no yes any more, and nothing of the backup is taken for what is in there now', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    inData(root, (db) => {
      const machine = withMachine(db);
      withProject(db);
      db.run(
        `INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, files_json, results_json, project_json)
         VALUES ('s1', ?, 6, 9, 5, '{}', '[]', '[]', '{"project":"p-shop","name":"shop","path":"/work/shop","nr":3,"inside":"shop","leaves":[]}')`, machine,
      );
      db.run("UPDATE machines SET same_state = 's1', undo_state = 's1', went_back_at = 7");
      db.db.exec(`
        INSERT INTO change_sets (id, thread_id, run_id, folder_path, folder_name, status, created_at) VALUES ('c', 't1', 'r', '/work/shop', 'shop', 'open', 1);
        INSERT INTO changed_files (set_id, path, kind, before_text, after_text, mode, digest, base_digest, inside_digest) VALUES ('c', 'a.ts', 'changed', 'a', 'b', 420, 'd', 'x', 'y');
      `);
    });
    const bases = path.join(path.dirname(dbOf(root)), 'bases');
    fs.mkdirSync(path.join(bases, 't1'), { recursive: true });
    fs.writeFileSync(path.join(bases, 't1', 'pack-1'), 'text');
    expect(await backUp(root, copy)).not.toContain('workspaces');

    expect(await restore(root, copy)).toContain(NOTE);
    inData(root, (db) => {
      expect(projects(db)).toMatchObject([{ ...OUT, folder_name: 'shop', inside: 'shop', made_at: 5, leaves_json: '[]' }]);
      expect(db.all('SELECT * FROM machine_project_files')).toEqual([]);
      expect(db.all('SELECT * FROM machine_project_versions')).toEqual([]);
      expect(db.get('SELECT same_state, undo_state, went_back_at FROM machines')).toEqual({ same_state: null, undo_state: null, went_back_at: null });
      const { project } = db.get<{ project: string }>('SELECT project_json AS project FROM machine_states')!;
      expect(JSON.parse(project)).toEqual({ project: 'p-shop', name: 'shop', path: '/work/shop', nr: null, inside: 'shop', leaves: [] });
      // The change on the card stays, only what it was compared with does not count any more.
      expect(db.get('SELECT after_text, base_digest, inside_digest FROM changed_files')).toEqual({ after_text: 'b', base_digest: null, inside_digest: null });
    });
    expect(fs.existsSync(bases)).toBe(false);
  });

  it('is still known when only the data of now knows of it, also after the restore is taken back', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    inData(root, (db) => void withMachine(db));
    await backUp(root, copy);
    inData(root, (db) => withProject(db));
    const said = await restore(root, copy);
    expect(said).toContain(NOTE);
    inData(root, (db) => expect(projects(db)).toMatchObject([{ ...OUT, folder_name: 'shop', inside: 'shop', made_at: 5 }]));

    // What was there before the restore lies beside the data, and still has the yes. It knows nothing of what was put in since.
    inData(root, (db) => withProject(db, 't1', { name: 'blog' }));
    const backups = path.join(path.dirname(dbOf(root)), 'backups');
    const [before] = fs.readdirSync(backups).filter((name) => /^pre-restore-.*\.db$/.test(name));
    expect(await restore(root, path.join(backups, before!))).toContain(NOTE);
    inData(root, (db) => expect(projects(db)).toMatchObject([{ ...OUT, folder_name: 'blog', inside: 'blog', leaves_json: '["shop"]' }]));
  });

  it('is still known when the backup is older than all of this', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    const migrations = path.resolve('src/server/db/migrations');
    const older = path.join(root, 'older');
    fs.mkdirSync(older);
    for (const file of fs.readdirSync(migrations).filter((name) => name < '019')) fs.copyFileSync(path.join(migrations, file), path.join(older, file));
    const old = at(copy, { migrationsDir: older });
    old.db.exec(`
      INSERT INTO threads (id, title, created_at, updated_at) VALUES ('t1', 'Price list', 1, 1);
      INSERT INTO machines (id, thread_id, ref, size_json, bytes, sent_bytes, made_at, used_at) VALUES ('m', 't1', 'made-t1', '{}', 0, 0, 5, 5);
    `);
    // Where nothing of a project is known now, it stays the version that it is.
    expect(keepProjectsOut(old, [])).toEqual([]);
    expect(old.get("SELECT 1 FROM sqlite_master WHERE name = 'machine_projects'")).toBeUndefined();
    // Nobody can tell what is in there, so at least that is said.
    expect(keepProjectsOut(old, null)).toEqual([NOTE]);
    old.close();

    inData(root, (db) => {
      withMachine(db);
      withProject(db);
    });
    expect(await restore(root, copy)).toContain(NOTE);
    const restored = at(dbOf(root), { autoMigrate: false });
    expect(projects(restored)).toMatchObject([{ ...OUT, folder_name: 'shop', inside: 'shop', made_at: 5 }]);
    // The one that was given stays as it was.
    expect(at(copy, { autoMigrate: false }).get("SELECT 1 FROM sqlite_master WHERE name = 'machine_projects'")).toBeUndefined();
  });

  it('says nothing where there was never one', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    inData(root, (db) => {
      writeSetup(db, { ...configOf(root), paths: { ...configOf(root).paths, dbPath: dbOf(root) } }, { place: 'pretend', agents: ['claude'], size: SIZE, wall: null }, 1);
      withMachine(db);
    });
    expect(await backUp(root, copy)).toContain('What is in your workspaces is not in the backup. After you go back to it they are off,');
    expect(await restore(root, copy)).not.toContain('copy of a project');
    inData(root, (db) => expect(projects(db)).toEqual([]));
  });

  it('is named by the backup, with the moments', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    inData(root, (db) => {
      writeSetup(db, { ...configOf(root), paths: { ...configOf(root).paths, dbPath: dbOf(root) } }, { place: 'pretend', agents: ['claude'], size: SIZE, wall: null }, 1);
      const machine = withMachine(db);
      withProject(db);
      db.run(
        "INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, files_json, results_json) VALUES ('s1', ?, 6, 9, 5, '{}', '[]', '[]')", machine,
      );
    });
    expect(await backUp(root, copy)).toContain(
      'What is in your workspaces is not in the backup, nor what is needed to compare it, nor the moments you can go back to. ' +
        'After you go back to it they are off, and on another Mac you make them again: npm run workspaces\n',
    );
  });
});

describe('what the older data is told of the workspaces', () => {
  const two = () => {
    const root = newRoot();
    return { now: at(path.join(root, 'now.db')), backup: at(path.join(root, 'backup.db')) };
  };

  it('is the project that is in there now, and every folder of one that can still lie there', () => {
    const { now, backup } = two();
    for (const db of [now, backup]) withMachine(db);
    withProject(now, 't1', { name: 'blog', leaves: ['.old.part'] });
    withProject(backup, 't1', { name: 'shop', leaves: ['notes'] });
    expect(keepProjectsOut(backup, readProjects(now))).toEqual([NOTE]);
    const [row] = projects(backup);
    expect(row).toMatchObject({ ...OUT, folder_name: 'blog', inside: 'blog', made_at: 5 });
    expect(JSON.parse(row!.leaves_json).toSorted()).toEqual(['.old.part', 'notes', 'shop']);
  });

  it('counts for the workspace that the conversation has in it', () => {
    const { now, backup } = two();
    withMachine(now, 't1', { madeAt: 9 });
    withProject(now, 't1', { madeAt: 9 });
    withMachine(backup, 't1', { madeAt: 5 });
    keepProjectsOut(backup, readProjects(now));
    expect(projects(backup)).toMatchObject([{ state: 'out', made_at: 5 }]);
  });

  it('is also one that was only going in, or was taken out', () => {
    const { now, backup } = two();
    for (const thread of ['t1', 't2', 't3', 't4']) for (const db of [now, backup]) withMachine(db, thread);
    withProject(now, 't1', { state: 'wanted', madeAt: null, leaves: ['.shop.part'] });
    withProject(now, 't2', { state: 'out' });
    // Neither one that waits for the next question, nor one of an earlier workspace, was ever in this one.
    withProject(now, 't3', { state: 'wanted', madeAt: null });
    withProject(now, 't4', { madeAt: 2 });
    expect(readProjects(now).map(({ threadId }) => threadId)).toEqual(['t1', 't2']);
    keepProjectsOut(backup, readProjects(now));
    expect(backup.all('SELECT thread_id AS thread, state FROM machine_projects ORDER BY thread_id')).toEqual([{ thread: 't1', state: 'out' }, { thread: 't2', state: 'out' }]);
  });

  it('is nothing about conversations that are not in it, or had no workspace then', () => {
    const { now, backup } = two();
    for (const thread of ['t1', 't2']) {
      withMachine(now, thread);
      withProject(now, thread);
    }
    backup.run("INSERT INTO threads (id, title, created_at, updated_at) VALUES ('t2', 'A trip', 1, 1)");
    expect(keepProjectsOut(backup, readProjects(now))).toEqual([]);
    expect(projects(backup)).toEqual([]);
  });
});
