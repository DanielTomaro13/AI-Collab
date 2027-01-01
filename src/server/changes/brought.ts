import type { FileProblem, FileReason, NotCopied, Tried } from '../../shared/changes.js';
import type { DbClient } from '../db/client.js';
import { placeProblem } from './beside.js';
import { knownNames } from './known-names.js';
import { newLines } from './lines.js';
import { inParallel } from './parallel.js';
import { readRealFile } from './read.js';
import { authorsOf, isTooMuch, nothingPlaced, placedResult, rowFor, saveRows } from './rows.js';
import { textProblem } from './rules.js';
import type { ChangeStore, StoredFile, StoredSet } from './store.js';
import type { BroughtFile, ChangeResult } from './types.js';
import { passing, renewed } from './versions.js';

const READ_AT_ONCE = 16;

/** Whether one of the lines names this folder, and not another one whose name only begins or ends like it. */
function namesFolder(lines: readonly string[], folder: string): boolean {
  if (!lines.some((line) => line.includes(folder))) return false;
  const exact = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const name = new RegExp(`(?<![\\p{L}\\p{N}_.~}])${exact}(?![\\p{L}\\p{N}_-])`, 'u');
  return lines.some((line) => name.test(line));
}

/** What can be said about one file without the others. No `row` and no `why`: there is nothing to change in the real file. */
export interface Judged {
  file: BroughtFile;
  why: FileReason | null;
  row: StoredFile | null;
}

/**
 * Judges what was found in the workspace by the rules for all changes of agents, and compares it with the real files of now.
 * Nothing is saved, and nobody relies on what was looked at before.
 */
export async function judge(
  files: readonly BroughtFile[],
  o: { folder: string; inside: string; copiesDir: string; signal: AbortSignal },
): Promise<Judged[]> {
  const lists = new Map<string, Promise<string[]>>();
  const one = async (file: BroughtFile): Promise<Judged> => {
    const { path, before, after } = file;
    if (before === after) return { file, why: null, row: null };
    const refused = (why: FileReason): Judged => ({ file, why, row: null });
    const why = (await placeProblem(o.folder, path, before === null, lists)) ?? (after === null ? null : textProblem(after, o.copiesDir));
    if (why) return refused(why);
    if (after !== null && namesFolder(newLines(before, after), o.inside)) return refused('names_copy');
    const real = await readRealFile(o.folder, path);
    const mode = before === null ? null : real.found === 'text' ? real.mode : file.mode;
    const row = {
      ...rowFor({ path, before, after, mode }, { by: authorsOf(file.by, null), goesOn: null, findings: [] }),
      baseDigest: file.baseDigest,
      insideDigest: file.insideDigest,
    };
    // Such a file could not be opened just now. That says nothing about the change.
    if (real.found === 'refused' && passing(real.why)) return { file, why: null, row };
    return { file, why: null, row: renewed(row, real, (_, joined) => (joined === null ? null : textProblem(joined, o.copiesDir))) };
  };
  const judged = new Map<BroughtFile, Judged>();
  await inParallel(files, READ_AT_ONCE, async (file) => {
    o.signal.throwIfAborted();
    judged.set(file, await one(file));
  });
  return files.map((file) => judged.get(file)!);
}

/** Everything about the card itself. */
export interface Card {
  threadId: string;
  runId: string;
  folder: { path: string; name: string };
  same: readonly string[];
  notCopied: NotCopied;
  tried: Tried | null;
  /** Null when everything may still be saved. */
  problem(): ChangeResult['problem'];
  openSet(): StoredSet | null;
}

/**
 * Puts what was judged onto the card, all or nothing. The card is read in the same step, because the owner goes on deciding while
 * files are fetched.
 */
export function putOnCard(
  { db, store }: { db: DbClient; store: ChangeStore },
  judged: readonly Judged[],
  o: Card,
): { result: ChangeResult; isSaved: boolean } {
  const nothing = (problem: ChangeResult['problem']) => ({ result: nothingPlaced(problem), isSaved: false });
  return db.transaction(() => {
    const problem = o.problem();
    if (problem) return nothing(problem);
    const set = o.openSet();
    const rows = new Map(set ? store.files(set.id).map((file) => [file.path, file]) : []);
    const changes: Array<{ path: string; row: StoredFile | null }> = [];
    const changed: string[] = [];
    const failed: FileProblem[] = [];
    const save = (path: string, row: StoredFile | null): void => {
      changes.push({ path, row });
      if (row) rows.set(path, row);
      else rows.delete(path);
    };

    const isBefore = (file: BroughtFile, known: StoredFile): boolean => {
      const [its, that] = [store.lastOf(file.by), store.lastOf(known.by)];
      return its < that || (its === that && file.wasThere === true);
    };

    const found = new Set(judged.map(({ file }) => file.path));
    const others = [...rows.values()].filter((row) => row.before === null && !row.leftOut && !found.has(row.path));
    const newNames = knownNames({ files: new Map(others.map((row) => [row.path, { mode: 0 }])), notCopied: [] });
    for (const { file, why: own, row } of judged) {
      const { path } = file;
      const isNew = file.before === null && row !== null;
      const why = own ?? (isNew ? newNames.problemOf(path) : null);
      if (why) {
        failed.push({ path, why });
        continue;
      }
      // The owner has thrown away exactly this while it was fetched.
      if (store.isUnwanted(o.threadId, path, file.insideDigest)) continue;
      if (isNew) newNames.add(path);
      const known = rows.get(path);
      const isElsewhere = known !== undefined && known.insideDigest === null;
      // The one that waits is newer than what the workspace went back to. It stays, and is not in there.
      if (isElsewhere && (row ? known.digest !== row.digest : known.after !== file.after) && isBefore(file, known)) continue;
      if (!row) {
        if (known?.leftOut && known.after !== file.after) save(path, { ...known, baseDigest: null, insideDigest: null });
        else if (known) save(path, null);
        continue;
      }
      const next = known ? onTopOf(known, row, file.by) : row;
      if (known && JSON.stringify(next) === JSON.stringify(known)) continue;
      save(path, next);
      if (next.digest !== known?.digest || (isElsewhere && !file.wasThere)) changed.push(path);
    }
    for (const path of o.same) {
      const known = rows.get(path);
      // This one is not in the workspace, so it waits on the card whatever is there.
      if (!known || known.insideDigest === null) continue;
      // It was, and somebody took it back there. Only what the owner has left out can still be wanted later.
      if (!known.leftOut) {
        save(path, null);
        changed.push(path);
      } else save(path, { ...known, baseDigest: null, insideDigest: null });
    }
    if (isTooMuch(rows.values())) return nothing('too_many');

    const workspace = { tried: o.tried };
    const isTriedAnew = set?.workspace && JSON.stringify(set.workspace) !== JSON.stringify(workspace);
    if (changes.length === 0 && !isTriedAnew) return { result: placedResult(changed, failed), isSaved: false };
    const { path: folderPath, name: folderName } = o.folder;
    // It stays under the run that was the last to change something in it.
    const runId = set && changed.length === 0 ? set.runId : o.runId;
    const about = { threadId: o.threadId, runId, folderPath, folderName, notCopied: o.notCopied, workspace };
    saveRows(store, set, about, { changes, isEmpty: rows.size === 0 });
    return { result: placedResult(changed, failed), isSaved: true };
  });
}

/**
 * The same version as on the card stays as the owner left it. Another one has to be looked at again. Those who worked on the one
 * before had a part in it, when that one was in the workspace.
 */
function onTopOf(known: StoredFile, row: StoredFile, by: BroughtFile['by']): StoredFile {
  const next = { ...row, by: authorsOf(by, known.insideDigest === null ? null : known), findings: known.findings };
  if (known.digest !== row.digest) return next;
  return { ...next, seenDigest: known.seenDigest, leftOut: known.leftOut, checks: known.checks };
}
