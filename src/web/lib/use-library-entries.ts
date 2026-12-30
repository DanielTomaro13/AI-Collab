import { useCallback, useEffect, useRef, useState } from 'react';
import type { LibraryEntry, LibraryKind } from '../../shared/library.js';
import { ApiClientError } from './api.js';
import { libraryApi, type LibraryChange } from './api-library.js';
import { isMine } from './library.js';
import { loadCachedLibrary, saveCachedLibrary } from './offline-cache.js';

/** How often to look for changes from another device while the library is on screen. */
const LOOK_AGAIN_MS = 15_000;

export type SaveResult =
  | { ok: true; entry: LibraryEntry }
  | {
      ok: false;
      message: string;
      /** What the next attempt builds on: the version that is there now, or none any more. */
      basedOn: number | undefined;
      why: 'offline' | 'elsewhere' | 'gone' | 'refused';
      /** What another device has made of it. */
      now?: LibraryEntry;
    };

export type Toast = (message: string, opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }) => void;

export interface LibraryEntries {
  entries: LibraryEntry[];
  /** Asks the Mac now, for example because something is not there any more. */
  refresh: () => Promise<void>;
  save: (kind: LibraryKind, id: string, change: LibraryChange) => Promise<SaveResult>;
  remove: (entry: LibraryEntry) => Promise<void>;
}

export const isSameEntry = (a: LibraryEntry, { item }: { item: { kind: LibraryKind; id: string } }): boolean =>
  a.item.kind === item.kind && a.item.id === item.id;

export const isOffline = (err: unknown): boolean => err instanceof ApiClientError && err.status === 0;

const wordsOf = (err: unknown, otherwise: string) => (err instanceof ApiClientError ? err.message : otherwise);

interface EntriesOptions {
  live: boolean;
  allowed: boolean;
  shown: boolean;
  onToast: Toast;
  /** The words of a thing are others from now on, by a change of this device. */
  onNewWords: (entry: LibraryEntry) => void;
}

/** The library: from the Mac when it answers, otherwise as this device last saw it. */
export function useLibraryEntries({ live, allowed, shown, onToast, onNewWords }: EntriesOptions): LibraryEntries {
  const [entries, setEntries] = useState<LibraryEntry[]>([]);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  /** Counts up with every change, so that a list from before it is not shown any more. */
  const changesRef = useRef(0);
  /** The version of the Mac that is shown here. Empty after a change of our own. */
  const versionRef = useRef('');

  const show = useCallback((next: LibraryEntry[], version = '') => {
    changesRef.current += 1;
    versionRef.current = version;
    entriesRef.current = next;
    setEntries(next);
    void saveCachedLibrary(next);
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    changesRef.current += 1;
    const change = changesRef.current;
    try {
      const news = await libraryApi.list(versionRef.current);
      // An answer without a list says nothing about the library.
      if (news && Array.isArray(news.entries) && change === changesRef.current) show(news.entries, news.version);
    } catch {
      // What this device has saved stays on screen
    }
  }, [show]);

  useEffect(() => {
    if (!allowed) {
      changesRef.current += 1;
      versionRef.current = '';
      setEntries([]);
      return;
    }
    void loadCachedLibrary().then((cached) => {
      if (!versionRef.current && entriesRef.current.length === 0) setEntries(cached);
    });
  }, [allowed]);

  useEffect(() => {
    if (!live) return;
    void refresh();
    const look = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = shown ? window.setInterval(look, LOOK_AGAIN_MS) : undefined;
    document.addEventListener('visibilitychange', look);
    window.addEventListener('online', look);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('online', look);
    };
  }, [live, shown, refresh]);

  const put = useCallback(
    (entry: LibraryEntry) => {
      const now = entriesRef.current;
      const isThere = now.some((one) => isSameEntry(one, entry));
      show(isThere ? now.map((one) => (isSameEntry(one, entry) ? entry : one)) : [entry, ...now]);
      onNewWords(entry);
    },
    [show, onNewWords],
  );

  const save = useCallback(
    async (kind: LibraryKind, id: string, change: LibraryChange): Promise<SaveResult> => {
      try {
        const entry = await libraryApi.save(kind, id, change);
        put(entry);
        return { ok: true, entry };
      } catch (err) {
        const { basedOn } = change;
        if (isOffline(err)) {
          const message = 'Your Mac is needed to save this, and it cannot be reached. Try again later.';
          return { ok: false, why: 'offline', basedOn, message };
        }
        const problem = err instanceof ApiClientError ? err.problem : undefined;
        const message = wordsOf(err, 'Could not save that. Try again.');
        if (problem === 'gone') {
          void refresh();
          return { ok: false, why: 'gone', basedOn: undefined, message: `${message} Save again to keep it.` };
        }
        if (problem === 'changed_elsewhere') {
          await refresh();
          const now = entriesRef.current.find((one) => isSameEntry(one, { item: { kind, id } }));
          return {
            ok: false,
            why: 'elsewhere',
            basedOn: now?.updatedAt ?? undefined,
            now,
            message: 'This was changed on another device a moment ago. Save again to keep yours, or close this to keep the other one.',
          };
        }
        return { ok: false, why: 'refused', basedOn, message };
      }
    },
    [put, refresh],
  );

  const remove = useCallback(
    async (entry: LibraryEntry) => {
      const { item, from } = entry;
      let original: LibraryEntry | null;
      // Another device may have changed it a moment ago. Undo brings back that, not what was seen here.
      let gone = entry;
      try {
        const answer = await libraryApi.remove(item.kind, item.id);
        original = answer.entry;
        if (answer.removed && isMine(answer.removed)) gone = answer.removed;
      } catch (err) {
        onToast(
          isOffline(err) ? 'Your Mac is needed for that, and it cannot be reached.' : wordsOf(err, 'Could not do that. Try again.'),
        );
        return;
      }
      if (original) put(original);
      else show(entriesRef.current.filter((one) => !isSameEntry(one, entry)));
      const basedOn = original?.updatedAt ?? undefined;
      onToast(from === 'own' ? `Deleted "${item.title}"` : 'It is the original again.', {
        durationMs: 6000,
        actionLabel: 'Undo',
        onAction: () =>
          void save(item.kind, item.id, { item: gone.item, note: gone.note, basedOn }).then((result) =>
            onToast(result.ok ? 'It is back.' : result.message),
          ),
      });
    },
    [onToast, put, save, show],
  );

  return { entries, refresh, save, remove };
}
