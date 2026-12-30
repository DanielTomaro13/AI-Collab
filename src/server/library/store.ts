import {
  LIBRARY_LIMITS,
  withNote,
  type LibraryEntry,
  type LibraryItem,
  type LibraryKind,
} from '../../shared/library.js';
import { teamNameKey as titleKey } from '../../shared/saved-teams.js';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { applySecretGuardToStoredText } from '../hooks/secret-guard.js';
import { LibraryItemSchema } from './item-schema.js';
import { refusal } from './refuse.js';
import type { Original } from './shipped.js';
import type { Library } from './types.js';

interface ItemRow {
  kind: LibraryKind;
  id: string;
  title_key: string | null;
  item_json: string | null;
  based_on: string | null;
  note: string;
  source_json: string | null;
  last_used_at: number | null;
  /** 0 while there is nothing in it but when the thing was used. */
  updated_at: number;
}

type Change = Parameters<Library['save']>[2];

/** What is stored of a thing beside when it was used. */
type Stored = Pick<ItemRow, 'title_key' | 'item_json' | 'based_on' | 'note' | 'source_json'>;

const NOTHING: Stored = { title_key: null, item_json: null, based_on: null, note: '', source_json: null };

const storedOf = (row: ItemRow | undefined): Stored => {
  const { title_key, item_json, based_on, note, source_json } = row ?? NOTHING;
  return { title_key, item_json, based_on, note, source_json };
};

const isSame = (a: object, b: object): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The things that come with the app, below what the owner made or changed. */
export class LibraryStore implements Library {
  /** Where deleted things came from. A device that brings one back does not send it. */
  private readonly sourcesOfDeleted = new Map<string, string>();

  constructor(
    private readonly db: DbClient,
    private readonly originals: readonly Original[],
    private readonly config: Pick<AppConfig, 'secretGuardMode'>,
  ) {}

  /** What the owner made or changed comes first, last used first. */
  list(): LibraryEntry[] {
    const rows = this.db.all<ItemRow>(
      `SELECT * FROM library_items ORDER BY MAX(COALESCE(last_used_at, 0), updated_at) DESC, created_at DESC, id`,
    );
    const taken = new Set(rows.flatMap((row) => (this.original(row.kind, row.id) ? [] : `${row.kind} ${row.title_key}`)));
    const mine = rows.flatMap((row) => (row.item_json ? (this.toEntry(row.kind, row.id, row) ?? []) : []));
    const ours = this.originals.flatMap(({ item: { kind, id, title } }) => {
      const row = rows.find((one) => one.kind === kind && one.id === id);
      // The owner had something of this name before it came with the app.
      if (row?.item_json || taken.has(`${kind} ${titleKey(title)}`)) return [];
      return this.toEntry(kind, id, row) ?? [];
    });
    return [...mine, ...ours];
  }

  get(kind: LibraryKind, id: string): LibraryEntry | undefined {
    return this.toEntry(kind, id, this.row(kind, id));
  }

  textOf(kind: 'role' | 'skill', id: string) {
    const entry = this.get(kind, id);
    if (!entry) return undefined;
    this.used(kind, id);
    const { title, card, text, files = [] } = entry.item;
    const words = [text, ...files.map((file) => `# File: ${file.path}\n\n${file.text}`)].join('\n\n');
    return { kind, id, name: title, short: card, text: withNote(words, entry.note) };
  }

  used(kind: LibraryKind, id: string): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO library_items (kind, id, last_used_at, created_at, updated_at) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT (kind, id) DO UPDATE SET last_used_at = excluded.last_used_at`,
      kind,
      id,
      now,
      now,
    );
  }

  /**
   * Repeating a request that already arrived changes nothing, and a change made on another device in
   * between is never written over.
   */
  save(kind: LibraryKind, id: string, change: Change, basedOn?: number): LibraryEntry {
    return this.db.transaction(() => {
      const row = this.row(kind, id);
      const original = this.original(kind, id);
      const seen = this.toEntry(kind, id, row);
      if (!seen && (!change.item || basedOn !== undefined)) throw refusal('gone', 404);
      const now = row ? storedOf(row) : { ...NOTHING, source_json: this.sourcesOfDeleted.get(`${kind} ${id}`) ?? null };
      const next = this.withChange(now, change.item ? { ...change, item: { ...change.item, kind, id } } : change, original);
      if (!isSame(next, storedOf(row))) {
        if ((seen?.updatedAt ?? undefined) !== basedOn) throw refusal('changed_elsewhere', 409);
        if (next.title_key && next.title_key !== row?.title_key) {
          this.assertRoom(kind, id, change.item!.title, !row?.item_json && !original);
        }
        this.write(kind, id, next, row);
      }
      return this.get(kind, id)!;
    });
  }

  remove(kind: LibraryKind, id: string): void {
    this.db.transaction(() => {
      const row = this.row(kind, id);
      if (!row) return;
      if (!this.original(kind, id)) {
        if (row.source_json) this.sourcesOfDeleted.set(`${kind} ${id}`, row.source_json);
        this.db.run('DELETE FROM library_items WHERE kind = ? AND id = ?', kind, id);
      } else if (row.item_json) this.write(kind, id, { ...NOTHING, note: row.note }, row);
    });
  }

  private original(kind: LibraryKind, id: string): Original | undefined {
    return this.originals.find(({ item }) => item.kind === kind && item.id === id);
  }

  private row(kind: LibraryKind, id: string): ItemRow | undefined {
    return this.db.get<ItemRow>('SELECT * FROM library_items WHERE kind = ? AND id = ?', kind, id);
  }

  /** Nothing when only a note is left of something that does not come with the app any more. */
  private toEntry(kind: LibraryKind, id: string, row: ItemRow | undefined): LibraryEntry | undefined {
    const original = this.original(kind, id);
    const own = row?.item_json ? LibraryItemSchema.safeParse(JSON.parse(row.item_json)).data : undefined;
    const item = own ?? original?.item;
    if (!item) return undefined;
    const changed = Boolean(own && original);
    return {
      item,
      from: original ? 'app' : 'own',
      changed,
      newerOriginal: changed && row?.based_on !== original?.digest,
      note: row?.note ?? '',
      ...(row?.source_json ? { source: JSON.parse(row.source_json) as LibraryEntry['source'] } : {}),
      ...(changed ? { original: original!.item } : {}),
      lastUsedAt: row?.last_used_at ?? null,
      updatedAt: row?.updated_at || null,
    };
  }

  private withChange(now: Stored, change: Change, original?: Original): Stored {
    const note = change.note?.trim() ?? now.note;
    if (note.length > LIBRARY_LIMITS.note) throw refusal('too_long', 422, { max: LIBRARY_LIMITS.note });
    const next: Stored = {
      ...now,
      note: this.guard(note, LIBRARY_LIMITS.note),
      ...(change.source ? { source_json: JSON.stringify(change.source) } : {}),
    };
    if (!change.item) return next;
    const item = this.guardItem(change.item);
    assertLength(item, next.source_json !== null);
    // Changed back by hand, it is the original again.
    if (original && isSame(item, original.item)) return { ...NOTHING, note: next.note };
    return {
      ...next,
      item_json: JSON.stringify(item),
      title_key: titleKey(item.title),
      based_on: original?.digest ?? now.based_on,
    };
  }

  private write(kind: LibraryKind, id: string, next: Stored, row: ItemRow | undefined): void {
    const now = Date.now();
    const isEmpty = isSame(next, NOTHING);
    const { title_key, item_json, based_on, note, source_json } = next;
    this.db.run(
      `INSERT INTO library_items (kind, id, title_key, item_json, based_on, note, source_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind, id) DO UPDATE SET title_key = excluded.title_key, item_json = excluded.item_json,
         based_on = excluded.based_on, note = excluded.note, source_json = excluded.source_json, updated_at = excluded.updated_at`,
      ...[kind, id, title_key, item_json, based_on, note, source_json, now],
      isEmpty ? 0 : Math.max(now, (row?.updated_at ?? 0) + 1),
    );
  }

  /** Two things of a kind cannot have one name, except where ours came later. */
  private assertRoom(kind: LibraryKind, id: string, title: string, isOneMore: boolean): void {
    const key = titleKey(title);
    const isTaken =
      this.db.get('SELECT 1 FROM library_items WHERE kind = ? AND title_key = ? AND id <> ?', kind, key, id) !== undefined ||
      this.originals.some(
        ({ item }) =>
          item.kind === kind && item.id !== id && titleKey(item.title) === key && !this.row(kind, item.id)?.item_json,
      );
    if (isTaken) throw refusal('title_taken', 422, { title });
    if (!isOneMore) return;
    const own = this.db
      .all<{ id: string }>('SELECT id FROM library_items WHERE kind = ? AND item_json IS NOT NULL', kind)
      .filter((row) => !this.original(kind, row.id));
    if (own.length >= LIBRARY_LIMITS.items) throw refusal('too_many_items', 422);
  }

  /** What stands in for a secret can be longer than the secret was. */
  private guard(text: string, max = Infinity): string {
    return applySecretGuardToStoredText(text, this.config.secretGuardMode).text.slice(0, max);
  }

  private guardItem(item: LibraryItem): LibraryItem {
    const { title, line, description, example } = LIBRARY_LIMITS;
    return {
      ...item,
      title: this.guard(item.title, title),
      card: this.guard(item.card, line),
      description: this.guard(item.description, description),
      ask: this.guard(item.ask, line),
      example: this.guard(item.example, example),
      sample: this.guard(item.sample),
      text: this.guard(item.text),
      ...(item.files ? { files: item.files.map((file) => ({ path: this.guard(file.path), text: this.guard(file.text) })) } : {}),
      ...(item.steps
        ? { steps: item.steps.map((step) => ({ ...step, title: this.guard(step.title, title), text: this.guard(step.text) })) }
        : {}),
    };
  }
}

function assertLength({ text, files = [], steps = [] }: LibraryItem, isImported: boolean): void {
  const max = isImported ? LIBRARY_LIMITS.imported : LIBRARY_LIMITS.own;
  if (files.reduce((sum, file) => sum + file.text.length, text.length) > max) throw refusal('too_long', 422, { max });
  if (steps.some((step) => step.text.length > LIBRARY_LIMITS.step)) throw refusal('too_long', 422, { max: LIBRARY_LIMITS.step });
}
