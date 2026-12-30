import type { LibraryEntry, LibraryItem, LibraryKind, TurnText } from '../../shared/library.js';

/**
 * What everybody else sees of the library: what comes with the app, and what the owner made or changed.
 * It is read anew at each call, because the page on the Mac writes from a process of its own.
 */
export interface Library {
  list(): LibraryEntry[];
  get(kind: LibraryKind, id: string): LibraryEntry | undefined;
  /** The words for a turn, with the owner's note. It counts as used from then on. */
  textOf(kind: 'role' | 'skill', id: string): (TurnText & { id: string }) | undefined;
  /** Remembers that a workflow or a scheduled task was used just now. */
  used(kind: LibraryKind, id: string): void;
  save(
    kind: LibraryKind,
    id: string,
    change: { item?: LibraryItem; note?: string; source?: LibraryEntry['source'] },
    basedOn?: number,
  ): LibraryEntry;
  /** One of ours goes back to the original words and keeps the note, an own one is gone. */
  remove(kind: LibraryKind, id: string): void;
}
