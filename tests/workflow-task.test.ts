import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderId } from '../src/shared/types.js';
import type { WorkflowPlan } from '../src/shared/workflows.js';
import { closeAll } from './engine-harness.js';
import { bootWorkflows, planOf, WRITE } from './workflow-harness.js';

/** A workflow that a scheduled task has begun: nobody is there. */

afterEach(closeAll);

const HOUR = 3_600_000;

type Workflows = Awaited<ReturnType<typeof bootWorkflows>>;
type Task = NonNullable<WorkflowPlan['task']>;

const task = (rest: Partial<Task> = {}): Task => ({
  id: 's1', dueAt: Date.now(), before: [], endBy: Date.now() + 2 * HOUR, who: ['claude', 'grok', 'antigravity'], ...rest,
});

function listen(t: Workflows): unknown[][] {
  const ends: unknown[][] = [];
  t.workflows.onEnd((...end) => ends.push(end));
  return ends;
}

/** Of a limit that the answers of the test do not report on. */
const uses = (t: Workflows, agent: ProviderId, utilization: number) =>
  t.server.repo.upsertUsageWindow(agent, {
    key: 'one_month', label: 'Month', utilization, resetsAtMs: Date.now() + HOUR, updatedAt: Date.now(),
  });

describe('a workflow of a scheduled task', () => {
  it('reads its earlier results in place of the conversation, and never waits for a yes or pays', async () => {
    const t = await bootWorkflows();
    const ends = listen(t);
    const { id } = t.thread();
    const earlier = await t.finish((await t.start(id, 'parallel', { content: 'EARLIER', selectedAgents: ['claude'] })).id);
    const before = [{ runId: earlier.id, title: 'Yesterday' }];
    const more = [{ title: 'What the user wrote', text: 'ASIDE no football' }];
    t.workflows.begin('w', id, planOf(WRITE, undefined, { task: task({ before, more, zone: 'Europe/London' }) }));
    await t.until(id, 'done');
    expect(t.asked().slice(1).map(({ reads }) => reads)).toEqual([
      ['ASIDE', 'PLAIN'],
      ['OUT_WRITE_claude'],
      ['OUT_CHECK_grok', 'OUT_WRITE_claude'],
    ]);
    expect(t.server.repo.getRun(t.view(id).runIds[0]!)!.configSnapshot.extras).toMatchObject({
      unattended: true,
      neverPaid: true,
      partOf: { task: { id: 's1', zone: 'Europe/London' } },
    });
    expect(ends).toEqual([['w', 'done', null, 3]]);
  });

  it('tells nobody itself, and ends with what there is where another one would wait', async () => {
    const t = await bootWorkflows();
    await t.api('/api/push/subscribe', 'POST', { endpoint: 'https://web.push.apple.com/device-1', p256dh: 'key', auth: 'secret' });
    const ends = listen(t);
    t.h.fail = (call) => t.isStep(call, 'CHECK');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE, undefined, { task: task() }));
    expect(await t.until(id, 'gaps')).toMatchObject({ problem: { code: 'agent_failed' }, steps: [{ state: 'done' }, { state: 'failed' }, {}] });
    expect(ends).toEqual([['w', 'gaps', 'agent_failed', 3]]);
    expect(t.pushes).toEqual([]);
    expect(() => t.workflows.act('w', { do: 'from', part: 2 })).toThrow('A scheduled task starts again as a whole.');
  });

  it('is only done by the agents that the user ticked', async () => {
    const t = await bootWorkflows();
    t.h.fail = (call) => t.isStep(call, 'CHECK') && call.agent === 'grok';
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE, ['claude', 'grok'], { task: task({ who: ['claude', 'grok'] }) }));
    await t.until(id, 'done');
    expect(t.asked().map(({ agent }) => agent)).toEqual(['claude', 'grok', 'claude', 'claude']);
  });

  it('leaves the rest of the plans to the user, before each part', async () => {
    const t = await bootWorkflows();
    const ends = listen(t);
    const check = t.hold('CHECK');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE, undefined, { task: task() }));
    await t.waitFor(() => check.isHeld, 'the check');
    for (const agent of ['claude', 'grok', 'antigravity'] as const) uses(t, agent, 0.9);
    check.go();
    await t.until(id, 'gaps');
    expect(ends).toEqual([['w', 'gaps', 'left_for_you', 2]]);
  });

  it('takes whoever has room left, or goes on all the same when the user has said so', async () => {
    const t = await bootWorkflows();
    uses(t, 'grok', 0.9);
    uses(t, 'claude', 0.9);
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE, undefined, { task: task() }));
    await t.until(id, 'done');
    expect(t.asked().map(({ agent }) => agent)).toEqual(['claude', 'antigravity', 'antigravity']);
    t.workflows.begin('w2', id, planOf(WRITE, undefined, { task: task({ anyway: true }) }));
    await t.until(id, 'done', 'w2');
    expect(t.asked().slice(3).map(({ agent }) => agent)).toEqual(['claude', 'grok', 'claude']);
  });

  it('asks for no more than what is left for the day, also when somebody has to step in', async () => {
    const t = await bootWorkflows();
    const ends = listen(t);
    t.h.fail = (call) => t.isStep(call, 'CHECK') && call.agent === 'grok';
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE, undefined, { task: task({ questions: 3 }) }));
    await t.until(id, 'gaps');
    expect(t.asked()).toHaveLength(3);
    expect(ends).toEqual([['w', 'gaps', 'daily_limit', 3]]);
  });

  it('begins nothing after its time', async () => {
    const t = await bootWorkflows();
    const ends = listen(t);
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE, undefined, { task: task({ endBy: Date.now() - 1 }) }));
    await t.until(id, 'gaps');
    expect(ends).toEqual([['w', 'gaps', 'busy', 0]]);
    expect(t.calls).toEqual([]);
  });
});
