import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';

const MIGRATIONS = path.resolve('src/server/db/migrations');
const NEW_COLUMNS: Record<string, readonly string[]> = {
  change_sets: ['workspace_json'],
  changed_files: ['base_digest', 'inside_digest'],
  machines: ['same_state', 'undo_state', 'went_back_at', 'last_answer'],
  machine_answers: ['before_state', 'builds_on', 'taken_back_at', 'project_json'],
};
const NEW_TABLES = ['machine_projects', 'machine_project_files', 'machine_project_versions', 'machine_states'];

let dir: string;
let db: DbClient;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-columns-')));
});
afterEach(() => {
  if (db && !db.isClosed) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A database as the version before left it: two conversations with a workspace, and changes to a folder that wait. */
function olderDatabase(): string {
  const older = path.join(dir, 'older');
  fs.mkdirSync(older);
  for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name < '019')) {
    fs.copyFileSync(path.join(MIGRATIONS, file), path.join(older, file));
  }
  const dbPath = path.join(dir, 'app.db');
  const old = new DbClient(dbPath, { migrationsDir: older });
  old.db.exec(`
    INSERT INTO threads (id, title, created_at, updated_at, machine_json) VALUES
      ('t', 'The shop', 1, 2, '{"isOn":true,"knowsYou":false}'), ('u', 'A trip', 1, 1, '{"isOn":true,"knowsYou":false}');
    INSERT INTO runs (id, thread_id, trigger_msg_id, mode, quality, selected_agents, status, started_at)
      VALUES ('r', 't', 'q', 'parallel', 'fast', '["claude"]', 'completed', 1);
    INSERT INTO messages (id, thread_id, run_id, role, kind, content, created_at, updated_at)
      VALUES ('q', 't', 'r', 'user', 'prompt', 'Make a page', 1, 1);
    INSERT INTO messages (id, thread_id, run_id, role, kind, agent_id, content, created_at, updated_at)
      VALUES ('a', 't', 'r', 'assistant', 'reply', 'claude', 'It is done.', 2, 2);
    INSERT INTO machines (id, thread_id, ref, size_json, bytes, sent_bytes, made_at, used_at) VALUES
      ('m', 't', 'vm-m', '{"processors":2,"memoryMb":2048,"diskGb":20}', 700, 5, 1, 2), ('n', 'u', NULL, NULL, 0, 0, 1, 1);
    INSERT INTO machine_answers (message_id, thread_id, run_id, machine_id, agent_id, started_at, ended_at, sent_bytes)
      VALUES ('a', 't', 'r', 'm', 'claude', 1, 2, 5);
    INSERT INTO machine_steps (id, machine_id, thread_id, run_id, message_id, agent_id, tool, why, command, state, exit_code, tail, started_at, ended_at)
      VALUES ('w_1', 'm', 't', 'r', 'a', 'claude', 'workspace_run', 'Making it', 'make page', 'done', 0, 'ok', 1, 2);
    INSERT INTO given_files (id, thread_id, message_id, name, bytes, given_at) VALUES ('g_1', 't', 'q', 'menu.csv', 12, 1);
    INSERT INTO machine_files (machine_id, source_id, name) VALUES ('m', 'g_1', 'menu.csv');
    INSERT INTO made_files (id, thread_id, run_id, message_id, machine_id, name, bytes, digest, stored, made_at)
      VALUES ('f_1', 't', 'r', 'a', 'm', 'page.html', 30, 'x', 'f_1.html', 2);
    INSERT INTO machine_results (machine_id, name, bytes, changed_at, digest) VALUES ('m', 'page.html', 30, 2, 'x');
    INSERT INTO change_sets (id, thread_id, run_id, folder_path, folder_name, status, created_at) VALUES ('s', 't', 'r', '/work/shop', 'shop', 'open', 1);
    INSERT INTO changed_files (set_id, path, kind, before_text, after_text, mode, digest) VALUES ('s', 'src/a.ts', 'changed', 'a', 'b', 420, 'd');
  `);
  old.close();
  return dbPath;
}

const tablesOf = (client: DbClient): string[] =>
  client.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name").map(({ name }) => name);
/** The search has tables of its own that nobody can read this way. */
const readable = (client: DbClient): string[] => tablesOf(client).filter((name) => !name.includes('search'));
const rowsOf = (client: DbClient, tables: readonly string[]) => Object.fromEntries(tables.map((table) => [table, client.all(`SELECT * FROM ${table}`)]));

const count = (table: string): number => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;

function project(threadId = 't', o: { state?: string; yesAt?: number | null; media?: number; suggests?: number } = {}): void {
  const { state = 'wanted', yesAt = 5, media = 0, suggests = 0 } = o;
  db.run(
    'INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, yes_at, media, suggests) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    threadId, 'p', '/work/shop', 'shop', state, yesAt, media, suggests,
  );
}
function state(id: string, machineId = 'm', lastAnswer: string | null = null): void {
  db.run(
    `INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, last_answer, files_json, results_json) VALUES (?, ?, 1, 1, 1, '{}', ?, '[]', '[]')`,
    id, machineId, lastAnswer,
  );
}
const machine = (id = 'm') => db.get<{ same: string | null; undo: string | null }>('SELECT same_state AS same, undo_state AS undo FROM machines WHERE id = ?', id);

describe('a database of the version before projects in a workspace', () => {
  it('keeps every row, and nobody has a project or a moment in it', () => {
    const dbPath = olderDatabase();
    const before = new DbClient(dbPath, { autoMigrate: false });
    const names = readable(before);
    const old = rowsOf(before, names);
    before.close();

    db = new DbClient(dbPath);
    expect(db.upgradeCopyPath && fs.existsSync(db.upgradeCopyPath)).toBe(true);
    expect(readable(db)).toEqual([...names, ...NEW_TABLES].sort());
    for (const name of names) {
      const added = Object.fromEntries((NEW_COLUMNS[name] ?? []).map((column) => [column, null]));
      expect(rowsOf(db, [name])[name], name).toEqual(old[name]!.map((row) => ({ ...(row as object), ...added })));
    }
    for (const name of Object.keys(NEW_COLUMNS)) expect(old[name]!.length, name).toBeGreaterThan(0);
    for (const name of NEW_TABLES) expect(count(name), name).toBe(0);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.all('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  });
});

describe('the rows for a project in a workspace', () => {
  beforeEach(() => {
    db = new DbClient(olderDatabase());
  });

  it('has no way in without a yes', () => {
    for (const wanted of ['wanted', 'in']) expect(() => project('t', { state: wanted, yesAt: null }), wanted).toThrow(/CHECK/);
    project('t', { state: 'out', yesAt: null });
    expect(() => db.run("UPDATE machine_projects SET state = 'in'")).toThrow(/CHECK/);
    db.run("UPDATE machine_projects SET state = 'in', yes_at = 6");
    expect(() => db.run('UPDATE machine_projects SET yes_at = NULL')).toThrow(/CHECK/);
  });

  it('begins with nothing allowed, nothing unseen and nothing to delete', () => {
    db.run("INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, yes_at) VALUES ('t', 'p', '/work/shop', 'shop', 'wanted', 5)");
    expect(db.get('SELECT media, suggests, nr, unseen_json AS unseen, leaves_json AS leaves FROM machine_projects')).toEqual({
      media: 0, suggests: 0, nr: 0, unseen: '[]', leaves: '[]',
    });
  });

  it('knows only its own words, and one project for each conversation', () => {
    expect(() => project('t', { state: 'lost' })).toThrow(/CHECK/);
    expect(() => project('t', { media: 2 })).toThrow(/CHECK/);
    expect(() => project('t', { suggests: 2 })).toThrow(/CHECK/);
    expect(() => project('nobody')).toThrow(/FOREIGN KEY/);
    project();
    expect(() => project()).toThrow(/UNIQUE/);
    const version = (fate: string) =>
      db.run("INSERT INTO machine_project_versions (thread_id, path, digest, by_json, fate, bytes, seen_at) VALUES ('t', 'a', ?, '[]', ?, 1, 1)", fate, fate);
    for (const fate of ['offered', 'no', 'held']) version(fate);
    expect(() => version('taken')).toThrow(/CHECK/);
  });

  it('still knows the base of an earlier time', () => {
    project();
    const add = (nr: number, digest: string) => db.run("INSERT INTO machine_project_files (thread_id, path, from_nr, digest) VALUES ('t', 'a', ?, ?)", nr, digest);
    const at = (nr: number) => db.get<{ digest: string }>(
      "SELECT digest FROM machine_project_files WHERE thread_id = 't' AND from_nr <= ? AND (to_nr IS NULL OR to_nr > ?)", nr, nr,
    )?.digest;
    add(1, 'first');
    db.run("UPDATE machine_project_files SET to_nr = 2 WHERE path = 'a' AND to_nr IS NULL");
    add(2, 'second');
    expect([at(0), at(1), at(2), at(9)]).toEqual([undefined, 'first', 'second', 'second']);
    expect(() => add(2, 'other')).toThrow(/UNIQUE/);
  });

  it('go with their conversation', () => {
    project();
    project('u');
    db.run("INSERT INTO machine_project_files (thread_id, path, from_nr) VALUES ('t', 'a', 1), ('u', 'a', 1)");
    db.run("INSERT INTO machine_project_versions (thread_id, path, digest, by_json, fate, bytes, seen_at) VALUES ('t', 'a', '', '[]', 'no', 0, 1), ('u', 'a', '', '[]', 'no', 0, 1)");
    state('m-s1');
    expect(new Repository(db).deleteThread('t')).toBe(true);
    for (const table of ['machine_projects', 'machine_project_files', 'machine_project_versions']) {
      expect(db.all(`SELECT thread_id AS thread FROM ${table}`), table).toEqual([{ thread: 'u' }]);
    }
    for (const table of ['change_sets', 'changed_files', 'machine_answers', 'machine_steps']) expect(count(table), table).toBe(0);
    // The machine and its states still lie on the Mac. Their rows stay until both are really gone.
    expect(count('machine_states')).toBe(1);
    db.run("DELETE FROM machines WHERE id = 'm'");
    expect(count('machine_states')).toBe(0);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('go when the project is chosen anew, and nothing else does', () => {
    project();
    db.run("INSERT INTO machine_project_files (thread_id, path, from_nr) VALUES ('t', 'a', 1)");
    db.run("INSERT INTO machine_project_versions (thread_id, path, digest, by_json, fate, bytes, seen_at) VALUES ('t', 'a', '', '[]', 'no', 0, 1)");
    db.run("DELETE FROM machine_projects WHERE thread_id = 't'");
    expect([count('machine_project_files'), count('machine_project_versions')]).toEqual([0, 0]);
    expect([count('threads'), count('machines'), count('change_sets')]).toEqual([2, 2, 1]);
  });
});

describe('the rows for the moments of a workspace', () => {
  beforeEach(() => {
    db = new DbClient(olderDatabase());
  });

  it('a state that is gone is not what lies there now, and not what an undo goes back to', () => {
    for (const id of ['m-s1', 'm-s2', 'm-s3']) state(id);
    db.run("UPDATE machines SET same_state = 'm-s1', undo_state = 'm-s2' WHERE id = 'm'");
    db.run("UPDATE machines SET same_state = 'empty' WHERE id = 'n'");
    db.run("DELETE FROM machine_states WHERE id = 'm-s3'");
    expect(machine()).toEqual({ same: 'm-s1', undo: 'm-s2' });
    db.run("DELETE FROM machine_states WHERE id = 'm-s1'");
    expect(machine()).toEqual({ same: null, undo: 'm-s2' });
    db.run("DELETE FROM machine_states WHERE id = 'm-s2'");
    expect(machine()).toEqual({ same: null, undo: null });
    expect(machine('n')).toEqual({ same: 'empty', undo: null });
  });

  it('go with their machine, and only with theirs', () => {
    state('m-s1');
    state('n-s1', 'n');
    db.run("UPDATE machines SET same_state = 'm-s1' WHERE id = 'm'");
    db.run("DELETE FROM machines WHERE id = 'm'");
    expect(db.all('SELECT id FROM machine_states')).toEqual([{ id: 'n-s1' }]);
    expect(() => state('x-s1', 'nobody')).toThrow(/FOREIGN KEY/);
  });

  it('tell which answers a workspace still has in it', () => {
    const answer = (id: string, buildsOn: string | null) => db.run(
      `INSERT INTO machine_answers (message_id, thread_id, run_id, machine_id, agent_id, started_at, before_state, builds_on) VALUES (?, 't', 'r', 'm', 'grok', 2, 'empty', ?)`,
      id, buildsOn,
    );
    answer('a1', null);
    answer('a2', 'a1');
    answer('a3', 'a2');
    // After going back to before the second one.
    answer('b2', 'a1');
    const line = (last: string | null) => db.all<{ id: string }>(
      `WITH RECURSIVE line(id) AS (SELECT ? UNION SELECT a.builds_on FROM line JOIN machine_answers a ON a.message_id = line.id)
       SELECT id FROM line WHERE id IS NOT NULL ORDER BY id`, last,
    ).map(({ id }) => id);
    expect([line('a3'), line('a1'), line('b2'), line(null)]).toEqual([['a1', 'a2', 'a3'], ['a1'], ['a1', 'b2'], []]);
  });
});
