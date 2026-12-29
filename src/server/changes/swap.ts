import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FileProblem } from '../../shared/changes.js';
import { inParallel } from './parallel.js';
import { codeOf, detour, readRealFile, sameStamp, stampOf } from './read.js';
import type { FileStamp, FoldersToMake, HasSpace, SwapFiles, SwapJob, SwapProblem, TakeBack } from './types.js';

/*
 * The only place that writes to a project folder. The caller has saved the job, with old and new
 * texts, before anything here is called; from then on every file is at any moment either old or
 * new, and `takeBack` can always tell which.
 *
 * New texts are first written beside their files under temporary names. That takes time and other
 * work goes on meanwhile. The files themselves are then exchanged without a pause in between.
 */

const PARALLEL = 8;
const TEMPORARY = /^\.ai-collab-([\w-]+)-\d+\.tmp$/;
/** What a disk without hard links says to `link`. */
const NO_LINKS = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS']);
/** What some disks say when a folder is to be written through, or a file is to get permissions. */
const NOT_OFFERED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EISDIR', 'EBADF']);

export const isTemporaryName = (name: string): boolean => TEMPORARY.test(name);

export class SwapFailed extends Error implements SwapProblem {
  constructor(
    readonly files: FileProblem[],
    readonly putBack: boolean,
    cause?: unknown,
  ) {
    super(putBack ? 'Nothing was changed in the folder.' : 'The files could not be put back.', { cause });
    this.name = 'SwapFailed';
  }
}

/** A problem with one file, on the way to `SwapFailed`. */
class FileTrouble extends Error {
  constructor(readonly file: FileProblem, cause?: unknown) {
    super(`${file.path}: ${file.why}`, { cause });
  }
}

/** One file that goes from `from` to `to`. Null: there is no file. */
interface Move {
  path: string;
  from: string | null;
  to: string | null;
  mode: number;
  /** The file as it was when its text was compared. Null when there was none. */
  stamp: FileStamp | null;
}

type Sides = Pick<Move, 'path' | 'from' | 'to' | 'mode'>;

function sidesOf({ steps, direction }: Pick<SwapJob, 'steps' | 'direction'>): Sides[] {
  return steps.map(({ path: relative, before, after, mode }) => ({
    path: relative,
    from: direction === 'apply' ? before : after,
    to: direction === 'apply' ? after : before,
    mode: (mode ?? 0o644) & 0o777,
  }));
}

/** Every folder on the way to a file, top one first. */
function parentsOf(relative: string): string[] {
  const parts = relative.split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

async function missingFolders(folder: string, sides: readonly Sides[]): Promise<string[]> {
  const wanted = new Set(sides.flatMap((side) => (side.to === null ? [] : parentsOf(side.path))));
  const missing: string[] = [];
  for (const relative of [...wanted].sort()) {
    try {
      await fsp.lstat(path.join(folder, relative));
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') throw err;
      missing.push(relative);
    }
  }
  return missing;
}

export const foldersToMake: FoldersToMake = (job) => missingFolders(job.folder, sidesOf(job));

export const hasSpace: HasSpace = async ({ folder, steps }) => {
  const { bavail, bsize } = await fsp.statfs(folder);
  // A file takes whole blocks, however short it is.
  const needs = (text: string | null): number => (text === null ? 0 : Math.ceil(Buffer.byteLength(text) / bsize) + 1);
  const blocks = steps.reduce((sum, step) => sum + needs(step.before) + needs(step.after), 0);
  return blocks <= bavail;
};

/** True for a folder that is there and reached without a link. */
function isRealFolder(folder: string): boolean {
  try {
    return detour(folder, fs.realpathSync.native(folder)) === null && fs.lstatSync(folder).isDirectory();
  } catch {
    return false;
  }
}

function mayFail(err: unknown): void {
  if (!NOT_OFFERED.has(codeOf(err))) throw err;
}

async function syncFolder(folder: string): Promise<void> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(folder, fs.constants.O_RDONLY);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return;
    throw err;
  }
  try {
    await handle.sync().catch(mayFail);
  } finally {
    await handle.close();
  }
}

/** Removes the temporary files of this set, also those of an earlier try. */
async function removeTemporary(job: SwapJob): Promise<void> {
  const folders = new Set(job.steps.map((step) => path.dirname(path.join(job.folder, step.path))));
  await inParallel([...folders], PARALLEL, async (folder) => {
    if (!isRealFolder(folder)) return;
    for (const name of await fsp.readdir(folder)) {
      if (TEMPORARY.exec(name)?.[1] === job.setId) await fsp.rm(path.join(folder, name), { force: true });
    }
  });
}

async function removeEmptyFolders(job: Pick<SwapJob, 'folder' | 'madeFolders'>): Promise<void> {
  for (const relative of [...job.madeFolders].sort().reverse()) {
    const folder = path.join(job.folder, relative);
    if (!isRealFolder(folder)) continue;
    try {
      await fsp.rmdir(folder);
    } catch {
      // Something else is in it now, so it stays.
    }
  }
}

async function writeTemporary(file: string, text: string, mode: number): Promise<void> {
  const handle = await fsp.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(text);
    await handle.chmod(mode).catch(mayFail);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** For a disk without hard links: like `link`, this fails when the name is taken. */
function writeInPlace(file: string, text: string, mode: number): void {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, text);
    try {
      fs.fchmodSync(fd, mode);
    } catch (err) {
      mayFail(err);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function lookAgain(file: string): FileStamp | null {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? stampOf(stat) : null;
}

const sameFile = (a: FileStamp | null, b: FileStamp | null): boolean => (a && b ? sameStamp(a, b) : a === b);

/** Why a file that cannot be written is named to the owner. A full disk is not the fault of one file. */
function troubleWith(relative: string, err: unknown): unknown {
  if (err instanceof FileTrouble || ['ENOSPC', 'EDQUOT'].includes(codeOf(err)) || !codeOf(err)) return err;
  return new FileTrouble({ path: relative, why: codeOf(err) === 'EEXIST' ? 'already_there' : 'unreadable' }, err);
}

/** Puts a finished temporary file where there is none yet. */
type PutNew = (temporary: string, target: string, move: Move) => void;

/** Brings all files from `from` to `to`. When it fails, some may be new already. */
async function bring(job: Pick<SwapJob, 'folder' | 'setId'>, moves: readonly Move[], putNew: PutNew): Promise<void> {
  const at = (relative: string): string => path.join(job.folder, relative);
  const temporary = (i: number): string => at(path.join(path.dirname(moves[i]!.path), `.ai-collab-${job.setId}-${i}.tmp`));

  const made = await missingFolders(job.folder, moves);
  for (const folder of made) {
    try {
      await fsp.mkdir(at(folder));
    } catch (err) {
      throw troubleWith(moves.find((move) => move.to !== null && move.path.startsWith(`${folder}/`))!.path, err);
    }
    // The app keeps new files of its own from other users of the Mac. This one is not its own.
    await fsp.chmod(at(folder), 0o755).catch(mayFail);
  }
  await inParallel([...moves.keys()], PARALLEL, async (i) => {
    const { path: relative, to, mode } = moves[i]!;
    if (to === null) return;
    try {
      await writeTemporary(temporary(i), to, mode);
    } catch (err) {
      throw troubleWith(relative, err);
    }
  });

  // From here to the end of the loop nothing else of the app runs.
  const folders = new Set<string>();
  for (const { path: relative, stamp } of moves) {
    const folder = path.posix.dirname(relative);
    if (!folders.has(folder) && !isRealFolder(at(folder))) {
      throw new FileTrouble({ path: relative, why: fs.existsSync(at(folder)) ? 'link' : 'gone' });
    }
    folders.add(folder);
    if (!sameFile(lookAgain(at(relative)), stamp)) throw new FileTrouble({ path: relative, why: 'changed_since' });
  }
  moves.forEach((move, i) => {
    const target = at(move.path);
    const now = lookAgain(target);
    // Two names of one file: exchanging the first one also changes `ctime` of the second.
    if (!sameFile(now && move.stamp ? { ...now, ctimeNs: move.stamp.ctimeNs } : now, move.stamp)) {
      throw new FileTrouble({ path: move.path, why: 'changed_since' });
    }
    try {
      if (move.to === null) fs.unlinkSync(target);
      else if (move.stamp) fs.renameSync(temporary(i), target);
      else putNew(temporary(i), target, move);
    } catch (err) {
      throw troubleWith(move.path, err);
    }
  });

  for (const folder of made) folders.add(path.posix.dirname(folder));
  await inParallel([...folders], PARALLEL, (folder) => syncFolder(at(folder)));
}

function assertSafe(job: SwapJob): void {
  if (!TEMPORARY.test(`.ai-collab-${job.setId}-0.tmp`)) throw new Error('This cannot be part of a file name.');
}

export const swapFiles: SwapFiles = async (job, savePlainDisk) => {
  assertSafe(job);
  const moves: Move[] = [];
  const wrong: FileProblem[] = [];
  for (const sides of sidesOf(job)) {
    const real = await readRealFile(job.folder, sides.path, { written: job.direction === 'undo' });
    const now = real.found === 'text' ? real.text : null;
    if (real.found === 'refused') wrong.push({ path: sides.path, why: real.why });
    else if (now === sides.from) {
      moves.push({ ...sides, ...(real.found === 'text' ? { mode: real.mode, stamp: real.stamp } : { stamp: null }) });
    } else {
      wrong.push({ path: sides.path, why: now === null ? 'gone' : sides.from === null ? 'already_there' : 'changed_since' });
    }
  }
  if (wrong.length > 0) throw new SwapFailed(wrong, true);
  try {
    await removeTemporary(job);
  } catch (err) {
    throw new SwapFailed([], true, err);
  }

  let { plainDisk } = job;
  const putNew: PutNew = (temporary, target, { to, mode }) => {
    try {
      fs.linkSync(temporary, target);
    } catch (err) {
      if (!NO_LINKS.has(codeOf(err))) throw err;
      if (!plainDisk) savePlainDisk();
      plainDisk = true;
      writeInPlace(target, to!, mode);
    }
    fs.unlinkSync(temporary);
  };
  try {
    await bring(job, moves, putNew);
    await removeEmptyFolders(job);
  } catch (err) {
    const files = err instanceof FileTrouble ? [err.file] : [];
    let left: FileProblem[];
    try {
      left = await takeBack({ ...job, plainDisk });
    } catch (again) {
      throw new SwapFailed(files, false, again);
    }
    throw new SwapFailed([...files, ...left.filter((l) => files.every((f) => f.path !== l.path))], true, err);
  }
};

/** Whether the file holds only the beginning of a text, as a stop in the middle of writing leaves it. */
async function isBeginningOf(file: string, text: string): Promise<boolean> {
  try {
    const stat = await fsp.lstat(file);
    const whole = Buffer.from(text);
    if (!stat.isFile() || stat.size >= whole.length) return false;
    const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      return whole.subarray(0, stat.size).equals(await handle.readFile());
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

export const takeBack: TakeBack = async (job) => {
  assertSafe(job);
  if (!isRealFolder(job.folder)) throw new Error('The folder cannot be reached.');
  await removeTemporary(job);
  const left: FileProblem[] = [];
  const moves: Move[] = [];
  for (const { path: relative, from, to, mode } of sidesOf(job)) {
    const file = path.join(job.folder, relative);
    if (job.plainDisk && from === null && isRealFolder(path.dirname(file)) && (await isBeginningOf(file, to!))) {
      await fsp.unlink(file);
      continue;
    }
    const real = await readRealFile(job.folder, relative, { written: true });
    if (real.found === 'refused') {
      // Another try may find out what it is, so nothing is decided yet.
      if (real.why === 'unreadable' || real.why === 'being_saved') throw new Error(`${relative} cannot be read.`);
      left.push({ path: relative, why: real.why });
      continue;
    }
    const now = real.found === 'text' ? real.text : null;
    if (now === from) continue;
    if (now !== to) left.push({ path: relative, why: now === null ? 'gone' : 'changed_since' });
    else if (real.found === 'text') moves.push({ path: relative, from: to, to: from, mode: real.mode, stamp: real.stamp });
    else moves.push({ path: relative, from: to, to: from, mode, stamp: null });
  }
  await bring(job, moves, (temporary, target) => {
    try {
      fs.linkSync(temporary, target);
      fs.unlinkSync(temporary);
    } catch (err) {
      if (!NO_LINKS.has(codeOf(err))) throw err;
      // Never written in place here: nobody could tell half a file from one of the owner's.
      fs.renameSync(temporary, target);
    }
  });
  await removeEmptyFolders(job);
  return left;
};
