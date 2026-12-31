import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { MemoryStore } from '../src/server/memory/store.js';

const MIGRATIONS = path.resolve('src/server/db/migrations');
const KEPT = ['threads', 'runs', 'messages', 'profiles', 'linked_ais'] as const;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-memory-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A database as the version before the memory left it, with something in it. */
function olderDatabase(): string {
  const older = path.join(dir, 'older');
  fs.mkdirSync(older);
  for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name < '017')) {
    fs.copyFileSync(path.join(MIGRATIONS, file), path.join(older, file));
  }
  const dbPath = path.join(dir, 'app.db');
  const db = new DbClient(dbPath, { migrationsDir: older });
  db.db.exec(`
    INSERT INTO threads (id, title, created_at, updated_at) VALUES ('t', 'Menu prices', 1, 2);
    INSERT INTO runs (id, thread_id, trigger_msg_id, mode, quality, selected_agents, status, started_at)
      VALUES ('r', 't', 'q', 'parallel', 'fast', '["claude"]', 'completed', 1);
    INSERT INTO messages (id, thread_id, run_id, role, kind, content, created_at, updated_at)
      VALUES ('q', 't', 'r', 'user', 'prompt', 'What does soup cost?', 1, 1);
    INSERT INTO messages (id, thread_id, run_id, role, kind, agent_id, content, created_at, updated_at)
      VALUES ('a', 't', 'r', 'assistant', 'reply', 'claude', 'Six euros.', 2, 2);
  `);
  db.close();
  return dbPath;
}

const tables = (db: DbClient) => Object.fromEntries(KEPT.map((table) => [table, db.all(`SELECT * FROM ${table}`)]));

describe('the memory in a database of the version before it', () => {
  it('begins empty and off, and everything else stays as it was', () => {
    const dbPath = olderDatabase();
    const before = new DbClient(dbPath, { autoMigrate: false });
    const old = tables(before);
    before.close();

    const db = new DbClient(dbPath);
    expect(db.upgradeCopyPath && fs.existsSync(db.upgradeCopyPath)).toBe(true);
    const messages = old.messages!.map((message) => ({ ...message, typed: 0 }));
    const threads = old.threads!.map((thread) => ({ ...thread, machine_json: null }));
    expect(tables(db)).toEqual({ ...old, threads, messages });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);

    const memory = new MemoryStore(db);
    expect(memory.view()).toEqual({ lines: [], waiting: [], suggests: false, refused: 0 });
    expect(memory.maySuggest()).toBe(false);
    // Whether an earlier question was typed is not known, so it does not count as typed.
    expect(new Repository(db).getMessage('q')).not.toHaveProperty('typed');
    memory.save('line-0001', { text: 'Use euros.', agent: null, basedOn: null, from: { threadId: 't', messageId: 'q' } });
    db.close();

    const again = new DbClient(dbPath);
    expect(new MemoryStore(again).lines()).toMatchObject([{ text: 'Use euros.', threadTitle: 'Menu prices', messageId: 'q' }]);
    again.close();
  });
});
