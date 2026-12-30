import { useCallback, useEffect, useRef, useState } from 'react';
import type { LibraryEntry, LibraryKind } from '../../shared/library.js';
import { readUnsavedNotes, writeUnsavedNotes } from './drafts.js';
import type { LibraryEntries } from './use-library-entries.js';

/** So long after the last letter the note is saved. */
const SAVE_AFTER_MS = 1000;
/** So long after a try that did not reach the Mac comes the next one. */
const TRY_AGAIN_MS = 15_000;

/** What was typed and is not on the Mac yet. */
interface TypedNote {
  note: string;
  /** What stood there before, to see whether another device has changed the note meanwhile. */
  before: string;
  basedOn?: number;
}

/** `asks`: another device changed the note too, and the owner has to say which one stays. */
export type NoteState = 'typing' | 'saved' | 'offline' | 'asks' | { problem: string };

export interface LibraryNotes {
  /** "Your two lines" as they stand on the screen. */
  textOf: (entry: LibraryEntry) => string;
  /** Null while nothing was typed. */
  stateOf: (entry: LibraryEntry) => NoteState | null;
  type: (entry: LibraryEntry, note: string) => void;
  /** Saves what is typed at once. */
  flush: (entry: LibraryEntry) => Promise<void>;
  /** Ends the question which of two notes stays. */
  decide: (entry: LibraryEntry, keepMine: boolean) => void;
}

const keyOf = ({ item }: { item: { kind: LibraryKind; id: string } }): string => `${item.kind}/${item.id}`;

function readTyped(): Record<string, TypedNote> {
  try {
    return (JSON.parse(readUnsavedNotes() ?? '{}') ?? {}) as Record<string, TypedNote>;
  } catch {
    return {};
  }
}

/** The lines that the owner adds to things of the library. They save themselves, and wait here while the Mac is away. */
export function useLibraryNotes(opts: {
  live: boolean;
  allowed: boolean;
  save: LibraryEntries['save'];
}): LibraryNotes {
  const { live, allowed, save } = opts;
  const [typed, setTyped] = useState<Record<string, TypedNote>>({});
  const [states, setStates] = useState<Record<string, NoteState>>({});
  const typedRef = useRef(typed);
  const statesRef = useRef(states);
  statesRef.current = states;
  const timers = useRef(new Map<string, number>());
  const underway = useRef(new Map<string, Promise<void>>());

  const setNote = useCallback((key: string, note: TypedNote | null) => {
    const { [key]: _gone, ...others } = typedRef.current;
    const next = note ? { ...others, [key]: note } : others;
    typedRef.current = next;
    setTyped(next);
    writeUnsavedNotes(Object.keys(next).length > 0 ? JSON.stringify(next) : null);
  }, []);
  const setState = useCallback((key: string, state: NoteState) => setStates((prev) => ({ ...prev, [key]: state })), []);

  useEffect(() => {
    typedRef.current = allowed ? readTyped() : {};
    setTyped(typedRef.current);
    if (!allowed) setStates({});
  }, [allowed]);

  /** Resolves to whether the Mac was reached. */
  const send = useCallback(
    async (key: string): Promise<boolean> => {
      const at = key.indexOf('/');
      const kind = key.slice(0, at) as LibraryKind;
      const id = key.slice(at + 1);
      const mine = typedRef.current[key];
      if (!mine) return true;
      const result = await save(kind, id, { note: mine.note, basedOn: mine.basedOn });
      const now = typedRef.current[key];
      if (!now) return true;
      if (result.ok) {
        if (now.note === mine.note) setNote(key, null);
        else setNote(key, { note: now.note, before: result.entry.note, basedOn: result.entry.updatedAt ?? undefined });
        setState(key, now.note === mine.note ? 'saved' : 'typing');
      } else if (result.why === 'elsewhere') {
        const there = result.now?.note ?? '';
        const isOnlyMine = there === mine.before;
        setNote(key, { ...now, before: there, basedOn: result.basedOn });
        // Something else of it was changed there, which does not touch the note.
        if (isOnlyMine && result.basedOn !== mine.basedOn) return send(key);
        setState(key, 'asks');
      } else if (result.why === 'gone') {
        setNote(key, null);
      } else {
        setState(key, result.why === 'offline' ? 'offline' : { problem: result.message });
      }
      return result.ok || result.why !== 'offline';
    },
    [save, setNote, setState],
  );

  /** One after the other, so that each builds on what the one before has saved. */
  const flushKey = useCallback(
    (key: string): Promise<void> => {
      const wait = (ms: number) => {
        window.clearTimeout(timers.current.get(key));
        if (ms > 0) timers.current.set(key, window.setTimeout(() => void flushKey(key), ms));
      };
      wait(0);
      const next = (underway.current.get(key) ?? Promise.resolve()).then(async () => {
        if (!(await send(key))) wait(TRY_AGAIN_MS);
      });
      underway.current.set(key, next);
      return next;
    },
    [send],
  );

  // What could not be saved goes to the Mac as soon as it answers again.
  useEffect(() => {
    if (live) Object.keys(typedRef.current).forEach((key) => void flushKey(key));
  }, [live, allowed, flushKey]);

  const type = (entry: LibraryEntry, note: string) => {
    const key = keyOf(entry);
    const before = typedRef.current[key] ?? { before: entry.note, basedOn: entry.updatedAt ?? undefined };
    setNote(key, { ...before, note });
    window.clearTimeout(timers.current.get(key));
    if (statesRef.current[key] === 'asks') return;
    setState(key, 'typing');
    timers.current.set(key, window.setTimeout(() => void flushKey(key), SAVE_AFTER_MS));
  };

  return {
    textOf: (entry) => typed[keyOf(entry)]?.note ?? entry.note,
    stateOf: (entry) => states[keyOf(entry)] ?? (typed[keyOf(entry)] ? 'offline' : null),
    type,
    flush: (entry) => flushKey(keyOf(entry)),
    decide: (entry, keepMine) => {
      const key = keyOf(entry);
      if (keepMine) {
        setState(key, 'typing');
        void flushKey(key);
      } else {
        setNote(key, null);
        setState(key, 'saved');
      }
    },
  };
}
