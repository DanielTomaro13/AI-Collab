import path from 'node:path';
import type { FileReason } from '../../../shared/changes.js';
import type { ChangeService, KnownNames } from '../../changes/types.js';
import { namesOf } from './compare.js';
import type { BaseFile, ProjectRow, ProjectRows } from './rows.js';
import type { NamedFiles, ToldProject } from './types.js';

/** What the next AI hears about the project: how it stands, and which files it can name without telling anything new. */

export interface Heard {
  /** What went in for this answer. */
  broughtIn: string[];
  /** Changed on the Mac, and the copy has the older version. */
  onMac: string[];
}

export function toldOf(
  { rows, changes }: { rows: ProjectRows; changes: Pick<ChangeService, 'list'> },
  { row, work, machineId, messageId, suggests }: { row: ProjectRow; work: string; machineId: string; messageId: string; suggests: boolean },
  { broughtIn, onMac }: Heard,
): ToldProject {
  const { threadId } = row;
  const base = rows.base(threadId);
  const known = rows.everInBase(threadId);
  const named = (paths: Iterable<string>): NamedFiles => {
    const all = [...new Set(paths)].sort();
    const inBase = all.filter((one) => known.has(one));
    return { inBase, others: all.length - inBase.length };
  };
  const sets = changes.list(threadId);
  const since = Math.max(rows.endOfLastAnswer(machineId, messageId), row.put!.at);
  const applied = sets.filter(({ status, decidedAt }) => status === 'applied' && (decidedAt ?? 0) >= since);
  const waiting = sets.filter(({ status }) => status === 'open').flatMap(({ files }) => files.filter(({ leftOut }) => !leftOut));
  const { put, inside } = row;
  return {
    inside: inside!, suggests, hasMedia: row.media, putAt: put!.at, files: rows.countBase(threadId).files, leftOut: put!.leftOut,
    broughtIn: named(broughtIn), onMac: named(onMac), waiting: named(waiting.map((file) => file.path)),
    notTaken: named([...rows.inside(threadId).values()].filter(({ fate }) => fate === 'no').map((version) => version.path)),
    applied: named(applied.flatMap(({ files }) => files.filter(({ leftOut }) => !leftOut).map((file) => file.path))),
    staysThere: whyItStays(base, { work, folder: `${work}/${inside!}` }),
  };
}

/**
 * For a path as an AI gives it to a tool: from the folder of the workspace, or whole. Only what the name itself says, or a file
 * that is there: that one of this name stayed out on the Mac is told to the owner alone.
 */
function whyItStays(base: ReadonlyMap<string, BaseFile>, { work, folder }: { work: string; folder: string }): (written: string) => FileReason | null {
  let names: KnownNames | null = null;
  return (written) => {
    const below = path.posix.relative(folder, path.posix.resolve(work, written));
    if (below === '' || below === '..' || below.startsWith('../')) return null;
    return (names ??= namesOf(new Map([...base].filter(([, { why }]) => why === null)))).problemOf(below);
  };
}
