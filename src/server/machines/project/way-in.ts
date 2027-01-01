import { randomBytes } from 'node:crypto';
import { MACHINE_LIMITS, type RefusalCode } from '../../../shared/machines.js';
import type { ProviderId } from '../../../shared/types.js';
import { shortList } from '../../changes/copy.js';
import type { ChangeService, WaitingFile, WorkspaceChanges } from '../../changes/types.js';
import type { Clock } from '../../clock.js';
import type { ProjectRecord } from '../../db/repo.js';
import type { Logger } from '../../logger.js';
import { MachineEnded, takenOut } from '../ended.js';
import { LineEnded, Refused, type MachineLine } from '../line.js';
import { deleteFolders, freeInsideName, insideName, inTime, quoted, Sender, shell, walkAll } from './inside.js';
import { lookAtFolder, readForCopy, withoutMedia, type MacFile, type MacFolder } from './look-at-mac.js';
import { baseDirOf, digestOf, newPackName, PackWriter } from './pack.js';
import type { BaseFile, ProjectRow, ProjectRows, Version } from './rows.js';
import { missing, missingFor } from './words.js';

/** A copy of the folder on the Mac goes into the workspace, whole or not at all. */

export interface WayDeps {
  rows: ProjectRows;
  clock: Clock;
  basesDir: string;
  logger: Logger;
  changes: WorkspaceChanges & Pick<ChangeService, 'list'>;
}

/** Whose answer it is for which something goes in. */
export interface ForAnswer {
  agent: ProviderId;
  messageId: string;
}

/** The workspace in which something is done, and for whom. */
export interface There {
  threadId: string;
  /** `machines.made_at` */
  madeAt: number;
  line: MachineLine;
  /** The folder of the workspace, in which that of the project lies. */
  work: string;
  signal: AbortSignal;
}

/** For everything together. Nobody waits longer for it, however slowly the workspace answers. */
export const PUT_MS = 15 * 60_000;
const MOVE_MS = 60_000;
const FOLDERS_AT_ONCE = MACHINE_LIMITS.fillFiles / 2;

const isWanted = (now: ProjectRow | null, row: ProjectRow): boolean =>
  now?.state === 'wanted' && now.project === row.project && now.path === row.path && now.yesAt === row.yesAt && now.media === row.media;

/**
 * Remembers a folder that is about to be made there, so that it is deleted if nobody says that it is good. Not everybody may work
 * where something of a project is, so this is on the disk before the first file goes in.
 */
function remember({ rows }: WayDeps, { threadId, madeAt }: There, row: ProjectRow, leaf: string): void {
  rows.durably(() => {
    const now = rows.get(threadId);
    if (!isWanted(now, row)) throw takenOut(row.name);
    // Those of another workspace went with it.
    rows.set(threadId, { madeAt, leaves: [...(now!.madeAt === madeAt ? now!.leaves : []), leaf] });
  });
}

/**
 * Rejects with a `MachineEnded`, a `LineEnded` or the reason of the signal. Then the project is not in there, and what is left of
 * it is on the list of what has to go.
 */
export async function putIn(
  deps: WayDeps, there: There, { row, project, by }: { row: ProjectRow; project: ProjectRecord; by: ForAnswer },
): Promise<void> {
  const { rows, changes } = deps;
  const { threadId, line, work } = there;
  const part = `.${insideName(row.name, 1)}.${randomBytes(3).toString('hex')}.part`;
  remember(deps, there, row, part);
  try {
    await inTime(PUT_MS, there.signal, (signal) => changes.whileRead({ threadId, project, signal }, async (problem) => {
      if (problem && problem !== 'folder_closed') throw missingFor(row.name, problem);
      await fillPart(deps, { ...there, signal }, { row, project, by, part });
    }));
  } catch (error) {
    if (there.signal.aborted || error instanceof LineEnded) throw error;
    if ((await deleteFolders(line, work, [part], there.signal)).length > 0) {
      const now = rows.get(threadId);
      if (now) rows.set(threadId, { leaves: now.leaves.filter((leaf) => leaf !== part) });
    }
    if (error instanceof MachineEnded) throw error;
    deps.logger.warn('project_not_put_in', { threadId, error: String(error) });
    throw missing(row.name, error instanceof Refused && error.code === 'full' ? 'full' : 'failed');
  }
}

/** One of them is enough, because half a project is none. */
function assertAllWent(refused: readonly { why: RefusalCode }[]): void {
  const first = refused.find(({ why }) => why === 'full') ?? refused[0];
  if (first) throw new Refused(first.why);
}

async function fillPart(
  deps: WayDeps, there: There,
  { row, project, by, part }: { row: ProjectRow; project: ProjectRecord; by: ForAnswer; part: string },
): Promise<void> {
  const { rows, changes, clock, basesDir } = deps;
  const { threadId, line, work, signal } = there;
  const base = `${work}/${part}`;
  const dir = baseDirOf(basesDir, threadId);
  const name = row.pack ?? newPackName();
  // Before the first byte, so that no file lies there of which nobody knows.
  if (!row.pack) rows.set(threadId, { pack: name });
  const pack = await PackWriter.open(dir, name, rows.places(threadId));
  const files: BaseFile[] = [];
  let folder: MacFolder;
  const versions: Version[] = [];
  let waiting: WaitingFile[];
  try {
    const sender = new Sender(line, base, signal);
    folder = await lookAtFolder(project.path, signal, {
      text: async (path, data, file) => {
        files.push({ path, why: null, ...file, at: pack.add(data, file.digest) });
        await pack.room();
        await sender.add({ path, data, mayRun: mayRun(file) });
      },
    });
    if (folder.problem) throw missingFor(row.name, folder.problem);
    if (!row.media) withoutMedia(folder);
    await sendMedia(sender, project.path, folder);
    for (const [path, file] of folder.media) files.push({ path, why: null, ...file, at: null });
    await sender.end();
    assertAllWent(sender.refused);
    await makeEmptyFolders(there, base, emptyOf(folder.folders, files));
    await assertIsThere(deps, there, base, files);
    await beginHistory(there, base);

    const copied = {
      files: new Map(files.map(({ path, mode }) => [path, { mode }])),
      notCopied: [...folder.out].map(([path, { why }]) => ({ path, why })),
    };
    waiting = await changes.waiting({ threadId, project, copied });
    const names = new Map(changes.list(threadId).find(({ status }) => status === 'open')?.files.map((file) => [file.path, file.by]));
    const seenAt = rows.nextSeen(threadId, clock.now());
    const onTop = new Sender(line, base, signal);
    for (const { path, after } of waiting) {
      const [data, mode] = [after === null ? null : Buffer.from(after), copied.files.get(path)?.mode ?? 0];
      await onTop.add(data === null ? { path, isGone: true } : { path, data, mayRun: mayRun({ mode }) });
      const digest = data === null ? '' : digestOf(data);
      versions.push({
        path, digest, fate: 'offered', bytes: data?.length ?? 0, at: data && pack.add(data, digest), seenAt,
        by: (names.get(path) ?? []).map(({ agent, messageId }) => ({ agent, messageId })),
      });
    }
    await onTop.end();
    assertAllWent(onTop.refused);
  } finally {
    await pack.close();
  }

  const inside = await freeInsideName(line, work, row.name, signal);
  remember(deps, there, row, inside);
  const [from, to] = [quoted(base), quoted(`${work}/${inside}`)];
  // Into a folder that has just come from somewhere else it would go as a part of that.
  if (!(await shell(line, `[ ! -e ${to} ] && [ ! -L ${to} ] && mv -- ${from} ${to}`, { limitMs: MOVE_MS, signal }))) throw new Refused('failed');
  signal.throwIfAborted();

  const leftOut = [...folder.out].map(([path, { why }]) => ({ path, why }));
  rows.transaction(() => {
    const now = rows.get(threadId);
    if (!isWanted(now, row) || now!.pack !== name) throw takenOut(row.name);
    const at = clock.now();
    rows.set(threadId, {
      state: 'in', inside, wish: null, part: null, unseen: [], look: null,
      leaves: now!.leaves.filter((leaf) => leaf !== inside && leaf !== part),
      put: { at, ...by, files: files.length, bytes: files.reduce((sum, { bytes }) => sum + bytes, 0), leftOut: shortList(leftOut) },
    });
    rows.startBase(threadId, [
      ...files,
      ...[...folder.out].map(([path, { why, stamp }]) => ({ path, why, digest: '', bytes: 0, mode: 0, at: null, stamp })),
    ]);
    rows.startVersions(threadId);
    for (const version of versions) rows.saveVersion(threadId, version);
    const digests = new Map(files.map(({ path, digest }) => [path, digest]));
    changes.areInside(threadId, versions.map(({ path, digest }) => ({ path, baseDigest: digests.get(path) ?? '', insideDigest: digest })));
  });
}

export const mayRun = ({ mode }: Pick<MacFile, 'mode'>): boolean => (mode & 0o111) !== 0;

/** They were only counted before, because which of them go in is known at the end. One that is another file by now does not fit any more. */
export async function sendMedia(sender: Sender, from: string, { media, out }: Pick<MacFolder, 'media' | 'out'>): Promise<void> {
  for (const [path, file] of media) {
    const read = await readForCopy(from, path);
    if ('data' in read && !read.isText && digestOf(read.data) === file.digest) await sender.add({ path, data: read.data, mayRun: mayRun(file) });
    else {
      media.delete(path);
      out.set(path, { why: 'being_saved', stamp: null });
    }
  }
}

function emptyOf(folders: readonly string[], files: readonly { path: string }[]): string[] {
  const full = new Set<string>();
  for (const { path } of files) {
    for (let cut = path.lastIndexOf('/'); cut > 0 && !full.has(path.slice(0, cut)); cut = path.lastIndexOf('/', cut - 1)) full.add(path.slice(0, cut));
  }
  return folders.filter((folder) => !full.has(folder));
}

/** A folder comes with its first file, so these get one that goes again at once. */
async function makeEmptyFolders({ line, signal }: There, base: string, folders: readonly string[]): Promise<void> {
  for (let i = 0; i < folders.length; i += FOLDERS_AT_ONCE) {
    const some = folders.slice(i, i + FOLDERS_AT_ONCE).flatMap((folder) => {
      const path = `${folder}/.empty`;
      return [{ path, data: new Uint8Array(), mayRun: false }, { path, isGone: true as const }];
    });
    assertAllWent(await line.fill(base, some, { signal }));
  }
}

/** Exactly these files are there, whatever was said while they went in. */
async function assertIsThere({ clock }: WayDeps, { line, signal }: There, base: string, files: readonly BaseFile[]): Promise<void> {
  const { entries, isAll } = await walkAll(line, base, { skip: [], now: () => clock.now(), signal });
  const there = [...entries.values()].filter(({ kind }) => kind !== 'folder');
  const isRight = files.every(({ path, digest, mode }) => {
    const entry = entries.get(path);
    return entry?.kind === 'file' && entry.digest === digest && entry.mayRun === mayRun({ mode });
  });
  if (!isAll || there.length !== files.length || !isRight) throw new Refused('failed');
}

/** So that an AI can look what it has changed. What waits on the card is not in it, because it is not on the Mac. */
async function beginHistory({ line, signal }: There, base: string): Promise<void> {
  const done = await shell(line, [
    `cd ${quoted(base)}`, 'git init -q', 'git symbolic-ref HEAD refs/heads/main', 'git config user.name Workspace',
    'git config user.email workspace@localhost', 'git add -A', "git -c commit.gpgsign=false commit -q --no-verify --allow-empty -m 'As it was on your Mac'",
  ].join(' && '), { limitMs: MACHINE_LIMITS.gitMs, signal });
  // Half of a history would be taken for all of it.
  if (!done && !(await shell(line, `rm -rf -- ${quoted(`${base}/.git`)}`, { limitMs: MOVE_MS, signal }))) throw new Refused('failed');
}
