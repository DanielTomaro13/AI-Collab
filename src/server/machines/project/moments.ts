import type { FileProblem } from '../../../shared/changes.js';
import type { BackTo } from '../../../shared/machines.js';
import { shortList } from '../../changes/copy.js';
import type { WorkspaceChanges } from '../../changes/types.js';
import type { BaseFile, ProjectRow, ProjectRows } from './rows.js';
import type { OnTheWay, ProjectMark, VersionThere } from './types.js';
import { NEW_FILE_MODE } from './way-back.js';

/** What of the project belongs to a saved state of the workspace, and how it stands after going back to one. */

/** Null only when nothing of a project was ever in the machine that is there now. */
export function markOf(
  row: ProjectRow | null, machineMadeAt: number | null,
  { onTheWay, there, applied }: { onTheWay: readonly OnTheWay[]; there: readonly VersionThere[]; applied: readonly string[] },
): ProjectMark | null {
  if (!row || machineMadeAt === null || row.madeAt !== machineMadeAt) return null;
  const isIn = row.state === 'in';
  return {
    project: row.project, name: row.name, path: row.path, nr: isIn ? row.nr : null, inside: isIn ? row.inside : null,
    putAt: isIn ? (row.put?.at ?? null) : null, unseen: isIn ? row.unseen : [], leaves: row.leaves,
    ...(isIn && onTheWay.length > 0 ? { onTheWay: [...onTheWay] } : {}),
    ...(isIn && there.length > 0 ? { there: there.map(({ path, digest }) => ({ path, digest })) } : {}),
    ...(isIn && applied.length > 0 ? { applied: [...applied] } : {}),
  };
}

const outOf = (base: ReadonlyMap<string, BaseFile>): FileProblem[] => [...base.values()].flatMap(({ path, why }) => (why === null ? [] : [{ path, why }]));
export const once = (names: readonly (string | null)[]): string[] => [...new Set(names.filter((name) => name !== null))];

/** The project of the mark is the one that is chosen now. */
const isStillChosen = (row: ProjectRow | null, mark: ProjectMark): boolean =>
  row !== null && row.yesAt !== null && row.project === mark.project && row.path === mark.path;

/** What `goBackTo` would make of it, in the words of the question that the owner is asked before. */
export function afterGoingBack(rows: ProjectRows, threadId: string, mark: ProjectMark | null): Pick<BackTo, 'project' | 'deletes'> {
  const row = rows.get(threadId);
  const isSame = mark !== null && isStillChosen(row, mark);
  const countsAgain = isSame && mark.nr !== null && rows.hasBase(threadId, mark.nr);
  return {
    ...(row && row.yesAt !== null ? { project: { name: row.name, isAnew: !countsAgain } } : {}),
    ...(mark && mark.inside !== null && !isSame ? { deletes: mark.name } : {}),
  };
}

/**
 * What the owner has decided on the Mac since counts, although the workspace went back to before that. What was undone is not in
 * common any more, but only there. What was applied is in common.
 */
function asDecided(rows: ProjectRows, threadId: string, then: Map<string, BaseFile>, mark: ProjectMark): { base: Map<string, BaseFile>; there: VersionThere[] } {
  const { applied = [] } = mark;
  const there = new Map((mark.there ?? []).map((one) => [one.path, one.digest]));
  /** False: its text is not kept any more, or the file stayed out. */
  const move = (path: string, digest: string): boolean => {
    const before = then.get(path);
    const place = digest === '' ? null : rows.placeOf(threadId, path, digest);
    if (place === undefined || (before && before.why !== null)) return false;
    if (place === null) then.delete(path);
    else then.set(path, { path, why: null, digest, ...place, mode: before?.mode || NEW_FILE_MODE, stamp: null });
    return true;
  };
  for (const { path, base, inside } of rows.undoneOf(threadId, applied)) {
    if ((then.get(path)?.digest ?? '') === inside && move(path, base) && !there.has(path)) there.set(path, inside);
  }
  for (const [path, digest] of there) {
    if (rows.wasApplied(threadId, path, then.get(path)?.digest ?? '', digest, applied)) move(path, digest);
  }
  return { base: then, there: [...there].map(([path, digest]) => ({ path, digest })) };
}

/**
 * The workspace is as it was at the time of the mark. The base of then counts again, under a new number, when the project is still
 * chosen and is the same. Otherwise its folder of then has to go, and the project goes in anew if the yes still counts.
 */
export function goBackTo(
  { rows, changes }: { rows: ProjectRows; changes: Pick<WorkspaceChanges, 'wentBack'> }, threadId: string, mark: ProjectMark | null, { madeAt, now }: { madeAt: number; now: number },
): void {
  rows.transaction(() => {
    const row = rows.get(threadId);
    if (!row) {
      changes.wentBack(threadId, []);
      if (!mark) return;
      // It has to be known that something of a project is in there, because not everybody may work with that.
      rows.begin(threadId, { id: mark.project, path: mark.path, name: mark.name });
      rows.set(threadId, { madeAt, leaves: once([...mark.leaves, mark.inside]) });
      return;
    }
    const then = mark && mark.nr !== null && isStillChosen(row, mark) ? rows.base(threadId, mark.nr) : null;
    if (mark && then && then.size > 0) {
      const { base, there } = asDecided(rows, threadId, then, mark);
      rows.startBase(threadId, base.values());
      rows.doubtVersions(threadId);
      rows.areThere(threadId, there, rows.nextSeen(threadId, now));
      // So what the owner decides about these now counts for the workspace as well, also before the next look.
      changes.wentBack(threadId, there.map(({ path, digest }) => ({ path, baseDigest: base.get(path)?.digest ?? '', insideDigest: digest })));
      // Those of now are not on the way to the workspace of then, and those of then have not been looked for there.
      rows.areThrough(threadId);
      rows.onTheWay(threadId, mark.onTheWay ?? []);
      const { files, bytes } = rows.countBase(threadId);
      rows.set(threadId, {
        state: 'in', inside: mark.inside, madeAt, unseen: mark.unseen, leaves: mark.leaves, look: null, part: null, wish: null,
        put: row.put && { ...row.put, at: mark.putAt ?? row.put.at, files, bytes, leftOut: shortList(outOf(base)) },
      });
      return;
    }
    changes.wentBack(threadId, []);
    rows.set(threadId, {
      state: row.yesAt === null ? 'out' : 'wanted', inside: null, madeAt: mark ? madeAt : null, unseen: [], look: null, part: null, wish: null,
      leaves: once([...(mark?.leaves ?? []), mark?.inside ?? null]),
    });
  });
}
