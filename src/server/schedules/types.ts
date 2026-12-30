import type { RunCeiling } from '../../shared/access.js';
import type { ScheduledTask, SchedulesOverview, ScheduleView } from '../../shared/schedules.js';

/** The device that asks. Null where nobody signs in: on the Mac itself. */
export interface AskingDevice {
  sessionId: string | null;
  label: string | null;
}

export interface SaveSchedule {
  task: ScheduledTask;
  on: boolean;
  /**
   * It stays as it is, off or paused, and is done once right after this. What it may use in connections then has to be
   * agreed to like for one that is switched on.
   */
  tryIt?: boolean;
  /** What the task may use, as it stood on the screen. Missing: as before, which only an unchanged task may. */
  ceiling?: RunCeiling;
  /** `updatedAt` of the version that was changed. */
  basedOn?: number;
  /** Id of the ready-made one it is made from. */
  from?: string;
  /**
   * Asked before a task that uses connections is switched on or tried. Throws unless the owner said yes to exactly this.
   * What it returns switches them on in the conversation of the task.
   */
  permit?(what: { ceiling: RunCeiling; projectId: string | null; threadId: string | null }): (threadId: string) => void;
}

export interface DoNow {
  /** Chosen by the device, so a second tap starts nothing. */
  id: string;
  /** The time that did not run and is made up for. */
  dueAt?: number;
  /** Also when most of the plans is used. */
  anyway?: boolean;
}

/** A wish is taken back by its words: its place may be another one since it was read. */
export type WishChange = { add: string } | { remove: string };

export interface Schedules {
  start(): void;
  stop(): void;
  /** Looks what is due and does it. Calling it once more does no harm. */
  check(): void;
  ofThread(threadId: string): ScheduleView | null;
  overview(): SchedulesOverview;
  /** The one way to switch a task on. The same request again changes nothing. */
  save(id: string, change: SaveSchedule, device: AskingDevice): ScheduleView;
  /** Answers when it is clear whether it can start now. */
  doNow(id: string, how: DoNow, device: AskingDevice): Promise<ScheduleView>;
  wish(id: string, change: WishChange, device: AskingDevice): ScheduleView;
  seen(id: string): void;
  pauseAll(): void;
  goOnWithAll(): void;
  remove(id: string): void;
  /** How many tasks pause when this device is signed out. */
  countOf(sessionId: string): number;
  /** The same device under a new session. What only paused because its time was up goes on. */
  signedInAgain(before: string, device: AskingDevice): void;
}
