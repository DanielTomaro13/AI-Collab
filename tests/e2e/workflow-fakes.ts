import type { Page } from '@playwright/test';
import type { MessageRecord, ProviderId, RunRecord } from '../../src/shared/types.js';
import type { WorkflowView, WorkflowViewSeat, WorkflowViewStep } from '../../src/shared/workflows.js';
import { THREAD_ID, emit, fakeMessage, fakeRun, fakeThread, openFake } from './fakes.js';

/** Workflows of a made-up conversation, held at any moment. */

export const WORKFLOW_ID = 'fake-workflow';
const START = Date.now() - 300_000;

export interface FakeText {
  agent: ProviderId;
  content: string;
  status?: MessageRecord['status'];
}

/** One step. Its texts were all written in one part. */
export interface FakeStep extends Partial<WorkflowViewStep> {
  title: string;
  /** Who does it while nothing is written yet. */
  who?: ProviderId[];
  texts?: FakeText[];
}

export interface FakeWorkflow {
  question: string;
  steps: FakeStep[];
  view?: Partial<WorkflowView>;
}

const ROTA = 'The rota for our stall at the school fair on Saturday 12 June, 10:00 to 16:00: two people an hour, everybody two hours, never two in a row. Ben can only come from 12:00.';

const rota = (fourth: string): string =>
  [
    '**School fair, Saturday 12 June**',
    '',
    '- 10:00 to 11:00: Ada, Dora',
    '- 11:00 to 12:00: Cem, Eli',
    '- 12:00 to 13:00: Fay, Ben',
    `- 13:00 to 14:00: ${fourth}`,
    '- 14:00 to 15:00: Cem, Eli',
    '- 15:00 to 16:00: Fay, Ben',
  ].join('\n');

const FOUND = '1. "13:00 to 14:00: Fay, Dora": Fay already works from 12:00 to 13:00, and nobody works two hours in a row. Ada has only one hour so far. Right would be Ada and Dora.\n2. Everything else holds: two people an hour, Ben from 12:00.';
const FINISHED = `${rota('Ada, Dora')}\n\n**Please check**\n- Nobody is down for setting up before 10:00 or for clearing away after 16:00.`;

const WRITE: FakeStep = { title: 'Write', texts: [{ agent: 'claude', content: rota('Fay, Dora') }] };
const CHECK: FakeStep = { title: 'Check', texts: [{ agent: 'grok', content: FOUND }] };

/** The question is asked, and the first step has not begun yet. */
export const beginning = (): FakeWorkflow => ({
  question: ROTA,
  steps: [
    { title: 'Write', who: ['claude'], state: 'now' },
    { title: 'Check', who: ['grok'] },
    { title: 'Finish', who: ['claude'] },
  ],
});

/** Write, check, finish: while its second step is at work. */
export const checking = (): FakeWorkflow => ({
  question: ROTA,
  steps: [
    WRITE,
    { title: 'Check', texts: [{ agent: 'grok', content: FOUND.slice(0, 60), status: 'streaming' }] },
    { title: 'Finish', who: ['claude'] },
  ],
});

/** The check is there, and the last step has not begun yet. */
export const betweenSteps = (): FakeWorkflow => ({
  question: ROTA,
  steps: [WRITE, CHECK, { title: 'Finish', who: ['claude'], state: 'now' }],
});

export const finishing = (): FakeWorkflow => ({
  question: ROTA,
  steps: [WRITE, CHECK, { title: 'Finish', texts: [{ agent: 'claude', content: FINISHED.slice(0, 90), status: 'streaming' }] }],
});

export const finished = (): FakeWorkflow => ({
  question: ROTA,
  steps: [WRITE, CHECK, { title: 'Finish', texts: [{ agent: 'claude', content: FINISHED }] }],
});

/** Done again from the last step, and stopped on the way. */
export const stoppedAgain = (): FakeWorkflow => ({
  question: ROTA,
  steps: [
    WRITE,
    CHECK,
    { title: 'Finish', state: 'failed', texts: [{ agent: 'claude', content: FINISHED }], seats: [{ agent: 'claude', runId: null }] },
  ],
  view: { state: 'stopped', problem: { code: 'stopped' }, earlier: [{ agent: 'claude', runId: 'part-3' }] },
});

export const stuck = (): FakeWorkflow => ({
  question: ROTA,
  steps: [WRITE, { title: 'Check', who: ['grok'], state: 'failed' }, { title: 'Finish', who: ['claude'] }],
  view: {
    state: 'stuck',
    problem: { code: 'limit', agent: 'grok', untilMs: new Date().setHours(21, 52, 0, 0) },
    nextAgent: 'antigravity',
  },
});

/** Fresh ideas, where one of the two who collect did not answer. */
export const ideasFromOne = (): FakeWorkflow => ({
  question: 'A present for my mother-in-law. She turns 70 in three weeks and says that she has everything.',
  steps: [
    {
      title: 'Collect',
      texts: [{ agent: 'claude', content: '**An evening of stories.** Everybody brings one memory of her on a card.' }],
      seats: [
        { agent: 'claude', runId: 'part-1' },
        { agent: 'grok', runId: 'part-1', problem: 'agent_failed' },
      ],
    },
    { title: 'Pick', texts: [{ agent: 'codex', content: '**Do this: an evening of stories about her**\n\nAsk eight to twelve people who know her for one memory each.' }] },
  ],
  view: { title: 'Fresh ideas' },
});

function build({ question, steps, view }: FakeWorkflow) {
  const runs: RunRecord[] = [];
  const isAsked = Boolean(steps[0]!.texts);
  const prompt = fakeMessage({ id: 'prompt', runId: 'part-1', role: 'user', kind: 'prompt', agentId: null, content: question, createdAt: START });
  const messages: MessageRecord[] = isAsked ? [prompt] : [];
  const title = view?.title ?? 'Write, check, finish';
  const views = steps.map(({ title: name, texts = [], who = [], seats, state }, i): WorkflowViewStep => {
    const part = i + 1;
    const runId = `part-${part}`;
    const isWriting = texts.some(({ status }) => status === 'streaming');
    if (texts.length > 0) {
      runs.push(
        fakeRun({
          id: runId,
          mode: 'parallel',
          status: isWriting ? 'running' : 'completed',
          selectedAgents: texts.map(({ agent }) => agent),
          configSnapshot: { extras: { partOf: { workflow: WORKFLOW_ID, part, of: steps.length, title } } },
          startedAt: START + part * 1000,
          finishedAt: isWriting ? null : START + part * 1000 + 900,
        }),
      );
      messages.push(
        ...texts.map((text) =>
          fakeMessage({
            id: `${runId}-${text.agent}`,
            runId,
            agentId: text.agent,
            transportMode: null,
            content: text.content,
            status: text.status ?? 'completed',
            createdAt: START + part * 1000,
          }),
        ),
      );
    }
    return {
      title: name,
      part,
      state: state ?? (isWriting ? 'now' : texts.length > 0 ? 'done' : 'next'),
      seats: seats ?? [
        ...texts.map(({ agent }): WorkflowViewSeat => ({ agent, runId })),
        ...who.map((agent): WorkflowViewSeat => ({ agent, runId: null })),
      ],
    };
  });
  const isDone = views.at(-1)!.state === 'done';
  const now = views.findIndex((step) => step.state === 'now' || step.state === 'failed');
  const workflow: WorkflowView = {
    id: WORKFLOW_ID,
    title,
    state: isDone ? 'done' : 'working',
    part: now < 0 ? steps.length : now + 1,
    problem: null,
    steps: views,
    runIds: runs.map(({ id }) => id),
    resultRunId: isDone ? `part-${steps.length}` : null,
    nextAgent: null,
    ...(!isAsked && { question: { text: question, askedAt: START } }),
    ...view,
  };
  return { runs, messages, workflow };
}

/** Opens a conversation in which this workflow is. Gives back what the page asks of the server. */
export async function openWorkflow(page: Page, first: FakeWorkflow) {
  let now = build(first);
  const asked: unknown[] = [];
  await page.route(`**/api/workflows/${WORKFLOW_ID}`, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { workflow: now.workflow } });
  });
  const extras = () => ({ library: { role: null, skills: [] }, workflows: [now.workflow], task: null });
  await page.route(`**/api/threads/${THREAD_ID}/extras`, (route) => route.fulfill({ json: extras() }));
  const thread = fakeThread({ title: 'School fair', defaultMode: 'parallel' });
  await openFake(page, {
    thread,
    rounds: [],
    workItems: [],
    get runs() {
      return now.runs;
    },
    get messages() {
      return now.messages;
    },
    get workflows() {
      return [now.workflow];
    },
  } as Parameters<typeof openFake>[1]);
  return {
    asked,
    /** Goes on to another moment, as the server tells it. */
    async goTo(next: FakeWorkflow) {
      now = build(next);
      for (const run of now.runs) await emit(page, run.finishedAt ? 'run.completed' : 'run.started', { run });
      for (const message of now.messages) {
        await emit(page, message.status === 'streaming' ? 'message.started' : 'message.done', { message });
      }
      await emit(page, 'workflow.updated', { workflow: WORKFLOW_ID });
    },
  };
}
