import {
  SCHEDULE_LIMITS,
  type ScheduledRun,
  type ScheduleNews,
  type SchedulesOverview,
  type ScheduleView,
} from '../../shared/schedules.js';
import type { StartGate } from './gate.js';
import type { Line, ScheduleStore, StoredTask } from './store.js';

const toRun = (line: Line, leftOut: number, unsure: number): ScheduledRun => ({
  dueAt: line.dueAt,
  state: line.state,
  why: line.why,
  ...(line.about ? { about: line.about } : {}),
  times: line.times,
  lastDueAt: line.lastDueAt,
  runId: line.runId,
  threadId: line.threadId,
  startedAt: line.startedAt,
  finishedAt: line.finishedAt,
  seenAt: line.seenAt,
  ...(leftOut > 0 ? { leftOut } : {}),
  ...(unsure > 0 ? { unsure } : {}),
});

/**
 * While all are paused, one that is on is shown as paused too. It goes on with all others.
 * With `gate`, one that is on also says why it could not run now.
 */
export function viewOf(store: ScheduleStore, stored: StoredTask, gate?: StartGate, allPaused = store.state().all_paused === 1): ScheduleView {
  const rests = allPaused && stored.state === 'on';
  const about = rests ? null : stored.about;
  const lacks = (stored.state === 'on' && !rests && gate?.lacking(stored)) || [];
  return {
    id: stored.id,
    task: stored.task,
    fromId: stored.fromId,
    state: rests ? 'paused' : stored.state,
    why: rests ? 'paused_by_you' : stored.why,
    ...(about ? { about } : {}),
    ...(lacks.length > 0 ? { lacks } : {}),
    nextDueAt: stored.nextDueAt,
    threadId: stored.threadId,
    wishes: stored.wishes,
    onDevice: stored.onDevice,
    updatedAt: stored.updatedAt,
    history: store.lines(stored.id).map((line) => toRun(line, store.leftOut(line), store.unsure(line))),
  };
}

const NEWS = ['ready', 'failed', 'missed'];

/** The newest thing of each task that nobody has looked at. That it is paused comes before everything else. */
function newsOf(store: ScheduleStore, { id, task, threadId, why, newsAt }: StoredTask): ScheduleNews[] {
  const { title, zone, rule } = task;
  const of = { taskId: id, title, at: rule.at, zone };
  if (newsAt !== null) return [{ ...of, threadId, dueAt: newsAt, state: 'paused', why, times: 1, finishedAt: newsAt }];
  const line = store.lines(id).find(({ state }) => NEWS.includes(state));
  const isOld = !line || line.seenAt !== null || (line.state === 'ready' && store.wasOpened(line)) || line.why === 'stopped';
  if (isOld) return [];
  const { lastDueAt: dueAt, state, times, finishedAt } = line;
  return [{ ...of, threadId: line.threadId ?? threadId, dueAt, state, why: line.why, times, finishedAt }];
}

export function overviewOf(store: ScheduleStore, gate: StartGate): SchedulesOverview {
  const allPaused = store.state().all_paused === 1;
  const tasks = store.tasks();
  return {
    tasks: tasks.map((stored) => viewOf(store, stored, gate, allPaused)),
    usedToday: gate.usedToday(),
    perDay: SCHEDULE_LIMITS.questionsPerDay,
    allPaused,
    news: tasks.flatMap((stored) => newsOf(store, stored)).sort((a, b) => (b.finishedAt ?? b.dueAt) - (a.finishedAt ?? a.dueAt)),
  };
}
