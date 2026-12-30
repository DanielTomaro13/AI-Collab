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
  /** Ids of the connections it uses, sorted. Missing: none. */
  connections?: string[];
}

export type ScheduleState = 'off' | 'on' | 'paused';
export type ScheduledRunState = 'waiting' | 'running' | 'ready' | 'nothing_new' | 'failed' | 'missed';

/** A connection that a task needs and cannot use now. */
export interface LackingConnection {
  /** Null: it is not there any more, so nobody knows its name. */
  name: string | null;
  /** `off_here`: in the conversation of the task. `asks`: nothing that was agreed to runs without asking. */
  why: 'off' | 'off_here' | 'sign_in' | 'asks' | 'no_agent' | 'gone';
}

/** What the sentence about a problem is filled with. */
export interface ProblemFacts {
  agent?: ProviderId;
  until?: number;
  need?: 'web' | 'folder' | 'connection';
  /** Which connections those are. Missing in what was written down before they were named. */
  lacks?: LackingConnection[];
  /** The code of the last problem, for a task that is paused after three of them. */
  last?: string;
}

/** Fills "This task needs …, and it is switched off now." */
export const NEED_WORDS: Record<NonNullable<ProblemFacts['need']>, string> = {
  web: 'web search',
  folder: 'its project folder',
  connection: 'a connection',
};

/** One time of a task, or several in a row that were missed. */
export interface ScheduledRun {
  dueAt: number;
  state: ScheduledRunState;
  /** A code of `library-words.ts`. */
  why: string | null;
  about?: ProblemFacts;
  /** One line can stand for several times that were missed. */
  times: number;
  lastDueAt: number;
  runId: string | null;
  /** Where its result is. A task goes on in a new conversation after many results. */
  threadId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  seenAt: number | null;
  /** Steps in connections that needed the owner's yes, so they were not done. Missing: none. */
  leftOut?: number;
  /** Steps in connections of which nobody knows whether they were done. The owner has not looked yet. Missing: none. */
  unsure?: number;
}

/** What the screens show of one task. */
export interface ScheduleView {
  id: string;
  task: ScheduledTask;
  /** The ready-made one it was made from. */
  fromId: string | null;
  state: ScheduleState;
  /** A code of `library-words.ts`. */
  why: string | null;
  about?: ProblemFacts;
  /** Of a task that is on: the connections without which it cannot run the next time. Missing: none. */
  lacks?: LackingConnection[];
  nextDueAt: number | null;
  threadId: string | null;
  wishes: string[];
  onDevice: string | null;
  updatedAt: number;
  /** Newest first. */
  history: ScheduledRun[];
}

/** What came, or did not come, since the user was here. */
export interface ScheduleNews {
  taskId: string;
  title: string;
  threadId: string | null;
  dueAt: number;
  /** `paused`: the task itself, and not by the owner. */
  state: ScheduledRunState | 'paused';
  why: string | null;
  /** One line can stand for several times that were missed. */
  times: number;
  finishedAt: number | null;
  /** The time of day of the task, and where that counts. */
  at: string;
  zone: string;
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
  /** Characters of what the user asks for, and of what the task says about it. */
  question: 4_000,
  text: 5_000,
  wishes: 10,
  wishChars: 200,
  runMinutes: 120,
  /** How long a time is still useful, at the least. */
  usefulMinutes: 30,
  history: 100,
  resultsPerConversation: 90,
  remembers: 5,
  /** After so many failures in a row, and so many results that nobody opened, a task pauses. */
  failures: 3,
  unopened: 10,
} as const;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** The longest way to the next last day of a month, and more. */
const DAYS_TO_LOOK = 62;

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

function zoneFormat(zone: string): Intl.DateTimeFormat {
  let format = zoneFormats.get(zone);
  if (!format) {
    const number = 'numeric' as const;
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: number,
      month: number,
      day: number,
      hour: number,
      minute: number,
      second: number,
    });
    zoneFormats.set(zone, format);
  }
  return format;
}

export function isZone(zone: string): boolean {
  try {
    return Boolean(zoneFormat(zone));
  } catch {
    return false;
  }
}

/** What the clocks in a zone show, as if they showed UTC. */
export function wallClock(at: number, zone: string): number {
  const part: Record<string, number> = {};
  for (const { type, value } of zoneFormat(zone).formatToParts(at)) part[type] = Number(value);
  return Date.UTC(part.year!, part.month! - 1, part.day, part.hour, part.minute, part.second);
}

/**
 * When the clocks in a zone show `wall`. A time that comes twice counts the first time, and one
 * that is left out becomes the first moment after the gap.
 */
function momentOf(wall: number, zone: string): number {
  const [before, after] = [wall - DAY, wall + DAY].map((at) => wallClock(at, zone) - at) as [number, number];
  const hits = [wall - before, wall - after].filter((at) => wallClock(at, zone) === wall);
  if (hits.length > 0) return Math.min(...hits);
  let early = wall - Math.max(before, after);
  let late = wall - Math.min(before, after);
  while (late - early > 1) {
    const middle = Math.floor((early + late) / 2);
    if (wallClock(middle, zone) >= wall) late = middle;
    else early = middle;
  }
  return late;
}

const lastDayOfMonth = (date: Date): number => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();

function fallsOn(rule: TimeRule, date: Date): boolean {
  switch (rule.every) {
    case 'day':
      return true;
    case 'week':
      return rule.days.includes(date.getUTCDay() || 7);
    case 'month':
      return date.getUTCDate() === (rule.day === 'last' ? lastDayOfMonth(date) : rule.day);
    case 'once':
      return rule.date === date.toISOString().slice(0, 10);
  }
}

/** The next `n` times after `after`, in milliseconds. */
export function nextTimes(rule: TimeRule, zone: string, after: number, n: number): number[] {
  const [hours = 0, minutes = 0] = rule.at.split(':').map(Number);
  const timeOfDay = (hours * 60 + minutes) * MINUTE;
  const isOnce = rule.every === 'once';
  const firstDay = isOnce ? Date.parse(rule.date) : Math.floor(wallClock(after, zone) / DAY) * DAY;
  const times: number[] = [];
  for (let i = 0; times.length < n && i < (isOnce ? 1 : DAYS_TO_LOOK * n); i++) {
    const day = firstDay + i * DAY;
    if (!fallsOn(rule, new Date(day))) continue;
    const at = momentOf(day + timeOfDay, zone);
    if (at > after) times.push(at);
  }
  return times;
}

const WORKDAYS = '1,2,3,4,5';
export const isWorkdays = (rule: TimeRule): boolean =>
  rule.every === 'week' && [...rule.days].sort().join() === WORKDAYS;

/** Times in a month, as many as a user would count. */
export function timesPerMonth(rule: TimeRule): number {
  switch (rule.every) {
    case 'day':
      return 30;
    case 'week':
      return isWorkdays(rule) ? 22 : Math.round(rule.days.length * 4.35);
    default:
      return 1;
  }
}

export const questionsPerMonth = (rule: TimeRule, questions: number): number => timesPerMonth(rule) * questions;

/** How many agents are asked each time. `all` is at least three. */
export const questionsEachTime = ({ steps }: Pick<ScheduledTask, 'steps'>): number =>
  steps?.reduce((sum, { agents }) => sum + (agents === 'all' ? 3 : agents), 0) ?? 1;

/** Whether a result says that there is nothing to tell. */
export function isNothingNew(text: string): boolean {
  const first = text.split('\n').find((line) => line.trim() !== '') ?? '';
  return /^nothing new$/i.test(first.replace(/[^\p{L}\s]/gu, '').trim());
}

/** What a task may not go without. */
export const needsWeb = ({ web, needs }: Pick<ScheduledTask, 'web' | 'needs'>): boolean => web || needs.includes('web');
export const needsFolder = ({ projectId, needs }: Pick<ScheduledTask, 'projectId' | 'needs'>): boolean =>
  projectId !== null || needs.includes('folder');

/** `2 scheduled tasks use it and will pause.`, before a connection is switched off or removed. Empty: none does. */
export function sayTasksPause(tasks: readonly Pick<ScheduleView, 'state' | 'task'>[], connection: string): string {
  const count = tasks.filter(({ state, task }) => state === 'on' && task.connections?.includes(connection)).length;
  if (count === 0) return '';
  return count === 1 ? '1 scheduled task uses it and will pause.' : `${count} scheduled tasks use it and will pause.`;
}

/** How often in a row the newest times were missed for one and the same reason. */
export function missedInARow(history: readonly Pick<ScheduledRun, 'state' | 'why'>[]): number {
  const [newest] = history;
  if (newest?.state !== 'missed') return 0;
  const end = history.findIndex(({ state, why }) => state !== 'missed' || why !== newest.why);
  return end === -1 ? history.length : end;
}
