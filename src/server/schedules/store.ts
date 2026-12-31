import type { RunCeiling } from '../../shared/access.js';
import {
  SCHEDULE_LIMITS,
  type ProblemFacts,
  type ScheduledRunState,
  type ScheduledTask,
  type ScheduleState,
} from '../../shared/schedules.js';
import type { DbClient } from '../db/client.js';

export interface StoredTask {
  id: string;
  fromId: string | null;
  task: ScheduledTask;
  wishes: string[];
  ceiling: RunCeiling | null;
  state: ScheduleState;
  why: string | null;
  about: ProblemFacts | null;
  /** Since when it is news that it is paused. */
  newsAt: number | null;
  failures: number;
  nextDueAt: number | null;
  threadId: string | null;
  onSessionId: string | null;
  onDevice: string | null;
  onAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** One time of a task. */
export interface Line {
  taskId: string;
  dueAt: number;
  byHand: boolean;
  tapId: string | null;
  askedBy: string | null;
  anyway: boolean;
  state: ScheduledRunState;
  why: string | null;
  about: ProblemFacts | null;
  times: number;
  lastDueAt: number;
  lateUntil: number | null;
  starts: number;
  questions: number;
  workflowRunId: string | null;
  runId: string | null;
  threadId: string | null;
  wasRead: boolean;
  endSeq: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  seenAt: number | null;
}

type Row = Record<string, string | number | null>;

const parse = <T>(json: unknown): T | null => (typeof json === 'string' ? (JSON.parse(json) as T) : null);
const store = (value: unknown): string | null => (value ? JSON.stringify(value) : null);

const toTask = (row: Row): StoredTask => ({
  id: row.id as string,
  fromId: row.from_id as string | null,
  task: parse<ScheduledTask>(row.task_json)!,
  wishes: parse<string[]>(row.wishes_json) ?? [],
  ceiling: parse<RunCeiling>(row.ceiling_json),
  state: row.state as ScheduleState,
  why: row.why as string | null,
  about: parse<ProblemFacts>(row.about_json),
  newsAt: row.news_at as number | null,
  failures: row.failures as number,
  nextDueAt: row.next_due_at as number | null,
  threadId: row.thread_id as string | null,
  onSessionId: row.on_session_id as string | null,
  onDevice: row.on_device as string | null,
  onAt: row.on_at as number | null,
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
});

const toLine = (row: Row): Line => ({
  taskId: row.task_id as string,
  dueAt: row.due_at as number,
  byHand: row.by_hand === 1,
  tapId: row.tap_id as string | null,
  askedBy: row.asked_by as string | null,
  anyway: row.anyway === 1,
  state: row.state as ScheduledRunState,
  why: row.why as string | null,
  about: parse<ProblemFacts>(row.about_json),
  times: row.times as number,
  lastDueAt: row.last_due_at as number,
  lateUntil: row.late_until as number | null,
  starts: row.starts as number,
  questions: row.questions as number,
  workflowRunId: row.workflow_run_id as string | null,
  runId: row.run_id as string | null,
  threadId: row.thread_id as string | null,
  wasRead: row.was_read === 1,
  endSeq: row.end_seq as number | null,
  startedAt: row.started_at as number | null,
  finishedAt: row.finished_at as number | null,
  seenAt: row.seen_at as number | null,
});

export const newLine = (taskId: string, dueAt: number, line: Partial<Line> & Pick<Line, 'state'>): Line => ({
  taskId,
  dueAt,
  byHand: false,
  tapId: null,
  askedBy: null,
  anyway: false,
  why: null,
  about: null,
  times: 1,
  lastDueAt: dueAt,
  lateUntil: null,
  starts: 0,
  questions: 0,
  workflowRunId: null,
  runId: null,
  threadId: null,
  wasRead: false,
  endSeq: null,
  startedAt: null,
  finishedAt: null,
  seenAt: null,
  ...line,
});

const OPEN = `state IN ('waiting', 'running')`;

/** Scheduled tasks and their times in the database. */
export class ScheduleStore {
  constructor(private readonly db: DbClient) {}

  tasks(): StoredTask[] {
    return this.db.all<Row>('SELECT * FROM scheduled_tasks ORDER BY created_at, rowid').map(toTask);
  }

  task(id: string): StoredTask | undefined {
    const row = this.db.get<Row>('SELECT * FROM scheduled_tasks WHERE id = ?', id);
    return row && toTask(row);
  }

  taskOfThread(threadId: string): StoredTask | undefined {
    const row = this.db.get<Row>('SELECT * FROM scheduled_tasks WHERE thread_id = ? ORDER BY created_at LIMIT 1', threadId);
    return row && toTask(row);
  }

  putTask(task: StoredTask): StoredTask {
    this.put('scheduled_tasks', ['id'], {
      id: task.id,
      title: task.task.title,
      from_id: task.fromId,
      task_json: JSON.stringify(task.task),
      wishes_json: JSON.stringify(task.wishes),
      ceiling_json: store(task.ceiling),
      state: task.state,
      why: task.why,
      about_json: store(task.about),
      news_at: task.newsAt,
      failures: task.failures,
      next_due_at: task.nextDueAt,
      thread_id: task.threadId,
      on_session_id: task.onSessionId,
      on_device: task.onDevice,
      on_at: task.onAt,
      created_at: task.createdAt,
      updated_at: task.updatedAt,
    });
    return task;
  }

  removeTask(id: string): void {
    this.db.run('DELETE FROM scheduled_tasks WHERE id = ?', id);
  }

  /** Newest first. */
  lines(taskId: string): Line[] {
    return this.db.all<Row>('SELECT * FROM scheduled_runs WHERE task_id = ? ORDER BY due_at DESC', taskId).map(toLine);
  }

  line(taskId: string, dueAt: number): Line | undefined {
    const row = this.db.get<Row>('SELECT * FROM scheduled_runs WHERE task_id = ? AND due_at = ?', taskId, dueAt);
    return row && toLine(row);
  }

  lineOfTap(tapId: string): Line | undefined {
    const row = this.db.get<Row>('SELECT * FROM scheduled_runs WHERE tap_id = ?', tapId);
    return row && toLine(row);
  }

  /** How many steps in connections were not done, because they needed the owner's yes. */
  leftOut({ threadId, workflowRunId }: Line): number {
    if (!threadId || !workflowRunId) return 0;
    const row = this.db.get<{ calls: number }>(
      `SELECT COUNT(*) AS calls FROM tool_calls c JOIN runs r ON r.id = c.run_id
        WHERE c.thread_id = ? AND c.reason = 'unattended' AND json_extract(r.config_snapshot, '$.extras.partOf.workflow') = ?`,
      threadId,
      workflowRunId,
    );
    return row?.calls ?? 0;
  }

  /** Steps in connections of this time, with every try of it, of which nobody knows whether they were done. */
  unsure({ taskId, dueAt }: Line): number {
    const row = this.db.get<{ calls: number }>(
      `SELECT COUNT(*) AS calls FROM tool_calls c JOIN runs r ON r.id = c.run_id
        WHERE c.state = 'unknown' AND c.cleared_at IS NULL
          AND json_extract(r.config_snapshot, '$.extras.partOf.task.id') = ?
          AND json_extract(r.config_snapshot, '$.extras.partOf.task.dueAt') = ?`,
      taskId,
      dueAt,
    );
    return row?.calls ?? 0;
  }

  running(): Line[] {
    return this.db.all<Row>(`SELECT * FROM scheduled_runs WHERE state = 'running'`).map(toLine);
  }

  /** The one that has the least time left comes first. */
  waiting(): Line[] {
    return this.db.all<Row>(`SELECT * FROM scheduled_runs WHERE state = 'waiting' ORDER BY late_until, due_at, task_id`).map(toLine);
  }

  /** Whether there is anything to look after. */
  hasWork(): boolean {
    const { all_paused: allPaused } = this.state();
    if (this.db.get(`SELECT 1 FROM scheduled_runs WHERE ${OPEN} LIMIT 1`)) return true;
    return !allPaused && this.db.get(`SELECT 1 FROM scheduled_tasks WHERE state = 'on' LIMIT 1`) !== undefined;
  }

  putLine(line: Line): Line {
    this.put('scheduled_runs', ['task_id', 'due_at'], {
      task_id: line.taskId,
      due_at: line.dueAt,
      by_hand: line.byHand ? 1 : 0,
      tap_id: line.tapId,
      asked_by: line.askedBy,
      anyway: line.anyway ? 1 : 0,
      state: line.state,
      why: line.why,
      about_json: store(line.about),
      times: line.times,
      last_due_at: line.lastDueAt,
      late_until: line.lateUntil,
      starts: line.starts,
      questions: line.questions,
      workflow_run_id: line.workflowRunId,
      run_id: line.runId,
      thread_id: line.threadId,
      was_read: line.wasRead ? 1 : 0,
      end_seq: line.endSeq,
      started_at: line.startedAt,
      finished_at: line.finishedAt,
      seen_at: line.seenAt,
    });
    return line;
  }

  /** A time that has its line already keeps it. */
  addLine(line: Line): boolean {
    if (this.line(line.taskId, line.dueAt)) return false;
    this.putLine(line);
    this.db.run(
      `DELETE FROM scheduled_runs WHERE task_id = ? AND NOT ${OPEN} AND due_at NOT IN
         (SELECT due_at FROM scheduled_runs WHERE task_id = ? ORDER BY due_at DESC LIMIT ?)`,
      line.taskId,
      line.taskId,
      SCHEDULE_LIMITS.history,
    );
    return true;
  }

  /** After the clock was set back: what has not run is still to come, and so is what lies far ahead. */
  forgetFuture(now: number, finishedAfter: number): void {
    this.db.run(
      `DELETE FROM scheduled_runs WHERE state <> 'running' AND ((due_at > ? AND state IN ('missed', 'waiting')) OR due_at > ?)`,
      now,
      finishedAfter,
    );
  }

  markSeen(taskId: string, now: number): void {
    this.db.run('UPDATE scheduled_tasks SET news_at = NULL WHERE id = ?', taskId);
    this.db.run(
      `UPDATE scheduled_runs SET seen_at = ? WHERE task_id = ? AND seen_at IS NULL AND NOT ${OPEN}`,
      now,
      taskId,
    );
  }

  /** Whether the result of a line was opened. One whose conversation is gone does not wait for that. */
  wasOpened({ threadId, endSeq }: Line): boolean {
    if (!threadId || endSeq === null) return true;
    const row = this.db.get<{ last_read_seq: number }>('SELECT last_read_seq FROM threads WHERE id = ?', threadId);
    return !row || row.last_read_seq >= endSeq;
  }

  questionsSince(from: number): number {
    const row = this.db.get<{ n: number | null }>('SELECT SUM(questions) AS n FROM scheduled_runs WHERE started_at > ?', from);
    return Number(row?.n ?? 0);
  }

  /** How many times of a task have their runs in a conversation. The lines are not kept that long. */
  timesIn(threadId: string, taskId: string): number {
    const row = this.db.get<{ n: number }>(
      `SELECT COUNT(DISTINCT json_extract(config_snapshot, '$.extras.partOf.task.dueAt')) AS n FROM runs
        WHERE thread_id = ? AND json_extract(config_snapshot, '$.extras.partOf.task.id') = ?`,
      threadId,
      taskId,
    );
    return Number(row?.n ?? 0);
  }

  state(): { all_paused: number; build: string | null; tick_at: number | null } {
    return this.db.get('SELECT all_paused, build, tick_at FROM schedule_state WHERE id = 1')!;
  }

  pauseAll(isPaused: boolean): void {
    this.db.run('UPDATE schedule_state SET all_paused = ? WHERE id = 1', isPaused ? 1 : 0);
  }

  tick(now: number, build: string): void {
    this.db.run('UPDATE schedule_state SET tick_at = ?, build = ? WHERE id = 1', now, build);
  }

  private put(table: string, key: string[], row: Row): void {
    const names = Object.keys(row);
    const changes = names.filter((name) => !key.includes(name)).map((name) => `${name} = excluded.${name}`);
    this.db.run(
      `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
       ON CONFLICT (${key.join(', ')}) DO UPDATE SET ${changes.join(', ')}`,
      ...Object.values(row),
    );
  }
}
