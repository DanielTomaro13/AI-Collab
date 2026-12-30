import type { LibraryCode } from '../../shared/library-words.js';
import type { ScheduleStore } from './store.js';
import type { World } from './world.js';

const MINUTE = 60_000;
/** How often the scheduler looks. */
export const TICK_MS = 20_000;
/** Without a look for longer than this, the Mac was asleep. */
const GAP_MS = 90_000;
const STAMP_EVERY_MS = MINUTE;
const UPDATE_TAKES_MS = 15 * MINUTE;
/** A Mac that wakes for a moment only goes back to sleep in the middle of an answer. */
const SETTLED_AFTER_MS = 3 * MINUTE;

export type Away = Extract<LibraryCode, 'asleep' | 'off' | 'not_running' | 'updating'>;

/** Notices that nobody has looked for a while, and why. */
export class ClockWatch {
  /** The last look of this process. */
  private lastLook: number | null = null;
  private lastStamp = 0;
  private awakeSince: number | null = null;
  private deviceAt = -Infinity;
  /** This process is the first one of another version of the app. */
  wasUpdated = false;

  constructor(
    private readonly store: ScheduleStore,
    private readonly world: World,
  ) {}

  /** The first task was switched on just now, so nothing was missed before. */
  begin(now: number): void {
    this.lastLook = now;
    this.awakeSince = null;
    this.stamp(now);
  }

  look(now: number): { away: Away | null; wasSetBack: boolean } {
    const { away, wasSetBack } = this.lastLook === null ? this.sinceLastProcess(now) : this.sinceLastLook(now, this.lastLook);
    this.lastLook = now;
    if (away) this.awakeSince = now;
    if (wasSetBack && this.awakeSince !== null) this.awakeSince = Math.min(this.awakeSince, now);
    if (away || wasSetBack || now - this.lastStamp >= STAMP_EVERY_MS) this.stamp(now);
    return { away, wasSetBack };
  }

  /** Nobody has looked for so long that the Mac must have been asleep. */
  isGap(now: number): boolean {
    return this.lastLook !== null && now - this.lastLook > GAP_MS;
  }

  /** The Mac is awake to stay: it has been for some minutes, or a device of the owner has just asked for something. */
  isSettled(now: number): boolean {
    if (this.awakeSince === null || this.deviceAt >= this.awakeSince) return true;
    return now - this.awakeSince >= SETTLED_AFTER_MS;
  }

  deviceAsked(now: number): void {
    this.deviceAt = now;
  }

  private sinceLastLook(now: number, last: number): { away: Away | null; wasSetBack: boolean } {
    return { away: this.isGap(now) ? 'asleep' : null, wasSetBack: last - now > GAP_MS };
  }

  private sinceLastProcess(now: number): { away: Away | null; wasSetBack: boolean } {
    const { build, tick_at: tickAt } = this.store.state();
    if (tickAt === null) return { away: null, wasSetBack: false };
    this.wasUpdated = build !== this.world.build;
    const gap = now - tickAt;
    if (gap <= GAP_MS + STAMP_EVERY_MS) return { away: null, wasSetBack: -gap > GAP_MS };
    if (this.wasUpdated && gap < UPDATE_TAKES_MS) return { away: 'updating', wasSetBack: false };
    return { away: this.world.bootedAt(now) > tickAt ? 'off' : 'not_running', wasSetBack: false };
  }

  private stamp(now: number): void {
    this.lastStamp = now;
    this.store.tick(now, this.world.build);
  }
}
