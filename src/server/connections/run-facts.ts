import { MAX_ACTIVITY_PER_MESSAGE, type RunAccessSnapshot, type ToolActivity } from '../../shared/access.js';
import { valuesOf, type LinkedId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';

/** What the calls of a run have to know about it. */
export interface RunFacts {
  /** What the owner wrote to start the run. */
  ownWords(runId: string): string;
  /** Whether an agent of the run already has something from the project folder. */
  hasProjectText(runId: string): boolean;
  /** Linked AIs that have written something in the run, which its other agents may have read. */
  linkedWriters(runId: string): LinkedId[];
  /** The runs for the same question: the parts of a workflow, and an answer that this one goes on from. */
  ofQuestion(runId: string): string[];
}

const OF_FILES = new Set<ToolActivity['kind']>(['read_file', 'search_files', 'list_files']);

export function runFactsOf(db: DbClient): RunFacts {
  return {
    ownWords: (runId) =>
      db.get<{ words: string }>(
        `SELECT messages.content AS words FROM runs JOIN messages ON messages.id = runs.trigger_msg_id WHERE runs.id = ? AND messages.role = 'user'`,
        runId,
      )?.words ?? '',
    hasProjectText(runId) {
      const run = db.get<{ access: string | null }>(`SELECT json_extract(config_snapshot, '$.access') AS access FROM runs WHERE id = ?`, runId);
      const { agents = {} } = JSON.parse(run?.access ?? '{}') as Partial<RunAccessSnapshot>;
      const all = valuesOf(agents);
      // These agents get the texts of the folder with the question.
      if (all.some((access) => access.text)) return true;
      const canRead = all.some((access) => access.files);
      return db
        .all<{ used: string }>('SELECT activity_json AS used FROM messages WHERE run_id = ? AND activity_json IS NOT NULL', runId)
        .map(({ used }) => JSON.parse(used) as ToolActivity[])
        // A full list does not say what came after it.
        .some((used) => (canRead && used.length >= MAX_ACTIVITY_PER_MESSAGE) || used.some(({ kind, outcome }) => OF_FILES.has(kind) && outcome === 'used'));
    },
    linkedWriters: (runId) =>
      db
        .all<{ id: LinkedId }>(`SELECT DISTINCT agent_id AS id FROM messages WHERE run_id = ? AND agent_id LIKE 'own:%' AND content <> ''`, runId)
        .map(({ id }) => id),
    ofQuestion(runId) {
      const others = db.all<{ id: string }>(
        `SELECT other.id FROM runs AS this JOIN runs AS known ON known.id IN (this.id, this.forked_from_run_id)
         JOIN runs AS other ON other.thread_id = this.thread_id AND other.trigger_msg_id = known.trigger_msg_id WHERE this.id = ?`,
        runId,
      );
      return [...new Set([runId, ...others.map(({ id }) => id)])];
    },
  };
}
