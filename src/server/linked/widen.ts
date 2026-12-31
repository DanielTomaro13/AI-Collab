import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { MAX_LINKED, type LinkedSpeed } from '../../shared/linked.js';
import type { LinkedId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';
import { MemoryStore } from '../memory/store.js';
import { cleanName, colourFor, lettersOf, nameProblem, newLinkedId, shortFor } from './names.js';
import { LinkedStore } from './store.js';
import { NEW_SETTINGS, type LinkedAi, type LinkedSettings } from './types.js';

export type NewLinkedAi = Pick<LinkedAi, 'choice' | 'speaks' | 'place' | 'placeName' | 'byItself'> & {
  /** Made up before, because the test and the file with the key go by it. */
  id?: LinkedId;
  name: string;
  address: string;
  settings: Partial<LinkedSettings>;
};

export interface LinkedChange {
  name?: string;
  byItself?: boolean;
  settings?: Partial<LinkedSettings>;
  /** Only within the same place: another port on this Mac, or another path or computer of the same kind. */
  address?: string;
  placeName?: string;
}

const refused = (message: string): AppError => new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 422 });

/**
 * Everything that adds, changes or removes a linked AI. Only the page on the Mac may import this.
 * `tests/linked-doors.test.ts` reads the imports. Where it answers never changes here: that is another AI.
 */
export class LinkedWiden {
  private readonly store: LinkedStore;

  constructor(
    private readonly db: DbClient,
    private readonly now: () => number = Date.now,
  ) {
    this.store = new LinkedStore(db);
  }

  /** What is wrong with a name for this one, or null. `id`: the one that will have it. */
  nameProblem(name: string, id?: LinkedId): string | null {
    return nameProblem(cleanName(name), this.store.there().filter((ai) => ai.id !== id).map((ai) => ai.name));
  }

  /** Off, until it passed its test. */
  add({ id = newLinkedId(), settings, byItself, address, ...next }: NewLinkedAi): LinkedAi {
    return this.db.transaction(() => {
      const [all, there] = [this.store.all(), this.store.there()];
      if (there.length >= MAX_LINKED) throw refused(`You can link ${MAX_LINKED} AIs. Remove one that you do not need any more.`);
      const name = this.nameFor(next.name);
      this.db.run(
        `INSERT INTO linked_ais (id, name, short, letters, colour, choice, speaks, place, place_name, address, settings_json, by_itself, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        name,
        shortFor(name, everTaken(all)),
        lettersOf(name),
        colourFor(there.map((ai) => ai.colour)),
        next.choice,
        next.speaks,
        next.place,
        next.placeName,
        address,
        JSON.stringify({ ...NEW_SETTINGS, ...settings, testedAt: null }),
        byItself ? 1 : 0,
        this.now(),
        this.now(),
      );
      return this.store.get(id)!;
    });
  }

  private nameFor(typed: string, id?: LinkedId): string {
    const problem = this.nameProblem(typed, id);
    if (problem) throw refused(problem);
    return cleanName(typed);
  }

  /** Null when it was removed meanwhile. */
  change(id: LinkedId, { name, byItself, settings = {}, address, placeName }: LinkedChange): LinkedAi | null {
    return this.db.transaction(() => {
      const ai = this.known(id);
      if (!ai) return null;
      const next = { ...ai.settings, ...settings };
      const calls = name === undefined ? ai : this.callsOf(ai, name, next);
      this.db.run(
        `UPDATE linked_ais SET name = ?, short = ?, letters = ?, settings_json = ?, by_itself = ?, address = ?, place_name = ?, updated_at = ? WHERE id = ?`,
        calls.name,
        calls.short,
        calls.letters,
        JSON.stringify(next),
        (byItself ?? ai.byItself) ? 1 : 0,
        address ?? ai.address,
        placeName ?? ai.placeName,
        this.now(),
        id,
      );
      return this.store.get(id);
    });
  }

  /** Whoever wrote `@study` somewhere still means this one, so the short name it had goes to `earlier`. */
  private callsOf(ai: LinkedAi, typed: string, next: LinkedSettings): Pick<LinkedAi, 'name' | 'short' | 'letters'> {
    const name = this.nameFor(typed, ai.id);
    if (name === ai.name) return ai;
    const others = everTaken(this.store.all().filter((one) => one.id !== ai.id));
    const short = shortFor(name, others);
    next.earlier = [...new Set([...next.earlier, ai.short])].filter((one) => one !== short);
    return { name, short, letters: lettersOf(name) };
  }

  /** It answered. From now on the owner can switch it on, here and on the phone. `turnsOn`: that is done at once. */
  passed(id: LinkedId, speed: LinkedSpeed | null, turnsOn: boolean): LinkedAi | null {
    return this.db.transaction(() => {
      if (!this.change(id, { settings: { testedAt: this.now(), speed } })) return null;
      // Whatever went wrong before says nothing about the key and the address of now. The app that runs reads it there.
      this.db.run('DELETE FROM provider_circuit_state WHERE provider = ?', id);
      return turnsOn ? this.store.setOn(id, true) : this.store.get(id);
    });
  }

  /** Its answers and names stay, and what only it was told goes. One that never answered leaves nothing behind. */
  remove(id: LinkedId): boolean {
    return this.db.transaction(() => {
      const ai = this.known(id);
      if (!ai) return false;
      if (ai.settings.testedAt === null) this.db.run('DELETE FROM linked_ais WHERE id = ?', id);
      else this.db.run('UPDATE linked_ais SET removed_at = ?, updated_at = ?, address = NULL, is_on = 0, by_itself = 0 WHERE id = ?', this.now(), this.now(), id);
      this.db.run('DELETE FROM provider_circuit_state WHERE provider = ?', id);
      new MemoryStore(this.db, this.now).removeOnlyFor(id);
      return true;
    });
  }

  private known(id: LinkedId): LinkedAi | null {
    const ai = this.store.get(id);
    return ai?.removedAt === null ? ai : null;
  }
}

/** Every short name that was ever given out. */
const everTaken = (all: readonly LinkedAi[]): string[] => all.flatMap((ai) => [ai.short, ...ai.settings.earlier]);
