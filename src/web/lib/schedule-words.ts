import type { AccessOverview } from '../../shared/access.js';
import type { ConnectionsOverview, TaskYes } from '../../shared/connections.js';
import { becauseOf, sayProblem, shortProblem, type WordFacts } from '../../shared/library-words.js';
import {
  isWorkdays,
  isZone,
  missedInARow,
  NEED_WORDS,
  nextTimes,
  questionsEachTime,
  questionsPerMonth,
  SCHEDULE_LIMITS,
  wallClock,
  type ProblemFacts,
  type ScheduledRun,
  type ScheduledTask,
  type ScheduleNews,
  type ScheduleView,
  type TimeRule,
} from '../../shared/schedules.js';
import { agentName } from '../../shared/wording.js';
import { joinNames } from './format.js';
import { likeQuestions } from './library.js';
import { onlyLinked } from './schedule-draft.js';
import { REST_IS_LEFT_OUT, sayLacks, sayMixing, sayNeeds, usesOf } from './task-connections.js';

/** Times stand in the zone of the task, because that is where they count. */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A task that began so soon after its time was not late. */
const ON_TIME_MS = 5 * MINUTE;
/** So often in a row at the same time of day is no accident. */
const ALWAYS = 3;

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export const zoneHere = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A device may be older than the zone that the Mac knows. */
const known = (zone: string): string | undefined => (isZone(zone) ? zone : undefined);

/** The app speaks English, so on a device in another language the days do too. */
function sayDate(at: number, zone: string, how: Intl.DateTimeFormatOptions): string {
  const speaksEnglish = Intl.DateTimeFormat().resolvedOptions().locale.startsWith('en');
  return new Date(at).toLocaleDateString(speaksEnglish ? undefined : 'en-GB', { ...how, timeZone: known(zone) });
}

export const sayClock = (at: number, zone = zoneHere()): string =>
  new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: known(zone) });

/** `6:50` as this device writes it, from `06:50`. */
export function sayTimeOfDay(time: string): string {
  return sayClock(Date.parse(`2000-01-01T${time}:00Z`), 'UTC');
}

const shortDay = (at: number, zone: string) => sayDate(at, zone, { weekday: 'short', day: 'numeric', month: 'short' });
const dayAndMonth = (at: number, zone: string) => sayDate(at, zone, { day: 'numeric', month: 'short' });
const longDay = (at: number, zone: string) => sayDate(at, zone, { weekday: 'long', day: 'numeric', month: 'long' });
const weekday = (at: number, zone: string) => sayDate(at, zone, { weekday: 'long' });

/** `London` */
export const cityOf = (zone: string): string => zone.split('/').at(-1)!.replaceAll('_', ' ');

export const showSameTime = (a: string, b: string, now = Date.now()): boolean =>
  a === b || !isZone(a) || !isZone(b) || wallClock(now, a) === wallClock(now, b);

/** How many days ahead it is, by the calendar of the zone. */
function daysAhead(at: number, zone: string, now: number): number {
  const dayOf = (time: number) => Math.floor(wallClock(time, known(zone) ?? zoneHere()) / DAY);
  return dayOf(at) - dayOf(now);
}

/** `tomorrow`, `on Thursday` or `on Fri 5 Feb` */
export function sayWhichDay(at: number, zone: string, now = Date.now()): string {
  const days = daysAhead(at, zone, now);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  return days > 1 && days < 7 ? `on ${weekday(at, zone)}` : `on ${shortDay(at, zone)}`;
}

// ---------------------------------------------------------------------------
// When it comes
// ---------------------------------------------------------------------------

export const ordinal = (day: number): string => {
  const ending = ['th', 'st', 'nd', 'rd'][day > 3 && day < 21 ? 0 : day % 10] ?? 'th';
  return `${day}${ending}`;
};

const inOrder = (days: readonly number[]): number[] => [...days].sort((a, b) => a - b);

/** `Every weekday at 6:50` */
export function sayRule(rule: TimeRule): string {
  const at = `at ${sayTimeOfDay(rule.at)}`;
  switch (rule.every) {
    case 'day':
      return `Every day ${at}`;
    case 'week':
      if (isWorkdays(rule)) return `Every weekday ${at}`;
      return `Every ${joinNames(inOrder(rule.days).map((day) => WEEKDAYS[day - 1]!))} ${at}`;
    case 'month':
      return `On the ${rule.day === 'last' ? 'last day' : ordinal(rule.day)} of each month ${at}`;
    case 'once':
      return `Once, on ${longDay(Date.parse(rule.date), 'UTC')}, ${at}`;
  }
}

/** `Weekdays, 6:50` */
export function shortRule(rule: TimeRule): string {
  const at = sayTimeOfDay(rule.at);
  switch (rule.every) {
    case 'day':
      return `Every day, ${at}`;
    case 'week': {
      if (isWorkdays(rule)) return `Weekdays, ${at}`;
      const days = inOrder(rule.days).map((day) => WEEKDAYS[day - 1]!);
      return `${days.length === 1 ? `${days[0]}s` : joinNames(days.map((day) => day.slice(0, 3)))}, ${at}`;
    }
    case 'month':
      return `${rule.day === 'last' ? 'Last day' : ordinal(rule.day)} of the month, ${at}`;
    case 'once':
      return `${shortDay(Date.parse(rule.date), 'UTC')}, ${at}`;
  }
}

/** `6:50 is the time in London, where you set this up.` */
export const sayZone = (at: string, zone: string): string =>
  `${sayTimeOfDay(at)} is the time in ${cityOf(zone)}, where you set this up.`;

const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;
const USEFUL_FOR = [SCHEDULE_LIMITS.usefulMinutes, 60, 180, 300, 600, DAY_MINUTES, 3 * DAY_MINUTES, 7 * DAY_MINUTES];

function sayUseful(minutes: number, at: string): string {
  if (minutes === USEFUL_FOR[0]) return 'Leave it out';
  if (minutes >= DAY_MINUTES) {
    const days = Math.round(minutes / DAY_MINUTES);
    return `Do it when it wakes, within ${days === 1 ? 'a day' : `${days} days`}`;
  }
  const end = Date.parse(`2000-01-01T${at}:00Z`) + minutes * MINUTE;
  const nextDay = new Date(end).getUTCDate() === 1 ? '' : ' the next day';
  return `Do it when it wakes, until ${sayClock(end, 'UTC')}${nextDay}`;
}

/** What can happen with a time during which the Mac slept. More than the time between two makes no sense. */
export function usefulChoices({ rule, usefulMinutes }: Pick<ScheduledTask, 'rule' | 'usefulMinutes'>): { minutes: number; label: string }[] {
  const isDaily = rule.every === 'day' || isWorkdays(rule);
  const most = isDaily ? DAY_MINUTES : 7 * DAY_MINUTES;
  const choices = USEFUL_FOR.filter((minutes) => minutes <= most || minutes === usefulMinutes);
  return [...new Set([...choices, usefulMinutes])]
    .sort((a, b) => a - b)
    .map((minutes) => ({ minutes, label: sayUseful(minutes, rule.at) }));
}

// ---------------------------------------------------------------------------
// What it does
// ---------------------------------------------------------------------------

function sayMay({ web, projectId, connections }: ScheduledTask, folder: string, names: string[]): string {
  const services = connections ? `use ${joinNames(names) || 'what you have connected'}` : '';
  const may = [web ? 'search the web' : '', projectId ? `read the files in ${folder}` : '', services].filter(Boolean);
  const never = `change files${connections ? '' : ', send anything'} or use a paid API`;
  if (may.length === 0) return `It cannot search the web, ${never}.`;
  const both = web && projectId && !connections ? ' With web search and files both on, text from files could end up in searches.' : '';
  return `It may ${joinNames(may)}. It cannot ${never}.${both}`;
}

/** "What will happen", in full sentences. */
export function sayWhatWillHappen(
  task: ScheduledTask,
  access: AccessOverview | null,
  now = Date.now(),
  services: ConnectionsOverview | null = null,
): string[] {
  const { rule, zone, remembers, projectId, web } = task;
  const folder = access?.projects.find(({ id }) => id === projectId)?.name ?? 'your project folder';
  const uses = usesOf(task, services);
  const next = nextTimes(rule, zone, now, 3).map((at) => shortDay(at, zone));
  const count = questionsPerMonth(rule, questionsEachTime(task));
  const often = rule.every === 'once' ? '' : ' a month';
  const results = remembers > 0 ? ', its last results and what you wrote below the last one' : ' and what you wrote below the last result';
  return [
    `${sayRule(rule)}, time in ${cityOf(zone)}. ${likeQuestions(count).replace(/^l/, 'L')}${often}${onlyLinked(task) ? '' : ' from your plans'}.`,
    next.length > 0 ? `Next: ${next.join(' · ')}.` : 'This time is over. Choose another one.',
    sayMay(task, folder, uses.map(({ name }) => name)),
    ...sayInConnections({ uses, web, folder: projectId && folder }),
    'Your Mac has to be on and signed in. A MacBook sleeps when its lid is closed or when it runs on battery.',
    `Each time starts fresh. It knows your question, your wishes${results}.`,
  ];
}

function sayInConnections(what: Omit<TaskYes, 'challenge'>): string[] {
  if (what.uses.length === 0) return [];
  const mixing = sayMixing(what);
  return [REST_IS_LEFT_OUT, ...(mixing ? [mixing] : [])];
}

/** `On. The first one comes on Monday at 6:50.` */
export function sayFirst({ task, nextDueAt }: ScheduleView, now = Date.now()): string {
  if (nextDueAt === null) return 'On.';
  return `On. The first one comes ${sayWhichDay(nextDueAt, task.zone, now)} at ${sayClock(nextDueAt, task.zone)}.`;
}

// ---------------------------------------------------------------------------
// How it goes
// ---------------------------------------------------------------------------

function factsOf(about: ProblemFacts | undefined, now: number): WordFacts {
  if (!about) return {};
  const { agent, until, need, last } = about;
  const name = agent && agentName(agent);
  const day = until && daysAhead(until, zoneHere(), now) !== 0 ? `${sayWhichDay(until, zoneHere(), now).replace('on ', '')}, ` : '';
  return {
    agent: name,
    until: until ? `${day}${sayClock(until)}` : undefined,
    need: need && NEED_WORDS[need],
    last: last && sayProblem(last, { agent: name }),
  };
}

/** The whole sentence for a problem, with names and times. */
export function sayWhy({ why, about }: { why: string | null; about?: ProblemFacts }, now = Date.now()): string {
  if (why === 'not_allowed' && about?.lacks) return sayNeeds(about.lacks);
  return why ? sayProblem(why, factsOf(about, now)) : '';
}

/** The Mac slept through the last times, so another time of day would help more than waiting. */
export const isAlwaysAsleep = ({ state, history }: ScheduleView): boolean =>
  state === 'on' && history[0]?.why === 'asleep' && missedInARow(history) + (history[0].times - 1) >= ALWAYS;

export interface TaskState {
  /** `Weekdays, 6:50 · next tomorrow`, or `Weekdays, 6:50 · cannot run: Notes is switched off now` */
  words: string;
  /** Something the owner should know. */
  isProblem: boolean;
  /** What helps right away. */
  act?: { label: string; how: { dueAt?: number; anyway?: boolean } };
  /** What to change about it, when that helps more than waiting. */
  change?: string;
}

/** Its last time is over, so it cannot be switched on as it is. */
export const isOver = ({ rule, zone }: ScheduledTask, now = Date.now()): boolean => nextTimes(rule, zone, now, 1).length === 0;

export function sayState(view: ScheduleView, now = Date.now()): TaskState {
  const { task, state, history } = view;
  const { zone } = task;
  const rule = shortRule(task.rule);
  const newest = history[0];
  if (newest?.state === 'running') return { words: `${rule} · at work now`, isProblem: false };
  if (newest?.state === 'waiting') {
    if (!newest.why) return { words: `${rule} · begins in a moment`, isProblem: false };
    const act = newest.why === 'left_for_you' ? { act: { label: 'Do it anyway', how: { anyway: true } } } : {};
    return { words: `${sayPast(newest.dueAt, zone, now)} waits. ${sayWhy(newest, now)}`, isProblem: true, ...act };
  }
  if (state === 'paused') return { words: sayWhy(view, now), isProblem: view.why !== 'paused_by_you' };
  if (view.lacks) return { words: `${rule} · cannot run: ${sayLacks(view.lacks)}`, isProblem: true };
  const next = sayNext(view, now);
  if (isAlwaysAsleep(view)) {
    return { words: `Your Mac is always asleep at ${sayTimeOfDay(task.rule.at)}.`, isProblem: true, change: 'Choose another time' };
  }
  if (newest && needsMakingUp(newest)) {
    const act = { label: 'Do it now', how: { dueAt: newest.lastDueAt } };
    return { words: `${sayRun(newest, zone, now)}${next}`, isProblem: true, act };
  }
  const wasTry = state === 'off' && newest && !isOver(task, now);
  return { words: wasTry ? 'This was a try. It is not switched on yet.' : `${rule}${next}`, isProblem: false };
}

/** Goes on after the times of a task, or after what went wrong last. */
function sayNext({ state, task, nextDueAt }: ScheduleView, now: number): string {
  if (state !== 'on') return isOver(task, now) ? ' · this time is over' : ' · not switched on yet';
  return nextDueAt === null ? '' : ` · next ${sayWhichDay(nextDueAt, task.zone, now)}`;
}

const needsMakingUp = ({ state, why }: ScheduledRun): boolean => (state === 'missed' || state === 'failed') && why !== 'stopped';

/** `Mon 6:50`, and with the date when that is longer ago. */
export function sayPast(at: number, zone: string, now = Date.now()): string {
  const isRecent = daysAhead(at, zone, now) > -7;
  return `${isRecent ? sayDate(at, zone, { weekday: 'short' }) : dayAndMonth(at, zone)} ${sayClock(at, zone)}`;
}

/** Times in a row that were missed for one and the same reason stand in one line. The newest comes first. */
export function joinMissed(history: readonly ScheduledRun[]): ScheduledRun[] {
  const lines: ScheduledRun[] = [];
  for (const run of history) {
    const last = lines.at(-1);
    if (last?.state !== 'missed' || run.state !== 'missed' || last.why !== run.why) lines.push(run);
    else lines[lines.length - 1] = { ...last, dueAt: run.dueAt, times: last.times + run.times };
  }
  return lines;
}

/** `Mon 6:50 ready`, `Wed 6:50 missed, Mac asleep` or `Missed 4 times, 7 Jan to 10 Jan: your Mac was off` */
export function sayRun(run: ScheduledRun, zone: string, now = Date.now()): string {
  const { dueAt, lastDueAt, state, why, times, startedAt } = run;
  if (times > 1) {
    return `Missed ${times} times, ${dayAndMonth(dueAt, zone)} to ${dayAndMonth(lastDueAt, zone)}: ${becauseOf(why ?? '')}`;
  }
  const short = why ? `, ${shortProblem(why)}` : '';
  const words: Record<ScheduledRun['state'], string> = {
    ready: isLate(run) ? `ready, ran at ${sayClock(startedAt!, zone)}` : 'ready',
    nothing_new: 'nothing new',
    running: 'at work now',
    waiting: `waits${short}`,
    failed: why === 'stopped' ? 'stopped by you' : `did not work${short}`,
    missed: `missed${short}`,
  };
  return `${sayPast(dueAt, zone, now)} ${words[state]}`;
}

const isLate = ({ dueAt, startedAt }: ScheduledRun): boolean => startedAt !== null && startedAt - dueAt > ON_TIME_MS;

/** Nobody was there to say yes to these steps in connections. */
const sayLeftOut = (steps: number): string =>
  steps === 1 ? '1 step needed your yes and was left out' : `${steps} steps needed your yes and were left out`;

/** The answer of the service was lost. The step below the result says what to do. */
const sayUnsure = (steps: number): string => `not known if ${steps === 1 ? '1 step was' : `${steps} steps were`} done`;

/** `Tuesday 5 January, 6:50`, and why it came later than that, that there was nothing to tell, or what is missing. */
export function sayHeading(dueAt: number, zone: string, run: ScheduledRun | undefined): { when: string; more: string } {
  const when = `${longDay(dueAt, zone)}, ${sayClock(dueAt, zone)}`;
  const because = run?.why ? `, ${becauseOf(run.why)}` : '';
  const late = run && isLate(run) ? `ran at ${sayClock(run.startedAt!, zone)}${because}` : '';
  const facts = [
    late,
    run?.state === 'nothing_new' ? 'nothing new' : '',
    run?.leftOut ? sayLeftOut(run.leftOut) : '',
    run?.unsure ? sayUnsure(run.unsure) : '',
  ];
  return { when, more: facts.filter(Boolean).join(' · ') };
}

/** `Morning briefing · ready since 6:53`, told on this device and therefore in its time. */
export function sayNews({ title, state, why, times, finishedAt, dueAt }: ScheduleNews, now = Date.now()): string {
  if (state === 'ready') {
    const at = finishedAt ?? dueAt;
    const day = daysAhead(at, zoneHere(), now) === 0 ? '' : `${sayDate(at, zoneHere(), { weekday: 'long' })}, `;
    return `${title} · ready since ${day}${sayClock(at)}`;
  }
  if (state === 'paused') return `${title} is paused`;
  const often = times > 1 ? ` ${times} times` : '';
  if (state === 'failed') return `${title} did not work: ${shortProblem(why ?? '')}`;
  return `${title} did not run${often}: ${shortProblem(why ?? '')}`;
}
