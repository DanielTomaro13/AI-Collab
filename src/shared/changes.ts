import { z } from 'zod';
import type { ProviderId } from './types.js';

/**
 * File changes that agents suggest. They work on a copy of the project folder; the owner looks at
 * every file, and only then the app writes to the real folder. File texts leave the server only
 * through `ChangeRows`.
 */

/** Why a file is not in the copy, a change did not fit, or a waiting change cannot be applied. */
export const FILE_REASONS = [
  // Not in the copy. A waiting change to such a file becomes a clash.
  'secret_name', // the name is one that holds passwords or keys
  'secret_text', // a password or key was found in the text
  'tool_folder', // filled by a tool, such as node_modules
  'agent_settings', // would steer the programs of the agents
  'link',
  'not_a_file', // a pipe, a socket or a folder where a file is expected
  'too_big',
  'not_text',
  'bad_name', // characters that cannot be shown or that lead somewhere else
  'same_name', // differs from another name only in letter case or accents
  'unreadable',
  'being_saved', // changed while it was read
  // A change by an agent that did not fit
  'outside', // the path leads out of the folder
  'protected', // hidden files and files that start programs by themselves
  'names_copy', // the text contains the path of the copy, which is gone after the run
  'no_such_file',
  'already_there',
  'old_text_missing',
  'old_text_twice',
  'not_closed', // the block has no end
  'other_change', // another agent changed the file since this turn began
  'too_many', // more files or text than one set can hold
  // Between a waiting change and the real folder
  'same_lines', // the owner and an agent changed the same lines
  'gone', // the file was deleted or moved on the Mac
  'changed_since', // the file is not what was looked at, or not what was written
  'not_seen', // the owner has not looked at this version
] as const;
export type FileReason = (typeof FILE_REASONS)[number];

export interface FileProblem {
  path: string;
  why: FileReason;
}

/** What the copy does not contain. */
export interface NotCopied {
  /** At most `CHANGE_LIMITS.notCopiedListed` of them; a skipped folder is one entry. */
  files: FileProblem[];
  /** All of them by reason, also those that are not listed. */
  counts: Partial<Record<FileReason, number>>;
}

export const CHANGE_LIMITS = Object.freeze({
  /** One set of changes. */
  files: 300,
  textBytes: 5_000_000,
  /** One answer. */
  blocks: 400,
  /** One copy. */
  copyFiles: 20_000,
  copyBytes: 200_000_000,
  fileBytes: 2_000_000,
  notCopiedListed: 200,
  /** File texts that are sent with a prompt. */
  materialChars: 60_000,
  /** Rows of one file that a page loads at a time. */
  rows: 400,
  /** How long the texts of an applied set are kept for an undo. */
  keepDays: 90,
});

/** Needs a second look before it is applied. */
const LOCK_FILES =
  /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock|deno\.lock|cargo\.lock|poetry\.lock|uv\.lock|pdm\.lock|pipfile\.lock|gemfile\.lock|podfile\.lock|composer\.lock|package\.resolved|pubspec\.lock|mix\.lock|flake\.lock|gradle\.lockfile|packages\.lock\.json|go\.sum)$/i;
/** Written by a tool, and it says from where that loads what a project needs. Such files are long, so they get a group of their own. */
export const isLockFile = (path: string): boolean => LOCK_FILES.test(path.slice(path.lastIndexOf('/') + 1));

/** `new_address`: a lock file that names a server which was not in it before. */
export type ChangeMark = 'starts_programs' | 'steers_agents' | 'hidden_characters' | 'new_address';

/** Something a reviewer found. It stays with the file when the file changes. */
export interface ChangeFinding {
  agent: ProviderId;
  problem: string;
  /**
   * `open`: about the version that waits now. `changed`: the file changed after that and nobody
   * has checked it again. `solved`: a reviewer who got the new version says so.
   */
  state: 'open' | 'changed' | 'solved';
  solvedBy: ProviderId | null;
}

export interface ChangedFile {
  path: string;
  kind: 'new' | 'changed' | 'deleted';
  /** Another file of the set, one new and one deleted, with the same text: shown as moved. */
  movedWith: string | null;
  added: number;
  removed: number;
  /** Names this exact version. Looking at a file and applying it send it back. */
  digest: string;
  seen: boolean;
  leftOut: boolean;
  /** `joined`: also changed on the Mac, both versions are in it. `clash`: cannot be applied. */
  state: 'ok' | 'joined' | 'clash';
  /** Set for a clash. Only after `same_lines` can an agent do it again; otherwise it is left out. */
  problem: FileReason | null;
  marks: ChangeMark[];
  by: Array<{ agent: ProviderId; about: string; messageId: string }>;
  /** Agents that read exactly this version and found nothing. */
  checkedBy: ProviderId[];
  findings: ChangeFinding[];
}

/** The last test, build or check that an AI ran in the workspace. From the steps of the app, never from the words of an AI. */
export interface Tried {
  command: string;
  /** `unknown`: the command does not say how the test itself ended, as with `npm test | tail`, or nobody saw the end. */
  end: 'well' | 'error' | 'unknown';
  /** Only after an error. */
  code: number | null;
  at: number;
  /** Nothing was changed after it began. False: it says nothing about these files. */
  isAfter: boolean;
  /** So many files were changed there as well and are not in this set. */
  others: number;
}

export type ChangeSetStatus = 'open' | 'applying' | 'applied' | 'undoing' | 'undone';

export interface ChangeSet {
  id: string;
  /** For `npm run projects -- undo <number>` on the Mac. */
  number: number;
  /** The set is shown under this run. */
  runId: string;
  /** The name of the folder. Its path is only ever shown on the Mac. */
  folder: string;
  status: ChangeSetStatus;
  /** Why the owner cannot apply an open set, or undo an applied one, right now. */
  blocked: 'working' | 'writing' | 'folder_closed' | 'folder_missing' | null;
  /** False when the set was not applied, or when its texts are no longer kept. */
  canUndo: boolean;
  /**
   * `put_back`: the Mac stopped in the middle and the files are as they were; `files` were neither
   * old nor new and stayed. `stuck`: that could not be done yet, and trying again may help.
   * `given_up`: the owner ended it on the Mac.
   */
  note: { what: 'put_back' | 'stuck' | 'given_up'; files: string[] } | null;
  notCopied: NotCopied;
  files: ChangedFile[];
  /** These come from a workspace, which has the internet. `tried` null: nothing was tried there. Absent: they come from a copy. */
  workspace?: { tried: Tried | null };
  createdAt: number;
  decidedAt: number | null;
}

export interface DiffRow {
  kind: 'same' | 'removed' | 'added' | 'skipped';
  /** In the old text for `removed`, otherwise in the new one. For `skipped` the first line left out. */
  line: number;
  /** Characters that cannot be seen are written as `[U+202E]`. Empty for `skipped`. */
  text: string;
  /** True when the text holds such characters. */
  hidden?: boolean;
  /** How many lines are left out. */
  count?: number;
}

/** One page of the differences in one file. */
export interface ChangeRows {
  digest: string;
  rows: DiffRow[];
  /** Pass it as `from` for the next page. */
  next: number | null;
}

/** One version of one file. */
export interface FileRef {
  path: string;
  digest: string;
}

const PathSchema = z.string().min(1).max(1024);
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Body of `POST /api/changes/:id/file`: the owner looked at this version and keeps it or leaves it out. */
export const LookAtChangeSchema = z.object({ path: PathSchema, digest: DigestSchema, keep: z.boolean() });
export type LookAtChange = z.infer<typeof LookAtChangeSchema>;

/** Body of `POST /api/changes/:id/apply`: exactly these versions, and no others. */
export const ApplyChangesSchema = z.object({
  files: z.array(z.object({ path: PathSchema, digest: DigestSchema })).min(1).max(CHANGE_LIMITS.files),
});
export type ApplyChangesBody = z.infer<typeof ApplyChangesSchema>;
