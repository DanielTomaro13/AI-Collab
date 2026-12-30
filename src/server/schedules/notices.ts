import { LOCK_SCREEN, type LibraryCode } from '../../shared/library-words.js';
import { missedInARow, SCHEDULE_LIMITS } from '../../shared/schedules.js';
import type { Logger } from '../logger.js';
import type { WebPushService } from '../push/web-push.js';
import { sayTime } from './briefing.js';
import type { Line, ScheduleStore, StoredTask } from './store.js';
import type { Away } from './watch.js';

/** What the phone of the owner is told, and that it is not told too often. */
export class ScheduleNotices {
  private missed: { stored: StoredTask; line: Line }[] = [];
  private nowPaused: StoredTask[] = [];
  /** Results that came after the Mac was away. They are told together. */
  private late: { count: number; threadId: string | null } | null = null;

  constructor(
    private readonly push: WebPushService,
    private readonly store: ScheduleStore,
    private readonly logger: Logger,
  ) {}

  /** The Mac is back, and some tasks are made up for now. */
  isBack(away: Away): void {
    if (away === 'asleep' || away === 'off') this.late ??= { count: 0, threadId: null };
  }

  paused(stored: StoredTask): void {
    this.nowPaused.push(stored);
  }

  ready(stored: StoredTask, line: Line): void {
    if (this.late) this.late = { count: this.late.count + 1, threadId: line.threadId };
    else this.send(line.threadId, LOCK_SCREEN.taskReady(sayTime(line.dueAt, stored.task.zone)));
  }

  didNotRun(stored: StoredTask, line: Line): void {
    this.missed.push({ stored, line });
  }

  /** Nothing else can start now, so the late results are told. */
  allCaughtUp(): void {
    const late = this.late;
    this.late = null;
    if (late && late.count > 0) this.send(late.threadId, LOCK_SCREEN.tasksReady(late.count));
  }

  /** All tasks of a device pause at once when its time is up. That is one message. */
  flushPaused(): void {
    const [first, ...others] = this.nowPaused.splice(0);
    if (!first) return;
    if (others.length === 0) this.send(first.threadId, LOCK_SCREEN.taskPaused);
    else this.send(null, LOCK_SCREEN.tasksPaused(others.length + 1));
  }

  /** Whatever did not run is told in one sentence for each reason. */
  flushMissed(): void {
    const byReason = new Map<string, { stored: StoredTask; line: Line }[]>();
    for (const one of this.missed.splice(0)) {
      const why = one.line.why ?? '';
      const times = missedInARow(this.store.lines(one.stored.id));
      if (times > SCHEDULE_LIMITS.failures) continue;
      if (times === SCHEDULE_LIMITS.failures && why === ('asleep' satisfies LibraryCode)) {
        this.send(one.stored.threadId, LOCK_SCREEN.alwaysAsleep(this.timeOf(one)));
        continue;
      }
      byReason.set(why, [...(byReason.get(why) ?? []), one]);
    }
    for (const [why, all] of byReason) {
      const [first] = all as [{ stored: StoredTask; line: Line }];
      const count = new Set(all.map(({ stored }) => stored.id)).size;
      const text = count === 1 ? LOCK_SCREEN.taskMissed(this.timeOf(first), why) : LOCK_SCREEN.tasksMissed(count, why);
      this.send(first.stored.threadId, text);
    }
  }

  private timeOf({ stored, line }: { stored: StoredTask; line: Line }): string {
    return sayTime(line.lastDueAt, stored.task.zone);
  }

  private send(threadId: string | null, body: string): void {
    this.push.tell(threadId, body).catch((err: unknown) => {
      this.logger.warn('schedule_notice_not_sent', { error: err instanceof Error ? err.message : String(err) });
    });
  }
}
