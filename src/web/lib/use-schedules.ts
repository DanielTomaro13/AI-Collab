import type { ScheduleNews, SchedulesOverview } from '../../shared/schedules.js';

export interface SchedulesState {
  overview: SchedulesOverview | null;
  /** For the empty conversation, the newest first. */
  news: ScheduleNews[];
  dismissNews: () => void;
  refresh: () => Promise<void>;
}

const NONE: SchedulesState = { overview: null, news: [], dismissNews: () => {}, refresh: async () => {} };

/** The owner's scheduled tasks. `shown`: they, or what is new of them, are on screen. */
export function useSchedules(_opts: { live: boolean; allowed: boolean; shown: boolean }): SchedulesState {
  return NONE;
}
