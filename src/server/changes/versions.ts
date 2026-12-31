import type { FileReason } from '../../shared/changes.js';
import { countLines, digestOf, renewChange } from './lines.js';
import { marksOf } from './rules.js';
import type { StoredFile, StoredFileInfo } from './store.js';
import type { RealFile } from './types.js';

type Version = Pick<StoredFile, 'path' | 'kind' | 'before' | 'after' | 'mode' | 'digest' | 'added' | 'removed' | 'marks'>;

/** Everything that follows from the two texts, saved with them so that a list never has to load them. */
export function versionOf(path: string, before: string | null, after: string | null, mode: number | null): Version {
  return {
    path,
    kind: before === null ? 'new' : after === null ? 'deleted' : 'changed',
    before,
    after,
    mode,
    digest: digestOf(path, before, after),
    ...countLines(before, after),
    marks: marksOf({ path, before, after, mode }),
  };
}

/** Whether the copy shows the agents' version of the file, and not the owner's. */
export const isInCopy = (file: Pick<StoredFileInfo, 'leftOut' | 'state'>): boolean =>
  !file.leftOut && file.state !== 'clash';

/** Reasons that may be gone a moment later, so they are not written down. */
export const passing = (why: FileReason): boolean => why === 'unreadable' || why === 'being_saved';

export const asClash = (file: StoredFile, why: FileReason): StoredFile => ({ ...file, state: 'clash', problem: why });

/**
 * A waiting change after a look at the real file. Null when that is already as the agents want it.
 * `problemOf` says why the file may not be changed any more, for its name or for a joined text.
 */
export function renewed(
  file: StoredFile,
  real: RealFile,
  problemOf: (path: string, joined: string | null) => FileReason | null,
): StoredFile | null {
  const found = renewChange(file, real);
  if (found.result === 'done') return null;
  if (found.result === 'clash') return asClash(file, found.why);
  const why = problemOf(file.path, found.result === 'joined' ? found.after : null);
  if (why) return asClash(file, why);
  const mode = real.found === 'text' ? real.mode : null;
  if (found.result !== 'joined') {
    return { ...file, mode, state: file.state === 'clash' ? 'ok' : file.state, problem: null };
  }
  return { ...file, ...versionOf(file.path, found.before, found.after, mode), state: 'joined', problem: null };
}
