import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LIBRARY_LIMITS,
  type ChosenView,
  type LibraryChoice,
  type LibraryEntry,
  type LibraryKind,
} from '../../shared/library.js';
import { sayProblem } from '../../shared/library-words.js';
import { ApiClientError } from './api.js';
import { libraryApi } from './api-library.js';
import { useLibraryEntries, isOffline, isSameEntry, type LibraryEntries, type Toast } from './use-library-entries.js';
import { useLibraryNotes, type LibraryNotes } from './use-library-notes.js';

export type { SaveResult } from './use-library-entries.js';

interface Named {
  id: string;
  name: string;
}

/** What is chosen for this conversation or only for the next message. */
export interface Chosen {
  role: Named | null;
  skills: (Named & { staysOn: boolean })[];
  /** For the next message only. */
  workflow: LibraryEntry | null;
  /** The message begins a conversation. Until then nothing keeps a copy of what stays on. */
  isNew: boolean;
}

export interface LibraryState extends LibraryEntries {
  /** The words the owner adds to a thing. */
  notes: LibraryNotes;
  chosen: Chosen;
  choose: (entry: LibraryEntry) => void;
  takeOff: (id: string) => void;
  /** Lets a skill stay on that was for the next message. */
  keep: (id: string) => void;
  /** What the last of them asks the user: the grey text in the message box. */
  question: string | undefined;
  /** Resolves when the Mac knows what is chosen here, to false when it did not take it. */
  settled: () => Promise<boolean>;
  /** Sent along when a new conversation is created, and with the next message. */
  forThread: LibraryChoice;
  forMessage: { skills?: string[] };
  /** The message is out in this conversation, so what was only for it is taken off. */
  sent: (threadId: string) => void;
  /** A message is back in the box, with the skills or the workflow it was sent or left with. No two workflows have one title. */
  putBack: (skills: readonly string[], workflowTitle?: string) => void;
}

interface LibraryOptions {
  /** The Mac can be asked. */
  live: boolean;
  /** This device may show what it has saved. */
  allowed: boolean;
  /** Something of the library is on screen. */
  shown: boolean;
  /** Null while the next message begins a new conversation. */
  threadId: string | null;
  /** The conversation that was made out of what stood on the empty screen. */
  createdThreadId: string | null;
  /** What the Mac says is on in this conversation. */
  stored: ChosenView;
  onStored: (threadId: string, stored: ChosenView) => void;
  onToast: Toast;
}

/** What is only for the next message of a conversation. */
interface ForNext {
  skills: Named[];
  workflow: LibraryEntry | null;
  /** What was chosen last. Its question stands in the message box. */
  asks: { kind: LibraryKind; id: string } | null;
}

/** Changes on their way to the Mac, one after the other. */
interface Saving {
  threadId: string;
  /** What the Mac has on in that conversation, as far as it has said so. */
  known: { on: ChosenView };
  /** Whether it took all of them. */
  done: Promise<boolean>;
}

const NOTHING_NEXT: ForNext = { skills: [], workflow: null, asks: null };
const NOTHING_ON: ChosenView = { role: null, skills: [] };
/** Where the choices for a conversation are kept that does not exist yet. */
const NEW = 'new';

const namesOf = ({ item: { id, title } }: LibraryEntry): Named => ({ id, name: title });
const without = <T extends { id: string }>(all: T[], id: string): T[] => all.filter((one) => one.id !== id);

export function useLibrary(opts: LibraryOptions): LibraryState {
  const { live, allowed, shown, threadId, createdThreadId, stored, onStored, onToast } = opts;
  const chooseAgainRef = useRef<(entry: LibraryEntry) => void>(() => {});
  const onNewWords = useCallback((entry: LibraryEntry) => chooseAgainRef.current(entry), []);
  const { entries, refresh, save, remove } = useLibraryEntries({ live, allowed, shown, onToast, onNewWords });
  const [next, setNext] = useState<Record<string, ForNext>>({});
  const [newOn, setNewOn] = useState<ChosenView>(NOTHING_ON);
  const savingRef = useRef<Saving | null>(null);

  const place = threadId ?? NEW;
  const forNext = next[place] ?? NOTHING_NEXT;
  const on = threadId ? stored : newOn;
  const latest = useRef({ threadId, stored, newOn, onStored });
  latest.current = { threadId, stored, newOn, onStored };

  const changeNext = (change: (now: ForNext) => ForNext) =>
    setNext((all) => ({ ...all, [place]: change(all[place] ?? NOTHING_NEXT) }));

  // What was chosen on the empty screen moves along into the conversation that is made of it, and
  // waits there no longer when another conversation is opened.
  useEffect(() => {
    if (!threadId) return;
    const isMadeOfIt = threadId === createdThreadId;
    const { newOn: chosen, onStored: tell } = latest.current;
    if (isMadeOfIt && (chosen.role || chosen.skills.length > 0)) tell(threadId, chosen);
    setNewOn(NOTHING_ON);
    setNext(({ [NEW]: waiting, ...all }) => (waiting && isMadeOfIt ? { ...all, [threadId]: waiting } : all));
  }, [threadId, createdThreadId]);

  /** Shows what stays on at once, and takes it back when the Mac says no. */
  const changeOn = useCallback(
    (shownNow: ChosenView, choice: LibraryChoice, before?: Promise<unknown>, onFail?: () => void) => {
      const { threadId: thread, stored: was, onStored: tell } = latest.current;
      if (!thread) {
        setNewOn(shownNow);
        return;
      }
      tell(thread, shownNow);
      const earlier = savingRef.current;
      const known = earlier?.threadId === thread ? earlier.known : { on: was };
      const send = async (): Promise<boolean> => {
        const wasTaken = await earlier?.done;
        await before;
        try {
          known.on = await libraryApi.choose(thread, choice);
          if (savingRef.current === saving) tell(thread, known.on);
          return earlier?.threadId !== thread || wasTaken !== false;
        } catch (err) {
          tell(thread, known.on);
          onFail?.();
          onToast(
            err instanceof ApiClientError && !isOffline(err) ? err.message : 'Your Mac cannot be reached, so nothing was changed.',
          );
          return false;
        }
      };
      const saving: Saving = { threadId: thread, known, done: send() };
      savingRef.current = saving;
      void saving.done.finally(() => {
        if (savingRef.current === saving) savingRef.current = null;
      });
    },
    [onToast],
  );

  // What stays on is a copy. New words of the owner count at once where it is on right now.
  chooseAgainRef.current = ({ item: { kind, id, title: name } }) => {
    const { stored: now, threadId: thread } = latest.current;
    if (!thread) return;
    if (kind === 'role' && now.role?.id === id) changeOn({ ...now, role: { id, name } }, { role: id });
    if (kind === 'skill' && now.skills.some((skill) => skill.id === id)) {
      const skills = now.skills.map((skill) => (skill.id === id ? { id, name } : skill));
      changeOn({ ...now, skills }, { dropSkill: id, keepSkill: id });
    }
  };
  const notes = useLibraryNotes({ live, allowed, save });

  const choose = (entry: LibraryEntry) => {
    const { kind, id } = entry.item;
    const named = namesOf(entry);
    const asks = { kind, id };
    if (kind === 'role') {
      if (threadId && !live) {
        onToast('A role can be chosen when the connection is back.');
        return;
      }
      changeNext((now) => ({ ...now, asks }));
      changeOn({ ...on, role: named }, { role: id }, notes.flush(entry), () => changeNext((now) => ({ ...now, asks: null })));
    } else if (kind === 'workflow') {
      void notes.flush(entry);
      changeNext(() => ({ skills: [], workflow: entry, asks }));
    } else if (kind === 'skill') {
      const isOn = [...on.skills, ...forNext.skills].some((skill) => skill.id === id);
      if (!isOn && on.skills.length + forNext.skills.length >= LIBRARY_LIMITS.skills) {
        onToast(sayProblem('too_many_skills'), { durationMs: 6000 });
        return;
      }
      void notes.flush(entry);
      changeNext(({ skills }) => ({ skills: isOn ? skills : [...skills, named], workflow: null, asks }));
    }
  };

  const takeOff = (id: string) => {
    changeNext((now) => ({
      skills: without(now.skills, id),
      workflow: now.workflow?.item.id === id ? null : now.workflow,
      asks: now.asks?.id === id ? null : now.asks,
    }));
    if (on.role?.id === id) changeOn({ ...on, role: null }, { role: null });
    else if (on.skills.some((skill) => skill.id === id)) changeOn({ ...on, skills: without(on.skills, id) }, { dropSkill: id });
  };

  const keep = (id: string) => {
    const skill = forNext.skills.find((one) => one.id === id);
    if (!skill) return;
    changeNext((now) => ({ ...now, skills: without(now.skills, id) }));
    changeOn({ ...on, skills: [...on.skills, skill] }, { keepSkill: id }, undefined, () =>
      changeNext((now) => ({ ...now, skills: [...now.skills, skill] })),
    );
  };

  const asked = forNext.asks;
  const { workflow } = forNext;
  return {
    entries,
    refresh,
    save,
    remove,
    notes,
    chosen: {
      role: on.role,
      skills: [...on.skills.map((skill) => ({ ...skill, staysOn: true })), ...forNext.skills.map((skill) => ({ ...skill, staysOn: false }))],
      workflow: workflow && (entries.find((one) => isSameEntry(one, workflow)) ?? workflow),
      isNew: threadId === null,
    },
    choose,
    takeOff,
    keep,
    question: (asked && entries.find(({ item }) => item.kind === asked.kind && item.id === asked.id)?.item.ask) || undefined,
    settled: () => savingRef.current?.done ?? Promise.resolve(true),
    forThread: {
      ...(newOn.role ? { role: newOn.role.id } : {}),
      ...(newOn.skills.length > 0 ? { keepSkill: newOn.skills.map(({ id }) => id) } : {}),
    },
    forMessage: forNext.skills.length > 0 ? { skills: forNext.skills.map(({ id }) => id) } : {},
    // Only what went out with this message. The owner may have chosen the next thing already.
    sent: (thread) =>
      setNext((all) => ({
        ...all,
        [thread]: {
          skills: (all[thread]?.skills ?? []).filter(({ id }) => !forNext.skills.some((skill) => skill.id === id)),
          workflow: all[thread]?.workflow?.item.id === workflow?.item.id ? null : (all[thread]?.workflow ?? null),
          asks: all[thread]?.asks?.id === asked?.id ? null : (all[thread]?.asks ?? null),
        },
      })),
    putBack: (ids, workflowTitle) => {
      const skills = ids.flatMap((id) => entries.filter(({ item }) => item.kind === 'skill' && item.id === id).map(namesOf));
      changeNext(() => ({
        ...NOTHING_NEXT,
        skills: skills.filter(({ id }) => !on.skills.some((skill) => skill.id === id)),
        workflow: entries.find(({ item }) => item.kind === 'workflow' && item.title === workflowTitle) ?? null,
      }));
    },
  };
}
