import type { ScheduleView } from '../../shared/schedules.js';

export interface Schedules {
  start(): void;
  stop(): void;
  /** Looks what is due and does it. Calling it once more does no harm. */
  check(): void;
  ofThread(threadId: string): ScheduleView | null;
}
