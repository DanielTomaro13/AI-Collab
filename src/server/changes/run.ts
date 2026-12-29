import fs from 'node:fs';
import path from 'node:path';
import type { ToolActivity } from '../../shared/access.js';
import { CHANGE_LIMITS, type FileProblem, type FileRef } from '../../shared/changes.js';
import { TURN_MARKS } from '../../shared/file-name.js';
import type { ProviderId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';
import type { ProjectRecord } from '../db/repo.js';
import { changeRulesFor, createBlockFilter, newMark, parseBlocks } from './blocks.js';
import { shortList } from './copy.js';
import { diffText, digestOf } from './lines.js';
import { buildFollowUp, buildMaterial, canTryAgain } from './material.js';
import { placeBlocks } from './place.js';
import { fileMeant, filesNamed, mayName, pathProblem, textProblem } from './rules.js';
import type { ChangeStore, StoredFile, StoredSet } from './store.js';
import type {
  Block,
  ChangedSoFar,
  ChangeResult,
  ChangeRun,
  ChangeTurn,
  CopyResult,
  Material,
  MaterialRequest,
  Placed,
  PlacedFile,
} from './types.js';
import { isInCopy, versionOf } from './versions.js';

type TurnOptions = Parameters<ChangeRun['startTurn']>[0];

/** What a copy needs from the service it belongs to. */
export interface CopyHost {
  db: DbClient;
  store: ChangeStore;
  copiesDir: string;
  /** False when nothing may be added to this conversation any more. */
  isThere(threadId: string): boolean;
  /** The set has changed. */
  changed(threadId: string): void;
  /** Notes for the log what went wrong. */
  trouble(what: string, err: unknown): void;
  /** The copy is no longer used. Deletes it. */
  release(copy: ProjectCopy): Promise<void>;
}

/** Counts names as one when they differ only in how accents are stored. */
const keyOf = (name: string): string => name.normalize('NFC');

const bytesOf = ({ before, after }: Pick<StoredFile, 'before' | 'after'>): number =>
  Math.max(Buffer.byteLength(before ?? ''), Buffer.byteLength(after ?? ''));

/** The copy of one run, with the changes that wait in its conversation. */
export class ProjectCopy implements ChangeRun {
  readonly problem = null;
  private readonly real: Pick<CopyResult, 'files' | 'notCopied'>;
  /** The files that are in the copy now, under the names they really have. */
  private readonly names = new Map<string, string>();
  private readonly touched = new Map<string, { at: number; messageId: string }>();
  private readonly maxChars = new Map<ProviderId, number>();
  private clock = 0;
  private closing: Promise<void> | null = null;

  constructor(
    private readonly host: CopyHost,
    readonly threadId: string,
    private readonly runId: string,
    private readonly project: ProjectRecord,
    readonly dir: string,
    copied: CopyResult,
  ) {
    this.real = { files: new Map(copied.files), notCopied: copied.notCopied };
    for (const file of copied.files.keys()) this.names.set(keyOf(file), file);
  }

  get now(): number {
    return this.clock;
  }

  trouble(err: unknown): void {
    this.host.trouble('changes_not_placed', err);
  }

  // --- The files of the copy -------------------------------------------------

  read(name: string): { path: string; text: string } | null {
    const file = this.names.get(keyOf(name));
    if (file === undefined) return null;
    try {
      return { path: file, text: fs.readFileSync(path.join(this.dir, file), 'utf8') };
    } catch {
      return null;
    }
  }

  /** Brings one file of the copy to this text; null when there is to be none. Agents may read meanwhile. */
  put(file: string, text: string | null): void {
    const target = path.join(this.dir, file);
    if (text === null) {
      fs.rmSync(target, { force: true });
      this.names.delete(keyOf(file));
      return;
    }
    const temporary = `${this.dir}.new`;
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.renameSync(temporary, target);
    this.names.set(keyOf(file), file);
  }

  /** Shows the agents the owner's version of a file that is left out, or their own again. */
  show(file: StoredFile): void {
    // After a clash the copy has the owner's version already, and `before` is an older one.
    if (this.closing || file.state === 'clash' || !fs.existsSync(this.dir)) return;
    this.put(file.path, isInCopy(file) ? file.after : file.before);
  }

  /** Puts a waiting change on top of the files that were copied. */
  lay(file: StoredFile): void {
    if (!isInCopy(file)) return;
    this.put(file.path, file.after);
    if (file.before === null) this.real.files.set(file.path, { mode: 0o644 });
  }

  changedSince(file: string, at: number, messageId: string): boolean {
    const last = this.touched.get(keyOf(file));
    return last !== undefined && last.at > at && last.messageId !== messageId;
  }

  /** Also of an empty folder, which is not in any list of files. */
  private isFolder(name: string): boolean {
    return !this.names.has(keyOf(name)) && fs.existsSync(path.join(this.dir, name));
  }

  place(blocks: readonly Block[], since: number, messageId: string): Placed {
    return placeBlocks(blocks, {
      read: (name) => this.read(name),
      problemOf: (name, text) =>
        pathProblem(name, this.real) ??
        (this.isFolder(name) ? 'not_a_file' : text === null ? null : textProblem(text, this.host.copiesDir)),
      changedSince: (name) => this.changedSince(name, since, messageId),
    });
  }

  // --- What the engine asks for ----------------------------------------------

  private waiting(): StoredFile[] {
    const set = this.host.store.openSet(this.threadId);
    return set ? this.host.store.files(set.id).filter(isInCopy) : [];
  }

  changed(): ChangedSoFar[] {
    return this.waiting().map((file) => soFar(file));
  }

  material(o: MaterialRequest): Material {
    this.maxChars.set(o.agent, o.maxChars);
    if (this.closing) return { text: '', whole: [] };
    return buildMaterial({
      ...o,
      changed: this.waiting().map((file) => ({ ...soFar(file), before: file.before, after: file.after })),
      files: [...this.names.values()].sort(),
      read: (name) => this.read(name)?.text ?? null,
      diffText,
      digestOf,
    });
  }

  /** How much text one prompt of this agent can take, as it was asked for last. */
  roomFor(agent: ProviderId): number {
    return Math.min(this.maxChars.get(agent) ?? CHANGE_LIMITS.materialChars, CHANGE_LIMITS.materialChars);
  }

  startTurn(o: TurnOptions): ChangeTurn {
    return new CopyTurn(this, o);
  }

  fileMeant(written: string): string | null {
    return this.meant(written, this.waiting());
  }

  private meant(written: string, changed: readonly StoredFile[]): string | null {
    const { name, path: folder } = this.project;
    return fileMeant(written, {
      changed: changed.map((file) => file.path),
      inCopy: (file) => this.names.get(keyOf(file)) ?? null,
      folders: [this.dir, folder, path.basename(folder), name],
    });
  }

  recordCheck({ agent, whole, found, solved, foundMore = [] }: Parameters<ChangeRun['recordCheck']>[0]): void {
    const { db, store } = this.host;
    const read = new Map<string, FileRef>(whole.map((ref) => [keyOf(ref.path), ref]));
    const saved = db.transaction(() => {
      const set = store.openSet(this.threadId);
      const files = set ? store.files(set.id) : [];
      const problems = found
        .map(({ path: name, problem }) => ({ name: this.meant(name, files), problem: problem.replace(TURN_MARKS, '').trim() }))
        .filter(({ problem }) => problem !== '');
      const solvedNames = new Set(solved.map((name) => this.meant(name, files)));
      const paths = files.map((file) => file.path);
      // What is wrong in no changed file could come from any of them, so no file counts as good.
      const unplaced =
        foundMore.some((sentence) => filesNamed(sentence, paths).length === 0) ||
        problems.some(({ name }) => name === null || !paths.includes(name));
      let any = false;
      for (const file of files) {
        const mine = problems.filter(({ name }) => name === file.path);
        const digest = read.get(keyOf(file.path))?.digest;
        // Nobody can say that his own work is good, or a version that he did not get whole.
        const counts = digest !== undefined && file.by.every((by) => by.agent !== agent);
        const next = { ...file, checks: [...file.checks], findings: file.findings.map((f) => ({ ...f })) };
        const version = digest ?? file.digest;
        const good = !unplaced && mine.length === 0 && !foundMore.some((sentence) => mayName(sentence, file.path));
        if (!good) next.checks = next.checks.filter((c) => c.agent !== agent || c.digest !== version);
        for (const { problem } of mine) {
          const known = next.findings.find((f) => f.agent === agent && f.problem === problem);
          if (known) Object.assign(known, { digest: version, solvedBy: null });
          else next.findings.push({ agent, problem, digest: version, solvedBy: null });
        }
        if (counts && good && !next.checks.some((c) => c.agent === agent && c.digest === digest)) {
          next.checks.push({ agent, digest });
        }
        if (counts && digest === file.digest && solvedNames.has(file.path)) {
          // Only what was found in an earlier version can be solved by this one.
          for (const f of next.findings) if (f.digest !== digest) f.solvedBy ??= agent;
        }
        if (JSON.stringify([next.checks, next.findings]) === JSON.stringify([file.checks, file.findings])) continue;
        store.saveFile(set!.id, next);
        any = true;
      }
      return any;
    });
    if (saved) this.host.changed(this.threadId);
  }

  close(): Promise<void> {
    return (this.closing ??= this.host.release(this));
  }

  // --- Placing ---------------------------------------------------------------

  /** Places the blocks of one message against the copy as it is now: rows and files, all or none. */
  commit(o: TurnOptions, blocks: readonly Block[], since: number): Omit<ChangeResult, 'activity'> {
    const { db, store } = this.host;
    const nothing = (problem: ChangeResult['problem'], failed: FileProblem[] = []) => ({ changed: [], failed, problem });
    if (this.closing || !o.may() || !this.host.isThere(this.threadId) || !fs.existsSync(this.dir)) {
      return nothing('not_allowed');
    }
    const set = store.openSet(this.threadId);
    if (set && set.folderPath !== this.project.path) return nothing('failed');
    const rows = new Map(set ? store.files(set.id).map((file) => [file.path, file]) : []);
    const placed = this.place(blocks, since, o.messageId);
    const failed: FileProblem[] = placed.failed.map(({ path: name, why }) => ({ path: name, why }));
    const files: PlacedFile[] = [];
    for (const file of placed.files) {
      const known = rows.get(file.path);
      // Another run of this conversation has changed the file, and this copy does not have that.
      if (known && isInCopy(known) && known.after !== file.before) {
        failed.push({ path: file.path, why: 'other_change' });
        continue;
      }
      const next = this.rowFor(file, known, o);
      if (next) rows.set(file.path, next);
      else rows.delete(file.path);
      files.push(file);
    }
    if (files.length === 0) return nothing(null, failed);
    const waiting = [...rows.values()].filter((file) => !file.leftOut);
    if (
      waiting.length > CHANGE_LIMITS.files ||
      waiting.reduce((sum, file) => sum + bytesOf(file), 0) > CHANGE_LIMITS.textBytes
    ) {
      return nothing('too_many');
    }

    const earlier = files.map((file) => ({ path: file.path, text: file.before }));
    const put: typeof earlier = [];
    try {
      db.transaction(() => {
        this.saveRows(set, files.map((file) => ({ path: file.path, row: rows.get(file.path) ?? null })), rows.size === 0);
        for (const [i, file] of files.entries()) {
          put.push(earlier[i]!);
          this.put(file.path, file.after);
        }
      });
    } catch (err) {
      for (const file of put) {
        try {
          this.put(file.path, file.text);
        } catch {
          // This copy is of no more use for this file, but the saved changes are as before.
        }
      }
      throw err;
    }
    this.clock += 1;
    for (const { path: file, before, after } of files) {
      this.touched.set(keyOf(file), { at: this.clock, messageId: o.messageId });
      if (before === null && after !== null) this.real.files.set(file, { mode: 0o644 });
    }
    this.host.changed(this.threadId);
    return { changed: files.map((file) => file.path), failed, problem: null };
  }

  /** Null when the file is again as it is in the folder. */
  private rowFor({ path: file, before, after, about }: PlacedFile, known: StoredFile | undefined, o: TurnOptions): StoredFile | null {
    // What the owner left out, and what could not be joined, is not in the copy: this starts anew.
    const goesOn = known !== undefined && isInCopy(known);
    const old = goesOn ? known.before : before;
    if (after === old) return null;
    const mode = goesOn ? known.mode : old === null ? null : (this.real.files.get(file)?.mode ?? null);
    const others = goesOn ? known.by.filter((by) => by.agent !== o.agent) : [];
    const mine = goesOn ? known.by.find((by) => by.agent === o.agent) : undefined;
    return {
      ...versionOf(file, old, after, mode),
      seenDigest: goesOn ? known.seenDigest : null,
      leftOut: false,
      state: goesOn ? known.state : 'ok',
      problem: null,
      by: [...others, { agent: o.agent, about: about || (mine?.about ?? ''), messageId: o.messageId }],
      checks: goesOn ? known.checks : [],
      findings: known?.findings ?? [],
    };
  }

  private saveRows(set: StoredSet | null, changes: ReadonlyArray<{ path: string; row: StoredFile | null }>, empty: boolean): void {
    const { store } = this.host;
    if (empty) {
      if (set) store.dropSet(set.id);
      return;
    }
    const notCopied = shortList(this.real.notCopied);
    const { threadId, runId, project } = this;
    const id =
      set?.id ??
      store.createSet({ threadId, runId, folderPath: project.path, folderName: project.name, notCopied, now: Date.now() });
    if (set) store.saveSet({ ...set, runId, notCopied, note: null });
    for (const { path: file, row } of changes) {
      if (row) store.saveFile(id, row);
      else store.dropFile(id, file);
    }
  }
}

function soFar({ path: file, kind, by, findings, digest }: StoredFile): ChangedSoFar {
  return {
    path: file,
    kind,
    by: by.map(({ agent, messageId }) => ({ agent, messageId })),
    findings: findings
      .filter((f) => f.solvedBy === null)
      .map(({ agent, problem, digest: found }) => ({ agent, problem, ...(found === digest ? {} : { earlier: true }) })),
  };
}

/** One message of one agent. Collects blocks that fit over its rounds. */
class CopyTurn implements ChangeTurn {
  readonly rules: string;
  private readonly mark = newMark();
  private readonly since: number;
  private filter = createBlockFilter(this.mark);
  private blocks: Block[] = [];
  /** What does not fit so far, by file. */
  private readonly failed = new Map<string, FileProblem>();
  private problem: ChangeResult['problem'] = null;
  private triedAgain = false;
  private opened = false;

  constructor(
    private readonly copy: ProjectCopy,
    private readonly o: TurnOptions,
  ) {
    this.since = copy.now;
    this.rules = changeRulesFor({ mark: this.mark, changes: o.changes, asText: o.asText });
  }

  show(delta: string): string {
    return this.filter.push(delta);
  }

  take(text: string): ReturnType<ChangeTurn['take']> {
    this.filter = createBlockFilter(this.mark);
    const answer = parseBlocks(text, { mark: this.mark, copyDir: this.copy.dir });
    const opens = this.o.asText && !this.opened ? answer.opens : [];
    let failed: Placed['failed'] = [];
    if (answer.tooMany) this.problem = 'too_many';
    else if (!this.o.changes) {
      if (answer.blocks.length + answer.broken.length > 0) this.problem = 'not_allowed';
    } else failed = this.tryBlocks(answer.blocks, answer.broken);

    const again = !this.triedAgain && this.problem === null && canTryAgain(failed);
    if (opens.length === 0 && !again) return { shown: answer.shown, followUp: null };
    if (opens.length > 0) this.opened = true;
    else this.triedAgain = true;
    const followUp = buildFollowUp({
      mark: this.mark,
      asText: this.o.asText,
      answer: text,
      failed,
      opens,
      read: (name) => this.copy.read(name)?.text ?? null,
      maxChars: this.copy.roomFor(this.o.agent),
    });
    return { shown: answer.shown, followUp };
  }

  private nameOf(file: string): string {
    return keyOf(this.copy.read(file)?.path ?? file);
  }

  private tried(blocks: readonly Block[]): Placed {
    return this.copy.place(blocks, this.since, this.o.messageId);
  }

  /** Adds the blocks of a round to those of earlier rounds and returns what does not fit. */
  private tryBlocks(blocks: readonly Block[], broken: readonly FileProblem[]): Placed['failed'] {
    const failed: Placed['failed'] = broken.map((problem) => ({ ...problem, block: null }));
    const byFile = new Map<string, Block[]>();
    for (const block of blocks) {
      const name = this.nameOf(block.path);
      byFile.set(name, [...(byFile.get(name) ?? []), block]);
    }
    for (const [name, added] of byFile) {
      const earlier = this.blocks.filter((block) => this.nameOf(block.path) === name);
      if (earlier.length === 0) continue;
      // A later round goes on with a file, or it repeats the file from the start.
      const both = [...earlier, ...added];
      const chosen = [both, added].find((some) => this.tried(some).failed.length === 0);
      if (!chosen) failed.push(...this.tried(both).failed);
      this.blocks = this.blocks.filter((block) => !earlier.includes(block));
      byFile.set(name, chosen ?? earlier);
    }
    const all = [...this.blocks, ...[...byFile.values()].flat()];
    const trial = this.tried(all);
    failed.push(...trial.failed);
    const bad = new Set(trial.failed.map(({ path: file }) => keyOf(file)));
    this.blocks = all.filter((block) => !bad.has(this.nameOf(block.path)));
    for (const name of byFile.keys()) this.failed.delete(name);
    for (const { path: file, why } of failed) this.failed.set(keyOf(file), { path: file, why });
    return failed;
  }

  async commit(): Promise<ChangeResult> {
    const nothing = (problem: ChangeResult['problem']): ChangeResult => ({ changed: [], failed: [], activity: [], problem });
    if (this.problem !== null) return nothing(this.problem);
    if (this.blocks.length === 0 && this.failed.size === 0) return nothing(null);
    let result: Omit<ChangeResult, 'activity'>;
    try {
      result = this.copy.commit(this.o, this.blocks, this.since);
    } catch (err) {
      this.copy.trouble(err);
      return nothing('failed');
    }
    if (result.problem !== null) return nothing(result.problem);
    for (const problem of result.failed) this.failed.set(keyOf(problem.path), problem);
    const failed = [...this.failed.values()];
    const activity = (files: readonly string[], outcome: ToolActivity['outcome']): ToolActivity[] =>
      files.map((file) => ({ kind: 'change_file', ...(file ? { detail: file.slice(0, 300) } : {}), outcome }));
    return {
      changed: result.changed,
      failed,
      activity: [...activity(namesOf(failed), 'failed'), ...activity(result.changed, 'used')],
      problem: null,
    };
  }
}

const namesOf = (files: ReadonlyArray<{ path: string }>): string[] => [...new Set(files.map((file) => file.path))];
