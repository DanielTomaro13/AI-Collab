import { randomUUID } from 'node:crypto';
import type { Sheet } from './mac-page-frame.js';

/** Where the browser goes when the work is done, or what it shows. */
export type Outcome = { to: string } | { show: Sheet };

export interface Job {
  readonly id: string;
  /** For the owner, while it takes its time: "Connecting Notion". */
  readonly title: string;
  readonly hint: string;
  outcome: Outcome | null;
  stop(): void;
}

/** Until then the browser simply waits for the answer. Whatever takes longer gets a page that says so. */
const SHORT_MS = 1_200;
const KEPT = 30;

/** Work that takes a while, such as reaching a service. The page itself has no script, so it asks again and again. */
export class Jobs {
  private readonly jobs = new Map<string, { job: Job; ended: Promise<void>; tidiesUp: boolean }>();

  constructor(private readonly onError: (error: unknown) => Outcome) {}

  /** Resolves when the work is done, or after a short while. `tidiesUp`: once it is stopped it still takes away what it has begun. */
  async start(title: string, hint: string, work: (signal: AbortSignal) => Promise<Outcome>, { tidiesUp = false } = {}): Promise<Job> {
    const stopper = new AbortController();
    const job: Job = { id: randomUUID(), title, hint, outcome: null, stop: () => stopper.abort() };
    const ended = work(stopper.signal)
      .catch((error: unknown) => this.onError(error))
      .then((outcome) => void (job.outcome = outcome));
    this.jobs.set(job.id, { job, ended, tidiesUp });
    this.forgetOld();
    let late: NodeJS.Timeout | undefined;
    await Promise.race([ended, new Promise((resolve) => (late = setTimeout(resolve, SHORT_MS)))]);
    clearTimeout(late);
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id)?.job;
  }

  get isBusy(): boolean {
    return [...this.jobs.values()].some(({ job }) => job.outcome === null);
  }

  /** Something is under way that would leave things behind when nobody waits for its end. */
  get hasToTidyUp(): boolean {
    return [...this.jobs.values()].some(({ job, tidiesUp }) => tidiesUp && job.outcome === null);
  }

  async stopAll(): Promise<void> {
    const all = [...this.jobs.values()];
    for (const { job } of all) job.stop();
    await Promise.all(all.map(({ ended }) => ended));
  }

  private forgetOld(): void {
    for (const [id, { job }] of this.jobs) {
      if (this.jobs.size <= KEPT) return;
      if (job.outcome) this.jobs.delete(id);
    }
  }
}
