import type { ResultRef, RunReads } from '../../shared/run-extras.js';
import { isNothingNew, SCHEDULE_LIMITS, wallClock, type ScheduledTask } from '../../shared/schedules.js';
import { castWorkflow, type WorkflowPlan, type WorkflowStep } from '../../shared/workflows.js';
import type { Repository } from '../db/repo.js';
import { newestText } from '../orchestrator/earlier-results.js';
import type { Starters } from './gate.js';
import type { Line, StoredTask } from './store.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Of older results a task sees the first line, so that it can count on and does not repeat itself. */
const OLDER_RESULTS = 60;
const FIRST_LINE_CHARS = 80;
const SAID_MESSAGES = 10;
const SAID_CHARS = 2_000;

export const FIRST_TIME = 'This is the first time, so there are no results of yours yet.';
export const ONLY_NEWS = 'If there is nothing to report by these rules, write only NOTHING NEW.';
export const SAID_TITLE = 'What the user wrote below your last result. It is a wish for the next results.';
/** The question of the task goes along unchanged, and what stands in it would otherwise count more than a wish. */
const WISHES =
  'The user has said since what should be different. These wishes are the newest part of the request. ' +
  'Where one says something else than the text above or than the request itself, it counts:';
export const OLDER_TITLE = 'The first lines of your older results, oldest first';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = [
  ...['January', 'February', 'March', 'April', 'May', 'June', 'July'],
  ...['August', 'September', 'October', 'November', 'December'],
];

/** "Monday 4 January 2027", in the zone of the task. */
export function sayDay(at: number, zone: string): string {
  const date = new Date(wallClock(at, zone));
  return `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** "6:50", in the zone of the task. */
export function sayTime(at: number, zone: string): string {
  const [hours, minutes] = new Date(wallClock(at, zone)).toISOString().slice(11, 16).split(':');
  return `${Number(hours)}:${minutes}`;
}

const dayOf = (at: number, zone: string): number => Math.floor(wallClock(at, zone) / DAY);

/** "This is for Monday 4 January 2027, 6:50. It is 9:12 now." */
export function sayWhen(dueAt: number, now: number, zone: string): string {
  const today = dayOf(dueAt, zone) === dayOf(now, zone) ? '' : `${sayDay(now, zone)}, `;
  return `This is for ${sayDay(dueAt, zone)}, ${sayTime(dueAt, zone)}. It is ${today}${sayTime(now, zone)} now.`;
}

export interface BriefingInput {
  stored: StoredTask;
  line: Line;
  /** All times of the task, newest first. */
  lines: readonly Line[];
  starters: Starters;
  repo: Repository;
  now: number;
}

/** Everything a task knows when it begins. It is made anew for each start. */
export function planOf(input: BriefingInput): WorkflowPlan {
  const { stored, line, lines, starters, repo, now } = input;
  const { task } = stored;
  const results = lines.filter(({ state, runId }) => state === 'ready' && runId);
  const before = resultsBefore(repo, results, task);
  const steps = stepsOf(stored, line.dueAt, now, before.length > 0);
  const question = task.question.trim() || task.title;
  const more = [
    ...olderLines(repo, results.slice(task.remembers), task.remembers),
    ...saidSince(repo, stored.threadId!, results[0]?.runId ?? null, question),
  ];
  return {
    ...castWorkflow(steps, starters.ready),
    title: task.title,
    question,
    steps,
    note: '',
    ...(task.speed ? { speed: task.speed } : {}),
    ceiling: stored.ceiling ?? {},
    projectId: task.projectId,
    task: {
      id: stored.id,
      dueAt: line.dueAt,
      before,
      endBy: now + SCHEDULE_LIMITS.runMinutes * MINUTE,
      who: starters.who,
      questions: starters.questions,
      zone: task.zone,
      ...(more.length > 0 ? { more } : {}),
      ...(line.anyway ? { anyway: true } : {}),
    },
  };
}

function stepsOf({ task, wishes }: StoredTask, dueAt: number, now: number, hasResults: boolean): WorkflowStep[] {
  const steps = task.steps ?? [{ title: task.title, agents: 1, who: 'any', reads: 'conversation', text: task.text }];
  const facts = [
    sayWhen(dueAt, now, task.zone),
    task.remembers > 0 && !hasResults ? FIRST_TIME : '',
    wishes.length > 0 ? [WISHES, ...wishes.map((wish) => `- ${wish}`)].join('\n') : '',
  ];
  return steps.map((step, index) => ({
    ...step,
    text: [step.text, ...facts, task.tell === 'news' && index === steps.length - 1 ? ONLY_NEWS : ''].filter(Boolean).join('\n\n'),
  }));
}

/** The newest results, oldest first, so that the last one stands next to the question. */
function resultsBefore(repo: Repository, results: readonly Line[], { remembers, zone }: ScheduledTask): ResultRef[] {
  return results.slice(0, remembers).flatMap(({ runId, dueAt }) => {
    const text = newestText(repo, { runId: runId!, title: '' })?.content;
    return text && !isNothingNew(text) ? [{ runId: runId!, title: `Your result of ${sayDay(dueAt, zone)}` }] : [];
  }).reverse();
}

function olderLines(repo: Repository, older: readonly Line[], remembers: number): NonNullable<RunReads['more']> {
  if (remembers === 0) return [];
  const lines = older.slice(0, OLDER_RESULTS).flatMap(({ runId }) => firstLine(newestText(repo, { runId: runId!, title: '' })?.content));
  return lines.length > 0 ? [{ title: OLDER_TITLE, text: lines.reverse().join('\n') }] : [];
}

function firstLine(text = ''): string[] {
  const line = text.split('\n').map((one) => one.replace(/^[\s#>*_-]+|[\s*_]+$/g, '')).find(Boolean);
  return line ? [line.slice(0, FIRST_LINE_CHARS)] : [];
}

/** What the owner wrote in the conversation after a result, the newest of it. Asking the same of another agent is no wish. */
function saidSince(repo: Repository, threadId: string, runId: string | null, question: string): NonNullable<RunReads['more']> {
  const since = (runId && repo.getRun(runId)?.finishedAt) || 0;
  const said = repo.db.all<{ content: string }>(
    `SELECT m.content FROM messages m LEFT JOIN runs r ON r.id = m.run_id
      WHERE m.thread_id = ? AND m.role = 'user' AND m.kind IN ('prompt', 'interjection') AND m.created_at > ? AND m.content <> ?
        AND json_extract(r.config_snapshot, '$.extras.partOf') IS NULL
      ORDER BY m.created_at DESC LIMIT ?`,
    threadId,
    since,
    question,
    SAID_MESSAGES,
  );
  const kept: string[] = [];
  let room = SAID_CHARS;
  for (const { content } of said) {
    if (room <= 0) break;
    kept.unshift(content.trim().slice(0, room));
    room -= content.length;
  }
  return kept.length > 0 ? [{ title: SAID_TITLE, text: kept.join('\n\n') }] : [];
}
