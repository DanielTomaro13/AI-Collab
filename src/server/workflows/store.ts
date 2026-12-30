import type { LibraryCode } from '../../shared/library-words.js';
import type { AttachmentRecord } from '../../shared/types.js';
import type { Seat, WorkflowProblem, WorkflowState } from '../../shared/workflows.js';
import type { DbClient } from '../db/client.js';
import type { PlanToKeep } from './types.js';

/** What was sent along with the question, until its first run has it. */
export type StoredPlan = PlanToKeep & { files?: { attachments: AttachmentRecord[]; notices: string[] } };

/** One workflow of a conversation. */
export interface Work {
  id: string;
  threadId: string;
  plan: StoredPlan;
  state: WorkflowState;
  /** Counts from 1, like the steps. */
  part: number;
  problem: (WorkflowProblem & { next?: Seat['agent'] }) | null;
  createdAt: number;
}

/** One time that a part was given to agents. */
export interface Try {
  try: number;
  part: number;
  seats: Seat[];
  state: 'starting' | 'running' | 'done' | 'failed' | 'old';
  why: LibraryCode | null;
  runId: string | null;
  /** The user said to go on here, so what failed before it does not count against the part. */
  fresh: boolean;
  /** Titles of what it only got in part. */
  shortened: string[];
}

/** What becomes of a workflow. A problem or an end that is not named is over. */
interface Change {
  part?: number;
  plan?: StoredPlan;
  problem?: Work['problem'];
  finishedAt?: number;
}

interface WorkRow {
  id: string;
  thread_id: string;
  plan_json: string;
  state: WorkflowState;
  part: number;
  problem_json: string | null;
  created_at: number;
}

interface TryRow {
  try: number;
  part: number;
  seats_json: string;
  state: Try['state'];
  why: LibraryCode | null;
  run_id: string | null;
  fresh: number;
  shortened_json: string | null;
}

const toWork = (row: WorkRow): Work => ({
  id: row.id,
  threadId: row.thread_id,
  plan: JSON.parse(row.plan_json) as StoredPlan,
  state: row.state,
  part: row.part,
  problem: row.problem_json ? (JSON.parse(row.problem_json) as Work['problem']) : null,
  createdAt: row.created_at,
});

const toTry = (row: TryRow): Try => ({
  try: row.try,
  part: row.part,
  seats: JSON.parse(row.seats_json) as Seat[],
  state: row.state,
  why: row.why,
  runId: row.run_id,
  fresh: row.fresh === 1,
  shortened: row.shortened_json ? (JSON.parse(row.shortened_json) as string[]) : [],
});

/** What is known of each workflow. Every decision is taken from here, so that a restart changes nothing. */
export class WorkflowStore {
  constructor(private readonly db: DbClient) {}

  get isClosed(): boolean {
    return this.db.isClosed;
  }

  add(id: string, threadId: string, plan: StoredPlan, now: number): void {
    this.db.run(
      `INSERT INTO workflow_runs (id, thread_id, plan_json, state, created_at) VALUES (?, ?, ?, 'working', ?)`,
      id,
      threadId,
      JSON.stringify(plan),
      now,
    );
  }

  find(id: string): Work | undefined {
    const row = this.db.get<WorkRow>('SELECT * FROM workflow_runs WHERE id = ?', id);
    return row && toWork(row);
  }

  /** The one that is at work in the conversation, or waits there for the user. */
  open(threadId: string): Work | undefined {
    const row = this.db.get<WorkRow>(
      `SELECT * FROM workflow_runs WHERE thread_id = ? AND state IN ('working', 'stuck')`,
      threadId,
    );
    return row && toWork(row);
  }

  ofThread(threadId: string): Work[] {
    return this.db
      .all<WorkRow>('SELECT * FROM workflow_runs WHERE thread_id = ? ORDER BY created_at, rowid', threadId)
      .map(toWork);
  }

  working(): string[] {
    return this.db
      .all<{ id: string }>(`SELECT id FROM workflow_runs WHERE state = 'working' ORDER BY created_at`)
      .map(({ id }) => id);
  }

  move(id: string, state: WorkflowState, change: Change = {}): void {
    this.db.run(
      `UPDATE workflow_runs SET state = ?, part = COALESCE(?, part), plan_json = COALESCE(?, plan_json),
       problem_json = ?, finished_at = ? WHERE id = ?`,
      state,
      change.part ?? null,
      change.plan ? JSON.stringify(change.plan) : null,
      change.problem ? JSON.stringify(change.problem) : null,
      change.finishedAt ?? null,
      id,
    );
  }

  /** The tries that count, the oldest first. */
  tries(id: string): Try[] {
    return this.db
      .all<TryRow>(`SELECT * FROM workflow_tries WHERE workflow_run_id = ? AND state <> 'old' ORDER BY try`, id)
      .map(toTry);
  }

  /** Those from before the user had it done again, the oldest first. */
  oldTries(id: string): Try[] {
    return this.db
      .all<TryRow>(`SELECT * FROM workflow_tries WHERE workflow_run_id = ? AND state = 'old' ORDER BY try`, id)
      .map(toTry);
  }

  /** Every run that worked on it, also those that do not count any more. */
  runIds(id: string): string[] {
    return this.db
      .all<{ run_id: string }>(
        'SELECT run_id FROM workflow_tries WHERE workflow_run_id = ? AND run_id IS NOT NULL ORDER BY try',
        id,
      )
      .map(({ run_id }) => run_id);
  }

  addTry(id: string, part: number, seats: readonly Seat[], { fresh = false, now }: { fresh?: boolean; now: number }): void {
    this.db.run(
      `INSERT INTO workflow_tries (workflow_run_id, try, part, seats_json, state, fresh, started_at)
       SELECT ?, COALESCE(MAX(try), 0) + 1, ?, ?, 'starting', ?, ? FROM workflow_tries WHERE workflow_run_id = ?`,
      id,
      part,
      JSON.stringify(seats),
      fresh ? 1 : 0,
      now,
      id,
    );
  }

  hasRun(id: string, one: Try, runId: string, shortened: readonly string[]): void {
    this.db.run(
      `UPDATE workflow_tries SET state = CASE state WHEN 'starting' THEN 'running' ELSE state END, run_id = ?, shortened_json = ?
       WHERE workflow_run_id = ? AND try = ?`,
      runId,
      shortened.length > 0 ? JSON.stringify(shortened) : null,
      id,
      one.try,
    );
  }

  endTry(id: string, one: Try, why: LibraryCode | null): void {
    this.db.run(
      `UPDATE workflow_tries SET state = ?, why = ? WHERE workflow_run_id = ? AND try = ? AND state <> 'old'`,
      why ? 'failed' : 'done',
      why,
      id,
      one.try,
    );
  }

  /** From this part on nothing counts any more. */
  forget(id: string, part: number): void {
    this.db.run(`UPDATE workflow_tries SET state = 'old' WHERE workflow_run_id = ? AND part >= ?`, id, part);
  }
}
