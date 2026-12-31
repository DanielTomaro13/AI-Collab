import type { ToolActivity } from '../../shared/access.js';
import { CHANGE_LIMITS, type FileProblem } from '../../shared/changes.js';
import type { ChangeStore, StoredFile, StoredSet } from './store.js';
import type { ChangeResult, SwapStep } from './types.js';
import { versionOf } from './versions.js';

/** The rows of a set, for changes from a copy and for those from a workspace. */

type Author = Pick<StoredFile['by'][number], 'agent' | 'messageId'> & { about?: string };

/** Everybody who worked on a file, each once. Who says nothing about it this time keeps what he said before. */
export function authorsOf(by: readonly Author[], goesOn: Pick<StoredFile, 'by'> | null): StoredFile['by'] {
  const authors = new Map(goesOn?.by.map((one) => [one.agent, one]));
  for (const { agent, messageId, about } of by) {
    const before = authors.get(agent)?.about ?? '';
    // The one who worked on it last stands last.
    authors.delete(agent);
    authors.set(agent, { agent, about: about || before, messageId });
  }
  return [...authors.values()];
}

/** The row for a file as agents left it. `goesOn`: the row that this one goes on from, or null when it starts anew. */
export function rowFor(
  file: Pick<SwapStep, 'path' | 'before' | 'after' | 'mode'>,
  o: { by: StoredFile['by']; goesOn: StoredFile | null; findings: StoredFile['findings'] },
): StoredFile {
  const { goesOn } = o;
  return {
    ...versionOf(file.path, file.before, file.after, file.mode),
    seenDigest: goesOn?.seenDigest ?? null,
    leftOut: false,
    state: goesOn?.state ?? 'ok',
    problem: null,
    by: o.by,
    checks: goesOn?.checks ?? [],
    findings: o.findings,
    baseDigest: null,
    insideDigest: null,
  };
}

const bytesOf = ({ before, after }: Pick<StoredFile, 'before' | 'after'>): number =>
  Math.max(Buffer.byteLength(before ?? ''), Buffer.byteLength(after ?? ''));

/** More than one set can hold. What the owner left out does not count. */
export function isTooMuch(rows: Iterable<StoredFile>): boolean {
  const waiting = [...rows].filter((file) => !file.leftOut);
  return (
    waiting.length > CHANGE_LIMITS.files || waiting.reduce((sum, file) => sum + bytesOf(file), 0) > CHANGE_LIMITS.textBytes
  );
}

/** Saves the rows that are different now, in the open set of the conversation or in a new one. `row` null: it goes. */
export function saveRows(
  store: ChangeStore,
  set: StoredSet | null,
  o: Pick<StoredSet, 'threadId' | 'runId' | 'folderPath' | 'folderName' | 'notCopied' | 'workspace'>,
  { changes, isEmpty }: { changes: ReadonlyArray<{ path: string; row: StoredFile | null }>; isEmpty: boolean },
): void {
  if (isEmpty) {
    if (set) store.dropSet(set.id);
    return;
  }
  const id = set?.id ?? store.createSet({ ...o, now: Date.now() });
  if (set) {
    store.saveSet({ ...set, runId: o.runId, notCopied: o.notCopied, note: null });
    if (set.workspace || o.workspace) store.saveWorkspace(id, o.workspace);
  }
  for (const { path, row } of changes) {
    if (row) store.saveFile(id, row);
    else store.dropFile(id, path);
  }
}

const namesOf = (files: ReadonlyArray<{ path: string }>): string[] => [...new Set(files.map((file) => file.path))];
const activity = (files: readonly string[], outcome: ToolActivity['outcome']): ToolActivity[] =>
  files.map((file) => ({ kind: 'change_file', ...(file ? { detail: file.slice(0, 300) } : {}), outcome }));

/** With what the message shows of it. */
export const placedResult = (changed: string[], failed: FileProblem[]): ChangeResult => ({
  changed,
  failed,
  activity: [...activity(namesOf(failed), 'failed'), ...activity(changed, 'used')],
  problem: null,
});

export const nothingPlaced = (problem: ChangeResult['problem']): ChangeResult => ({ changed: [], failed: [], activity: [], problem });
