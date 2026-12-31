import type { DbClient } from '../src/server/db/client.js';
import { MemoryStore } from '../src/server/memory/store.js';
import { countThings, type MemoryLine } from '../src/shared/memory.js';

/** What is remembered now, and what the owner decided about suggestions. */
export interface MemoryNow {
  /** When this data began. The copy of another app has another moment, and says nothing about what was deleted here. */
  since: number | undefined;
  lines: MemoryLine[];
  suggests: boolean;
  noes: { digest: string; refused_at: number }[];
  state: { noes_in_row: number; offered_at: number | null };
}

const hasTable = (db: DbClient, name: string): boolean =>
  Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name));

/** Null when the database is older than the memory. */
export function readMemory(db: DbClient): MemoryNow | null {
  if (!hasTable(db, 'memory_lines')) return null;
  const { lines, suggests } = new MemoryStore(db).view();
  return {
    since: db.get<{ at: number }>('SELECT MIN(applied_at) AS at FROM schema_migrations')?.at,
    lines,
    suggests,
    noes: db.all('SELECT digest, refused_at FROM memory_refusals'),
    state: db.get('SELECT noes_in_row, offered_at FROM memory_state')!,
  };
}

/**
 * The lines are as they were when the backup was made, also those that were deleted since: a line gives no power, and
 * whoever goes back wants what was there. What the owner said no to counts from then and from now, and the app suggests
 * only what it may suggest in both. Comes after `keepAisOff`, which knows the AIs that were removed since. `live` is null
 * when what there is now cannot be told. Returns what the owner has to know.
 */
export function keepMemory(backup: DbClient, live: MemoryNow | null): string[] {
  const before = readMemory(backup);
  if (!before) {
    const gone = live?.lines.length ?? 0;
    return gone > 0 ? [`This backup is from before your AIs could remember something. It does not have the ${countThings(gone)} that they remember now.\n`] : [];
  }
  const now = live?.since === before.since ? live : null;
  const linked = hasTable(backup, 'linked_ais') ? 'SELECT id FROM linked_ais WHERE removed_at IS NULL' : '';
  backup.transaction(() => {
    backup.run(`DELETE FROM memory_lines WHERE agent_id LIKE 'own:%' AND agent_id NOT IN (${linked})`);
    backup.run('DELETE FROM memory_suggestions');
    for (const { digest, refused_at: at } of now?.noes ?? []) {
      backup.run('INSERT OR IGNORE INTO memory_refusals (digest, refused_at) VALUES (?, ?)', digest, at);
    }
    backup.run(
      'UPDATE memory_state SET suggests = ?, noes_in_row = MAX(noes_in_row, ?), offered_at = COALESCE(?, offered_at)',
      Number(before.suggests && now?.suggests === true),
      now?.state.noes_in_row ?? 0,
      now?.state.offered_at ?? null,
    );
  });

  const lines = new MemoryStore(backup).lines();
  const stopped = before.suggests && !now ? ' Suggestions are off until you switch them on again.' : '';
  if (!now) return lines.length > 0 || stopped ? [`The memory is as it was when this backup was made.${stopped} Look at it under Your AIs.\n`] : [];
  if (isSame(lines, now.lines)) return [];
  const isThere = (line: MemoryLine): boolean => now.lines.some(({ id, text, agent }) => id === line.id || (text === line.text && agent === line.agent));
  const back = lines.filter((line) => !isThere(line)).length;
  const deleted = back > 0 ? ` ${countThings(back)} that you had deleted since ${back === 1 ? 'is' : 'are'} in it again.` : '';
  return [`The memory is as it was when this backup was made.${deleted} Look at it under Your AIs.\n`];
}

const isSame = (one: readonly MemoryLine[], other: readonly MemoryLine[]): boolean =>
  one.length === other.length && one.every(({ id, text, agent }, i) => id === other[i]!.id && text === other[i]!.text && agent === other[i]!.agent);
