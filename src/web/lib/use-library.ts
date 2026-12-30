import type {
  ChosenView,
  LibraryChoice,
  LibraryEntry,
  LibraryKind,
} from '../../shared/library.js';
import type { LibraryChange } from './api-library.js';

/** What is chosen for this conversation or only for the next message. */
export interface Chosen {
  role: { id: string; name: string } | null;
  skills: { id: string; name: string; staysOn: boolean }[];
  /** For the next message only. */
  workflow: LibraryEntry | null;
}

export type SaveResult =
  | { ok: true; entry: LibraryEntry }
  /** `basedOn`: what the next attempt builds on. */
  | { ok: false; message: string; basedOn: number | undefined };

export interface LibraryState {
  /** Empty until the Mac, or this device, knows some. Then the library shows up in the app. */
  entries: LibraryEntry[];
  chosen: Chosen;
  choose: (entry: LibraryEntry) => void;
  takeOff: (id: string) => void;
  /** Lets a skill stay on that was for the next message. */
  keep: (id: string) => void;
  save: (kind: LibraryKind, id: string, change: LibraryChange) => Promise<SaveResult>;
  remove: (entry: LibraryEntry) => Promise<void>;
  /** What the last of them asks the user: the grey text in the message box. */
  question: string | undefined;
  /** Sent along when a new conversation is created, and with the next message. */
  forThread: LibraryChoice;
  forMessage: { skills?: string[] };
  /** The message is out, so what was only for it is taken off. */
  sent: () => void;
  /** A message is back in the box, with the skills it was sent or left with. */
  putBack: (skills: readonly string[]) => void;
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
  /** What the Mac says is on in this conversation. */
  stored: ChosenView;
  onStored: (threadId: string, stored: ChosenView) => void;
  onToast: (message: string, opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }) => void;
}

const NONE: LibraryState = {
  entries: [],
  chosen: { role: null, skills: [], workflow: null },
  choose: () => {},
  takeOff: () => {},
  keep: () => {},
  save: async (_kind, _id, { basedOn }) => ({ ok: false, message: 'Could not save that. Try again.', basedOn }),
  remove: async () => {},
  question: undefined,
  forThread: {},
  forMessage: {},
  sent: () => {},
  putBack: () => {},
};

export function useLibrary(_opts: LibraryOptions): LibraryState {
  return NONE;
}
