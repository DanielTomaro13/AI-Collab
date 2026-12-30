import { afterEach, describe, expect, it } from 'vitest';
import type { LibraryItem } from '../src/shared/library.js';
import type { ScheduleView } from '../src/shared/schedules.js';
import type { ProviderId } from '../src/shared/types.js';
import type { WorkflowStep, WorkflowView } from '../src/shared/workflows.js';
import { closeAll } from './engine-harness.js';
import { CLOUD, GARAGE, STUDY, removeLinked, type LinkedInput } from './linked-harness.js';
import { setStates } from './linked-states.js';
import { LESSON } from './schedule-harness.js';
import { DRAFTS, READERS, SIDES, WRITE, bootWorkflows, planOf } from './workflow-harness.js';

/** Workflows with linked AIs: who takes a free place, and who never takes that of somebody else. */

afterEach(closeAll);

const [STUDY_ID, GARAGE_ID, CLOUD_ID] = [STUDY.id!, GARAGE.id!, CLOUD.id!];
const ATTIC: LinkedInput = { ...STUDY, id: 'own:attic00001', name: 'Attic' };
type Workflows = Awaited<ReturnType<typeof bootWorkflows>>;
interface Answer {
  workflow: WorkflowView;
  error: { message: string; code: string };
}

const seatsOf = ({ steps }: WorkflowView) => steps.map(({ seats }) => seats.map(({ agent }) => agent));

let saved = 0;
async function begin(t: Workflows, agents: ProviderId[], item: Partial<LibraryItem> = {}, rest: Record<string, unknown> = {}) {
  const mine: LibraryItem = {
    kind: 'workflow', id: 'mine', title: 'My readers', card: '', description: '', ask: 'What?', example: '', sample: '',
    needs: [], helps: [], prefer: [], text: '', steps: READERS, ...item,
  };
  const workflowId = `mine-${(saved += 1)}`;
  t.server.library.save('workflow', workflowId, { item: { ...mine, id: workflowId, title: `Mine ${saved}` }, note: '' });
  const { id } = t.thread();
  const { status, body } = await t.api<Answer>(`/api/threads/${id}/workflows`, 'POST', {
    id: 'w', workflowId, question: 'LEASE fair?', agents, ...rest,
  });
  return { threadId: id, status, workflow: body.workflow, message: body.error?.message };
}

/** A step that names who does it. */
const stepFor = (step: WorkflowStep, who: ProviderId): WorkflowStep => ({ ...step, who });

describe('beginning a workflow', () => {
  it('works with linked AIs only, in the order that was shown', async () => {
    const t = await bootWorkflows({ linked: [STUDY, CLOUD], onlyLinked: true });
    const { threadId, workflow } = await begin(t, [CLOUD_ID, STUDY_ID], { steps: WRITE });
    expect(seatsOf(workflow)).toEqual([[CLOUD_ID], [STUDY_ID], [CLOUD_ID]]);
    await t.until(threadId, 'done');
    expect(t.asked().map(({ step, agent }) => `${step} ${agent}`)).toEqual([`WRITE ${CLOUD_ID}`, `CHECK ${STUDY_ID}`, `FINISH ${CLOUD_ID}`]);
  });

  it('gives free places to own computers when none of the four that were shown can answer any more', async () => {
    const t = await bootWorkflows({ linked: [CLOUD, STUDY, { ...ATTIC, byItself: false }, GARAGE] });
    t.only('grok');
    expect(seatsOf((await begin(t, ['claude'])).workflow)).toEqual([['grok', 'grok'], ['grok']]);
    t.only();
    const { workflow } = await begin(t, ['claude'], {}, { id: 'other' });
    expect(seatsOf(workflow)).toEqual([[STUDY_ID, STUDY_ID], [STUDY_ID]]);
    const needsWeb = await begin(t, ['claude'], { needs: ['web'] }, { id: 'web' });
    expect([needsWeb.status, needsWeb.message]).toEqual([422, 'No agent is ready to answer.']);
  });

  it('never gives the place of a linked AI to somebody else', async () => {
    const t = await bootWorkflows({ linked: [STUDY, CLOUD] });
    setStates(t.server.adapters, { [STUDY_ID]: 'off', [CLOUD_ID]: 'no_credit' });
    const shown = await begin(t, [STUDY_ID]);
    expect([shown.status, shown.message]).toEqual([422, 'Study is switched off. Nobody was asked.']);
    const named = await begin(t, ['claude', 'grok'], { steps: [READERS[0]!, stepFor(READERS[1]!, CLOUD_ID)] });
    expect([named.status, named.message]).toEqual([422, 'Cloud Example has no credit left. Nobody was asked.']);
    removeLinked(t.server.repo.db, STUDY_ID);
    expect((await begin(t, ['claude', STUDY_ID])).message).toBe('Study is not linked any more. Nobody was asked.');
    expect(t.calls).toEqual([]);
  });

  it('asks no linked AI where the web, a folder or a connection is needed, unless a step names it', async () => {
    const t = await bootWorkflows({ linked: [STUDY] });
    const beside = await begin(t, [STUDY_ID, 'claude', 'grok'], { needs: ['web'] });
    expect(seatsOf(beside.workflow)).toEqual([['claude', 'grok'], ['grok']]);
    await t.until(beside.threadId, 'done');
    const alone = await begin(t, [STUDY_ID], { needs: ['folder'] }, { id: 'alone' });
    expect([alone.status, alone.message]).toEqual([
      422,
      'Study cannot search the web, open files or use connections, and this workflow needs that. Nobody was asked.',
    ]);
    expect(t.asked().filter(({ agent }) => agent === STUDY_ID)).toEqual([]);
    const named = await begin(t, ['claude', 'grok'], { needs: ['web'], steps: [READERS[0]!, stepFor(READERS[1]!, STUDY_ID)] }, { id: 'named' });
    expect(seatsOf(named.workflow)).toEqual([['claude', 'grok'], [STUDY_ID]]);
    await t.until(named.threadId, 'done', 'named');
  });

  it('says so when a linked AI cannot look at the picture', async () => {
    const t = await bootWorkflows({ linked: [STUDY] });
    const dataBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const attachments = [{ filename: 'page.png', mimeType: 'image/png', sizeBytes: 68, dataBase64 }];
    const { message } = await begin(t, [STUDY_ID], {}, { attachments });
    expect(message).toBe('Study cannot look at pictures. Nobody was asked.');
  });

  it('gives a step to the linked AI that it names', async () => {
    const t = await bootWorkflows({ linked: [STUDY] });
    const { threadId, workflow } = await begin(t, ['claude', 'grok'], { steps: [READERS[0]!, stepFor(READERS[1]!, STUDY_ID)] });
    expect(seatsOf(workflow)).toEqual([['claude', 'grok'], [STUDY_ID]]);
    await t.until(threadId, 'done');
  });
});

describe('a step that did not work', () => {
  /** `failing`: who fails the first step each time. */
  async function run(linked: LinkedInput[], agents: ProviderId[], failing: ProviderId[]) {
    const t = await bootWorkflows({ linked });
    t.h.fail = (call) => t.isStep(call, 'FOR') && failing.includes(call.agent);
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(SIDES, agents));
    await t.waitFor(() => ['done', 'stuck'].includes(t.view(id).state), 'its end');
    return { t, id, view: t.view(id), first: t.asked().filter(({ step }) => step === 'FOR').map(({ agent }) => agent) };
  }

  it('moves from a linked AI only to those that have a place in the workflow, and never to a company', async () => {
    const alone = await run([STUDY], [STUDY_ID], [STUDY_ID]);
    expect(alone.first).toEqual([STUDY_ID, STUDY_ID]);
    expect(alone.view).toMatchObject({ state: 'stuck', nextAgent: null, problem: { code: 'agent_failed', agent: STUDY_ID } });

    const together = await run([STUDY, CLOUD], [STUDY_ID, CLOUD_ID, 'grok'], [STUDY_ID]);
    expect(together.first).toEqual([STUDY_ID, 'grok']);
    expect(together.view.state).toBe('done');
  });

  it('moves from one of the four to the others of them, and then to an own computer', async () => {
    const { first } = await run([STUDY, CLOUD, GARAGE], ['claude', STUDY_ID, CLOUD_ID], ['claude']);
    expect(first).toEqual(['claude', 'antigravity']);

    const t = await bootWorkflows({ linked: [CLOUD, GARAGE, STUDY] });
    t.only('claude');
    t.h.fail = ({ agent, phase }) => {
      if (phase !== 'direct' || agent !== 'claude') return false;
      t.atLimit('claude');
      return true;
    };
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf([READERS[0]!, stepFor(READERS[1]!, GARAGE_ID)], ['claude', GARAGE_ID]));
    await t.until(id, 'done');
    expect(t.asked().filter(({ step }) => step === 'READ').map(({ agent }) => agent)).toEqual(['claude', GARAGE_ID]);
    t.workflows.begin('x', id, planOf([SIDES[0]!], ['claude']));
    await t.until(id, 'done', 'x');
    expect(t.asked().at(-1)).toMatchObject({ step: 'FOR', agent: STUDY_ID });
  });

  it('leaves a later check to an own computer once each of the four has written', async () => {
    const t = await bootWorkflows({ linked: [STUDY, ATTIC] });
    t.h.fail = (call) => t.isStep(call, 'COMPARE') && call.agent === STUDY_ID;
    const { id } = t.thread();
    const steps = [DRAFTS[0]!, READERS[1]!, SIDES[2]!, stepFor({ ...WRITE[2]!, reads: [3] }, ATTIC.id!)];
    const plan = planOf(steps, ['claude', 'grok', 'codex', STUDY_ID, 'antigravity', ATTIC.id!]);
    expect(plan.seats.map(({ agent }) => agent)).toEqual(['claude', 'grok', 'codex', STUDY_ID, 'antigravity', ATTIC.id!]);
    t.workflows.begin('w', id, plan);
    await t.until(id, 'done');
    const who = (step: string) => t.asked().filter((one) => one.step === step).map(({ agent }) => agent);
    expect([who('COMPARE'), who('WEIGH')]).toEqual([[STUDY_ID, 'antigravity'], [ATTIC.id!]]);
  });

  it('goes on with whoever the owner chooses, but not with one that is gone', async () => {
    const { t, id } = await run([STUDY, CLOUD], [STUDY_ID], [STUDY_ID]);
    const goOn = (agent: ProviderId) => t.api<Answer>('/api/workflows/w', 'POST', { do: 'from', part: 1, agent });
    expect((await goOn('own:nobody0001')).body.error.code).toBe('AI_NOT_LINKED');
    expect((await goOn(CLOUD_ID)).status).toBe(200);
    await t.waitFor(() => t.asked().some(({ agent }) => agent === CLOUD_ID), 'the company');
    await t.waitFor(() => t.view(id).state !== 'working', 'its end');
  });
});

describe('a scheduled task on the whole way', () => {
  const save = (t: Workflows, who: ProviderId[], on = true) =>
    t.api<{ task: ScheduleView } & Answer>('/api/schedules/task-00001', 'PUT', { task: { ...LESSON, who }, on, ceiling: {} });

  it('is done by the own computer that it names, and by nobody else', async () => {
    const t = await bootWorkflows({ linked: [STUDY], onlyLinked: true });
    expect((await save(t, [STUDY_ID])).status).toBe(200);
    const { body } = await t.api<{ task: ScheduleView }>('/api/schedules/task-00001/now', 'POST', { id: 'tap-000001' });
    const threadId = body.task.threadId!;
    const [workflow] = await t.waitFor(() => t.workflows.view(threadId).filter(({ state }) => state === 'done').length > 0 && t.workflows.view(threadId), 'the result');
    expect(seatsOf(workflow!)).toEqual([[STUDY_ID]]);
    expect(new Set(t.calls.map(({ agent }) => agent))).toEqual(new Set([STUDY_ID]));
  });

  it('is not saved with a company', async () => {
    const t = await bootWorkflows({ linked: [CLOUD] });
    const { status, body } = await save(t, [CLOUD_ID]);
    expect([status, body.error.message]).toEqual([422, 'Cloud Example may cost money, so it cannot do scheduled tasks.']);
    const { body: list } = await t.api<{ tasks: ScheduleView[] }>('/api/schedules');
    expect(list.tasks).toEqual([]);
  });
});
