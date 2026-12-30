import type { DbClient } from '../src/server/db/client.js';
import { LinkedStore } from '../src/server/linked/store.js';
import type { LinkedAi } from '../src/server/linked/types.js';
import { joinNames } from '../src/shared/wording.js';

export const readAis = (db: DbClient): LinkedAi[] => new LinkedStore(db).all();

/**
 * After a restore no linked AI is asked before the owner has looked at it: its address may lead to somebody else by now.
 * One that was removed since stays removed. Keys are in no backup, and the files with them stay as they are, so on
 * this Mac it is enough to switch an AI on again. `aisNow` is null when what there is now cannot be told.
 */
export function keepAisOff(backup: DbClient, aisNow: readonly LinkedAi[] | null): string[] {
  const isThere = Boolean(backup.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'linked_ais'"));
  const later = (aisNow ?? []).filter(({ removedAt }) => removedAt === null);
  if (!isThere) return missing(later);
  if (aisNow) {
    // One that never answered leaves nothing behind when it is removed.
    const ids = JSON.stringify(aisNow.map(({ id }) => id));
    backup.run(`DELETE FROM linked_ais WHERE json_extract(settings_json, '$.testedAt') IS NULL AND id NOT IN (SELECT value FROM json_each(?))`, ids);
  }
  for (const { id, removedAt } of aisNow ?? []) {
    if (removedAt !== null) backup.run('UPDATE linked_ais SET removed_at = ?, address = NULL WHERE id = ? AND removed_at IS NULL', removedAt, id);
  }
  backup.run(`UPDATE linked_ais SET is_on = 0, by_itself = 0, settings_json = json_set(settings_json, '$.staysHome', json('false'))`);
  const known = readAis(backup);
  const isKnown = (ai: LinkedAi): boolean => known.some(({ id }) => id === ai.id);
  const isAny = known.some(({ removedAt }) => removedAt === null);
  return [
    ...(isAny ? ['AIs that you linked are switched off. Look through them: npm run ais\n'] : []),
    ...missing(later.filter((ai) => !isKnown(ai))),
  ];
}

const missing = (later: readonly LinkedAi[]): string[] =>
  later.length > 0 ? [`Not in this backup, because you linked them later: ${joinNames(later.map(({ name }) => name))}. Link them again: npm run ais\n`] : [];
