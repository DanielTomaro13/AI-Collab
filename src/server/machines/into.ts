import fs from 'node:fs';
import path from 'node:path';
import { givenPath, nameFor } from './given.js';
import { LineEnded, Refused, type MachineLine } from './line.js';
import type { MachineStore, SentFile } from './store.js';

/**
 * What the owner has sent goes into `from-you`: files that were given for the workspace, and what was attached to a message.
 * Each goes in once for each machine. An AI may change or delete it there, and that stays so.
 */

export const FROM_YOU = 'from-you';

export interface PutIn {
  /** By the id of the file, its name in `from-you`. */
  names: ReadonlyMap<string, string>;
  /** What did not go in, and why, in words for the owner. */
  leftOut: { file: SentFile; why: string }[];
}

interface IntoDeps {
  store: MachineStore;
  attachmentsDir: string;
  madeDir: string;
}

/** Two files that are only written differently are one to some programs, and to every Mac. */
const alike = (name: string): string => name.normalize('NFC').toLowerCase();

function freeName(wanted: string, taken: Set<string>): string {
  const end = path.extname(wanted);
  const start = wanted.slice(0, wanted.length - end.length);
  let name = wanted;
  for (let nr = 2; taken.has(alike(name)); nr += 1) name = `${start} (${nr})${end}`;
  taken.add(alike(name));
  return name;
}

/** Rejects with a `LineEnded` or the reason of `signal`. A file that is refused stands in the way of no other. */
export async function putIn(
  { store, attachmentsDir, madeDir }: IntoDeps,
  { machineId, threadId, line, signal, begins }: { machineId: string; threadId: string; line: MachineLine; signal: AbortSignal; begins(): void },
): Promise<PutIn> {
  const names = store.filesIn(machineId);
  const missing = store.sentIn(threadId).filter(({ id }) => !names.has(id));
  const leftOut: PutIn['leftOut'] = [];
  if (missing.length === 0) return { names, leftOut };
  begins();
  const taken = new Set([...names.values(), ...(await namesIn(line, signal))].map(alike));
  for (const file of missing) {
    const from = file.attachedAs === null ? givenPath(madeDir, { id: file.id, threadId }) : path.join(attachmentsDir, path.basename(file.attachedAs));
    const name = freeName(nameFor(file.name), taken);
    try {
      await line.put(`${FROM_YOU}/${name}`, fs.createReadStream(from), { signal });
      store.putIn(machineId, file.id, name);
      names.set(file.id, name);
    } catch (error) {
      if (signal.aborted || error instanceof LineEnded) throw error;
      leftOut.push({ file, why: error instanceof Refused ? error.message : 'It is not on your Mac any more.' });
    }
  }
  return { names, leftOut };
}

/** What an AI has put there itself is not written over. */
async function namesIn(line: MachineLine, signal: AbortSignal): Promise<string[]> {
  const names: string[] = [];
  try {
    for (let from: number | null = 0; from !== null; ) {
      const { entries, next } = await line.list(FROM_YOU, from, signal);
      names.push(...entries.map(({ name }) => name));
      from = next;
    }
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
  }
  return names;
}
