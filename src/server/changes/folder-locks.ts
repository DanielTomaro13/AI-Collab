import path from 'node:path';

interface Turn {
  folder: string;
  writes: boolean;
  started: boolean;
  over: Promise<void>;
}

/** True when one folder is the other or lies inside it. A file can then belong to both. */
export function foldersOverlap(a: string, b: string): boolean {
  const inside = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(`${outer}${path.sep}`);
  return inside(a, b) || inside(b, a);
}

/** Settles like `work`, or rejects as soon as `signal` is aborted. `work` itself goes on. */
export async function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  signal.throwIfAborted();
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** Whoever copies a project folder or writes to it does so alone, in the order of asking. */
export class FolderLocks {
  private readonly turns: Turn[] = [];

  async run<T>(folder: string, what: 'read' | 'write', work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const before = this.turns.filter((turn) => foldersOverlap(turn.folder, folder)).map((turn) => turn.over);
    let end!: () => void;
    const over = new Promise<void>((resolve) => (end = resolve));
    const turn: Turn = { folder, writes: what === 'write', started: false, over };
    this.turns.push(turn);
    try {
      await untilAborted(Promise.all(before), signal);
      turn.started = true;
      return await work();
    } finally {
      this.turns.splice(this.turns.indexOf(turn), 1);
      end();
    }
  }

  isWriting(folder: string): boolean {
    return this.turns.some((turn) => turn.writes && turn.started && foldersOverlap(turn.folder, folder));
  }

  /** Resolves when nobody writes to a folder, or waits to do so. */
  async noWriters(): Promise<void> {
    await Promise.all(this.turns.filter((turn) => turn.writes).map((turn) => turn.over));
  }
}
