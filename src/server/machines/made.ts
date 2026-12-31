import fsp from 'node:fs/promises';
import path from 'node:path';
import { MACHINE_LIMITS } from '../../shared/machines.js';
import { copyBack, filesIn, type FileInMachine } from './files-back.js';
import { madeDirOf } from './keeper.js';
import { LineEnded, patience, Refused, type MachineLine } from './line.js';
import { MachineStore, type NewMade, type SeenResult } from './store.js';

/**
 * What is finished for the owner lies in `results` when an answer ends. The app looks there itself, and fetches what is new
 * or different since it last looked. On the Mac a copy is only a file that can be saved: nothing opens or starts it.
 */

export const RESULTS = 'results';

/** For all of them together. Each has a limit of its own as well. */
const ALL_MS = 5 * 60_000;
const { madeFiles, madeFileBytes, madeBytes } = MACHINE_LIMITS;

export interface FetchDeps {
  store: MachineStore;
  madeDir: string;
  now(): number;
  /** One that could not be fetched, for the log. */
  failed(error: unknown): void;
}
type Answer = Pick<NewMade, 'machineId' | 'threadId' | 'runId' | 'messageId'>;

/** What the owner looks for first: not hidden, and not deep in some folder. */
function byWorth(a: FileInMachine, b: FileInMachine): number {
  const parts = (file: FileInMachine): string[] => file.path.split('/');
  const isHidden = (file: FileInMachine): number => Number(parts(file).some((part) => part.startsWith('.')));
  return isHidden(a) - isHidden(b) || parts(a).length - parts(b).length || a.path.localeCompare(b.path, 'en', { numeric: true });
}

/**
 * Never rejects: whatever could not be fetched is still in the workspace. Resolves to the number of new files that got no row,
 * because there were too many or because they took too long.
 */
export async function fetchMade(deps: FetchDeps, answer: Answer, line: MachineLine): Promise<number> {
  const { store, madeDir, now, failed } = deps;
  const over = new AbortController();
  const takeBack = patience(ALL_MS, () => over.abort(new LineEnded('silent')));
  let left: FileInMachine[] = [];
  try {
    const { files } = await filesIn(line, RESULTS, { signal: over.signal });
    const before = store.seenResults(answer.machineId);
    const seen = new Map<string, SeenResult>();
    const see = ({ path: name, bytes, changedAt }: FileInMachine, digest: string | null): void => void seen.set(name, { name, bytes, changedAt, digest });
    left = files.toSorted(byWorth).filter((file) => {
      const known = before.get(file.path);
      if (known) seen.set(file.path, known);
      return known?.bytes !== file.bytes || known.changedAt !== file.changedAt;
    });
    if (left.length === 0 && seen.size === before.size) return 0;
    try {
      const dir = madeDirOf(madeDir, answer.threadId);
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      let room = madeBytes;
      for (let rows = 0; rows < madeFiles && left.length > 0; ) {
        const file = left[0]!;
        const id = MachineStore.newMadeId();
        const copy = path.join(dir, id);
        const got = file.bytes > Math.min(madeFileBytes, room) ? null : await fetchOne(line, file, copy, { mostBytes: Math.min(madeFileBytes, room), signal: over.signal, failed });
        left.shift();
        if (got === 'gone') continue;
        if (got && got.digest === before.get(file.path)?.digest) {
          // Written again, and nothing in it is different.
          await fsp.rm(copy, { force: true });
          see(file, got.digest);
          continue;
        }
        room -= got?.bytes ?? 0;
        store.addMade({ ...answer, id, name: file.path, bytes: got?.bytes ?? file.bytes, digest: got?.digest ?? null, stored: got ? id : null }, now());
        see(file, got?.digest ?? null);
        rows += 1;
      }
      // The next answer brings only what is new after this. Those that were too many are in the workspace.
      if (!over.signal.aborted) for (const file of left) see(file, null);
    } finally {
      store.sawResults(answer.machineId, seen.values());
    }
  } catch (error) {
    failed(error);
  } finally {
    takeBack();
  }
  return left.length;
}

/** Null: it stays in the workspace only. Rejects when nothing more can be fetched. */
async function fetchOne(
  line: MachineLine, { path: name }: FileInMachine, to: string, { failed, ...o }: { mostBytes: number; signal: AbortSignal; failed(error: unknown): void },
): Promise<{ bytes: number; digest: string } | 'gone' | null> {
  try {
    return await copyBack(line, `${RESULTS}/${name}`, to, o);
  } catch (error) {
    if (error instanceof LineEnded && (line.ended || o.signal.aborted)) throw error;
    if (error instanceof Refused && error.code !== 'too_big' && error.code !== 'being_saved') return 'gone';
    if (!(error instanceof Refused)) failed(error);
    return null;
  }
}
