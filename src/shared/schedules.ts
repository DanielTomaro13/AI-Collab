import type { Wish } from './library.js';
import type { ProviderId, QualityTier } from './types.js';
import type { WorkflowStep } from './workflows.js';

/** When a task comes back. `at` is "HH:MM", the days count from Monday = 1. */
export type TimeRule = { at: string } & (
  | { every: 'day' }
  | { every: 'week'; days: number[] }
  | { every: 'month'; day: number | 'last' }
  | { every: 'once'; date: string }
);

export interface ScheduledTask {
  title: string;
  ask: string;
  question: string;
  text: string;
  steps?: WorkflowStep[];
  needs: Wish[];
  rule: TimeRule;
  zone: string;
  usefulMinutes: number;
  tell: 'always' | 'news';
  remembers: number;
  who: ProviderId[];
  prefer: ProviderId[];
  speed?: QualityTier;
  web: boolean;
  projectId: string | null;
}

export type ScheduleState = 'off' | 'on' | 'paused';
export type ScheduledRunState = 'waiting' | 'running' | 'ready' | 'nothing_new' | 'failed' | 'missed';

/** What the screens show of one task. */
export interface ScheduleView {
  id: string;
  task: ScheduledTask;
  state: ScheduleState;
  /** A code of `library-words.ts`. */
  why: string | null;
  nextDueAt: number | null;
  threadId: string | null;
  wishes: string[];
  onDevice: string | null;
  updatedAt: number;
  history: {
    dueAt: number;
    state: ScheduledRunState;
    why: string | null;
    /** One line can stand for several times that were missed. */
    times: number;
    lastDueAt: number;
    runId: string | null;
    startedAt: number | null;
    seenAt: number | null;
  }[];
}

/** What came, or did not come, since the user was here. */
export interface ScheduleNews {
  taskId: string;
  title: string;
  threadId: string | null;
  dueAt: number;
  state: ScheduledRunState;
  why: string | null;
  /** One line can stand for several times that were missed. */
  times: number;
  finishedAt: number | null;
}

/** All tasks, for the list and the empty conversation. */
export interface SchedulesOverview {
  tasks: ScheduleView[];
  usedToday: number;
  perDay: number;
  allPaused: boolean;
  news: ScheduleNews[];
}

export const SCHEDULE_LIMITS = {
  on: 10,
  kept: 20,
  /** For all tasks together in 24 hours. */
  questionsPerDay: 30,
  wishes: 10,
  wishChars: 200,
  runMinutes: 120,
  history: 100,
  resultsPerConversation: 90,
  remembers: 5,
} as const;

/** The next `n` times after `after`, in milliseconds. */
export function nextTimes(_rule: TimeRule, _zone: string, _after: number, _n: number): number[] {
  return [];
}

export function questionsPerMonth(_rule: TimeRule, _questions: number): number {
  return 0;
}

/** Whether a result says that there is nothing to tell. */
export function isNothingNew(_text: string): boolean {
  return false;
}
