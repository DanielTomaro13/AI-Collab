import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { mentionsOf } from '../../shared/linked.js';
import type { LinkedMention } from '../../shared/mentions.js';
import type { LinkedId, ProviderId } from '../../shared/types.js';
import { setLinkedNames } from '../../shared/wording.js';
import type { DbClient } from '../db/client.js';
import { NEW_SETTINGS, type LinkedAi, type LinkedSettings } from './types.js';

interface LinkedRow {
  id: LinkedId;
  name: string;
  short: string;
  letters: string;
  colour: 1 | 2 | 3;
  choice: string;
  speaks: LinkedAi['speaks'];
  place: LinkedAi['place'];
  place_name: string;
  address: string | null;
  settings_json: string;
  by_itself: number;
  is_on: number;
  created_at: number;
  updated_at: number;
  removed_at: number | null;
}

const toLinkedAi = (row: LinkedRow): LinkedAi => ({
  id: row.id,
  name: row.name,
  short: row.short,
  letters: row.letters,
  colour: row.colour,
  choice: row.choice,
  speaks: row.speaks,
  place: row.place,
  placeName: row.place_name,
  address: row.address,
  settings: { ...NEW_SETTINGS, ...(JSON.parse(row.settings_json) as Partial<LinkedSettings>) },
  byItself: row.by_itself === 1,
  isOn: row.is_on === 1,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  removedAt: row.removed_at,
});

/** How far the app's own count may be corrected. */
const FACTOR = { least: 0.2, most: 2.5 };

/**
 * Reads what is linked and switches it on and off. It never adds, changes or removes one: only the page on the Mac does
 * that, in another process. So nothing is kept here, and every question reads the row again.
 */
export class LinkedStore {
  constructor(private readonly db: DbClient) {}

  /** Oldest first, also those that were removed. */
  all(): LinkedAi[] {
    const all = this.db.all<LinkedRow>('SELECT * FROM linked_ais ORDER BY created_at, rowid').map(toLinkedAi);
    setLinkedNames(all);
    return all;
  }

  /** Those that are linked now, also when they are off. */
  there(): LinkedAi[] {
    return this.all().filter((ai) => ai.removedAt === null);
  }

  /** Also one that was removed. */
  get(id: ProviderId): LinkedAi | null {
    const row = this.db.get<LinkedRow>('SELECT * FROM linked_ais WHERE id = ?', id);
    if (!row) return null;
    const ai = toLinkedAi(row);
    setLinkedNames([ai]);
    return ai;
  }

  /** What `@` calls them by. Those that are off or removed too, so that nobody else answers in their place. */
  mentions(): LinkedMention[] {
    const all = this.all().map(({ id, short, settings, removedAt }) => ({ id, short, earlier: settings.earlier, removedAt }));
    return mentionsOf(all.filter((ai) => ai.removedAt === null), all.filter((ai) => ai.removedAt !== null));
  }

  /** Switched on only after it passed its test on the Mac once. */
  setOn(id: LinkedId, on: boolean): LinkedAi {
    const ai = this.get(id);
    if (!ai || ai.removedAt !== null) {
      throw new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'This AI is not linked any more.', status: 404 });
    }
    if (on && ai.settings.testedAt === null) {
      throw new AppError({
        code: ERROR_CODES.AI_NOT_LINKED,
        message: `${ai.name} was not tested yet.`,
        actionHint: 'Finish linking it on your Mac: `npm run ais`',
        provider: id,
        status: 409,
      });
    }
    this.db.run('UPDATE linked_ais SET is_on = ?, updated_at = ? WHERE id = ?', on ? 1 : 0, Date.now(), id);
    return this.get(id)!;
  }

  /** Keeps what the last answers said about how this server counts. */
  learnFactor(id: LinkedId, factor: number): void {
    if (!Number.isFinite(factor)) return;
    const kept = Math.min(FACTOR.most, Math.max(FACTOR.least, factor));
    this.db.run("UPDATE linked_ais SET settings_json = json_set(settings_json, '$.countFactor', ?) WHERE id = ?", kept, id);
  }
}
