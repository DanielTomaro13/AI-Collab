import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangedFile, ChangeRows, ChangeSet, FileRef } from '../../shared/changes.js';
import { api } from './api.js';
import { describeChangeError, lookKey, withLooks, type Look } from './changes.js';

/** Several events in a row are one reason to ask the Mac. */
const ASK_AGAIN_MS = 150;
/** Texts of files that are kept while the page is open: the one on screen and the next ones. */
const KEPT_PAGES = 12;

export type LoadRows = (setId: string, file: FileRef, from: number) => Promise<ChangeRows>;

/** The changes that agents suggest in the open conversation, and everything the owner can do with them. */
export function useChanges(threadId: string | null, onLookFailed: (message: string) => void) {
  const [stored, setStored] = useState<ChangeSet[]>([]);
  /** What was tapped and is on its way, so that the next file does not wait for the Mac. */
  const [looks, setLooks] = useState<ReadonlyMap<string, Look>>(new Map());
  const openThread = useRef(threadId);
  openThread.current = threadId;
  /** Counts what was asked, so that an older answer never replaces a newer one. */
  const newest = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const lastLook = useRef<Promise<unknown>>(Promise.resolve());
  const pages = useRef(new Map<string, Promise<ChangeRows>>());

  const show = useCallback((sets: ChangeSet[]) => {
    newest.current += 1;
    setStored(sets);
  }, []);

  useEffect(() => {
    // The texts of one conversation have no place in another one.
    pages.current.clear();
    setLooks(new Map());
    return () => window.clearTimeout(timer.current);
  }, [threadId]);

  const reload = useCallback(async () => {
    const asked = openThread.current;
    if (!asked) return;
    const count = (newest.current += 1);
    try {
      const { changeSets } = await api.getChanges(asked);
      if (newest.current === count && openThread.current === asked) setStored(changeSets);
    } catch {
      // The next event, or loading the conversation again, brings them up to date.
    }
  }, []);

  const reloadSoon = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void reload(), ASK_AGAIN_MS);
  }, [reload]);

  const loadRows: LoadRows = useCallback((setId, file, from) => {
    const key = `${lookKey(setId, file)}\n${from}`;
    const known = pages.current.get(key);
    if (known) return known;
    const page = api.getChangeRows(setId, file.path, from);
    pages.current.set(key, page);
    page.catch(() => pages.current.delete(key));
    if (pages.current.size > KEPT_PAGES) pages.current.delete(pages.current.keys().next().value!);
    return page;
  }, []);

  /** One after the other, because each answer holds the whole set. */
  const look = useCallback(
    (setId: string, file: ChangedFile, keep: boolean) => {
      const asked = openThread.current;
      const key = lookKey(setId, file);
      const mine: Look = { keep };
      setLooks((prev) => new Map(prev).set(key, mine));
      lastLook.current = lastLook.current.then(async () => {
        try {
          const { changeSet } = await api.lookAtChange(setId, { path: file.path, digest: file.digest, keep });
          if (openThread.current !== asked) return;
          newest.current += 1;
          setStored((prev) => prev.map((set) => (set.id === changeSet.id ? changeSet : set)));
        } catch (err) {
          if (openThread.current !== asked) return;
          onLookFailed(describeChangeError(err, 'look'));
          void reload();
        } finally {
          setLooks((prev) => {
            if (prev.get(key) !== mine) return prev;
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
        }
      });
    },
    [onLookFailed, reload],
  );

  const act = useCallback(
    async (
      what: 'apply' | 'undo' | 'other',
      ask: () => Promise<{ changeSets: ChangeSet[] }>,
    ): Promise<{ sets: ChangeSet[] } | { problem: string }> => {
      const asked = openThread.current;
      try {
        await lastLook.current;
        const { changeSets } = await ask();
        if (openThread.current === asked) show(changeSets);
        return { sets: changeSets };
      } catch (err) {
        void reload();
        return { problem: describeChangeError(err, what) };
      }
    },
    [reload, show],
  );

  const actions = useMemo(
    () => ({
      apply: (setId: string, files: FileRef[]) => act('apply', () => api.applyChanges(setId, files)),
      undo: (setId: string) => act('undo', () => api.undoChanges(setId)),
      recover: (setId: string) => act('other', () => api.recoverChanges(setId)),
      discard: (setId: string) => act('other', () => api.discardChanges(setId)),
    }),
    [act],
  );

  const sets = useMemo(() => stored.map((set) => withLooks(set, looks)), [stored, looks]);
  return {
    sets,
    /** What the Mac has stored, for the copy on this device. */
    stored,
    show,
    reload,
    reloadSoon,
    loadRows,
    look,
    ...actions,
  };
}
