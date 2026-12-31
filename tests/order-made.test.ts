import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ConnectionStore } from '../src/server/connections/store.js';
import { DbClient } from '../src/server/db/client.js';
import { LinkedStore } from '../src/server/linked/store.js';
import { ScheduleStore, type StoredTask } from '../src/server/schedules/store.js';
import { connect } from './connections-harness.js';
import { addLinked } from './linked-harness.js';

/** Ids are made by chance or by a device, so they say nothing about what came first. */
const NAMES = ['Mail', 'Notes', 'Bank', 'Tasks', 'Photos', 'Maps'];
let dir: string;
let db: DbClient;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-order-'));
  db = new DbClient(path.join(dir, 'test.db'));
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('connections made in the same millisecond stay in the order in which they were made', () => {
  for (const name of NAMES) connect(db, { name });
  db.run('UPDATE connections SET created_at = 1');
  expect(new ConnectionStore(db).list().map(({ name }) => name)).toEqual(NAMES);
});

it('linked AIs do too', () => {
  for (const name of NAMES) addLinked(db, { name });
  db.run('UPDATE linked_ais SET created_at = 1');
  expect(new LinkedStore(db).all().map(({ name }) => name)).toEqual(NAMES);
});

it('and scheduled tasks, also after a change', () => {
  const store = new ScheduleStore(db);
  const tasks = NAMES.map((title) => ({
    id: `t_${title}`, fromId: null, task: { title }, wishes: [], ceiling: null, state: 'off', why: null, about: null, newsAt: null, failures: 0,
    nextDueAt: null, threadId: null, onSessionId: null, onDevice: null, onAt: null, createdAt: 1, updatedAt: 1,
  }) as unknown as StoredTask);
  for (const task of tasks) store.putTask(task);
  store.putTask({ ...tasks[1]!, updatedAt: 2 });
  expect(store.tasks().map(({ id }) => id)).toEqual(tasks.map(({ id }) => id));
});
