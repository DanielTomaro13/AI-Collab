import { CHANGE_LIMITS, type FileReason } from '../../../shared/changes.js';
import type { ProjectLook } from '../../../shared/machines.js';
import { knownNames } from '../../changes/known-names.js';
import { isToolFolder, sameName } from '../../changes/rules.js';
import type { KnownNames } from '../../changes/types.js';
import { pausing } from './inside.js';
import { isBehind, isMediaName, isMostGone } from './look-at-mac.js';
import type { BaseFile } from './rows.js';
import type { WalkEntry } from './types.js';

/** What a workspace says about the folder of the project, against the base. It is only a list of what to look at. */

/** Something else is there than in the base, by its own word. */
export interface Found {
  /** As the Mac calls it. */
  path: string;
  /** As it is called there. */
  there: string;
  /** Empty: it is not there any more. */
  digest: string;
  bytes: number;
  changedAt: number;
  isNew: boolean;
}

export interface Compared {
  found: Found[];
  /** Changed as well, but it cannot come back. */
  stays: { path: string; why: FileReason; isNew: boolean; digest: string | null }[];
  /** Files of the base that are there as they were. */
  same: string[];
  /** Whether nothing is there and nothing was there in the base. */
  isNothing(path: string): boolean;
  isMostGone: boolean;
}

/** Whether a path lies in one of the folders that the owner chose. `''`: files at the top. With `/` at the end: files right in that folder. */
export function isInPart(path: string, part: readonly string[]): boolean {
  return part.some((folder) => {
    if (folder === '') return !path.includes('/');
    if (folder.endsWith('/')) return path.startsWith(folder) && !path.includes('/', folder.length);
    return path.startsWith(`${folder}/`);
  });
}

/** The names of the base, as the rules for changes of agents want them. */
export const namesOf = (base: ReadonlyMap<string, BaseFile>): KnownNames => knownNames({
  files: new Map([...base.values()].filter(({ why }) => why === null).map(({ path, mode }) => [path, { mode }])),
  notCopied: [...base.values()].flatMap(({ path, why }) => (why === null ? [] : [{ path, why }])),
});

/**
 * `isAll` false: not everything was looked at, so nobody can say what is missing. `part`: nothing else was looked at.
 * Names are judged here, before anything is fetched, and the rest later by its content.
 */
export async function compare(
  base: ReadonlyMap<string, BaseFile>, entries: ReadonlyMap<string, WalkEntry>,
  { isAll, part, signal }: { isAll: boolean; part: readonly string[] | null; signal?: AbortSignal },
): Promise<Compared> {
  const pause = pausing(signal);
  const names = namesOf(base);
  /** A Mac takes two ways to write a name for one. When the one of the Mac is not there, the other one is that file. */
  const onMac = new Map([...base.values()].filter(({ why }) => why === null).map(({ path }) => [sameName(path), path]));
  const seen = new Set<string>();
  const nameOnMac = (path: string): string => {
    if (base.has(path)) return path;
    const other = onMac.get(sameName(path));
    // Only the first one of several. The next ones are in its way.
    return other !== undefined && !entries.has(other) && !seen.has(other) ? other : path;
  };
  const result: Compared = {
    found: [], stays: [], same: [], isMostGone: false,
    isNothing: (path) => isAll && (!part || isInPart(path, part)) && !seen.has(path) && base.get(path)?.why !== null,
  };
  /** A link, or whatever else is no folder. What lies behind it is not missing, but out of reach. */
  const stops = new Set<string>();
  for (const [there, { kind, bytes, digest, changedAt }] of entries) {
    await pause();
    if (kind === 'folder' && isToolFolder(there.slice(there.lastIndexOf('/') + 1))) continue;
    const path = nameOnMac(there);
    const before = base.get(path);
    const isNew = before?.why !== null;
    if (kind === 'folder' && isNew) continue;
    seen.add(path);
    const stay = (why: FileReason): void => void result.stays.push({ path, why, isNew, digest });
    if (kind !== 'folder') stops.add(there);
    if (kind !== 'file') stay(kind === 'link' ? 'link' : 'not_a_file');
    else if (!isNew && digest === before.digest) result.same.push(path);
    else {
      const why = names.problemOf(path);
      if (why) stay(why);
      else if (isMediaName(path) || (!isNew && before.at === null)) stay('not_text');
      else if (digest === null || bytes > CHANGE_LIMITS.fileBytes) stay('too_big');
      else {
        if (isNew) names.add(path);
        result.found.push({ path, there, digest, bytes, changedAt, isNew });
      }
    }
  }
  if (!isAll) return result;
  let [gone, known] = [0, 0];
  for (const { path, why, at } of base.values()) {
    await pause();
    if (why !== null || (part && !isInPart(path, part))) continue;
    known += 1;
    if (seen.has(path) || isBehind(path, stops)) continue;
    gone += 1;
    const whyNot = names.problemOf(path) ?? (at === null ? 'not_text' : null);
    if (whyNot) result.stays.push({ path, why: whyNot, isNew: false, digest: '' });
    else result.found.push({ path, there: path, digest: '', bytes: 0, changedAt: 0, isNew: false });
  }
  result.isMostGone = isMostGone(gone, known);
  return result;
}

/** More than one set can hold. */
export const isTooMuch = (files: readonly Pick<Found, 'bytes'>[]): boolean =>
  files.length > CHANGE_LIMITS.files || files.reduce((sum, { bytes }) => sum + bytes, 0) > CHANGE_LIMITS.textBytes;

/** The first ones of these that one look can hold. */
export function asManyAsFit<T extends Pick<Found, 'path' | 'bytes'>>(files: readonly T[]): T[] {
  let left = CHANGE_LIMITS.textBytes;
  const fits: T[] = [];
  for (const file of [...files].sort(byPath)) if (fits.length < CHANGE_LIMITS.files && (left -= file.bytes) >= 0) fits.push(file);
  return fits;
}
export const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** The first ones of a list. All of them together are never much text, however long a name out of a workspace is. */
export function firstNames<T>(
  list: readonly T[], nameOf: (one: T) => string, most: { count?: number; chars?: number } = {},
): T[] {
  const { count = CHANGE_LIMITS.notCopiedListed, chars: mostChars = 20_000 } = most;
  let chars = 0;
  const end = list.findIndex((one, i) => i === count || (chars += nameOf(one).length) > mostChars);
  return end < 0 ? [...list] : list.slice(0, end);
}

type Some = readonly Pick<Found, 'path' | 'bytes'>[];

/** The folder in which all of them lie, with `/` at the end. */
function commonFolder(files: Some): string {
  const [first] = files;
  let common = first ? first.path.slice(0, first.path.lastIndexOf('/') + 1) : '';
  for (const { path } of files) {
    if (path.startsWith(common)) continue;
    let same = 0;
    while (path[same] === common[same]) same += 1;
    common = common.slice(0, common.slice(0, same).lastIndexOf('/') + 1);
  }
  return common;
}

/** By the folder in `start` in which each of them lies. Those that lie right in there get its own name. */
function split(files: Some, start: string): Map<string, Some> {
  const groups = new Map<string, Pick<Found, 'path' | 'bytes'>[]>();
  for (const file of files) {
    const cut = file.path.indexOf('/', start.length);
    const folder = cut < 0 ? start : file.path.slice(0, cut);
    const group = groups.get(folder);
    if (group) group.push(file);
    else groups.set(folder, [file]);
  }
  return groups;
}

/** The folders out of which the owner chooses, when there is too much for one look. One that is still too large is split where its files part ways. */
export const groupsOf = (files: Some): NonNullable<ProjectLook['tooMany']>['groups'] =>
  [...split(files, '')]
    .flatMap(([folder, some]) => (folder !== '' && isTooMuch(some) ? [...split(some, commonFolder(some))] : [[folder, some] as const]))
    .map(([folder, some]) => ({ folder, files: some.length }))
    .sort((a, b) => b.files - a.files || (a.folder < b.folder ? -1 : 1));
