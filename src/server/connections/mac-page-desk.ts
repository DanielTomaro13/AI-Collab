import type { Context } from 'hono';
import { AppError } from '../../shared/errors.js';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { keysOf, type ConnectionKeyFiles } from './keys.js';
import { sheet, type Sheet } from './mac-page-frame.js';
import { Jobs, type Outcome } from './mac-page-jobs.js';
import type { Note, Typed } from './mac-page-views.js';
import { ConnectionStore } from './store.js';
import { ServiceError, type ConnectionKeys, type ConnectionRecord, type NewConnection } from './types.js';

const KEPT_NOTES = 100;

export const STOPPED = 'It was stopped.';

/** Something the owner entered cannot be used. The words are for them. */
export class PageError extends Error {}

/** For work that does not listen to `signal`: it ends some time later, and nobody waits for it. */
export function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(new PageError(STOPPED));
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject);
  });
}

/** What may be said on the page about an error. Everything else goes to the Terminal. */
export function wordsOf(error: unknown): string {
  if (error instanceof ServiceError || error instanceof AppError || error instanceof PageError) return error.message;
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  return 'Something went wrong. The Terminal window says more.';
}

/** What gives agents more than they have. Only `mac-page.ts` can do it, for every part of the page. */
export interface Giving {
  /**
   * Adds a connection and looks at its tools. When that fails it is taken away again, and `otherwise` says what the
   * owner sees. `prepare` installs a program.
   */
  connect(
    next: Omit<NewConnection, 'slug'>,
    keys: ConnectionKeys,
    o: { signal: AbortSignal; otherwise(problem: string): Outcome; prepare?(connection: ConnectionRecord): Promise<void> },
  ): Promise<Outcome>;
  allow(callId: string, digest: string, answer: 'once' | 'always'): 'taken' | 'already' | 'over' | 'other';
}

/** What every part of the page works with: the data, what is under way, and the way to show something. */
export class Desk {
  readonly store: ConnectionStore;
  readonly keys: ConnectionKeyFiles;
  readonly jobs = new Jobs((error) => ({ to: this.pathWith('/', { words: wordsOf(error) }) }));
  private readonly notes = new Map<string, Note>();
  private counted = 0;

  constructor(
    readonly config: AppConfig,
    readonly db: DbClient,
    /** The random part of the address, with a slash in front. */
    readonly base: string,
  ) {
    this.store = new ConnectionStore(db);
    this.keys = keysOf(config.dataDir);
  }

  show(c: Context, page: Sheet, status: 200 | 400 | 404 | 422 = 200): Response | Promise<Response> {
    return c.html(sheet(page), status);
  }

  /** The address holds only the number of the note, so nobody can write words for the page into a link. */
  pathWith(to: string, note: Note): string {
    const id = String((this.counted += 1));
    this.notes.set(id, note);
    if (this.notes.size > KEPT_NOTES) this.notes.delete(this.notes.keys().next().value!);
    return `${to}?note=${id}`;
  }

  noteOf(c: Context): Note | null {
    return this.notes.get(c.req.query('note') ?? '') ?? null;
  }

  go(c: Context, to: string, note?: Note): Response {
    return c.redirect(`${this.base}${note ? this.pathWith(to, note) : to}`, 303);
  }

  /** Does something that takes a while, and then goes on to what it says. */
  async work(c: Context, title: string, hint: string, work: (signal: AbortSignal) => Promise<Outcome>): Promise<Response> {
    const job = await this.jobs.start(title, hint, work);
    return this.go(c, job.outcome && 'to' in job.outcome ? job.outcome.to : `/wait/${job.id}`);
  }
}

/** The fields of a form that was sent. */
export async function typedIn(c: Context): Promise<Typed> {
  const body = await c.req.parseBody();
  return Object.fromEntries(Object.entries(body).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}
