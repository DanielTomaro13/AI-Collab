import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { MACHINES_COMMAND } from '../../shared/machines.js';
import type { ThreadRecord } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';

/**
 * A workspace has the whole internet, and nobody is asked there. So a conversation has either a workspace, or connections and
 * a folder of the owner, and that for as long as it lives: what an agent has read once stays in the conversation.
 */

export interface UsedHere {
  machine: boolean;
  /** The name of a connection or of a folder. Null: none was ever on while a question was asked. */
  other: string | null;
}

/** What the questions of a conversation were asked with. */
export function usedIn(db: DbClient, threadId: string): UsedHere {
  const has = (what: string): string => `json_extract(config_snapshot, '$.access.${what}')`;
  const machine = db.get('SELECT 1 FROM machine_answers WHERE thread_id = ? LIMIT 1', threadId) !== undefined
    || db.get(`SELECT 1 FROM runs WHERE thread_id = ? AND ${has('machine')} IS NOT NULL LIMIT 1`, threadId) !== undefined;
  const other = db.get<{ name: string | null }>(
    `SELECT COALESCE(${has('connections[0].name')}, ${has('projectName')}) AS name FROM runs
     WHERE thread_id = ? AND (${has('connections[0]')} IS NOT NULL OR ${has('projectId')} IS NOT NULL) LIMIT 1`,
    threadId,
  );
  return { machine, other: other ? (other.name ?? 'a folder of yours') : null };
}

const refuse = (message: string, problem: 'machine_not_together' | 'machine_needs_mac'): AppError =>
  new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 409, problem });

/** Before a workspace is switched on. */
export function assertNothingElseUsed(db: DbClient, threadId: string): void {
  const { other } = usedIn(db, threadId);
  if (other !== null) throw refuse(`This conversation has used ${other}, and that could leave from there.`, 'machine_not_together');
  const task = db.get<{ title: string }>(
    `SELECT title FROM scheduled_tasks WHERE thread_id = ? AND state = 'on'
     AND (json_extract(task_json, '$.projectId') IS NOT NULL OR json_type(task_json, '$.connections') = 'array') LIMIT 1`,
    threadId,
  );
  if (task) throw refuse(`Your scheduled task “${task.title}” uses a folder or a connection in this conversation.`, 'machine_not_together');
}

/** Whether a conversation belongs to its workspace, which is on there or was used there. */
export const isWithMachine = (db: DbClient, { id, machine }: Pick<ThreadRecord, 'id' | 'machine'>): boolean =>
  machine !== undefined && (machine.isOn || usedIn(db, id).machine);

/** Before a connection or a folder is switched on. */
export function assertNoMachine(db: DbClient, thread: Pick<ThreadRecord, 'id' | 'machine'>): void {
  if (isWithMachine(db, thread)) throw notTogether();
}
export const notTogether = (): AppError => refuse('Not together with the workspace.', 'machine_not_together');

export const needsMac = (): AppError => refuse(`Set up a workspace on your Mac first: ${MACHINES_COMMAND}`, 'machine_needs_mac');
