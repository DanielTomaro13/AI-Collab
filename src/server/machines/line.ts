import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { LINE_END_WORDS, MACHINE_LIMITS, REFUSALS, REFUSAL_WORDS, type LineEnd, type RefusalCode } from '../../shared/machines.js';
import { byLine } from '../connections/json-rpc.js';
import type { MachineFolders } from './places/types.js';
import type { FillFile, LineForProjects } from './project/types.js';

/**
 * The app's end of the line to the helper in a machine. The AI is root there and can put anything in the place of the helper.
 * So every answer has to be asked for, has one form, and stays within limits that are counted here. The first one that does
 * not ends the line. Nothing that comes is ever used as a path, a command or an address on the Mac.
 */

/** Nothing comes through this line any more. */
export class LineEnded extends Error {
  constructor(readonly why: LineEnd) {
    super(LINE_END_WORDS[why]);
  }
}

/** The machine answered as it should, and says that it did not do it. */
export class Refused extends Error {
  constructor(readonly code: RefusalCode) {
    super(REFUSAL_WORDS[code]);
  }
}

/** More than the longest true answer: a part of a text in which every character is written as six. */
const MAX_LINE_BYTES = 512 * 1024;
/** How long an answer may take, apart from the time that somebody asked to wait. */
const ANSWER_MS = 30_000;
/** How long the helper gets to end what it started, once its input is closed. */
const END_MS = 6_000;
/** Clocks of two computers never go quite alike. */
const CLOCK_MS = 5_000;

export interface LineOptions {
  answerMs?: number;
  quietMs?: number;
  jobMs?: number;
  /** For tests, which do not want to write 50 MB each time. */
  outputBytes?: number;
  outputsBytes?: number;
}

/**
 * Calls `then` when `ms` have passed for this computer, unless it is taken back before. A Mac that was asleep wakes up hours
 * later by its clock, but the machine was asleep as well. So one look never counts for more than two.
 */
export function patience(ms: number, then: () => void): () => void {
  const every = Math.min(Math.max(ms / 20, 10), 1_000);
  let last = performance.now();
  let passed = 0;
  const looking = setInterval(() => {
    const now = performance.now();
    passed += Math.min(now - last, 2 * every);
    last = now;
    if (passed < ms) return;
    clearInterval(looking);
    then();
  }, every);
  return () => clearInterval(looking);
}

const count = z.number().int().min(0);
/** Half of a character can stand in JSON, but it is no text to the programs of the AIs. */
const isText = (text: string): boolean => !/\p{Cs}/u.test(text);
const text = (most: number) => z.string().max(most).refine(isText);
const NOTHING = z.strictObject({});

const Hello = z.strictObject({ node: z.string().regex(/^v\d{1,3}\.\d{1,3}\.\d{1,3}$/), way: z.enum(['groups', 'marks']) });
const Disk = z.strictObject({ all: count, free: count }).refine(({ all, free }) => free <= all);
const Left = z.strictObject({ left: count });
const Changed = z.strictObject({ line: count.min(1).max(MACHINE_LIMITS.readBytes) });

const LOOK = {
  state: z.enum(['running', 'ended', 'stopped']),
  code: count.max(255).nullable(),
  signal: z.string().regex(/^SIG[A-Z][A-Z0-9]{1,9}$/).nullable(),
  ms: count,
  bytes: count,
  head: text(MACHINE_LIMITS.headChars + MACHINE_LIMITS.tailChars),
  tail: text(MACHINE_LIMITS.tailChars),
  isWhole: z.boolean(),
  hasFile: z.boolean(),
  goesOn: z.boolean(),
};
type Look = z.infer<z.ZodObject<typeof LOOK>>;
const fits = ({ state, code, signal, bytes, head, tail, isWhole }: Look): boolean =>
  (state === 'running' ? code === null && signal === null : state === 'stopped' || (code === null) !== (signal === null)) &&
  head.length + tail.length <= Math.min(bytes, MACHINE_LIMITS.headChars + MACHINE_LIMITS.tailChars) &&
  (!isWhole || tail === '');
const Looked = z.strictObject(LOOK).refine(fits);
const Stopped = z.strictObject({ ...LOOK, left: count }).refine(fits);

const Part = z.strictObject({
  text: text(MACHINE_LIMITS.readPartBytes),
  lines: count.max(MACHINE_LIMITS.readBytes),
  next: count.nullable(),
  isCut: z.boolean(),
});

/** One name, and no way to another place. What a true helper finds in a folder always looks like this. */
const isOneName = (name: string): boolean =>
  name !== '' && name !== '.' && name !== '..' && !/[/\0]/.test(name) && isText(name) && name.length <= 255;
const SEEN = {
  kind: z.enum(['file', 'folder', 'link', 'other']),
  bytes: count,
  /** What Node takes for a date. */
  changedAt: count.max(8.64e15),
};
const Entry = z.strictObject({ name: z.string().refine(isOneName), ...SEEN });
const Listed = z.strictObject({ entries: z.array(Entry).max(MACHINE_LIMITS.listed), next: count.nullable() });

/** The longest path that Linux opens, and one more name. */
const MAX_PATH_CHARS = 4_096 + 256;
/** The way from a folder to something in it or further down, and never out of it. */
const isBelow = (path: string): boolean => path.length <= MAX_PATH_CHARS && path.split('/').every(isOneName);
/** By this, everything in a folder comes right after the folder itself. */
const orderOf = (path: string): string => path.replaceAll('/', '\0');
const Walked = z.strictObject({
  entries: z.array(
    z.strictObject({ path: z.string().refine(isBelow), ...SEEN, mayRun: z.boolean(), digest: z.string().regex(/^[0-9a-f]{64}$/).nullable() })
      .refine(({ kind, bytes, mayRun, digest }) =>
        kind === 'file' ? (digest !== null) === (bytes <= MACHINE_LIMITS.mediaFileBytes) : bytes === 0 && !mayRun && digest === null),
  ).max(MACHINE_LIMITS.listed),
  isAll: z.boolean(),
  now: SEEN.changedAt,
});
/** Which ones did not work, by their number in what was asked. */
const Filled = z.strictObject({ no: z.array(z.tuple([count, z.enum(REFUSALS)])).max(MACHINE_LIMITS.fillFiles) });

const MAX_PIECE_CHARS = Math.ceil(MACHINE_LIMITS.pieceBytes / 3) * 4;
const Piece = z.strictObject({
  data: z.string().max(MAX_PIECE_CHARS).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  bytes: count,
  stamp: z.string().max(100),
});

const Answer = z.union([
  z.strictObject({ id: count, ok: z.unknown() }).refine((answer) => answer.ok !== undefined),
  z.strictObject({ id: count, no: z.enum(REFUSALS) }),
]);

/** A command as it stands now. */
export type JobLook = Look & {
  /** Where the whole output is, in the machine. Null when everything stands here, or when there was no room for it. */
  file: string | null;
};
export type TextPart = z.infer<typeof Part>;
export type FolderEntry = z.infer<typeof Entry>;
export type Walk = z.infer<typeof Walked>;
export type DiskOfMachine = z.infer<typeof Disk>;

interface Waiting {
  answer(ok: unknown): void;
  fail(why: Error): void;
}

export class MachineLine implements LineForProjects {
  /** Why it ended, or null while it is open. */
  ended: LineEnded | null = null;
  /** `marks`: Linux made no groups for the helper, so a program that wants to hide from it can. */
  way: 'groups' | 'marks' = 'marks';
  /** As the machine said when it gave its last sign. */
  disk: DiskOfMachine | null = null;
  private readonly waiting = new Map<number, Waiting>();
  /** Nobody waits for these any more, but their answers may still come. */
  private readonly givenUp = new Set<number>();
  private readonly openedAt = performance.now();
  private readonly answerMs: number;
  private readonly gone: Promise<void>;
  private beats: NodeJS.Timeout | undefined;
  private lastId = 0;

  private constructor(
    private readonly child: ChildProcess,
    private readonly folders: MachineFolders,
    options: LineOptions,
  ) {
    this.answerMs = options.answerMs ?? ANSWER_MS;
    this.gone = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    const receive = byLine((line) => this.receive(line), () => this.end('odd'), MAX_LINE_BYTES);
    child.stdout!.on('data', (chunk: Buffer) => {
      if (!this.ended) receive(chunk);
    });
    // Its last words are no answer, and nobody here would read them.
    child.stderr?.resume();
    child.stdin!.on('error', () => this.end('ended'));
    child.stdout!.on('error', () => this.end('ended'));
    child.stdout!.once('close', () => this.end('ended'));
    // What it has said before may still be on its way.
    void this.gone.then(() => sleep(500, undefined, { ref: false })).then(() => this.end('ended'));
  }

  /** `child` is what a place started. When this fails, whoever holds the machine switches it off. */
  static async open(child: ChildProcess, folders: MachineFolders, options: LineOptions = {}): Promise<MachineLine> {
    const line = new MachineLine(child, folders, options);
    const quietMs = options.quietMs ?? MACHINE_LIMITS.quietMs;
    try {
      const { jobsAtOnce, headChars, tailChars, outputBytes, outputsBytes, outputsMs, readBytes, pieceBytes, listed, walkedBytes, mediaFileBytes, answerMs } = MACHINE_LIMITS;
      const limits = {
        jobs: jobsAtOnce, headChars, tailChars, outputsMs, readBytes, pieceBytes, listed, walkedBytes, mediaFileBytes, quietMs,
        jobMs: options.jobMs ?? answerMs, outputBytes: options.outputBytes ?? outputBytes, outputsBytes: options.outputsBytes ?? outputsBytes,
      };
      const { way } = await line.ask('hello', { folder: folders.work, outputs: folders.outputs, limits }, Hello);
      line.way = way;
      line.disk = await line.ask('beat', {}, Disk);
    } catch (error) {
      line.end('closed');
      throw error;
    }
    line.beats = setInterval(() => {
      line.ask('beat', {}, Disk).then((disk) => (line.disk = disk), () => {});
    }, quietMs / 4);
    line.beats.unref();
    return line;
  }

  /** One request and its answer. `signal` ends the waiting, not what runs in the machine. */
  private ask<T>(what: string, o: object, form: z.ZodType<T>, { waitMs = 0, signal }: { waitMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    if (this.ended) return Promise.reject(this.ended);
    if (signal?.aborted) return Promise.reject(signal.reason as Error);
    const id = (this.lastId += 1);
    return new Promise<T>((resolve, reject) => {
      const over = (): void => {
        takeBack();
        signal?.removeEventListener('abort', giveUp);
        this.waiting.delete(id);
      };
      const giveUp = (): void => {
        over();
        this.givenUp.add(id);
        reject(signal!.reason as Error);
      };
      const takeBack = patience(waitMs + this.answerMs, () => this.end('silent'));
      signal?.addEventListener('abort', giveUp, { once: true });
      this.waiting.set(id, {
        answer: (ok) => {
          const read = form.safeParse(ok);
          if (!read.success) return this.end('odd');
          over();
          resolve(read.data);
        },
        fail: (why) => {
          over();
          reject(why);
        },
      });
      this.child.stdin!.write(`${JSON.stringify({ id, do: what, ...o })}\n`);
    });
  }

  private receive(line: string): void {
    let read: ReturnType<typeof Answer.safeParse>;
    try {
      read = Answer.safeParse(JSON.parse(line));
    } catch {
      return this.end('odd');
    }
    if (!read.success) return this.end('odd');
    const answer = read.data;
    if (this.givenUp.delete(answer.id)) return;
    const waiting = this.waiting.get(answer.id);
    if (!waiting) return this.end('odd');
    if ('no' in answer) waiting.fail(new Refused(answer.no));
    else waiting.answer(answer.ok);
  }

  private end(why: LineEnd): void {
    if (this.ended) return;
    this.ended = new LineEnded(why);
    clearInterval(this.beats);
    for (const waiting of [...this.waiting.values()]) waiting.fail(this.ended);
    void this.letGo();
  }

  /** Closing its input tells a true helper to end what it started. One that does not go is ended itself. */
  private async letGo(): Promise<void> {
    this.child.stdin!.end();
    // Nobody reads what else it says. One that talks on without end notices by this that nobody is there.
    this.child.stdout!.destroy();
    await Promise.race([this.gone, sleep(END_MS, undefined, { ref: false })]);
    this.child.kill('SIGKILL');
  }

  /** Everything that runs in the machine ends too. Resolves when the program that held the line is gone. */
  async close(): Promise<void> {
    this.end('closed');
    await this.gone;
  }

  /** An answer that is impossible, although its form is right. */
  private odd(): never {
    this.end('odd');
    throw this.ended!;
  }

  private seen(job: string, look: Look): JobLook {
    if (look.ms > performance.now() - this.openedAt + CLOCK_MS) this.odd();
    return { ...look, file: look.hasFile ? `${this.folders.outputs}/${job}.txt` : null };
  }

  /** Starts a command under a name of the app's choice, and gives what is known after at most `waitMs`. */
  async run(job: string, command: string, o: { waitMs?: number; signal?: AbortSignal } = {}): Promise<JobLook> {
    if (!/^\w{1,40}$/.test(job)) throw new Error('This is no name for a job.');
    if (command.length > MACHINE_LIMITS.commandChars) throw new Refused('too_big');
    // A program gets its arguments as texts that end with this sign.
    if (command.includes('\0')) throw new Refused('not_text');
    const waitMs = waitOf(o.waitMs);
    return this.seen(job, await this.ask('run', { job, command, waitMs }, Looked, { ...o, waitMs }));
  }

  async look(job: string, o: { waitMs?: number; signal?: AbortSignal } = {}): Promise<JobLook> {
    const waitMs = waitOf(o.waitMs ?? 0);
    return this.seen(job, await this.ask('look', { job, waitMs }, Looked, { ...o, waitMs }));
  }

  /** Ends a command with everything it started. `left`: so many of them did not end, by the word of the machine. */
  async stop(job: string): Promise<JobLook & { left: number }> {
    const { left, ...look } = await this.ask('stop', { job }, Stopped);
    return { ...this.seen(job, look), left };
  }

  /** Ends everything that was started through this line. */
  async stopAll(): Promise<number> {
    return (await this.ask('stop', {}, Left)).left;
  }

  /** A part of a text, whole lines from this one on. The first line is 1. */
  async read(path: string, o: { from?: number; mostBytes?: number } = {}): Promise<TextPart> {
    const from = Math.max(1, Math.floor(o.from ?? 1));
    const most = Math.min(o.mostBytes ?? MACHINE_LIMITS.readPartBytes, MACHINE_LIMITS.readPartBytes);
    const part = await this.ask('read', { path, from, most }, Part);
    const { next, lines } = part;
    if (Buffer.byteLength(part.text) > most || (next !== null && (next <= from || next > lines))) this.odd();
    return part;
  }

  async write(path: string, content: string): Promise<void> {
    if (Buffer.byteLength(content) > MACHINE_LIMITS.writeBytes) throw new Refused('too_big');
    await this.ask('write', { path, text: content }, NOTHING);
  }

  /** Puts a text in the place of another one that is there exactly once. Gives the line where it stands. */
  async change(path: string, old: string, fresh: string): Promise<number> {
    if (Buffer.byteLength(old) + Buffer.byteLength(fresh) > MACHINE_LIMITS.writeBytes) throw new Refused('too_big');
    return (await this.ask('change', { path, old, text: fresh }, Changed)).line;
  }

  /** What is in a folder, in no order, from the `from`th on. `next`: there is more, and it begins there. */
  async list(path: string, from = 0, signal?: AbortSignal): Promise<{ entries: FolderEntry[]; next: number | null }> {
    const listed = await this.ask('list', { path, from }, Listed, { signal });
    const { entries, next } = listed;
    if (next !== null && (entries.length === 0 || next !== from + entries.length)) this.odd();
    return listed;
  }

  /** Sends a file. It gets its name only when all of it is there. */
  async put(path: string, content: Uint8Array | AsyncIterable<Uint8Array>, o: { mayRun?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    const { mayRun = false, signal } = o;
    let at = 0;
    let rest = Buffer.alloc(0);
    const send = async (piece: Buffer, isLast: boolean): Promise<void> => {
      await this.ask('take', { path, at, data: piece.toString('base64'), isLast, mayRun }, NOTHING, { signal });
      at += piece.length;
    };
    for await (const chunk of content instanceof Uint8Array ? [content] : content) {
      rest = Buffer.concat([rest, chunk]);
      let start = 0;
      for (; rest.length - start > MACHINE_LIMITS.pieceBytes; start += MACHINE_LIMITS.pieceBytes) {
        await send(rest.subarray(start, start + MACHINE_LIMITS.pieceBytes), false);
      }
      rest = rest.subarray(start);
    }
    await send(rest, true);
  }

  /**
   * Many small files at once below `base`, which is made if it is not there. Each gets its name only when all of it is there,
   * and those that `isGone` are taken away. Gives the ones that were refused.
   */
  async fill(base: string, files: readonly FillFile[], { signal }: { signal?: AbortSignal } = {}): Promise<{ path: string; why: RefusalCode }[]> {
    if (!files.every(({ path }) => isBelow(path))) throw new Error('This is no way to a file in this folder.');
    const bytes = files.reduce((sum, file) => sum + ('data' in file ? file.data.length : 0), 0);
    if (files.length > MACHINE_LIMITS.fillFiles || bytes > MACHINE_LIMITS.fillBytes) throw new Refused('too_big');
    const sent = files.map((file) => {
      if (!('data' in file)) return file;
      const { buffer, byteOffset, length } = file.data;
      return { ...file, data: Buffer.from(buffer, byteOffset, length).toString('base64') };
    });
    const { no } = await this.ask('fill', { path: base, files: sent }, Filled, { signal });
    if (no.some(([at], i) => at >= files.length || (i > 0 && at <= no[i - 1]![0]))) this.odd();
    return no.map(([at, why]) => ({ path: files[at]!.path, why }));
  }

  /**
   * What is in `base` and in the folders below it, by the order of the names, part by part. `other` is also what cannot be
   * opened there. How the names in `skip` are written, large or small, does not matter. Every answer goes further than the
   * one before, but a helper that lies has names without end: whoever asks counts them up to `walkedNames`.
   */
  async walk(base: string, { skip, after, signal }: { skip: readonly string[]; after?: string; signal?: AbortSignal }): Promise<Walk> {
    if (after !== undefined && !isBelow(after)) throw new Error('This is no way to a file in this folder.');
    const walk = await this.ask('walk', { path: base, skip: skip.map((name) => name.toLowerCase()), after }, Walked, { signal });
    let last = orderOf(after ?? '');
    for (const { path } of walk.entries) {
      const here = orderOf(path);
      if (here <= last) this.odd();
      last = here;
    }
    if (!walk.isAll && walk.entries.length === 0) this.odd();
    return walk;
  }

  /**
   * One file, piece by piece, as it was when the first piece was read. Ends with `too_big` before anything comes, and with
   * `being_saved` when somebody writes into it meanwhile.
   */
  async *pieces(path: string, o: { mostBytes: number; signal?: AbortSignal }): AsyncGenerator<Buffer, void> {
    let at = 0;
    let first: { bytes: number; stamp: string } | undefined;
    do {
      const { data, bytes, stamp } = await this.ask('give', { path, at }, Piece, o);
      first ??= { bytes, stamp };
      if (first.bytes > o.mostBytes) throw new Refused('too_big');
      if (bytes !== first.bytes || stamp !== first.stamp) throw new Refused('being_saved');
      const piece = Buffer.from(data, 'base64');
      // Shorter ones could go on for ever, and longer ones would be more than was allowed.
      if (piece.length !== Math.min(MACHINE_LIMITS.pieceBytes, bytes - at)) this.odd();
      at += piece.length;
      yield piece;
    } while (at < first.bytes);
  }

  /** What was written goes to the disk, before the machine is switched off. */
  async sync(): Promise<void> {
    await this.ask('sync', {}, NOTHING);
  }
}

const waitOf = (ms: number = MACHINE_LIMITS.waitMs): number => Math.min(Math.max(0, Math.round(ms)), MACHINE_LIMITS.longestWaitMs);
