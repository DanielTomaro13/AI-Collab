import type { Page } from '@playwright/test';
import type { MessageRecord, RunRecord } from '../../src/shared/types.js';
import type { ScheduledRun, ScheduleNews, SchedulesOverview, ScheduleView } from '../../src/shared/schedules.js';
import type { WorkflowView } from '../../src/shared/workflows.js';
import { THREAD_ID, fakeMessage, fakeRun, fakeThread, openFake } from './fakes.js';

/** Scheduled tasks whose times lie in the past, which a test cannot wait for. */

const DAY = 24 * 60 * 60_000;
const MINUTE = 60_000;

/** 6:50 on this device, so many days ago. */
export function morning(daysAgo: number): number {
  const at = new Date();
  at.setHours(6, 50, 0, 0);
  // Always over, also when a test runs at night.
  return at.getTime() - (daysAgo + 1) * DAY;
}

export const line = (daysAgo: number, more: Partial<ScheduledRun> = {}): ScheduledRun => {
  const dueAt = morning(daysAgo);
  return {
    dueAt, lastDueAt: dueAt, state: 'ready', why: null, times: 1, runId: `result-${daysAgo}`, threadId: THREAD_ID, startedAt: dueAt + MINUTE,
    finishedAt: dueAt + 3 * MINUTE, seenAt: null, ...more,
  };
};

export const missed = (daysAgo: number, why: string, more: Partial<ScheduledRun> = {}): ScheduledRun =>
  line(daysAgo, { state: 'missed', why, runId: null, startedAt: null, ...more });

export function fakeTask({ task, ...more }: Partial<Omit<ScheduleView, 'task'>> & { task?: Partial<ScheduleView['task']> } = {}): ScheduleView {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    id: 'fake-task', fromId: 'morning-briefing', state: 'on', why: null, nextDueAt: morning(-2), threadId: THREAD_ID, wishes: [], onDevice: 'Phone',
    updatedAt: 1, history: [],
    task: {
      title: 'Morning briefing', ask: 'What should it look at?', question: 'The weather in Leeds, cycling news', text: 'Write it.', needs: ['web'],
      rule: { every: 'day', at: '06:50' }, zone, usefulMinutes: 300, tell: 'always', remembers: 1, who: [], prefer: [], web: true, projectId: null,
      ...task,
    },
    ...more,
  };
}

export const fakeNews = (more: Partial<ScheduleNews> = {}): ScheduleNews => ({
  taskId: 'fake-task', title: 'Morning briefing', threadId: THREAD_ID, dueAt: morning(0), state: 'ready', why: null, times: 1,
  finishedAt: morning(0) + 3 * MINUTE, at: '06:50', zone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...more,
});

/** Answers in place of the server, and gives back what the page asked for. `overview` can be changed meanwhile. */
export async function fakeSchedules(page: Page, tasks: ScheduleView[], news: ScheduleNews[] = [], usedToday = 2) {
  const asked: Array<{ what: string; body: unknown }> = [];
  const overview: SchedulesOverview = { tasks, news, usedToday, perDay: 30, allPaused: false };
  await page.route('**/api/schedules**', async (route) => {
    const request = route.request();
    const [, id = '', act = ''] = new URL(request.url()).pathname.split('/api/schedules')[1]!.split('/');
    if (request.method() === 'GET') return route.fulfill({ json: overview });
    asked.push({ what: `${request.method()} ${[id, act].filter(Boolean).join('/')}`, body: request.postDataJSON() });
    if (act === 'seen') overview.news = overview.news.filter(({ taskId }) => taskId !== id);
    return route.fulfill({ json: act === 'seen' ? { ok: true } : { task: overview.tasks.find((task) => task.id === id) } });
  });
  return { asked, overview };
}

const LINES = [
  '- **Weather:** Rain in Leeds until noon, then dry and 9 degrees. Take a coat.',
  '- **Bike lane:** The city council said on Tuesday that the lane along the river opens on 1 March.',
  '- **Tour:** The route of the spring tour was made public on Monday. It passes Leeds on 18 April.',
  '',
  'Nothing new: electric vans.',
].join('\n');

/** The conversation of a task: the owner's last visit, with one result for each time that ran. `before`: earlier tries. */
export async function openTask(page: Page, view: ScheduleView, below: MessageRecord[] = [], before: ScheduledRun[] = []): Promise<void> {
  const ran = [...before, ...view.history.filter(({ runId }) => runId).toReversed()];
  const runs: RunRecord[] = ran.map(({ dueAt, runId, startedAt, finishedAt }) =>
    fakeRun({
      id: runId!, mode: 'parallel', status: 'completed', quality: 'fast', selectedAgents: ['claude'], startedAt: startedAt!, finishedAt,
      configSnapshot: {
        extras: {
          unattended: true,
          partOf: { workflow: `w-${runId}`, part: 1, of: 1, title: view.task.title, task: { id: view.id, dueAt, zone: view.task.zone } },
        },
      },
    }),
  );
  const messages = ran.flatMap(({ runId, startedAt, finishedAt, state }) => [
    fakeMessage({ id: `q-${runId}`, runId, role: 'user', kind: 'prompt', agentId: null, content: view.task.question, createdAt: startedAt! }),
    fakeMessage({
      id: `a-${runId}`, runId, transportMode: null, content: state === 'nothing_new' ? 'NOTHING NEW' : LINES, createdAt: startedAt! + 1000,
      updatedAt: finishedAt!,
    }),
  ]);
  const workflows: WorkflowView[] = ran.map(({ runId }) => ({
    id: `w-${runId}`, title: view.task.title, state: 'done', part: 1, problem: null, runIds: [runId!], resultRunId: runId, nextAgent: null,
    steps: [{ title: view.task.title, state: 'done', part: 1, seats: [{ agent: 'claude', runId }] }],
  }));
  await openFake(page, {
    thread: fakeThread({ title: view.task.title, defaultMode: 'parallel', webAccess: true }),
    runs, rounds: [], workItems: [], messages: [...messages, ...below], workflows, task: view, library: { role: null, skills: [] },
  } as Parameters<typeof openFake>[1]);
}
