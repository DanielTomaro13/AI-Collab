import type { ToolActivity } from '../../shared/access.js';
import type {
  ApplyChangesBody,
  ChangeMark,
  ChangeRows,
  ChangeSet,
  ChangeSetStatus,
  DiffRow,
  FileProblem,
  FileReason,
  FileRef,
  LookAtChange,
  NotCopied,
  Tried,
} from '../../shared/changes.js';
import type { ProviderId } from '../../shared/types.js';
import type { ProjectRecord } from '../db/repo.js';

/*
 * What the parts of "agents suggest file changes" expect from each other. The first half is the
 * service that the engine and the routes use. The second half lists the functions it is made of;
 * each is written as `export const name: Name = ...`, so a different signature does not compile.
 *
 * Paths are relative to the project folder, with `/` between the names. Texts keep their line ends.
 */

// ---------------------------------------------------------------------------
// The service, for the engine and the routes
// ---------------------------------------------------------------------------

export interface ChangeService {
  /**
   * Makes the copy for one run: the folder as it is now, with the changes that already wait in this
   * conversation on top. Waits while files are being written to that folder. Never rejects because
   * of the folder; it rejects only when `signal` is aborted.
   */
  openRun(o: { threadId: string; runId: string; project: ProjectRecord; signal: AbortSignal }): Promise<ChangeRun>;

  /** All sets of a conversation, oldest first, without texts. */
  list(threadId: string): ChangeSet[];
  /** What was written to real folders and is not undone, newest first, also of deleted conversations. */
  listApplied(): AppliedSet[];
  rows(setId: string, path: string, from: number): ChangeRows;
  /** The owner has seen this version. `keep: false` leaves the file out. */
  look(setId: string, look: LookAtChange): ChangeSet;

  /** Writes exactly these versions to the real folder, or none. The other files wait in a new open set. */
  apply(setId: string, files: ApplyChangesBody['files']): Promise<ChangeSet[]>;
  /** Puts everything that was applied back, or nothing. Works while the folder is closed for changes. */
  undo(setId: string): Promise<ChangeSet[]>;
  /** Throws an open set away. */
  discard(setId: string): ChangeSet[];

  /**
   * Ends what a stop of the app interrupted, for one set or for all. Never rejects: what cannot be
   * finished stays as it is, with a `note`. At the start of the app it also removes old copies and
   * texts that are no longer kept.
   */
  recover(setId?: string): Promise<void>;
  /** Ends a stuck set without writing. Returns the files that may be half done. For the Mac only. */
  giveUp(setId: string): FileProblem[];

  /** Throws `CHANGES_WAITING` while files of this conversation are being written or are stuck. */
  assertMayDelete(threadId: string): void;
  /** Throws `CHANGES_WAITING` when changes to another folder still wait in this conversation. */
  assertMayUse(threadId: string, project: ProjectRecord): void;
}

/** One file of a project that is another one in the workspace than in its base, the version that both last had in common. */
export interface BroughtFile {
  path: string;
  /** Of the base, and what is there now. Null: there is no such file. */
  before: string | null;
  after: string | null;
  /** Permissions of the real file. Null for a new one: what the workspace says about that never counts. */
  mode: number | null;
  /** SHA-256 of the bytes of both. Empty: there is no such file. */
  baseDigest: string;
  insideDigest: string;
  /** Everybody whose work can be in it. */
  by: Array<{ agent: ProviderId; messageId: string }>;
  /** It was the same at the last look, or since the workspace went back. So nobody has changed it just now. */
  wasThere?: true;
}

/** A change that waits for the owner, as it goes on top of a copy that was made just now. */
export type WaitingFile = Pick<BroughtFile, 'path' | 'before' | 'after'>;

/**
 * What the project in a workspace needs from the changes of its conversation. `FileChanges` has this beside `ChangeService`,
 * because both write the same rows for the same card. What comes is as strange as the answer of an AI, and is judged like one.
 */
export interface WorkspaceChanges {
  /**
   * Does `what` while nobody writes to this folder, after everything that was left half written there was put right.
   * `problem`: why no copy may be made of it now, or why nothing may come back. `folder_closed` stands only in the way of coming back.
   */
  whileRead<T>(
    o: { threadId: string; project: Pick<ProjectRecord, 'id' | 'path'>; signal: AbortSignal },
    what: (problem: CopyProblem | null) => Promise<T>,
  ): Promise<T>;
  /** What waits in this conversation, after a look at the real files. Without what the owner left out and what cannot be applied. */
  waiting(o: { threadId: string; project: Pick<ProjectRecord, 'id' | 'path'>; copied: Pick<CopyResult, 'files' | 'notCopied'> }): Promise<WaitingFile[]>;
  /** These waiting changes are in the workspace, and no others. Belongs into the transaction in which that is written down. */
  areInside(threadId: string, files: readonly Pick<BroughtFile, 'path' | 'baseDigest' | 'insideDigest'>[]): void;
  /**
   * The workspace is as it was once, with these versions of files. Whatever waits stays on the card, but only what is the same as one
   * of these is in the workspace. Belongs into the same transaction as well.
   */
  wentBack(threadId: string, files: readonly Pick<BroughtFile, 'path' | 'baseDigest' | 'insideDigest'>[]): void;
  /** Puts what was found onto the card. Never rejects because of a file: `failed` says which one cannot come, and why. */
  bringBack(o: {
    threadId: string;
    /** The set is shown under this run. */
    runId: string;
    project: Pick<ProjectRecord, 'id' | 'path'>;
    files: readonly BroughtFile[];
    /** Looked at as well, and the same as in the base again. */
    same: readonly string[];
    /** The folder of the project in the workspace, such as `/work/shop`. A new line that names it would not work on the Mac. */
    inside: string;
    /** For the list of what never went in. */
    notCopied: NotCopied;
    tried: Tried | null;
    signal: AbortSignal;
    /** Asked again right before anything is saved. */
    may(): boolean;
  }): Promise<ChangeResult>;
  /** From now on an answer works in the workspace, so nothing is applied. Ends with a call of what it gives, which may come twice. */
  hold(threadId: string): () => void;
}

/** One entry of `npm run projects -- applied`. */
export interface AppliedSet {
  number: number;
  id: string;
  folderName: string;
  folderPath: string;
  /** Null when the conversation was deleted. */
  conversation: string | null;
  status: ChangeSetStatus;
  files: number;
  canUndo: boolean;
  decidedAt: number;
}

export type CopyProblem =
  | 'too_many_files'
  | 'too_much_data'
  | 'folder_missing'
  | 'folder_closed'
  | 'no_space'
  /** Files of an earlier set are half written and could not be put right yet. */
  | 'stuck'
  | 'failed';

/** The copy of one run. Nothing in it is shared with another run. */
export interface ChangeRun {
  /** The folder agents read. Null when there is no copy: they read the real one and change nothing. */
  readonly dir: string | null;
  readonly problem: CopyProblem | null;
  /** What waits for the owner now, with everyone who worked on it. */
  changed(): ChangedSoFar[];
  /** The part of a prompt that comes from the folder. Goes into `projectText`, never into `prompt`. */
  material(o: MaterialRequest): Material;
  startTurn(o: {
    messageId: string;
    agent: ProviderId;
    /** False for a turn that only reads, such as a review: its blocks are refused. */
    changes: boolean;
    /** The agent has no file tools, so it may ask for files with `OPEN`. */
    asText: boolean;
    /** Asked again before anything is placed: the limit, the folder and the run may have changed. */
    may: () => boolean;
  }): ChangeTurn;
  /** The file that a model means with a path it wrote down, or null when that is not certain. */
  fileMeant(written: string): string | null;
  /** What a finished review said. Counts only for the versions it was sent whole and did not write itself. */
  recordCheck(o: {
    agent: ProviderId;
    whole: readonly FileRef[];
    found: ReadonlyArray<{ path: string; problem: string }>;
    /** Files whose earlier problems are solved. */
    solved: readonly string[];
    /**
     * What it found and did not list in `found`, each in its own words. It cannot vouch for a file that
     * one of them names, and for no file at all when one of them names none.
     */
    foundMore?: readonly string[];
  }): void;
  /** Deletes the copy. Must be over before the end of the run is announced. May be called twice. */
  close(): Promise<void>;
}

export interface ChangedSoFar {
  path: string;
  kind: 'new' | 'changed' | 'deleted';
  by: Array<{ agent: ProviderId; messageId: string }>;
  /** Problems that nobody has called solved. `earlier` when the file was changed after that. */
  findings: Array<{ agent: ProviderId; problem: string; earlier?: boolean }>;
}

export interface MaterialRequest {
  agent: ProviderId;
  /** The agent cannot open files: the list of files and whole texts come with the differences. */
  asText: boolean;
  /** Files that come first, such as those of its part or those that others changed. */
  wanted: readonly string[];
  /** A text in which files may be named, such as the message or the part. */
  mentionedIn: string;
  maxChars: number;
}

export interface Material {
  /** Empty when there is nothing to say. */
  text: string;
  /** The versions whose complete text or complete differences are in it. */
  whole: FileRef[];
}

/**
 * One message of one agent, which can take several rounds. In each round the streamed text goes
 * through `show`, and the whole text of the round through `take`.
 */
export interface ChangeTurn {
  /** For `changeRules` of the request, the same in every round. Empty when the agent can do neither. */
  readonly rules: string;
  /** Streamed text without the blocks. */
  show(delta: string): string;
  /** Reads the blocks of this round and tries them. Nothing is placed yet. */
  take(text: string): {
    /** The text of the round without the blocks. */
    shown: string;
    /** Another round is worth it. At most one for blocks that did not fit, and one for `OPEN`. */
    followUp: FollowUp | null;
  };
  /** Places everything that fits, in one step. Not called for an answer that was stopped or failed. */
  commit(): Promise<ChangeResult>;
}

export interface FollowUp {
  /** Comes after the prompt of the first round. Holds no text from the folder. */
  prompt: string;
  /** Takes the place of the first round's: the answer so far, what did not fit, and the current texts. */
  projectText: string;
  /** The same for a reader who takes in less. */
  shorterText(maxChars: number): string;
}

export interface ChangeResult {
  changed: string[];
  failed: FileProblem[];
  /** For the message: `change_file`, first what did not fit. */
  activity: ToolActivity[];
  /** Why nothing at all was placed. */
  problem: 'too_many' | 'not_allowed' | 'failed' | null;
}

// ---------------------------------------------------------------------------
// Files (piece `core`)
// ---------------------------------------------------------------------------

/** Enough to notice that a file was replaced or written since it was read. */
export interface FileStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export type RealFile =
  | { found: 'text'; text: string; mode: number; stamp: FileStamp }
  | { found: 'nothing' }
  | { found: 'refused'; why: FileReason };

/**
 * read.ts. The only way any text gets out of a real folder: for copying, joining and applying. No
 * links in any part of the path, the size limit, UTF-8, the name and keys in the text.
 *
 * `written` is for a file that this app has written itself. The lists of closed names and of keys can
 * grow with an update, and what was applied before must still be undone.
 */
export type ReadRealFile = (folder: string, path: string, o?: { written: boolean }) => Promise<RealFile>;

/** A file as it is, whatever is in it. */
export type RealBytes =
  | { found: 'bytes'; data: Buffer; mode: number; stamp: FileStamp }
  | Exclude<RealFile, { found: 'text' }>;
/** read.ts. The first half of `ReadRealFile`: the name, links, the size and whether somebody writes into it. */
export type ReadRealBytes = (folder: string, path: string, o: { mostBytes: number }) => Promise<RealBytes>;
/** read.ts. The second half. No text, or one with a password or a key, stays where it is. */
export type TextIn = (data: Buffer) => { text: string } | { why: FileReason };

export interface CopyResult {
  /** What is in the copy, with the permissions of the real files. The copies themselves are 0600. */
  files: Map<string, { mode: number }>;
  /** Everything that was left out. `shortList` makes the version that is stored. */
  notCopied: FileProblem[];
  /** The copy is not complete and must not be used. */
  problem: 'too_many_files' | 'too_much_data' | 'folder_missing' | 'no_space' | null;
}

/** copy.ts. `to` must not exist yet. */
export type CopyFolder = (o: { from: string; to: string; signal: AbortSignal }) => Promise<CopyResult>;
/**
 * copy.ts. The way through a folder that every copy takes, with its rules for names and links and its limits. Every folder comes
 * before what is in it. Both give a reason for what stays out. The bytes that `file` gives count for the limit.
 */
export type WalkFolder = (o: {
  from: string;
  signal: AbortSignal;
  folder?(path: string): Promise<FileReason | null>;
  file(path: string): Promise<{ bytes: number; mode: number } | FileReason>;
}) => Promise<CopyResult>;
/** copy.ts. All copies, those of one project, or that of one run. */
export type RemoveCopies = (copiesDir: string, projectId?: string, runId?: string) => Promise<void>;
/** copy.ts */
export type ShortList = (notCopied: readonly FileProblem[]) => NotCopied;

/** rules.ts. The same result for two paths that a Mac may take for one: NFKC, lower case, part by part. */
export type SameName = (path: string) => string;
/** rules.ts. Why agents may not change, add or delete this path. */
export type PathProblem = (path: string, copy: Pick<CopyResult, 'files' | 'notCopied'>) => FileReason | null;
/** The names of one copy, looked up once. For many new names beside a large copy. */
export interface KnownNames {
  /** The same answer as `pathProblem`. */
  problemOf(path: string): FileReason | null;
  /** From now on this is a file of the copy as well. */
  add(path: string): void;
}
/** known-names.ts */
export type KnowNames = (copy: Pick<CopyResult, 'files' | 'notCopied'>) => KnownNames;
/** rules.ts. Why this text may not be written: a key, the path of a copy, too big, not text. */
export type TextProblem = (text: string, copiesDir: string) => FileReason | null;
/** rules.ts */
export type MarksOf = (file: Pick<SwapStep, 'path' | 'before' | 'after' | 'mode'>) => ChangeMark[];

/** lines.ts */
export type CountLines = (before: string | null, after: string | null) => { added: number; removed: number };
/** lines.ts. One page of rows, with invisible characters written out. */
export type RowsOf = (
  before: string | null,
  after: string | null,
  from: number,
  count: number,
) => { rows: DiffRow[]; next: number | null };
/** lines.ts. The differences as text for a model: `-`, `+` and unchanged lines with their numbers. */
export type DiffText = (before: string | null, after: string | null) => string;
/** lines.ts. SHA-256 of `JSON.stringify([path, before, after])`. */
export type DigestOf = (path: string, before: string | null, after: string | null) => string;

/**
 * lines.ts. A waiting change and the file as it is now. `same`: still fits. `done`: the real file is
 * already like that, so the change goes. `joined`: both sides are in the new texts.
 */
export type RenewChange = (
  change: { before: string | null; after: string | null },
  real: RealFile,
) =>
  | { result: 'same' | 'done' }
  | { result: 'joined'; before: string; after: string }
  | { result: 'clash'; why: FileReason };

/** One file on its way from `before` to `after`. */
export interface SwapStep {
  path: string;
  before: string | null;
  after: string | null;
  /** Null for a new file, which gets 0644. */
  mode: number | null;
}

export interface SwapJob {
  folder: string;
  /** Part of the names of the temporary files, so that they are found again. */
  setId: string;
  /** `apply` goes from `before` to `after`, `undo` the other way. */
  direction: 'apply' | 'undo';
  /** Only the files of this set. */
  steps: readonly SwapStep[];
  /** From `foldersToMake`, saved before the first write. Those that are empty at the end are removed. */
  madeFolders: readonly string[];
  /** See `change_sets.plain_disk`. */
  plainDisk: boolean;
}

/** swap.ts. Thrown when nothing was changed in the end. */
export interface SwapProblem extends Error {
  readonly files: FileProblem[];
  /** False: taking back did not work either. The set stays as it is, and `recover` tries again. */
  readonly putBack: boolean;
}

/** swap.ts. Folders that the job needs and that do not exist, top ones first. */
export type FoldersToMake = (job: Pick<SwapJob, 'folder' | 'direction' | 'steps'>) => Promise<string[]>;
/** swap.ts. True when old and new texts together fit on the disk. */
export type HasSpace = (job: Pick<SwapJob, 'folder' | 'steps'>) => Promise<boolean>;
/**
 * swap.ts. All steps or none; rejects with `SwapProblem`. `savePlainDisk` is called once, before the
 * first file is written in place on a disk without hard links, and must have saved it when it returns.
 */
export type SwapFiles = (job: SwapJob, savePlainDisk: () => void) => Promise<void>;
/**
 * swap.ts. Takes a half-done job back and removes its temporary files. A file that is neither old
 * nor new stays and is returned. Rejects when the folder cannot be reached or written.
 */
export type TakeBack = (job: SwapJob) => Promise<FileProblem[]>;

// ---------------------------------------------------------------------------
// Texts of the agents (piece `text`)
// ---------------------------------------------------------------------------

export type Block =
  /** `old` occurs exactly once in the file as it is now. */
  | { kind: 'change'; path: string; old: string; text: string; about: string }
  | { kind: 'new'; path: string; text: string; about: string }
  | { kind: 'delete'; path: string; about: string };

export interface ParsedAnswer {
  /** The answer without the blocks. */
  shown: string;
  /** The path of the copy is taken off their paths. */
  blocks: Block[];
  /** More than `CHANGE_LIMITS.blocks`. Then `blocks` is empty and nothing of the answer is placed. */
  tooMany: boolean;
  /** Files an agent without file tools asks for. */
  opens: string[];
  broken: FileProblem[];
}

export interface PlaceOptions {
  /** The file in the copy, under the name it really has, also when accents are encoded differently. */
  read(path: string): { path: string; text: string } | null;
  /** Path rules with `null`, path and text rules with a text. */
  problemOf(path: string, text: string | null): FileReason | null;
  /** Another agent changed the file since this turn began. */
  changedSince(path: string): boolean;
}

export interface PlacedFile {
  path: string;
  before: string | null;
  after: string | null;
  about: string;
}

export interface Placed {
  files: PlacedFile[];
  /** One block that does not fit fails its whole file. */
  failed: Array<FileProblem & { block: Block | null }>;
}

/** blocks.ts. A new random word for each message; it starts every line of a block. */
export type NewMark = () => string;
/** blocks.ts */
export type ChangeRulesFor = (o: { mark: string; changes: boolean; asText: boolean }) => string;
/** blocks.ts. For streaming: text is held back only while it could still be the start of a block. */
export type CreateBlockFilter = (mark: string) => { push(delta: string): string; end(): string };
/** blocks.ts */
export type ParseBlocks = (text: string, o: { mark: string; copyDir: string }) => ParsedAnswer;
/** place.ts. Pure: works out the new texts and writes nothing. */
export type PlaceBlocks = (blocks: readonly Block[], o: PlaceOptions) => Placed;
/** material.ts */
export type BuildFollowUp = (o: {
  mark: string;
  asText: boolean;
  /** The whole text of the round, with its blocks. */
  answer: string;
  failed: Placed['failed'];
  opens: readonly string[];
  read(path: string): string | null;
  maxChars: number;
}) => FollowUp;
/** material.ts */
export type BuildMaterial = (
  o: MaterialRequest & {
    /** What waits already. */
    changed: ReadonlyArray<ChangedSoFar & { before: string | null; after: string | null }>;
    /** Every file of the copy. */
    files: readonly string[];
    read(path: string): string | null;
    diffText: DiffText;
    digestOf: DigestOf;
  },
) => Material;
/**
 * antigravity-access.ts. Removes the settings file and the working folder that belong to this
 * project folder. Called when a copy is closed, because every copy has a path of its own.
 */
export type ForgetAgyFolder = (o: { homeDir: string; sandboxDir: string; projectDir: string }) => void;
