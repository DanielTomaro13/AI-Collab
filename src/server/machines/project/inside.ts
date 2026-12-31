import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { MACHINE_LIMITS, type RefusalCode } from '../../../shared/machines.js';
import { LineEnded, Refused, patience, type MachineLine } from '../line.js';
import type { FillFile, WalkEntry } from './types.js';

/** What the app does in the folder of a project in the workspace, by its own requests and with names of its own choice. */

/** One limit for everything together, because a machine that answers each question just in time could go on for days. */
export async function inTime<T>(limitMs: number, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const takeBack = patience(limitMs, () => limit.abort(new LineEnded('silent')));
  try {
    return await work(signal ? AbortSignal.any([signal, limit.signal]) : limit.signal);
  } finally {
    takeBack();
  }
}

/** So long the app may work on one list without a break. */
const STRETCH_MS = 20;

/** For long lists out of a workspace. Now and then the app serves others, and hears when nobody waits for this any more. */
export function pausing(signal?: AbortSignal): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < STRETCH_MS) return;
    await sleep(0);
    signal?.throwIfAborted();
    since = performance.now();
  };
}

export const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const LOOK_MS = 20_000;

/** Runs commands of the app. False: they did not end well, or not in time. */
export async function shell(line: MachineLine, command: string, { limitMs, signal }: { limitMs: number; signal: AbortSignal }): Promise<boolean> {
  const job = `app_${randomBytes(9).toString('hex')}`;
  const until = performance.now() + limitMs;
  const waitMs = (): number => Math.max(0, Math.min(LOOK_MS, until - performance.now()));
  try {
    let look = await line.run(job, command, { waitMs: waitMs(), signal });
    while (look.state === 'running' && performance.now() < until) look = await line.look(job, { waitMs: waitMs(), signal });
    if (look.state === 'running') await line.stop(job);
    return look.state === 'ended' && look.code === 0;
  } catch (error) {
    if (error instanceof Refused) return false;
    throw error;
  }
}

/** Folders in the folder of the workspace that belong to the app. Whatever else a row says is not touched. */
const LEAF = /^\.?[A-Za-z0-9_][A-Za-z0-9._-]{0,59}$/;
const THEIRS = new Set(['from-you', 'results']);
export const isLeaf = (name: string): boolean => LEAF.test(name) && !THEIRS.has(name.toLowerCase());

const DELETE_MS = 2 * 60_000;

/** Deletes folders of the app. Gives those that are gone now. */
export async function deleteFolders(line: MachineLine, work: string, names: readonly string[], signal: AbortSignal): Promise<string[]> {
  const gone: string[] = [];
  for (const name of names) {
    if (!isLeaf(name) || (await shell(line, `rm -rf -- ${quoted(`${work}/${name}`)}`, { limitMs: DELETE_MS, signal }))) gone.push(name);
  }
  return gone;
}

/** The folder of the project gets the name that it has on the Mac, as far as that is a name for every program. */
export function insideName(name: string, nr: number): string {
  const end = nr === 1 ? '' : `-${nr}`;
  const plain = name.normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[._-]+/, '').slice(0, 40 - end.length);
  return `${plain.replace(/[.-]+$/, '') || 'project'}${end}`;
}

/** So many of the same name lie there already before the app gives up. */
const MOST_ALIKE = 50;

/** A name under which nothing lies there. */
export async function freeInsideName(line: MachineLine, work: string, name: string, signal: AbortSignal): Promise<string> {
  for (let nr = 1; nr <= MOST_ALIKE; nr += 1) {
    const inside = insideName(name, nr);
    if (!isLeaf(inside)) continue;
    try {
      await line.list(`${work}/${inside}`, 0, signal);
    } catch (error) {
      if (error instanceof Refused && error.code === 'not_found') return inside;
      if (!(error instanceof Refused)) throw error;
    }
  }
  throw new Refused('failed');
}

/** Larger ones go alone, piece by piece. */
const SMALL_BYTES = MACHINE_LIMITS.fillBytes / 2;
const AT_ONCE = 4;

/** Sends many files into one folder: small ones together, four requests at the same time. */
export class Sender {
  /** Those that were refused, each with the reason. */
  readonly refused: { path: string; why: RefusalCode }[] = [];
  private batch: FillFile[] = [];
  private batchBytes = 0;
  private readonly open = new Set<Promise<void>>();
  private failure: unknown = null;

  constructor(private readonly line: MachineLine, private readonly base: string, private readonly signal: AbortSignal) {}

  /** Resolves when there is room for more. Rejects when nothing goes through any more. */
  async add(file: FillFile): Promise<void> {
    const bytes = 'data' in file ? file.data.length : 0;
    if ('data' in file && bytes > SMALL_BYTES) {
      const { path, data, mayRun } = file;
      this.start(() => this.line.put(`${this.base}/${path}`, data, { mayRun, signal: this.signal }).catch((error: unknown) => {
        if (!(error instanceof Refused)) throw error;
        this.refused.push({ path, why: error.code });
      }));
    } else {
      if (this.batch.length === MACHINE_LIMITS.fillFiles || this.batchBytes + bytes > MACHINE_LIMITS.fillBytes) this.flush();
      this.batch.push(file);
      this.batchBytes += bytes;
    }
    while (this.open.size >= AT_ONCE) await Promise.race(this.open);
    if (this.failure) throw this.failure;
  }

  private flush(): void {
    const files = this.batch;
    if (files.length === 0) return;
    this.batch = [];
    this.batchBytes = 0;
    this.start(async () => void this.refused.push(...(await this.line.fill(this.base, files, { signal: this.signal }))));
  }

  private start(work: () => Promise<unknown>): void {
    const one: Promise<void> = work().then(() => {}, (error: unknown) => void (this.failure ??= error)).finally(() => this.open.delete(one));
    this.open.add(one);
  }

  /** Resolves when all of them are there or refused. */
  async end(): Promise<void> {
    this.flush();
    while (this.open.size > 0) await Promise.race(this.open);
    if (this.failure) throw this.failure;
  }
}

export interface Walked {
  /** By their path, as they came. */
  entries: Map<string, WalkEntry>;
  /** False: there are more than the app looks at. */
  isAll: boolean;
  /** So much the clock of the machine is behind that of the app. */
  behindMs: number;
}

/** What is in a folder and below it. The names begin in `below`, a folder in it, or at the top. */
export async function walkAll(
  line: MachineLine, base: string, { skip, below = '', now, signal }: { skip: readonly string[]; below?: string; now(): number; signal: AbortSignal },
): Promise<Walked> {
  const entries = new Map<string, WalkEntry>();
  const at = below ? `${base}/${below}` : base;
  let behindMs = 0;
  for (let after: string | undefined; ; ) {
    const walk = await line.walk(at, { skip, after, signal });
    behindMs = now() - walk.now;
    for (const entry of walk.entries) {
      const path = below ? `${below}/${entry.path}` : entry.path;
      // Names that do not go on could come for ever.
      if (entries.has(path)) throw new LineEnded('odd');
      entries.set(path, { ...entry, path });
    }
    if (walk.isAll) return { entries, isAll: true, behindMs };
    const last = walk.entries.at(-1);
    if (!last) throw new LineEnded('odd');
    if (entries.size >= MACHINE_LIMITS.walkedNames) return { entries, isAll: false, behindMs };
    after = last.path;
    // A large folder takes many of these, and the app has others to serve.
    await sleep(0);
  }
}
