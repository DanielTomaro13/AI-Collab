import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CHANGE_LIMITS, type FileProblem } from '../../shared/changes.js';
import { isSecretPath } from '../sandbox/secret-files.js';
import { inParallel } from './parallel.js';
import { codeOf, readRealFile } from './read.js';
import { countReasons, nameProblem, sameName } from './rules.js';
import { isTemporaryName } from './swap.js';
import type { CopyFolder, CopyResult, RemoveCopies, ShortList } from './types.js';

const PARALLEL = 16;
/** Files that are opened, or folders. More of them take too long, even when few end up in the copy. */
const MAX_LOOKED_AT = 5 * CHANGE_LIMITS.copyFiles;

function problemOf(relative: string, entry: fs.Dirent): FileProblem['why'] | null {
  if (isTemporaryName(entry.name)) return 'tool_folder';
  const byName = nameProblem(relative, entry.isDirectory() ? 'folder' : 'file');
  if (byName) return byName;
  if (isSecretPath(relative)) return 'secret_name';
  if (entry.isSymbolicLink()) return 'link';
  return entry.isDirectory() || entry.isFile() ? null : 'not_a_file';
}

/** One level of folders after the other. Every file is read by `readRealFile` and written anew. */
async function fillCopy(from: string, to: string, signal: AbortSignal): Promise<CopyResult> {
  const result: CopyResult = { files: new Map(), notCopied: [], problem: null };
  let bytes = 0;
  let copied = 0;
  let lookedAt = 0;
  /** False when the disk takes two names for one that `sameName` does not. */
  const isMade = async (relative: string, make: () => Promise<unknown>): Promise<boolean> => {
    try {
      await make();
      return true;
    } catch (err) {
      if (codeOf(err) !== 'EEXIST') throw err;
      result.notCopied.push({ path: relative, why: 'same_name' });
      return false;
    }
  };
  let level = [''];
  while (level.length > 0) {
    const files: string[] = [];
    const folders: string[] = [];
    await inParallel(level, PARALLEL, async (folder) => {
      signal.throwIfAborted();
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(path.join(from, folder), { withFileTypes: true });
      } catch (err) {
        if (!folder) throw err;
        result.notCopied.push({ path: folder, why: 'unreadable' });
        return;
      }
      const taken = new Set<string>();
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const relative = folder ? `${folder}/${entry.name}` : entry.name;
        const name = sameName(entry.name);
        const why = problemOf(relative, entry) ?? (taken.has(name) ? 'same_name' : null);
        if (why) result.notCopied.push({ path: relative, why });
        else {
          taken.add(name);
          (entry.isDirectory() ? folders : files).push(relative);
        }
      }
    });
    lookedAt += files.length + folders.length;
    if (lookedAt > MAX_LOOKED_AT) return { ...result, problem: 'too_many_files' };
    level = [];
    await inParallel(folders, PARALLEL, async (folder) => {
      if (await isMade(folder, () => fsp.mkdir(path.join(to, folder), { mode: 0o700 }))) level.push(folder);
    });
    await inParallel(files, PARALLEL, async (file) => {
      signal.throwIfAborted();
      if (result.problem) return;
      const real = await readRealFile(from, file);
      if (real.found !== 'text') {
        result.notCopied.push({ path: file, why: real.found === 'refused' ? real.why : 'being_saved' });
        return;
      }
      bytes += Number(real.stamp.size);
      copied += 1;
      if (bytes > CHANGE_LIMITS.copyBytes) result.problem = 'too_much_data';
      else if (copied > CHANGE_LIMITS.copyFiles) result.problem = 'too_many_files';
      else {
        // Nothing in the copy can be started, and only the user of the app sees it.
        const write = () => fsp.writeFile(path.join(to, file), real.text, { flag: 'wx', mode: 0o600 });
        if (await isMade(file, write)) result.files.set(file, { mode: real.mode });
      }
    });
    if (result.problem) return result;
  }
  result.files = new Map([...result.files].sort(([a], [b]) => (a < b ? -1 : 1)));
  result.notCopied.sort((a, b) => (a.path < b.path ? -1 : 1));
  return result;
}

const nothing = (problem: CopyResult['problem']): CopyResult => ({ files: new Map(), notCopied: [], problem });

export const copyFolder: CopyFolder = async ({ from, to, signal }) => {
  signal.throwIfAborted();
  try {
    if ((await fsp.realpath(from)) !== from || !(await fsp.lstat(from)).isDirectory()) return nothing('folder_missing');
  } catch {
    return nothing('folder_missing');
  }
  await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
  await fsp.mkdir(to, { mode: 0o700 });
  let result: CopyResult | null = null;
  try {
    result = await fillCopy(from, to, signal);
    return result;
  } catch (err) {
    signal.throwIfAborted();
    if (codeOf(err) === 'ENOSPC' || codeOf(err) === 'EDQUOT') return nothing('no_space');
    if ((await fsp.stat(from).catch(() => null)) === null) return nothing('folder_missing');
    throw err;
  } finally {
    // Half a copy would look to an agent as if files were missing.
    if (!result || result.problem) await fsp.rm(to, { recursive: true, force: true });
  }
};

export const removeCopies: RemoveCopies = async (copiesDir, projectId, runId) => {
  const ids = [projectId, runId].filter((id) => id !== undefined);
  if ((runId !== undefined && projectId === undefined) || ids.some((id) => !/^[\w-]+$/.test(id))) {
    throw new Error('This does not name a copy.');
  }
  await fsp.rm(path.join(copiesDir, ...ids), { recursive: true, force: true, maxRetries: 3 });
};

export const shortList: ShortList = (notCopied) => ({
  files: notCopied.slice(0, CHANGE_LIMITS.notCopiedListed),
  counts: countReasons(notCopied),
});
