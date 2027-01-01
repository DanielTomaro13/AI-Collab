import { CHANGE_LIMITS, type FileReason } from '../../../shared/changes.js';
import { MACHINE_LIMITS } from '../../../shared/machines.js';
import { inParallel } from '../../changes/parallel.js';
import { TOOL_FOLDERS } from '../../changes/rules.js';
import type { ProjectRecord } from '../../db/repo.js';
import { takenOut } from '../ended.js';
import { Refused } from '../line.js';
import { inTime, Sender, walkAll } from './inside.js';
import { changedOnMac, isMediaName, lookAtFolder, readForCopy, withoutMedia, type MacChanges, type MacFolder } from './look-at-mac.js';
import { baseDirOf, digestOf, PackWriter } from './pack.js';
import type { BaseFile, ProjectRow, ProjectRows } from './rows.js';
import { NEW_FILE_MODE, whole } from './way-back.js';
import { mayRun, PUT_MS, type There, type WayDeps } from './way-in.js';

/** What has changed on the Mac since goes into the copy in the workspace. Only after a tap of the owner, and never over the work of an AI. */

export interface BroughtIn {
  fresh: string[];
  gone: string[];
  /** Changed on the Mac and still not in there. */
  onMac: MacChanges;
  /** Nothing went in, and why. */
  problem: 'most_gone' | 'failed' | null;
}

/** The folder on the Mac now. What has not been written to since the last look is not read again. */
export function macFolder(rows: ProjectRows, row: ProjectRow, project: Pick<ProjectRecord, 'path'>, signal: AbortSignal): Promise<MacFolder> {
  return lookAtFolder(project.path, signal, { known: rows.base(row.threadId) }).then((found) => (row.media ? found : withoutMedia(found)));
}

export async function bringIn(
  deps: WayDeps, there: There, { row, project, doing }: { row: ProjectRow; project: ProjectRecord; doing(files: number): void },
): Promise<BroughtIn> {
  const { changes } = deps;
  const { threadId } = there;
  const { result, moved } = await inTime(PUT_MS, there.signal, (signal) => changes.whileRead({ threadId, project, signal }, async (problem) => {
    if (problem && problem !== 'folder_closed') {
      return { result: nothing(problem === 'folder_missing' ? 'most_gone' : 'failed'), moved: [] };
    }
    return whileNobodyWrites(deps, { ...there, signal }, { row, project, doing });
  }));
  // A change on the card that the owner has let go for the one from the Mac is not in the workspace any more.
  const waiting = new Set(changes.list(threadId).find(({ status }) => status === 'open')?.files.map(({ path }) => path));
  const same = moved.filter((path) => waiting.has(path));
  if (same.length > 0) {
    const set = changes.list(threadId).find(({ status }) => status === 'open')!;
    await changes.bringBack({
      threadId, runId: set.runId, project, files: [], same, inside: `${there.work}/${row.inside}`, notCopied: set.notCopied,
      tried: set.workspace?.tried ?? null, signal: there.signal, may: () => deps.rows.get(threadId)?.state === 'in',
    });
  }
  return result;
}

const nothing = (problem: BroughtIn['problem'], onMac: MacChanges = new Map()): BroughtIn => ({ fresh: [], gone: [], onMac, problem });

async function whileNobodyWrites(
  { rows, clock, basesDir }: WayDeps, { threadId, line, work, signal }: There, { row, project, doing }: Parameters<typeof bringIn>[2],
): Promise<{ result: BroughtIn; moved: string[] }> {
  const { bring, over } = row.wish!;
  const base = rows.base(threadId);
  const mac = await macFolder(rows, row, project, signal);
  if (mac.problem) return { result: nothing(mac.problem === 'folder_missing' ? 'most_gone' : 'failed'), moved: [] };
  const { changes, isMostGone } = changedOnMac(base, mac);
  if (isMostGone) return { result: nothing('most_gone', changes), moved: [] };
  const asked = [...changes].filter(([path]) => bring || over.includes(path));
  if (asked.length === 0) return { result: nothing(null, changes), moved: [] };
  doing(asked.length);

  const folder = `${work}/${row.inside}`;
  const { entries, isAll } = await walkAll(line, folder, { skip: [...TOOL_FOLDERS], now: () => clock.now(), signal });
  // What was not looked at could be the work of an AI.
  if (!isAll) return { result: nothing('failed', changes), moved: [] };
  const inside = (path: string): string | null => {
    const entry = entries.get(path);
    return entry === undefined ? '' : entry.kind === 'file' ? entry.digest : null;
  };
  const next: { path: string; now: BaseFile | null }[] = [];
  const sent = new Set<string>();
  const sender = new Sender(line, folder, signal);
  const pack = row.pack === null ? null : await PackWriter.open(baseDirOf(basesDir, threadId), row.pack, rows.places(threadId));
  if (!pack) return { result: nothing('failed', changes), moved: [] };
  rows.onTheWay(threadId, asked.map(([path, file]) => ({ path, digest: file?.digest ?? '', bytes: file?.bytes ?? 0 })));
  try {
    for (const [path, file] of asked) {
      const before = base.get(path);
      const [mine, theirs] = [before?.why === null ? before.digest : '', inside(path)];
      if (theirs !== mine && theirs !== (file?.digest ?? '') && !over.includes(path)) continue;
      // A folder or a link in its place is nothing that a file can take the place of.
      if (theirs === null) continue;
      if (file === null) {
        if (theirs !== '') {
          await sender.add({ path, isGone: true });
          sent.add(path);
        }
        next.push({ path, now: null });
        continue;
      }
      const read = await readForCopy(project.path, path);
      if (!('data' in read) || read.isText !== file.isText || digestOf(read.data) !== file.digest) continue;
      if (theirs !== file.digest) {
        await sender.add({ path, data: read.data, mayRun: mayRun(file) });
        sent.add(path);
      }
      const { digest, bytes, mode, stamp } = file;
      next.push({ path, now: { path, why: null, digest, bytes, mode, stamp, at: file.isText ? pack.add(read.data, digest) : null } });
      await pack.room();
    }
    await sender.end();
  } finally {
    await pack.close();
  }
  signal.throwIfAborted();
  const refused = new Set(sender.refused.map(({ path }) => path));
  const went = next.filter(({ path }) => !refused.has(path));
  const others = [...mac.out].filter(([path, { why }]) => isNews(base.get(path), why))
    .map(([path, { why, stamp }]) => ({ path, now: { path, why, digest: '', bytes: 0, mode: 0, at: null, stamp } }));
  rows.transaction(() => {
    const now = rows.get(threadId);
    if (now?.state !== 'in' || now.nr !== row.nr || now.inside !== row.inside) throw takenOut(row.name);
    rows.areThrough(threadId);
    rows.moveBase(threadId, [...went, ...others]);
    const seenAt = rows.nextSeen(threadId, clock.now());
    for (const { path, now: file } of went) rows.sawBase(threadId, path, file?.digest ?? '', seenAt);
    const { files, bytes } = rows.countBase(threadId);
    rows.set(threadId, { put: { ...now.put!, files, bytes } });
  });
  for (const { path } of went) changes.delete(path);
  const paths = went.map(({ path }) => path);
  return {
    result: {
      fresh: went.flatMap(({ path, now }) => (now && sent.has(path) ? [path] : [])),
      gone: went.flatMap(({ path, now }) => (now === null && sent.has(path) ? [path] : [])),
      onMac: changes, problem: null,
    },
    moved: paths,
  };
}

/** So many of them are written down together. Whatever comes in between, the next look goes on behind them. */
const AT_ONCE = 200;

/**
 * Everything ended while something from the Mac went in. What of it is there is what both sides have in common, and nothing that
 * an AI has made. For the others it is as if they had not been sent.
 */
export async function afterAnEnd({ rows, clock, basesDir }: WayDeps, there: There): Promise<void> {
  const { threadId, work } = there;
  const sent = rows.wereOnTheWay(threadId);
  for (let i = 0; i < sent.length; i += AT_ONCE) {
    const some = sent.slice(i, i + AT_ONCE);
    const row = rows.get(threadId);
    if (row?.state !== 'in' || row.pack === null) return;
    const base = rows.base(threadId);
    const known: { path: string; now: BaseFile | null }[] = [];
    const later = new Set<string>();
    const pack = await PackWriter.open(baseDirOf(basesDir, threadId), row.pack, rows.places(threadId));
    try {
      await inParallel(some, 4, async ({ path, digest }) => {
        const isMedia = isMediaName(path);
        const mostBytes = isMedia ? MACHINE_LIMITS.mediaFileBytes : CHANGE_LIMITS.fileBytes;
        const data = await whole(there, `${work}/${row.inside}/${path}`, mostBytes).catch((error: unknown) => {
          if (!(error instanceof Refused)) throw error;
          if (error.code === 'being_saved') later.add(path);
          return error.code;
        });
        if (data === 'not_found' && digest === '') known.push({ path, now: null });
        if (typeof data === 'string' || digestOf(data) !== digest) return;
        const at = isMedia ? null : pack.add(data, digest);
        known.push({ path, now: { path, why: null, digest, bytes: data.length, mode: base.get(path)?.mode || NEW_FILE_MODE, at, stamp: null } });
        await pack.room();
      });
    } finally {
      await pack.close();
    }
    rows.transaction(() => {
      const now = rows.get(threadId);
      if (now?.state !== 'in' || now.nr !== row.nr || now.inside !== row.inside) return;
      rows.areThrough(threadId, some.map(({ path }) => path).filter((path) => !later.has(path)));
      rows.moveBase(threadId, known);
      const seenAt = rows.nextSeen(threadId, clock.now());
      for (const { path, now: file } of known) rows.sawBase(threadId, path, file?.digest ?? '', seenAt);
    });
  }
}

/** What stays out on the Mac from now on, or for another reason. The older version of a file that went in counts on. */
const isNews = (before: BaseFile | undefined, why: FileReason): boolean => before === undefined || (before.why !== null && before.why !== why);
