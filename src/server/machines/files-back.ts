import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import { MACHINE_LIMITS } from '../../shared/machines.js';
import { LineEnded, Refused, patience, type MachineLine } from './line.js';

/**
 * Files on their way out of a machine. The app reads them itself: plain files only, never through a link, never with a
 * program of the place. Their names are only ever sent back into the machine or shown. On the Mac the app chooses the names.
 */

export interface FileInMachine {
  /** Below the folder that was asked for, with `/` between the parts. */
  path: string;
  /** As the machine says. What is copied is counted again. */
  bytes: number;
  changedAt: number;
}

export interface FilesInMachine {
  files: FileInMachine[];
  /** Links, and names that cannot be shown as they are. */
  leftOut: number;
  /** False: there is more than the app looks at. */
  isAll: boolean;
}

/** Signs that nobody sees, that end a line, or that turn the text after them around. */
const UNCLEAN = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\\\uFFFD\u202a-\u202e\u2066-\u2069]/u;

const { filesLookedAt, foldersLookedAt, foldersDeep, filesMs } = MACHINE_LIMITS;

/** One limit for everything, because a machine that answers each question just in time could go on for days. */
async function inTime<T>(work: (signal: AbortSignal) => Promise<T>, { signal, limitMs = filesMs }: InTime): Promise<T> {
  const limit = new AbortController();
  const takeBack = patience(limitMs, () => limit.abort(new LineEnded('silent')));
  try {
    return await work(signal ? AbortSignal.any([signal, limit.signal]) : limit.signal);
  } finally {
    takeBack();
  }
}

interface InTime {
  signal?: AbortSignal;
  limitMs?: number;
}

/** Every plain file in a folder and the folders below it, one folder after the other. A folder that is not there is empty. */
export const filesIn = (line: MachineLine, folder: string, o: InTime = {}): Promise<FilesInMachine> =>
  inTime((signal) => lookInto(line, folder, signal), o);

async function lookInto(line: MachineLine, folder: string, signal: AbortSignal): Promise<FilesInMachine> {
  const found: FilesInMachine = { files: [], leftOut: 0, isAll: true };
  const folders = [{ path: '', depth: 1 }];
  let lookedAt = 0;
  for (let i = 0; i < folders.length; i += 1) {
    const { path, depth } = folders[i]!;
    for (let from: number | null = 0; from !== null; ) {
      let listed: Awaited<ReturnType<MachineLine['list']>>;
      try {
        listed = await line.list([folder, path].filter(Boolean).join('/'), from, signal);
      } catch (error) {
        // An AI may take a folder away, or put a link in its place, while the app looks.
        if (!(error instanceof Refused)) throw error;
        break;
      }
      for (const { name, kind, bytes, changedAt } of listed.entries) {
        if ((lookedAt += 1) > filesLookedAt) return { ...found, isAll: false };
        const below = path ? `${path}/${name}` : name;
        if (UNCLEAN.test(name) || kind === 'link' || kind === 'other') found.leftOut += 1;
        else if (kind === 'file') found.files.push({ path: below, bytes, changedAt });
        else if (depth < foldersDeep && folders.length < foldersLookedAt) folders.push({ path: below, depth: depth + 1 });
        else found.isAll = false;
      }
      from = listed.next;
    }
  }
  return found;
}

const TRIES = 3;

/**
 * Copies a file out of the machine into a new one on the Mac, which only the app can read and nobody can start. `to` is the
 * app's own path. When this fails, there is no file.
 */
export const copyBack = (
  line: MachineLine, path: string, to: string, { mostBytes, ...o }: { mostBytes: number } & InTime,
): Promise<{ bytes: number; digest: string }> => inTime((signal) => copy(line, path, to, { mostBytes, signal }), o);

async function copy(line: MachineLine, path: string, to: string, o: { mostBytes: number; signal: AbortSignal }): Promise<{ bytes: number; digest: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const file = await fsp.open(to, 'wx', 0o600);
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      for await (const piece of line.pieces(path, o)) {
        await file.writeFile(piece);
        hash.update(piece);
        bytes += piece.length;
      }
      await file.close();
      return { bytes, digest: hash.digest('hex') };
    } catch (error) {
      await file.close().catch(() => {});
      await fsp.rm(to, { force: true });
      if (attempt === TRIES || !(error instanceof Refused && error.code === 'being_saved')) throw error;
    }
  }
}
