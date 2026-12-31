import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { WorkloadService } from '../src/server/workload.js';
import { MESSAGE_KINDS, ROUND_KINDS } from '../src/shared/types.js';
import { workKindOf } from '../src/shared/workload.js';

const MIGRATIONS = path.resolve('src/server/db/migrations');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-workload-test-'));
  tempDirs.push(dir);
  return dir;
}

const THREAD = { title: 'T', defaultAgents: ['claude' as const] };

describe('storage for the workload view', () => {
  it('keeps every row, link and index of an older database', () => {
    const dir = makeTempDir();
    const older = path.join(dir, 'older');
    fs.mkdirSync(older);
    for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name < '006')) {
      fs.copyFileSync(path.join(MIGRATIONS, file), path.join(older, file));
    }
    const dbPath = path.join(dir, 'app.db');
    const before = new DbClient(dbPath, { migrationsDir: older });
    before.db.exec(`
      INSERT INTO threads (id, title, created_at, updated_at) VALUES ('t', 'T', 1, 1);
      INSERT INTO runs (id, thread_id, mode, quality, selected_agents, status, started_at)
        VALUES ('r', 't', 'collaborate', 'fast', '["claude"]', 'completed', 1);
      INSERT INTO run_rounds (id, run_id, round_index, round_kind, status, started_at) VALUES ('o', 'r', 0, 'subtask', 'completed', 5);
      INSERT INTO messages (id, thread_id, run_id, round_id, role, kind, agent_id, content, thinking, starred,
          input_tokens, latency_ms, citations_json, activity_json, created_at, updated_at)
        VALUES ('m', 't', 'r', 'o', 'assistant', 'subtask', 'claude', 'text', 'why', 1, 7, 900,
          '[{"url":"https://example.com"}]', '[{"kind":"web_search","outcome":"used"}]', 2, 3);
      INSERT INTO attachments (id, message_id, filename, mime_type, size_bytes, storage_path, created_at)
        VALUES ('a', 'm', 'x.png', 'image/png', 1, 'x', 1);
    `);
    const row = before.get('SELECT * FROM messages');
    const round = before.get('SELECT * FROM run_rounds');
    before.close();

    const client = new DbClient(dbPath);
    // Nothing is known about a wait, so the step still counts from the moment it was created.
    expect(client.get('SELECT * FROM messages')).toEqual({ ...(row as object), queued_at: null, got_place_at: null, typed: 0 });
    const { agents } = new WorkloadService(new Repository(client), () => 5000).getOverview({ threadId: 't', since: 0 });
    expect(agents.find((a) => a.agentId === 'claude')).toMatchObject({ steps: 1, workingMs: 900 });
    expect(client.get('SELECT * FROM run_rounds')).toEqual(round);
    expect(client.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(client.all('SELECT id FROM attachments')).toHaveLength(1);
    const indexes = client
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('messages', 'run_rounds')")
      .map((index) => index.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        'idx_messages_thread_created', 'idx_messages_run', 'idx_messages_round', 'idx_messages_answers_created', 'idx_run_rounds_run',
      ]),
    );
    // Links between the tables still work after the rebuild.
    client.run("DELETE FROM threads WHERE id = 't'");
    expect(client.all('SELECT id FROM messages')).toEqual([]);
    expect(client.all('SELECT id FROM attachments')).toEqual([]);
    client.close();
  });

  it('accepts every kind of round and message that the app knows', () => {
    const client = new DbClient(path.join(makeTempDir(), 'app.db'));
    client.db.exec(`
      INSERT INTO threads (id, title, created_at, updated_at) VALUES ('t', 'T', 1, 1);
      INSERT INTO runs (id, thread_id, mode, quality, selected_agents, status, started_at)
        VALUES ('r', 't', 'collaborate', 'fast', '[]', 'completed', 1);
    `);
    ROUND_KINDS.forEach((kind, i) =>
      client.run('INSERT INTO run_rounds (id, run_id, round_index, round_kind) VALUES (?, ?, ?, ?)', `o${i}`, 'r', i, kind),
    );
    MESSAGE_KINDS.forEach((kind, i) =>
      client.run(
        "INSERT INTO messages (id, thread_id, role, kind, created_at, updated_at) VALUES (?, 't', 'assistant', ?, 1, 1)",
        `m${i}`,
        kind,
      ),
    );
    expect(MESSAGE_KINDS.filter((kind) => !workKindOf(kind))).toEqual(['prompt', 'interjection']);
    client.close();
  });

  it('stores shares and the questions between agents', () => {
    const client = new DbClient(path.join(makeTempDir(), 'app.db'));
    const repo = new Repository(client);
    expect(repo.getWorkShare('claude')).toBe('normal');
    repo.setWorkShare('claude', 'less');
    repo.setWorkShare('claude', 'more');
    expect(repo.getWorkShare('claude')).toBe('more');
    expect(repo.getWorkShare('grok')).toBe('normal');

    const thread = repo.createThread(THREAD);
    const { run } = repo.createRun({
      threadId: thread.id,
      mode: 'collaborate',
      quality: 'fast',
      selectedAgents: ['claude', 'grok'],
      status: 'completed',
    });
    const asked = repo.createTeamQuestion({ runId: run.id, from: 'claude', to: 'grok', question: 'Which currency?' });
    expect(repo.listTeamQuestions(thread.id)).toEqual([asked]);
    repo.answerTeamQuestion(asked.id, 'Euros.', 'm1');
    expect(repo.listTeamQuestions(thread.id)).toEqual([{ ...asked, answer: 'Euros.', answerMessageId: 'm1' }]);
    repo.deleteThread(thread.id);
    expect(client.all('SELECT id FROM team_questions')).toEqual([]);
    client.close();
  });
});
