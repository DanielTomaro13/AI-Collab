import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { SchedulesOverview, ScheduleView } from '../src/shared/schedules.js';
import type { ProviderId } from '../src/shared/types.js';
import { closeAll } from './engine-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';
import { BRIEFING, LESSON } from './schedule-harness.js';
import { bootWorkflows, planOf, WRITE } from './workflow-harness.js';

type App = Awaited<ReturnType<typeof bootWorkflows>>;

const DAY = 86_400_000;
const WEB = { web: true, files: true, changes: false };
const CEILING: Partial<Record<ProviderId, typeof WEB>> = { antigravity: WEB, claude: WEB, grok: WEB };
const roots: string[] = [];

afterEach(async () => {
  await closeAll();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function newRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-restore-')));
  roots.push(root);
  return root;
}

const dbOf = (root: string) => path.join(root, 'app/data/ai-collab.db');

async function restore(root: string, copy: string): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/restore-db.ts', '--from', copy, '--yes'], {
    env: { ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, PORT: '0', AI_COLLAB_DATA_DIR: path.dirname(dbOf(root)) },
  });
  return stdout;
}

async function save(app: App, id: string, task: object, on = true): Promise<ScheduleView> {
  const { status, body } = await app.api<{ task: ScheduleView }>(`/api/schedules/${id}`, 'PUT', { task, on, ceiling: CEILING });
  expect(status).toBe(200);
  return body.task;
}

const states = async (app: App) => {
  const { body } = await app.api<SchedulesOverview>('/api/schedules');
  return Object.fromEntries(body.tasks.map(({ id, state, why }) => [id, [state, why].filter(Boolean).join(' ')]));
};

/** An app with four tasks, and a copy from the middle of a workflow and of a task. */
async function withCopy() {
  const root = newRoot();
  const copy = path.join(root, 'copy.db');
  const app = await bootWorkflows({ root });
  for (const id of ['briefing', 'lesson-1', 'lesson-2', 'lesson-3']) {
    await save(app, id, id === 'briefing' ? BRIEFING : { ...LESSON, title: id });
  }
  const { id: threadId } = app.thread();
  const check = app.hold('CHECK');
  app.workflows.begin('w', threadId, planOf(WRITE));
  await app.waitFor(() => check.isHeld, 'the check');
  const { db } = app.server.repo;
  db.run('UPDATE scheduled_tasks SET next_due_at = ?', Date.now() - 20 * DAY);
  db.run(
    `INSERT INTO scheduled_runs (task_id, due_at, last_due_at, late_until, state) VALUES ('briefing', 1, 1, ?, 'waiting')`,
    Date.now() + DAY,
  );
  db.exec(`VACUUM INTO '${copy}'`);
  db.run(`DELETE FROM scheduled_runs`);
  db.run('UPDATE scheduled_tasks SET next_due_at = ?', Date.now() + DAY);
  check.go();
  await app.until(threadId, 'done');
  return { root, copy, app, threadId };
}

describe('after an older backup was restored', () => {
  it('asks no agent for what was under way in it, and a workflow goes on when the owner says so', async () => {
    const { root, copy, app, threadId } = await withCopy();
    await app.close();
    await restore(root, copy);

    const later = await bootWorkflows({ root });
    const { body } = await later.api<SchedulesOverview>('/api/schedules');
    expect(body.news).toEqual([]);
    const briefing = body.tasks.find(({ id }) => id === 'briefing')!;
    expect(briefing).toMatchObject({ state: 'on', history: [{ state: 'missed', why: 'restored' }] });
    for (const { nextDueAt } of body.tasks) expect(nextDueAt).toBeGreaterThan(Date.now());
    expect(later.view(threadId)).toMatchObject({ state: 'stuck', part: 2, problem: { code: 'restored' } });
    expect(later.calls).toEqual([]);

    later.workflows.act('w', { do: 'from', part: 2 });
    await later.until(threadId, 'done');
    expect(later.asked().map(({ step }) => step)).toEqual(['CHECK', 'FINISH']);
  });

  it('leaves tasks off that were paused or deleted since', async () => {
    const { root, copy, app } = await withCopy();
    const { task, updatedAt } = (await app.api<SchedulesOverview>('/api/schedules')).body.tasks.find(({ id }) => id === 'lesson-1')!;
    expect((await app.api('/api/schedules/lesson-1', 'PUT', { task, on: false, basedOn: updatedAt })).status).toBe(200);
    expect((await app.api('/api/schedules/lesson-2', 'DELETE')).status).toBe(200);
    await app.close();
    const said = await restore(root, copy);
    expect(said).not.toContain('Scheduled tasks');
    expect(said).toContain('Paused scheduled tasks: 2.');

    expect(await states(await bootWorkflows({ root }))).toEqual({
      briefing: 'on',
      'lesson-1': 'paused restored',
      'lesson-2': 'paused restored',
      'lesson-3': 'on',
    });
  });

  it('leaves all of them paused when they are now', async () => {
    const { root, copy, app } = await withCopy();
    expect((await app.api('/api/schedules/pause', 'POST', {})).status).toBe(200);
    await app.close();
    await restore(root, copy);
    const { body } = await (await bootWorkflows({ root })).api<SchedulesOverview>('/api/schedules');
    expect(body.allPaused).toBe(true);
    expect(body.tasks.map(({ nextDueAt }) => nextDueAt)).toEqual([null, null, null, null]);
  });

  it('has all tasks as before when that is taken back', async () => {
    const root = newRoot();
    const empty = path.join(root, 'empty.db');
    const app = await bootWorkflows({ root });
    app.server.repo.db.exec(`VACUUM INTO '${empty}'`);
    await save(app, 'briefing', BRIEFING);
    await app.close();
    await restore(root, empty);
    const older = await bootWorkflows({ root });
    expect(await states(older)).toEqual({});
    await older.close();
    const backups = path.join(path.dirname(dbOf(root)), 'backups');
    const before = fs.readdirSync(backups).find((name) => name.startsWith('pre-restore-'))!;
    expect(await restore(root, path.join(backups, before))).toContain('Look through them in the Library');
    expect(await states(await bootWorkflows({ root }))).toEqual({ briefing: 'on' });
  });

  it('says how many tasks are paused on another Mac, where they were never on', async () => {
    const { copy, app } = await withCopy();
    await app.close();
    const root = newRoot();
    await (await bootWorkflows({ root })).close();
    expect(await restore(root, copy)).toContain('Paused scheduled tasks: 4.');
    expect(new Set(Object.values(await states(await bootWorkflows({ root }))))).toEqual(new Set(['paused restored']));
  });

  it('says that tasks are on again when nobody can tell how they are now', async () => {
    const { root, copy, app } = await withCopy();
    await app.close();
    fs.writeFileSync(dbOf(root), 'not a database at all, just some text');
    expect(await restore(root, copy)).toContain('Look through them in the Library');
    expect(Object.values(await states(await bootWorkflows({ root })))).toEqual(['on', 'on', 'on', 'on']);
  });
});
