import { isUtf8 } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CHANGE_LIMITS, type FileReason } from '../../../shared/changes.js';
import { MACHINE_LIMITS } from '../../../shared/machines.js';
import { walkFolder } from '../../changes/copy.js';
import { readRealBytes, textIn } from '../../changes/read.js';
import type { CopyResult } from '../../changes/types.js';
import { digestOf } from './pack.js';
import type { BaseFile } from './rows.js';

/** What of a folder on the Mac may go into a workspace. By the rules of every other copy, and never more than those let through. */

/** One file on the Mac that may go in. */
export interface MacFile {
  digest: string;
  bytes: number;
  mode: number;
  stamp: string | null;
}

export interface MacFolder {
  /** Then nothing in here is complete. */
  problem: CopyResult['problem'];
  texts: Map<string, MacFile>;
  /** Pictures, fonts and sounds that the owner can let in, the smallest first. Nobody has looked inside. */
  media: Map<string, MacFile>;
  /** Everything else, each with the reason. */
  out: Map<string, { why: FileReason; stamp: string | null }>;
  folders: string[];
}

const at = (start: number, ...bytes: (string | number)[]) => (data: Buffer): boolean => {
  const wanted = Buffer.concat(bytes.map((part) => (typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.of(part))));
  return data.subarray(start, start + wanted.length).equals(wanted);
};
const all = (...tests: ((data: Buffer) => boolean)[]) => (data: Buffer): boolean => tests.every((test) => test(data));
const jpg = [at(0, 0xff, 0xd8, 0xff)];
const ttf = [at(0, 0, 1, 0, 0), at(0, 'true')];

/** How a file with this ending begins. One of them has to be right. */
const MEDIA: Record<string, ((data: Buffer) => boolean)[]> = {
  png: [at(0, 0x89, 'PNG\r\n', 0x1a, '\n')],
  jpg,
  jpeg: jpg,
  gif: [at(0, 'GIF87a'), at(0, 'GIF89a')],
  webp: [all(at(0, 'RIFF'), at(8, 'WEBP'))],
  avif: [at(4, 'ftypavif'), at(4, 'ftypavis')],
  ico: [at(0, 0, 0, 1, 0)],
  bmp: [at(0, 'BM')],
  woff: [at(0, 'wOFF')],
  woff2: [at(0, 'wOF2')],
  ttf,
  otf: [at(0, 'OTTO'), ...ttf],
  mp3: [at(0, 'ID3'), (data) => data[0] === 0xff && (data[1]! & 0xe0) === 0xe0],
  wav: [all(at(0, 'RIFF'), at(8, 'WAVE'))],
  ogg: [at(0, 'OggS')],
  m4a: [at(4, 'ftyp')],
};
const beginnings = (name: string): ((data: Buffer) => boolean)[] | undefined => {
  const end = /[^/]\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return end !== undefined && Object.hasOwn(MEDIA, end) ? MEDIA[end] : undefined;
};
export const isMediaName = (name: string): boolean => beginnings(name) !== undefined;
/** Some of the beginnings are letters as well, so a text never counts as one of these, whatever its name is. */
const isMedia = (name: string, data: Buffer): boolean =>
  beginnings(name)?.some((begins) => begins(data)) === true && !(isUtf8(data) && !data.includes(0));

/** Longer names, counted in bytes, cannot be written in a workspace. */
const MOST_NAME_BYTES = 255;
const isLongName = (name: string): boolean => Buffer.byteLength(name.slice(name.lastIndexOf('/') + 1)) > MOST_NAME_BYTES;

/** By this a later look sees that nobody has written into a file since. Null: it cannot be looked at. */
async function stampOf(folder: string, name: string): Promise<string | null> {
  try {
    const { ino, size, mtimeNs, ctimeNs } = await fsp.lstat(path.join(folder, name), { bigint: true });
    return `${ino}.${size}.${mtimeNs}.${ctimeNs}`;
  } catch {
    return null;
  }
}

type Read = { data: Buffer; mode: number; isText: boolean } | { why: FileReason };

/** The content of one file, if it may go in. */
export async function readForCopy(folder: string, name: string): Promise<Read> {
  if (isLongName(name)) return { why: 'bad_name' };
  const real = await readRealBytes(folder, name, { mostBytes: isMediaName(name) ? MACHINE_LIMITS.mediaFileBytes : CHANGE_LIMITS.fileBytes });
  if (real.found !== 'bytes') return { why: real.found === 'refused' ? real.why : 'being_saved' };
  const { data, mode } = real;
  if (isMedia(name, data)) return { data, mode, isText: false };
  const text = isMediaName(name) ? { why: 'not_text' as const } : textIn(data);
  return 'why' in text ? text : { data, mode, isText: true };
}

/** False also when nobody can say, for example because its disk is not there. */
export const isMissing = async (folder: string, name: string): Promise<boolean> => (await readRealBytes(folder, name, { mostBytes: 0 })).found === 'nothing';

/** Of what the owner can let in, as much as there is room for. The others stay out for good. */
function chooseMedia({ media, out }: MacFolder): void {
  let bytes = 0;
  const sorted = [...media].sort(([a, x], [b, y]) => x.bytes - y.bytes || (a < b ? -1 : 1));
  media.clear();
  for (const [name, file] of sorted) {
    bytes += file.bytes;
    if (bytes <= MACHINE_LIMITS.mediaBytes) media.set(name, file);
    else out.set(name, { why: 'too_big', stamp: file.stamp });
  }
}

/**
 * Looks at every file of a folder. `known`: what was read before. A file with the stamp of then is not read again.
 * `text` gets what is in each text that was read, and there is no more of them than the limits of a copy let through.
 */
export async function lookAtFolder(
  from: string, signal: AbortSignal,
  { known, text }: { known?: ReadonlyMap<string, BaseFile>; text?(name: string, data: Buffer, file: MacFile): Promise<void> } = {},
): Promise<MacFolder> {
  const found: MacFolder = { problem: null, texts: new Map(), media: new Map(), out: new Map(), folders: [] };
  // Several large ones at a time would take too much memory.
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = (work: () => Promise<Read>): Promise<Read> => {
    const mine = turn.then(work);
    turn = mine.catch(() => {});
    return mine;
  };
  const stays = (name: string, why: FileReason, stamp: string | null): FileReason => {
    found.out.set(name, { why, stamp });
    return why;
  };
  const { problem, notCopied } = await walkFolder({
    from, signal,
    folder: async (name) => {
      if (isLongName(name)) return 'bad_name';
      found.folders.push(name);
      return null;
    },
    file: async (name) => {
      const stamp = await stampOf(from, name);
      const before = known?.get(name);
      if (before && stamp !== null && before.stamp === stamp) {
        if (before.why !== null) return stays(name, before.why, stamp);
        const { digest, bytes, mode } = before;
        if (before.at === null) {
          found.media.set(name, { digest, bytes, mode, stamp });
          return 'not_text';
        }
        found.texts.set(name, { digest, bytes, mode, stamp });
        return { bytes, mode };
      }
      const work = (): Promise<Read> => readForCopy(from, name);
      const read = await (isMediaName(name) ? inTurn(work) : work());
      signal.throwIfAborted();
      if ('why' in read) return stays(name, read.why, stamp);
      const { data, mode, isText } = read;
      const file: MacFile = { digest: digestOf(data), bytes: data.length, mode, stamp };
      if (!isText) {
        found.media.set(name, file);
        return 'not_text';
      }
      await text?.(name, data, file);
      found.texts.set(name, file);
      return { bytes: data.length, mode };
    },
  });
  for (const one of notCopied) if (!found.media.has(one.path) && !found.out.has(one.path)) found.out.set(one.path, { why: one.why, stamp: null });
  chooseMedia(found);
  return { ...found, problem };
}

/** A file on the Mac against the base. Null: it is not there any more. */
export type MacChanges = Map<string, (MacFile & { isText: boolean }) | null>;

export const isMostGone = (gone: number, all: number): boolean => gone > MACHINE_LIMITS.goneFiles && gone > all / 2;

/** The yes of the owner was not for pictures, fonts and sounds. */
export function withoutMedia(found: MacFolder): MacFolder {
  for (const [name, { stamp }] of found.media) found.out.set(name, { why: 'not_text', stamp });
  found.media.clear();
  return found;
}

/** Whether one of the folders in which it lies is among these. */
export const isBehind = (name: string, stops: { has(name: string): boolean }): boolean => {
  for (let cut = name.lastIndexOf('/'); cut > 0; cut = name.lastIndexOf('/', cut - 1)) if (stops.has(name.slice(0, cut))) return true;
  return false;
};

/** What could go in now and is another version than in the base. What may not go in any more is no change: the older one stays. */
export function changedOnMac(base: ReadonlyMap<string, BaseFile>, { texts, media, out }: MacFolder): { changes: MacChanges; isMostGone: boolean } {
  const changes: MacChanges = new Map();
  const compare = (files: Map<string, MacFile>, isText: boolean): void => {
    for (const [name, file] of files) {
      const before = base.get(name);
      if (before?.why !== null || before.digest !== file.digest) changes.set(name, { ...file, isText });
    }
  };
  compare(texts, true);
  compare(media, false);
  let [gone, known] = [0, 0];
  for (const [name, { why }] of base) {
    if (why !== null) continue;
    known += 1;
    if (texts.has(name) || media.has(name) || out.has(name) || isBehind(name, out)) continue;
    changes.set(name, null);
    gone += 1;
  }
  return { changes: new Map([...changes].sort(([a], [b]) => (a < b ? -1 : 1))), isMostGone: isMostGone(gone, known) };
}

/** Files that were read again and are what they were, for the next look. */
export function newStamps(base: ReadonlyMap<string, BaseFile>, { texts, media, out }: MacFolder): (Pick<BaseFile, 'path' | 'why' | 'digest' | 'mode'> & { stamp: string })[] {
  const same: ReturnType<typeof newStamps> = [];
  for (const [name, before] of base) {
    const file = before.why === null ? (texts.get(name) ?? media.get(name)) : undefined;
    const stamp = before.why === null ? file?.stamp : out.get(name)?.stamp;
    if (!stamp || stamp === before.stamp) continue;
    if (before.why === null ? file!.digest !== before.digest : out.get(name)!.why !== before.why) continue;
    same.push({ path: name, why: before.why, digest: before.digest, mode: file?.mode ?? 0, stamp });
  }
  return same;
}
