import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CHANGE_LIMITS, type FileReason } from '../../shared/changes.js';
import { scanForSecrets } from '../hooks/secret-guard.js';
import { nameProblem, sameName } from './rules.js';
import type { FileStamp, ReadRealFile, RealFile } from './types.js';

const TRIES = 3;
/** Pictures and programs give themselves away here, so that big ones are not read to the end. */
const FIRST_BYTES = 8192;

const refused = (why: FileReason): RealFile => ({ found: 'refused', why });

export const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? '';

export function stampOf(stat: fs.BigIntStats): FileStamp {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
}

export function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * Whether `expected` is reached without a link, judged by the path the system gives for it. Disks
 * differ in how they store accents, but not in letter case: there it was renamed.
 */
export function detour(expected: string, real: string): 'link' | 'same_name' | null {
  if (real === expected || real.normalize('NFC') === expected.normalize('NFC')) return null;
  return sameName(real) === sameName(expected) ? 'same_name' : 'link';
}

/** There is no file. Finds out whether one could be made: nothing on the way may be a link or a file. */
async function lookAtGap(folder: string, relative: string): Promise<RealFile> {
  let last = folder;
  for (const part of relative.split('/')) {
    const next = path.join(last, part);
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(next);
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') return refused(codeOf(err) === 'ENOTDIR' ? 'not_a_file' : 'unreadable');
      break;
    }
    if (stat.isSymbolicLink()) return refused('link');
    if (!stat.isDirectory()) return refused('not_a_file');
    last = next;
  }
  try {
    const problem = detour(last, await fsp.realpath(last));
    return problem ? refused(problem) : { found: 'nothing' };
  } catch {
    // The folder itself is gone, for example with its disk. That says nothing about the file.
    return refused('unreadable');
  }
}

/** The content with the state of the file before it was read, or why it is not taken. */
async function readOnce(file: string): Promise<{ data: Buffer; stat: fs.BigIntStats } | FileReason | 'nothing' | 'retry'> {
  let handle: fsp.FileHandle;
  try {
    // Never through a link in the last place, and without waiting for somebody to write into a pipe.
    handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    switch (codeOf(err)) {
      case 'ENOENT':
      case 'ENOTDIR':
        return 'nothing';
      case 'ELOOP':
        return 'link';
      case 'ENXIO':
      case 'ENOTSUP':
      case 'EOPNOTSUPP':
        return 'not_a_file';
      default:
        return 'unreadable';
    }
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return 'not_a_file';
    if (stat.size > BigInt(CHANGE_LIMITS.fileBytes)) return 'too_big';
    const data = Buffer.allocUnsafe(Number(stat.size));
    for (let length = 0; length < data.length; ) {
      const until = length < FIRST_BYTES ? Math.min(FIRST_BYTES, data.length) : data.length;
      const { bytesRead } = await handle.read(data, length, until - length, length);
      if (bytesRead === 0) return 'retry';
      if (data.subarray(length, length + bytesRead).includes(0)) return 'not_text';
      length += bytesRead;
    }
    return { data, stat };
  } catch {
    return 'unreadable';
  } finally {
    await handle.close();
  }
}

/** `folder` must be the canonical path, as it is stored for a project. */
export const readRealFile: ReadRealFile = async (folder, relative, { written } = { written: false }) => {
  const byName = nameProblem(relative);
  if (byName && (!written || byName === 'outside' || byName === 'bad_name')) return refused(byName);
  const file = path.join(folder, relative);
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    const read = await readOnce(file);
    if (read === 'nothing') return lookAtGap(folder, relative);
    if (read === 'retry') continue;
    if (typeof read === 'string') return refused(read);
    try {
      const problem = detour(file, await fsp.realpath(file));
      if (problem) return refused(problem);
      // Written meanwhile, or another file has taken the name.
      if (!sameStamp(read.stat, await fsp.lstat(file, { bigint: true }))) continue;
    } catch {
      continue;
    }
    if (!isUtf8(read.data)) return refused('not_text');
    const text = read.data.toString('utf8');
    if (!written && scanForSecrets(text).hasSecrets) return refused('secret_text');
    return { found: 'text', text, mode: Number(read.stat.mode & 0o777n), stamp: stampOf(read.stat) };
  }
  return refused('being_saved');
};
