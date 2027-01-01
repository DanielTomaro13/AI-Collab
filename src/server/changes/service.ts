import { AsyncLocalStorage } from 'node:async_hooks';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CHANGE_LIMITS,
  type ApplyChangesBody,
  type ChangedFile,
  type ChangeRows,
  type ChangeSet,
  type FileProblem,
  type LookAtChange,
} from '../../shared/changes.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { projectPathProblem } from '../access.js';
import { forgetAgyFolder } from '../adapters/antigravity-access.js';
import type { AppConfig } from '../config.js';
import type { AppendEventInput, ProjectRecord, Repository } from '../db/repo.js';
import type { Logger } from '../logger.js';
import { placeProblem } from './beside.js';
import { judge, putOnCard } from './brought.js';
import { copiesDirFor } from './copies-dir.js';
import { copyFolder, removeCopies } from './copy.js';
import { FolderLocks, foldersOverlap, untilAborted } from './folder-locks.js';
import { rowsOf } from './lines.js';
import { NO_COPY } from './none.js';
import { inParallel } from './parallel.js';
import { codeOf, readRealFile } from './read.js';
import { nameProblem, pathProblem, sameName, textProblem } from './rules.js';
import { nothingPlaced } from './rows.js';
import { ProjectCopy, type CopyHost } from './run.js';
import { ChangeStore, type StoredFile, type StoredFileInfo, type StoredSet } from './store.js';
import { foldersToMake, hasSpace, SwapFailed, swapFiles, takeBack } from './swap.js';
import type {
  AppliedSet,
  ChangeResult,
  ChangeRun,
  ChangeService,
  CopyProblem,
  CopyResult,
  RealFile,
  SwapJob,
  WaitingFile,
  WorkspaceChanges,
} from './types.js';
import { asClash, isInCopy, passing, renewed } from './versions.js';

const READ_AT_ONCE = 16;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FileChangesDeps {
  config: AppConfig;
  repo: Repository;
  logger: Pick<Logger, 'info' | 'warn'>;
  /** Tells the pages that something changed. */
  publish: (event: AppendEventInput) => unknown;
  /** True from the moment the owner deletes a conversation until it is gone. */
  isDeleting?: (threadId: string) => boolean;
}

const isUnfinished = ({ status }: Pick<StoredSet, 'status'>): boolean => status === 'applying' || status === 'undoing';

function refuse(code: keyof typeof ERROR_CODES, message: string, files?: FileProblem[]): AppError {
  const status = code === 'NOT_FOUND' ? 404 : code === 'INTERNAL_ERROR' ? 500 : 409;
  return new AppError({ code: ERROR_CODES[code], message, status, ...(files ? { files } : {}) });
}
const outdated = (files: FileProblem[], message = 'Some files are not as you saw them.'): AppError =>
  refuse('CHANGES_OUTDATED', message, files);
const gone = (): AppError => refuse('NOT_FOUND', 'These changes are not there any more.');

/**
 * Keeps what agents suggest and writes to the project folder what the owner said yes to. All
 * decisions are made while nobody else copies or writes that folder, and what is about to be written
 * is in the database before the first file is touched.
 */
export class FileChanges implements ChangeService, WorkspaceChanges {
  private readonly store: ChangeStore;
  private readonly locks = new FolderLocks();
  private readonly copiesDir: string;
  private readonly host: CopyHost;
  /** Open copies, and how many are being made, by conversation. */
  private readonly copies = new Map<string, Set<ProjectCopy>>();
  private readonly making = new Map<string, number>();
  /** Copies that are being deleted, by their folder. */
  private readonly leaving = new Map<string, Promise<void>>();
  /** How many answers work in the workspace of a conversation. */
  private readonly held = new Map<string, number>();
  /** The folder for which `whileRead` has the turn, for everything that is called in it. */
  private readonly reading = new AsyncLocalStorage<{ folder: string; isOver: boolean }>();

  constructor(private readonly deps: FileChangesDeps) {
    this.store = new ChangeStore(deps.repo.db);
    this.copiesDir = copiesDirFor(deps.config.sandboxDir);
    this.host = {
      db: deps.repo.db,
      store: this.store,
      copiesDir: this.copiesDir,
      isThere: (threadId) => this.isThere(threadId),
      changed: (threadId) => this.tell(threadId),
      trouble: (what, err) => this.warn(what, err),
      release: (copy) => this.release(copy),
    };
  }

  // --- Runs ------------------------------------------------------------------

  async openRun({ threadId, runId, project, signal }: Parameters<ChangeService['openRun']>[0]): Promise<ChangeRun> {
    signal.throwIfAborted();
    try {
      for (const set of this.unfinishedIn(project.path)) await untilAborted(this.recover(set.id), signal);
      const make = () => this.makeCopy(threadId, runId, project, signal);
      return await this.locks.run(project.path, 'read', make, signal);
    } catch (err) {
      signal.throwIfAborted();
      this.warn('copy_failed', err);
      return withoutCopy(['ENOSPC', 'EDQUOT'].includes(codeOf(err)) ? 'no_space' : 'failed');
    }
  }

  private async makeCopy(threadId: string, runId: string, project: ProjectRecord, signal: AbortSignal): Promise<ChangeRun> {
    const now = this.deps.repo.getProject(project.id);
    const problem = this.usable(threadId, project);
    if (!now || problem === 'folder_missing') return withoutCopy('folder_missing');
    if (!now.changes) return withoutCopy('folder_closed');
    if (problem) return withoutCopy(problem);
    const waiting = this.store.openSet(threadId);
    this.openSetFor(threadId, now.path);

    this.making.set(threadId, (this.making.get(threadId) ?? 0) + 1);
    const place = path.join(this.copiesDir, project.id, runId);
    let copy: ProjectCopy | null = null;
    try {
      this.store.removeTexts(Date.now() - CHANGE_LIMITS.keepDays * DAY_MS, Date.now());
      await this.leaving.get(place);
      await removeCopies(this.copiesDir, project.id, runId);
      const copied = await copyFolder({ from: now.path, to: place, signal });
      if (copied.problem) return withoutCopy(copied.problem);
      const dir = await fsp.realpath(place);
      await this.renew(this.store.openSet(threadId), { copied });
      signal.throwIfAborted();
      const made = new ProjectCopy(this.host, threadId, runId, now, dir, copied);
      const set = this.store.openSet(threadId);
      for (const file of set ? this.store.files(set.id) : []) made.lay(file);
      this.copies.set(threadId, (this.copies.get(threadId) ?? new Set()).add(made));
      copy = made;
      return made;
    } finally {
      this.making.set(threadId, this.making.get(threadId)! - 1);
      if (!copy) await removeCopies(this.copiesDir, project.id, runId).catch((err) => this.warn('copy_not_removed', err));
      if (waiting) this.tell(threadId);
      else this.tellWorking(threadId);
    }
  }

  /** Why nobody may work with a copy of this folder now. `folder_closed` comes last, because it is only about changes. */
  private usable(threadId: string, project: Pick<ProjectRecord, 'id' | 'path'>): CopyProblem | null {
    const now = this.deps.repo.getProject(project.id);
    if (!now || now.path !== project.path || projectPathProblem(now.path, this.deps.config) !== null) return 'folder_missing';
    if (this.unfinishedIn(now.path).length > 0 || this.store.setsOf(threadId).some(isUnfinished)) return 'stuck';
    const open = this.store.openSet(threadId);
    if (open && open.folderPath !== now.path && this.store.waiting(open.id) > 0) return 'failed';
    return now.changes ? null : 'folder_closed';
  }

  /** What waits for this folder, once it is `usable`. A set for another folder, of which all was left out, goes. */
  private openSetFor(threadId: string, folder: string): StoredSet | null {
    const open = this.store.openSet(threadId);
    if (!open || open.folderPath === folder) return open;
    this.deps.repo.db.transaction(() => this.throwAway(open));
    return null;
  }

  private throwAway(set: StoredSet): void {
    this.store.settle(set, 'thrown_away');
    this.store.dropSet(set.id);
  }

  private async release(copy: ProjectCopy): Promise<void> {
    const open = this.copies.get(copy.threadId);
    open?.delete(copy);
    if (open?.size === 0) this.copies.delete(copy.threadId);
    const removed = (async () => {
      const { antigravityHomeDir: homeDir } = this.deps.config.paths;
      try {
        forgetAgyFolder({ homeDir, sandboxDir: this.deps.config.sandboxDir, projectDir: copy.dir });
      } catch (err) {
        this.warn('copy_settings_not_removed', err);
      }
      try {
        await fsp.rm(copy.dir, { recursive: true, force: true, maxRetries: 3 });
        await fsp.rm(`${copy.dir}.new`, { force: true });
      } catch (err) {
        this.warn('copy_not_removed', err);
      }
    })();
    this.leaving.set(copy.dir, removed);
    await removed;
    this.leaving.delete(copy.dir);
    this.tellWorking(copy.threadId);
  }

  private isWorking(threadId: string | null): boolean {
    if (threadId === null) return false;
    return this.copies.has(threadId) || (this.making.get(threadId) ?? 0) > 0 || this.held.has(threadId);
  }

  /** False for a conversation that is gone or about to be. */
  private isThere(threadId: string): boolean {
    return !this.deps.isDeleting?.(threadId) && this.deps.repo.threadExists(threadId);
  }

  // --- The project in a workspace --------------------------------------------

  whileRead<T>(o: Parameters<WorkspaceChanges['whileRead']>[0], what: (problem: CopyProblem | null) => Promise<T>): Promise<T> {
    return this.inTurn(o, () => what(this.usable(o.threadId, o.project)));
  }

  /** As in `openRun`. What is called in it for the same folder goes on in its turn, because it would wait for itself otherwise. */
  private async inTurn<T>(
    { project: { path: folder }, signal }: Pick<Parameters<WorkspaceChanges['whileRead']>[0], 'project' | 'signal'>,
    work: () => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const now = this.reading.getStore();
    if (now?.folder === folder && !now.isOver) return work();
    for (const set of this.unfinishedIn(folder)) await untilAborted(this.recover(set.id), signal);
    const turn = { folder, isOver: false };
    const alone = () => this.reading.run(turn, work).finally(() => (turn.isOver = true));
    return this.locks.run(folder, 'read', alone, signal);
  }

  async waiting({ threadId, project, copied }: Parameters<WorkspaceChanges['waiting']>[0]): Promise<WaitingFile[]> {
    const before = this.store.openSet(threadId);
    if (before?.folderPath !== project.path) return [];
    await this.renew(before, { copied });
    this.tell(threadId);
    const set = this.store.openSet(threadId);
    return (set ? this.store.files(set.id) : [])
      // One that could not be read just now is not in the copy, so its change does not fit on top of it.
      .filter((file) => isInCopy(file) && (file.before === null || copied.files.has(file.path)))
      .map(({ path: name, before: old, after }) => ({ path: name, before: old, after }));
  }

  areInside(threadId: string, files: Parameters<WorkspaceChanges['areInside']>[1]): void {
    const set = this.store.openSet(threadId);
    if (set) this.deps.repo.db.transaction(() => this.store.setInside(set.id, files));
  }

  wentBack(threadId: string, files: Parameters<WorkspaceChanges['wentBack']>[1]): void {
    const set = this.store.openSet(threadId);
    if (set) this.deps.repo.db.transaction(() => this.store.wentBack(set.id, files));
  }

  async bringBack(o: Parameters<WorkspaceChanges['bringBack']>[0]): Promise<ChangeResult> {
    const { threadId, project, signal } = o;
    const problem = (): ChangeResult['problem'] => {
      const why = this.usable(threadId, project);
      if (why === 'stuck' || why === 'failed') return 'failed';
      return why === null && this.isThere(threadId) && o.may() ? null : 'not_allowed';
    };
    try {
      return await this.inTurn(o, async () => {
        const early = problem();
        if (early) return nothingPlaced(early);
        const judged = await judge(o.files, { folder: project.path, inside: o.inside, copiesDir: this.copiesDir, signal });
        signal.throwIfAborted();
        const { result, isSaved } = putOnCard({ db: this.deps.repo.db, store: this.store }, judged, {
          ...o,
          folder: { path: project.path, name: this.deps.repo.getProject(project.id)!.name },
          problem,
          openSet: () => this.openSetFor(threadId, project.path),
        });
        if (isSaved) this.tell(threadId);
        return result;
      });
    } catch (err) {
      signal.throwIfAborted();
      this.warn('changes_not_brought', err);
      return nothingPlaced('failed');
    }
  }

  hold(threadId: string): () => void {
    this.held.set(threadId, (this.held.get(threadId) ?? 0) + 1);
    this.tellWorking(threadId);
    let isOver = false;
    return () => {
      if (isOver) return;
      isOver = true;
      const others = this.held.get(threadId)! - 1;
      if (others > 0) this.held.set(threadId, others);
      else this.held.delete(threadId);
      this.tellWorking(threadId);
    };
  }

  // --- What the owner sees ---------------------------------------------------

  list(threadId: string): ChangeSet[] {
    return this.store.setsOf(threadId).map((set) => this.view(set));
  }

  private view(set: StoredSet): ChangeSet {
    const moves = this.store.moves(set.id);
    const writing = this.locks.isWriting(set.folderPath);
    // Without a note when even that could not be saved.
    const note = set.note ?? (isUnfinished(set) && !writing ? { what: 'stuck' as const, files: [] } : null);
    return {
      id: set.id,
      number: set.number,
      runId: set.runId,
      folder: set.folderName,
      status: set.status,
      blocked: this.blocked(set, writing),
      canUndo: set.status === 'applied' && set.textsRemovedAt === null,
      note: isUnfinished(set) && writing ? null : note,
      notCopied: set.notCopied,
      files: this.store.infos(set.id).map((file) => ({
        ...viewOf(file),
        movedWith: moves.find((m) => m.from === file.path)?.to ?? moves.find((m) => m.to === file.path)?.from ?? null,
      })),
      ...(set.workspace ? { workspace: set.workspace } : {}),
      createdAt: set.createdAt,
      decidedAt: set.decidedAt,
    };
  }

  private blocked(set: StoredSet, writing: boolean): ChangeSet['blocked'] {
    if (set.status === 'undone') return null;
    if (writing) return 'writing';
    if (!isUnfinished(set) && this.isWorking(set.threadId)) return 'working';
    const project = this.projectAt(set.folderPath);
    if (!project) return 'folder_missing';
    return set.status === 'open' && !project.changes ? 'folder_closed' : null;
  }

  listApplied(): AppliedSet[] {
    return this.store.written().map((set) => ({
      number: set.number,
      id: set.id,
      folderName: set.folderName,
      folderPath: set.folderPath,
      conversation: set.conversation,
      status: set.status,
      files: set.files,
      canUndo: set.status === 'applied' && set.textsRemovedAt === null,
      decidedAt: set.decidedAt ?? set.createdAt,
    }));
  }

  /** How many files wait for the owner because of this run. */
  waitingFrom(threadId: string, runId: string): number {
    const set = this.store.openSet(threadId);
    return set?.runId === runId ? this.store.waiting(set.id) : 0;
  }

  rows(setId: string, file: string, from: number): ChangeRows {
    const set = this.need(setId);
    const row = this.store.file(setId, file);
    if (!row) throw refuse('NOT_FOUND', 'This file is not among the changes any more.');
    if (set.textsRemovedAt !== null) {
      throw refuse('NOT_FOUND', `The texts of these changes were removed after ${CHANGE_LIMITS.keepDays} days.`);
    }
    return { digest: row.digest, ...rowsOf(row.before, row.after, from, CHANGE_LIMITS.rows) };
  }

  look(setId: string, { path: file, digest, keep }: LookAtChange): ChangeSet {
    const next = this.deps.repo.db.transaction(() => {
      const set = this.need(setId);
      const row = this.store.file(setId, file);
      if (set.status !== 'open' || row?.digest !== digest) throw outdated([{ path: file, why: 'changed_since' }]);
      if (keep && row.state === 'clash') throw outdated([{ path: file, why: row.problem ?? 'changed_since' }]);
      const looked: StoredFile = { ...row, seenDigest: digest, leftOut: !keep };
      this.store.saveFile(setId, looked);
      // Agents that are at work go on with what the owner wants.
      if (row.leftOut === keep) for (const copy of this.copies.get(set.threadId ?? '') ?? []) copy.show(looked);
      return set;
    });
    this.tell(next.threadId);
    return this.view(this.need(setId));
  }

  discard(setId: string): ChangeSet[] {
    const set = this.need(setId);
    if (isUnfinished(set)) throw this.notFinished(set);
    if (set.status !== 'open') throw outdated([], 'These changes do not wait any more.');
    this.deps.repo.db.transaction(() => {
      const files = this.store.files(setId);
      this.throwAway(set);
      for (const copy of this.copies.get(set.threadId ?? '') ?? []) {
        for (const file of files) copy.show({ ...file, leftOut: true });
      }
    });
    this.tell(set.threadId);
    return this.listFor(set);
  }

  // --- Writing to the folder -------------------------------------------------

  async apply(setId: string, wanted: ApplyChangesBody['files']): Promise<ChangeSet[]> {
    this.assertNobodyWorks(this.need(setId));
    return this.writing(this.need(setId), async (set) => {
      if (set.status === 'applied') {
        const digests = new Map(this.store.infos(setId).map((file) => [file.path, file.digest]));
        const others = wanted.filter((file) => digests.get(file.path) !== file.digest);
        // The same request once more.
        if (others.length === 0) return;
        throw outdated(others.map((file) => ({ path: file.path, why: 'changed_since' })));
      }
      if (isUnfinished(set)) throw this.notFinished(set);
      if (set.status !== 'open') throw outdated([], 'These changes were put back already.');
      this.assertMayWrite(set);
      const files = await this.assertFits(set, this.chosen(setId, wanted));
      const job: SwapJob = {
        folder: set.folderPath, setId, direction: 'apply', steps: files, madeFolders: [], plainDisk: false,
      };
      const madeFolders = await this.prepare(set, job);
      this.save(() => {
        const now = this.store.set(setId);
        if (now?.status !== 'open') throw gone();
        this.assertMayWrite(now);
        this.chosen(setId, wanted);
        this.beginApply(now, files, madeFolders);
      });
      this.tell(set.threadId);
      await this.write({ ...job, madeFolders });
    });
  }

  async undo(setId: string): Promise<ChangeSet[]> {
    this.assertNobodyWorks(this.need(setId));
    return this.writing(this.need(setId), async (set) => {
      if (set.status === 'undone') return;
      if (isUnfinished(set)) throw this.notFinished(set);
      if (set.status !== 'applied') throw outdated([], 'These changes were not applied.');
      if (set.textsRemovedAt !== null) {
        throw outdated([], `This can only be undone for ${CHANGE_LIMITS.keepDays} days.`);
      }
      this.assertMayWrite(set);
      const reals = await this.readAll(set.folderPath, this.store.files(setId), { written: true });
      const files = asTheyAre(reals);
      const changed: FileProblem[] = [];
      for (const [file, real] of reals) {
        if (real.found === 'refused') changed.push({ path: file.path, why: real.why });
        else if ((real.found === 'text' ? real.text : null) !== file.after) changed.push({ path: file.path, why: 'changed_since' });
      }
      this.assertMayWrite(set);
      if (changed.length > 0) throw outdated(changed, 'Some files were changed after that.');
      const job: SwapJob = {
        folder: set.folderPath, setId, direction: 'undo', steps: files, madeFolders: set.madeFolders, plainDisk: false,
      };
      const madeFolders = [...new Set([...set.madeFolders, ...(await this.prepare(set, job))])].sort();
      this.save(() => {
        const now = this.store.set(setId);
        if (now?.status !== 'applied') throw gone();
        this.assertMayWrite(now);
        this.store.saveSet({ ...now, status: 'undoing', madeFolders, plainDisk: false, note: null });
        this.saveModes(setId, files);
      });
      this.tell(set.threadId);
      await this.write({ ...job, madeFolders });
    });
  }

  /** Does `work` while nobody else copies or writes the folder, with the set as it is then. */
  private writing(set: StoredSet, work: (set: StoredSet) => Promise<void>): Promise<ChangeSet[]> {
    return this.locks
      .run(set.folderPath, 'write', () => work(this.need(set.id)))
      .finally(() => this.tell(set.threadId))
      .then(() => this.listFor(set));
  }

  /** Exactly these versions, looked at by the owner. */
  private chosen(setId: string, wanted: ApplyChangesBody['files']): StoredFile[] {
    const rows = new Map(this.store.files(setId).map((file) => [file.path, file]));
    const files = new Map<string, StoredFile>();
    const wrong: FileProblem[] = [];
    for (const { path: name, digest } of wanted) {
      const row = rows.get(name);
      if (!row || row.digest !== digest || row.leftOut) wrong.push({ path: name, why: 'changed_since' });
      else if (row.state === 'clash') wrong.push({ path: name, why: row.problem ?? 'changed_since' });
      else if (row.seenDigest !== digest) wrong.push({ path: name, why: 'not_seen' });
      else files.set(name, row);
    }
    if (wrong.length > 0) throw outdated(wrong);
    return [...files.values()];
  }

  /**
   * Looks at the rules and the real files. When something is in the way, the waiting changes are
   * renewed first. Returns the files as they are to be written.
   */
  private async assertFits(set: StoredSet, files: readonly StoredFile[]): Promise<StoredFile[]> {
    const wrong: FileProblem[] = [];
    const lists = new Map<string, Promise<string[]>>();
    const added = new Map<string, string>();
    for (const { path: name, before, after } of files) {
      const twin = before === null ? added.get(sameName(name)) : undefined;
      if (before === null) added.set(sameName(name), name);
      const why =
        (await placeProblem(set.folderPath, name, before === null, lists)) ??
        (after === null ? null : textProblem(after, this.copiesDir)) ??
        (twin === undefined ? null : 'same_name');
      if (why) wrong.push({ path: name, why });
    }
    if (wrong.length > 0) {
      this.deps.repo.db.transaction(() => {
        for (const { path: name, why } of wrong) {
          const row = this.store.file(set.id, name);
          if (row) this.store.saveFile(set.id, asClash(row, why));
        }
      });
      throw outdated(wrong);
    }

    const reals = await this.readAll(set.folderPath, files);
    const different = [...reals].filter(
      ([file, real]) => real.found === 'refused' || (real.found === 'text' ? real.text : null) !== file.before,
    );
    // With its disk gone, no file can be read. That says nothing about the changes.
    this.assertMayWrite(set);
    if (different.length === 0) return asTheyAre(reals);
    const lasting = different.filter(([, real]) => real.found !== 'refused' || !passing(real.why));
    this.saveRenewed(set.id, new Map(lasting.map(([file, real]) => [file.path, real])));
    throw outdated(different.map(([file, real]) => this.nowOf(set.id, file.path, real)));
  }

  /** What to tell about a file that was not as expected, once the change is renewed. */
  private nowOf(setId: string, name: string, real: RealFile): FileProblem {
    if (real.found === 'refused') return { path: name, why: real.why };
    const row = this.store.file(setId, name);
    return { path: name, why: row?.state === 'clash' && row.problem ? row.problem : 'changed_since' };
  }

  /** The folders to be made, once it is known that everything fits on the disk. */
  private async prepare(set: StoredSet, job: SwapJob): Promise<string[]> {
    let made: string[];
    let fits: boolean;
    try {
      [made, fits] = [await foldersToMake(job), await hasSpace(job)];
    } catch (err) {
      this.warn('changes_not_prepared', err);
      throw refuse('CHANGES_CLOSED', `“${set.folderName}” cannot be read right now.`);
    }
    if (!fits) throw refuse('CHANGES_CLOSED', `There is not enough room on the disk of “${set.folderName}”.`);
    return made;
  }

  private saveModes(setId: string, files: readonly StoredFile[]): void {
    for (const { path: name, mode } of files) this.store.saveMode(setId, name, mode);
  }

  /** From here on the set holds only the files that are written. The others wait in a set of their own. */
  private beginApply(set: StoredSet, files: readonly StoredFile[], madeFolders: string[]): void {
    this.store.saveSet({ ...set, status: 'applying', madeFolders, plainDisk: false, note: null, decidedAt: Date.now() });
    this.saveModes(set.id, files);
    const chosen = new Set(files.map((file) => file.path));
    const others = this.store.infos(set.id).filter((file) => !chosen.has(file.path));
    if (others.length === 0) return;
    const rest = this.store.createSet({ ...set, now: Date.now() });
    for (const { path: name } of others) this.store.moveFile(set.id, rest, name);
  }

  /** Writes a saved job. Afterwards it is done and saved as done, or everything is as it was before. */
  private async write(job: SwapJob): Promise<void> {
    const { db } = this.deps.repo;
    let plainDisk = false;
    const savePlainDisk = (): void => {
      db.durably(() => this.store.saveSet({ ...this.need(job.setId), plainDisk: true }));
      plainDisk = true;
    };
    let failure: SwapFailed;
    try {
      await swapFiles(job, savePlainDisk);
      try {
        db.durably(() => this.finish(job));
        return;
      } catch (err) {
        // Without a record that it is done, a later start would take it back without a word.
        await takeBack({ ...job, plainDisk }).catch((again) => {
          throw new SwapFailed([], false, again);
        });
        throw new SwapFailed([], true, err);
      }
    } catch (err) {
      failure = err instanceof SwapFailed ? err : new SwapFailed([], false, err);
    }
    this.warn('changes_not_written', failure.cause ?? failure);
    let isBack = failure.putBack;
    if (isBack) {
      try {
        db.durably(() => this.backToBefore(job.setId, null));
      } catch (err) {
        this.warn('changes_not_reset', err);
        isBack = false;
      }
    }
    if (!isBack) {
      // Not an error for the page: the set itself says that it is stuck.
      this.markStuck(job.setId);
      return;
    }
    const { direction, folder, setId } = job;
    const names = new Set(failure.files.map((file) => file.path));
    if (direction === 'apply' && names.size > 0) {
      const files = this.store.files(setId).filter((file) => names.has(file.path));
      const reals = [...(await this.readAll(folder, files))].filter(([, r]) => r.found !== 'refused' || !passing(r.why));
      this.saveRenewed(setId, new Map(reals.map(([file, real]) => [file.path, real])));
    }
    if (failure.files.length > 0) throw outdated(failure.files);
    throw refuse('CHANGES_CLOSED', 'The files could not be saved. The disk may be full.');
  }

  private finish({ setId, direction }: SwapJob): void {
    const set = this.need(setId);
    this.store.saveSet({ ...set, status: direction === 'apply' ? 'applied' : 'undone', note: null, decidedAt: Date.now() });
    this.store.settle(set, direction === 'apply' ? 'applied' : 'undone');
    const rest = direction === 'apply' && set.threadId ? this.store.openSet(set.threadId) : null;
    // Nothing in it waits for the owner any more.
    if (rest && this.store.waiting(rest.id) === 0) this.throwAway(rest);
  }

  /** The files are as they were before. The set follows, together with what had moved to a set of its own. */
  private backToBefore(setId: string, note: ChangeSet['note']): void {
    const set = this.store.set(setId);
    if (!set || !isUnfinished(set)) return;
    if (set.status === 'undoing') {
      this.store.saveSet({ ...set, status: 'applied', note });
      return;
    }
    if (set.threadId === null) {
      this.store.dropSet(setId);
      return;
    }
    const rest = this.store.openSet(set.threadId);
    if (rest) {
      if (rest.folderPath !== set.folderPath) throw new Error('Changes to another folder wait in this conversation.');
      this.store.moveAll(rest.id, setId);
      this.store.dropSet(rest.id);
    }
    this.store.saveSet({ ...set, status: 'open', madeFolders: [], plainDisk: false, note, decidedAt: null });
  }

  // --- After an interruption -------------------------------------------------

  async recover(setId?: string): Promise<void> {
    try {
      if (setId === undefined) {
        // First, because a run may start as soon as the folders are free.
        await removeCopies(this.copiesDir).catch((err) => this.warn('copies_not_removed', err));
        this.store.removeTexts(Date.now() - CHANGE_LIMITS.keepDays * DAY_MS, Date.now());
      }
      const one = setId === undefined ? null : this.store.set(setId);
      const sets = setId === undefined ? this.store.unfinished() : one && isUnfinished(one) ? [one] : [];
      await Promise.all(sets.map((set) => this.putBack(set)));
    } catch (err) {
      this.warn('changes_recovery_failed', err);
    }
  }

  private async putBack({ id, folderPath, threadId }: StoredSet): Promise<void> {
    try {
      await this.locks.run(folderPath, 'write', async () => {
        const set = this.store.set(id);
        if (!set || !isUnfinished(set)) return;
        try {
          const left = await takeBack({
            folder: set.folderPath,
            setId: id,
            direction: set.status === 'applying' ? 'apply' : 'undo',
            steps: this.store.files(id),
            madeFolders: set.madeFolders,
            plainDisk: set.plainDisk,
          });
          const note = { what: 'put_back' as const, files: left.map((file) => file.path) };
          this.deps.repo.db.durably(() => this.backToBefore(id, note));
          this.deps.logger.info('changes_put_back', { setId: id, otherFiles: left.length });
        } catch (err) {
          this.warn('changes_stuck', err);
          this.markStuck(id);
        }
      });
    } finally {
      this.tell(threadId);
    }
  }

  private markStuck(setId: string): void {
    try {
      const set = this.store.set(setId);
      if (set && isUnfinished(set)) this.store.saveSet({ ...set, note: { what: 'stuck', files: [] } });
    } catch (err) {
      this.warn('changes_note_not_saved', err);
    }
  }

  giveUp(setId: string): FileProblem[] {
    const files = this.deps.repo.db.transaction(() => {
      const set = this.need(setId);
      if (!isUnfinished(set)) throw outdated([], 'These changes are not stuck.');
      if (set.note?.what !== 'stuck' || this.locks.isWriting(set.folderPath)) throw this.notFinished(set);
      const names = this.store.infos(setId).map((file) => file.path);
      this.backToBefore(setId, { what: 'given_up', files: names });
      return names.map((name): FileProblem => ({ path: name, why: 'changed_since' }));
    });
    this.tell(this.store.set(setId)?.threadId ?? null);
    return files;
  }

  /** For the end of the app: whatever is being written gets the time to finish. */
  noWriters(): Promise<void> {
    return this.locks.noWriters();
  }

  // --- What the owner has to decide first ------------------------------------

  assertMayDelete(threadId: string): void {
    const set = this.store.setsOf(threadId).find(isUnfinished);
    if (set) throw this.notFinished(set);
  }

  assertMayUse(threadId: string, project: ProjectRecord): void {
    const other = this.store
      .setsOf(threadId)
      .find((set) => set.folderPath !== project.path && (isUnfinished(set) || (set.status === 'open' && this.store.waiting(set.id) > 0)));
    if (!other) return;
    if (isUnfinished(other)) throw this.notFinished(other);
    throw refuse('CHANGES_WAITING', `Changes to “${other.folderName}” are still waiting. Apply them or throw them away first.`);
  }

  private assertNobodyWorks(set: StoredSet): void {
    if (this.isWorking(set.threadId)) throw refuse('RUN_CONFLICT', 'Agents are still working in this conversation.');
  }

  /** Asked again right before the first file is touched. A deletion that has begun stays possible that way. */
  private assertMayWrite(set: StoredSet): void {
    if (set.threadId !== null && !this.isThere(set.threadId)) throw gone();
    this.assertNobodyWorks(set);
    const project = this.projectAt(set.folderPath);
    if (!project) throw refuse('CHANGES_CLOSED', `“${set.folderName}” was not found on the Mac.`);
    if (set.status === 'open' && !project.changes) {
      throw refuse('CHANGES_CLOSED', `“${set.folderName}” is closed for changes. Allow it on the Mac.`);
    }
    const stuck = this.unfinishedIn(set.folderPath).find((other) => other.id !== set.id);
    if (stuck) throw this.notFinished(stuck);
  }

  private notFinished(set: StoredSet): AppError {
    if (this.locks.isWriting(set.folderPath) && set.note === null) {
      return refuse('CHANGES_WAITING', `Files are being written to “${set.folderName}” right now. Wait a moment.`);
    }
    const title = set.threadId === null ? undefined : this.deps.repo.getThread(set.threadId)?.title;
    const where = title ? ` in the conversation “${title.slice(0, 80)}”` : '';
    return refuse('CHANGES_WAITING', `The Mac stopped while it wrote files to “${set.folderName}”. Tap Try again${where} first.`);
  }

  // --- Small things ----------------------------------------------------------

  private need(setId: string): StoredSet {
    const set = this.store.set(setId);
    if (!set) throw gone();
    return set;
  }

  private listFor(set: StoredSet): ChangeSet[] {
    return set.threadId === null ? [] : this.list(set.threadId);
  }

  private projectAt(folder: string): ProjectRecord | null {
    const project = this.deps.repo.listProjects().find((p) => p.path === folder);
    return project && projectPathProblem(folder, this.deps.config) === null ? project : null;
  }

  private unfinishedIn(folder: string): StoredSet[] {
    return this.store.unfinished().filter((set) => foldersOverlap(set.folderPath, folder));
  }

  private async readAll(
    folder: string,
    files: readonly StoredFile[],
    o?: Parameters<typeof readRealFile>[2],
  ): Promise<Map<StoredFile, RealFile>> {
    const reals = new Map<StoredFile, RealFile>();
    await inParallel(files, READ_AT_ONCE, async (file) => {
      reals.set(file, await readRealFile(folder, file.path, o));
    });
    return new Map(files.map((file) => [file, reals.get(file)!]));
  }

  /** Compares all waiting changes with the folder that was just copied. */
  private async renew(set: StoredSet | null, { copied }: { copied: Pick<CopyResult, 'files' | 'notCopied'> }): Promise<void> {
    if (!set) return;
    const reals = [...(await this.readAll(set.folderPath, this.store.files(set.id)))];
    const lasting = reals.filter(([, real]) => real.found !== 'refused' || !passing(real.why));
    this.saveRenewed(set.id, new Map(lasting.map(([file, real]) => [file.path, real])), copied);
  }

  private saveRenewed(
    setId: string,
    reals: ReadonlyMap<string, RealFile>,
    copied?: Pick<CopyResult, 'files' | 'notCopied'>,
  ): void {
    this.deps.repo.db.transaction(() => {
      for (const file of this.store.files(setId)) {
        const real = reals.get(file.path);
        if (!real) continue;
        const next = renewed(file, real, (name, joined) => {
          const why =
            joined === null ? (copied ? pathProblem(name, copied) : nameProblem(name)) : textProblem(joined, this.copiesDir);
          // It could not be opened while the folder was copied, and now it could.
          return why && passing(why) ? null : why;
        });
        if (next) this.store.saveFile(setId, next);
        else this.store.dropFile(setId, file.path);
      }
      if (this.store.set(setId) && this.store.infos(setId).length === 0) this.store.dropSet(setId);
    });
  }

  /** One transaction that is on the disk when it returns. Nothing has been changed when it fails. */
  private save(work: () => void): void {
    try {
      this.deps.repo.db.durably(work);
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.warn('changes_not_saved', err);
      throw refuse('INTERNAL_ERROR', 'The Mac could not save this. Its disk may be full.');
    }
  }

  private tell(threadId: string | null): void {
    if (threadId === null) return;
    try {
      const set = this.store.openSet(threadId);
      this.deps.publish({ threadId, type: 'changes.updated', payload: { files: set ? this.store.waiting(set.id) : 0 } });
    } catch (err) {
      this.warn('changes_not_announced', err);
    }
  }

  /** Agents begin or end work on a copy. That matters to a page only when it shows changes. */
  private tellWorking(threadId: string): void {
    if (!this.deps.repo.db.isClosed && this.store.setsOf(threadId).length > 0) this.tell(threadId);
  }

  /** Never with the name of a file: only the kind of the problem. */
  private warn(what: string, err: unknown): void {
    this.deps.logger.warn(what, { error: codeOf(err) || (err instanceof Error ? err.name : 'unknown') });
  }
}

function withoutCopy(problem: CopyProblem): ChangeRun {
  return { ...NO_COPY, problem };
}

/**
 * The files with the permissions they have now. The owner may have changed those since the change was
 * suggested, and a file that is gone after this is made again with what is saved here.
 */
function asTheyAre(reals: ReadonlyMap<StoredFile, RealFile>): StoredFile[] {
  return [...reals].map(([file, real]) => (real.found === 'text' ? { ...file, mode: real.mode } : file));
}

function viewOf(file: StoredFileInfo): Omit<ChangedFile, 'movedWith'> {
  const { path: name, kind, added, removed, digest, leftOut, state, problem, marks, by } = file;
  return {
    path: name,
    kind,
    added,
    removed,
    digest,
    seen: file.seenDigest === digest,
    leftOut,
    state,
    problem,
    marks,
    by,
    checkedBy: file.checks.filter((check) => check.digest === digest).map((check) => check.agent),
    findings: file.findings.map(({ agent, problem: found, digest: version, solvedBy }) => ({
      agent,
      problem: found,
      state: solvedBy ? 'solved' : version === digest ? 'open' : 'changed',
      solvedBy,
    })),
  };
}
