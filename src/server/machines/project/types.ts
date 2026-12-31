import type { FileReason, NotCopied, Tried } from '../../../shared/changes.js';
import type { AnswerProject, BackTo, ChangeProject, ProjectChoice, ProjectFound, ProjectHere, ProjectOffer, RefusalCode } from '../../../shared/machines.js';
import type { ProviderId } from '../../../shared/types.js';
import type { ChangeResult, ChangeService, WorkspaceChanges } from '../../changes/types.js';
import type { Clock } from '../../clock.js';
import type { AppConfig } from '../../config.js';
import type { DbClient } from '../../db/client.js';
import type { Repository } from '../../db/repo.js';
import type { Logger } from '../../logger.js';
import type { Holding, Woken } from '../holder.js';
import type { MachineStore } from '../store.js';

/*
 * A copy of a project folder in the workspace of a conversation. It goes in after a yes of the owner, and only changes to texts
 * come back, onto the card on which the owner decides about each. What the workspace says is never more than a hint where to look.
 *
 * Paths are relative to the folder of the project, with `/` between the names.
 */

// ---------------------------------------------------------------------------
// What the app does with it
// ---------------------------------------------------------------------------

/** For the engine and the routes. All of them throw an `AppError` with words for the owner. */
export interface ProjectDoors {
  /** Reads the folder as a copy of it would, and sends nothing. `threadId` null: for a conversation that has not begun. */
  offer(o: { threadId: string | null; project: string; signal: AbortSignal }): Promise<Omit<ProjectOffer, 'challenges'>>;
  /** The caller has the yes of the owner for exactly this. It goes in with the next question. One that was there before goes. */
  choose(threadId: string, choice: ProjectChoice): Promise<void>;
  change(threadId: string, o: ChangeProject): Promise<void>;
  /** An answer that works there ends. Its folder there is deleted before the next one. */
  takeOut(threadId: string): Promise<void>;
  /** "Look for changes now". Uses the workspace like an answer, but refuses instead of waiting for it. */
  lookNow(threadId: string): Promise<ProjectFound>;
  /** Null: there is none, and there was none in the workspace that is there now. */
  of(threadId: string): ProjectHere | null;
  /** False: a project is in there, or was, and this AI may not read files. */
  mayWorkThere(threadId: string, agent: ProviderId): boolean;
  /** For whoever changed something that counts for it as well. The screens hear of it only when it is not as they were told. */
  tellIfNew(threadId: string): void;
}

/**
 * Everything about the projects in workspaces. The tables `machine_project*` and the folder of the bases belong to it. Only what
 * the owner decides on the card is written there by `changes/store.ts`, together with its own rows, and the first step of an
 * answer by `machines/store.ts`.
 */
export interface Project extends Omit<ProjectDoors, 'choose' | 'lookNow' | 'tellIfNew'> {
  /** False: exactly that was chosen already, and what is there stays as it is. */
  choose(threadId: string, choice: ProjectChoice): Promise<boolean | void>;
  /**
   * Before an answer: looks at what earlier ones left, and puts in or brings in what the owner has tapped. Rejects with a
   * `MachineEnded('project')` when the project has to be there and is not, and with the reason of `signal`. Null: it is not in there.
   * `here` stays at the answer, and its `notes` are told at once as well. `told` null: it has just gone out, and only the owner
   * hears of it.
   */
  begin(o: Holding & {
    machineId: string;
    woken: Woken;
    /** The run was asked without it. It does not go in, and it is no trouble when it is lost. */
    withoutProject?: boolean;
    signal: AbortSignal;
    /** What the owner reads meanwhile: `Hold.doing`. */
    doing(words: string): void;
  }): Promise<{ here: AnswerProject; told: ToldProject | null } | null>;
  /** After an answer that was not stopped. Null: nothing to look at. Never rejects: then these answers stay unseen. */
  end(o: Holding & { machineId: string; woken: Woken; hadSteps: boolean }): Promise<ChangeResult | null>;
  lookNow(o: { threadId: string; machineId: string; woken: Woken; signal: AbortSignal }): Promise<ProjectFound>;

  /** For a state that is saved now. Null only when no project was ever in this machine. */
  mark(threadId: string): ProjectMark | null;
  /** The workspace is as it was then. `madeAt`: of that machine. Belongs into the transaction in which that is written down. */
  backTo(threadId: string, mark: ProjectMark | null, madeAt: number): void;
  /** How it would stand with the project after that, for whoever is about to do it. */
  after(threadId: string, mark: ProjectMark | null): Pick<BackTo, 'project' | 'deletes'>;
  /** The marks of all states that this conversation still has. The base of no other time is needed any more. */
  keep(threadId: string, marks: readonly ProjectMark[]): void;
  /** The next question gets a new workspace. The yes still counts, so the project goes into that one. */
  fresh(threadId: string): void;
  /** The workspace was deleted, or the conversation. Nothing of it stays, not even the yes. */
  gone(threadId: string): void;
  /** Folders of the bases that belong to no conversation. */
  tidy(): void;
}

/** project/index.ts */
export type CreateProject = (deps: ProjectDeps) => Project;
export interface ProjectDeps {
  repo: Repository;
  store: MachineStore;
  config: AppConfig;
  clock: Clock;
  logger: Logger;
  /** One folder for each conversation. The texts in there are those of the owner, so nobody else may open it. */
  basesDir: string;
  changes: WorkspaceChanges & Pick<ChangeService, 'assertMayUse' | 'list'>;
  /** Who may ever use a workspace. */
  agents(): ProviderId[];
  triedOf: TriedOf;
  /** How it stands with the project of this conversation is not the same any more. */
  changed(threadId: string): void;
}

// ---------------------------------------------------------------------------
// What is kept
// ---------------------------------------------------------------------------

/** An answer after which nobody has looked yet what changed. In `machine_projects.unseen_json`. */
export interface UnseenAnswer {
  runId: string;
  messageId: string;
  agent: ProviderId;
}

/** How it stood with the project when a state was saved. In `machine_states.project_json`. */
export interface ProjectMark {
  project: string;
  name: string;
  /** Of the folder on the Mac. */
  path: string;
  /** Which base counted then. Null: it was not in there any more, or the base is gone since a backup was restored. */
  nr: number | null;
  /** The name of its folder there. */
  inside: string | null;
  putAt: number | null;
  unseen: UnseenAnswer[];
  /** Folders there that the app still had to delete. */
  leaves: string[];
  /** Files from the Mac of which nobody knew whether they went in. Absent: none. */
  onTheWay?: OnTheWay[];
  /** What was another version than in the base there, as far as somebody had looked. Absent: nothing. */
  there?: VersionThere[];
  /** The sets of changes that were applied to the folder on the Mac by then. Absent: none. */
  applied?: string[];
}

/** A version that was found in the workspace. An empty `digest`: the file was deleted there. */
export interface VersionThere {
  path: string;
  digest: string;
}

/** A version of a file on the Mac. An empty `digest`: it is not there any more. */
export interface OnTheWay {
  path: string;
  digest: string;
  bytes: number;
}

// ---------------------------------------------------------------------------
// What an AI is told, and what it tried
// ---------------------------------------------------------------------------

/** Paths that are or were in the base by name, all others only by number: what an AI has called a file is nothing to repeat to the next one. */
export interface NamedFiles {
  inBase: string[];
  others: number;
}

/** For `told-project.ts`, which makes the words out of it. */
export interface ToldProject {
  /** Its folder in the folder of the workspace. */
  inside: string;
  /** What this AI changes is shown to the person. */
  suggests: boolean;
  hasMedia: boolean;
  putAt: number;
  files: number;
  leftOut: NotCopied;
  broughtIn: NamedFiles;
  /** Changed on the Mac and not brought in. */
  onMac: NamedFiles;
  waiting: NamedFiles;
  notTaken: NamedFiles;
  /** Applied since the last answer. */
  applied: NamedFiles;
  /** Why a file that is written to this path cannot get to the person. A path as an AI gives it. Null: it can, or it is not in the project. */
  staysThere(path: string): FileReason | null;
}

/**
 * tried.ts. What was tried last in this machine, as far as it is still in it. `changedAt`: when the youngest file on the card
 * was written there, by the clock of the app. Null: no file on it was written, only deleted. `hasDeleted`: a file on it was
 * deleted. Nobody knows when, so any command after the test that can have done it makes the test an older one. Absent: it may be so.
 */
export type TriedOf = (db: DbClient, o: { machineId: string; changedAt: number | null; others: number; hasDeleted?: boolean }) => Tried | null;

// ---------------------------------------------------------------------------
// The line to the workspace
// ---------------------------------------------------------------------------

export type FillFile = { path: string; data: Uint8Array; mayRun: boolean } | { path: string; isGone: true };

export interface WalkEntry {
  path: string;
  kind: 'file' | 'folder' | 'link' | 'other';
  bytes: number;
  mayRun: boolean;
  /** SHA-256. Null: it is no file, or too large to be counted. */
  digest: string | null;
  /** By the clock of the machine. */
  changedAt: number;
}

/** line.ts. What `MachineLine` learns for projects. `base`: the folder in which the paths begin. A link is never followed. */
export interface LineForProjects {
  /** One request: at most `fillFiles` and `fillBytes`. Each file gets its name only when all of it is there. Resolves to those that were refused. */
  fill(base: string, files: readonly FillFile[], o?: { signal?: AbortSignal }): Promise<{ path: string; why: RefusalCode }[]>;
  /**
   * What is in `base`, in the order of the names, at most `listed` in one answer. `skip`: names of folders into which it does not go.
   * `after`: where the last answer ended. `isAll`: nothing comes after these. `now`: the clock by which `changedAt` counts.
   */
  walk(base: string, o: { skip: readonly string[]; after?: string; signal?: AbortSignal }): Promise<{ entries: WalkEntry[]; isAll: boolean; now: number }>;
}
