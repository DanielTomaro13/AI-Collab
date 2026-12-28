import { afterEach, describe, expect, it } from 'vitest';
import type { MessageRecord, WorkItemRecord } from '../src/shared/types.js';
import { describeMissing } from '../src/web/lib/missing.js';
import { bootEngine, closeAll, fenced, teamPlan, type Call, type Phase } from './engine-harness.js';

/** What the line above an answer says when a run did not go as planned. */

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;
const never = () => new Promise<void>(() => {});
const is = (phase: Phase, agent: string) => (call: Call) => call.phase === phase && call.agent === agent;

async function said(t: Engine, runId: string): Promise<string | null> {
  const run = t.server.repo.getRun(runId)!;
  const { body } = await t.api<{ messages: MessageRecord[]; workItems: WorkItemRecord[] }>(
    `/api/threads/${run.threadId}`,
  );
  return describeMissing(run, body.messages.filter((m) => m.role === 'assistant'), body.workItems);
}

/** Lets an agent begin with one kind of work and then stops it, as its button does. */
async function stopWhile(t: Engine, mode: 'collaborate' | 'council', phase: Phase, agent: string) {
  const isIt = is(phase, agent);
  t.h.during = (call) => (isIt(call) ? never() : undefined);
  const run = await t.start(t.thread().id, mode);
  await t.waitFor(() => t.messages(run.id).some((m) => m.agentId === agent && m.status === 'streaming' && t.calls.some(isIt)), agent);
  await t.api(`/api/runs/${run.id}/stop`, 'POST', { agentId: agent });
  return t.finish(run.id);
}

describe('a team that did not go as planned', () => {
  it('says who was stopped and who did the part instead', async () => {
    const t = await bootEngine();
    const run = await stopWhile(t, 'collaborate', 'subtask', 'grok');
    expect(run.status).toBe('completed_degraded');
    expect(await said(t, run.id)).toMatch(/^You stopped Grok\. (Claude|Antigravity) wrote “Permits” instead\.$/);
  });

  it('says who failed, and does not blame the owner', async () => {
    const t = await bootEngine();
    t.h.fail = is('subtask', 'grok');
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(await said(t, run.id)).toMatch(/^Grok could not finish\. (Claude|Antigravity) wrote “Permits” instead\.$/);
  });

  it('says who checked the work when a checker was stopped, until that one has checked it too', async () => {
    const t = await bootEngine();
    const run = await stopWhile(t, 'collaborate', 'review', 'grok');
    expect(await said(t, run.id)).toBe('You stopped Grok. Only Antigravity and Claude checked the work.');
    t.h.during = undefined;
    await t.retry(t.messages(run.id, 'team_review').find((m) => m.agentId === 'grok')!.id);
    expect(await said(t, run.id)).toBeNull();
  });

  it('says it once when an agent failed at several things', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => agent === 'claude' && phase !== 'subtask';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    const text = (await said(t, run.id))!;
    expect(text.match(/could not finish/g)).toHaveLength(1);
    expect(text).toMatch(/^Claude could not finish\. (Grok|Antigravity) made the plan instead\./);
  });

  it.each([
    ['a checker writes no list of findings', (call: Call) => (is('review', 'grok')(call) ? 'Reads well.' : undefined)],
    [
      'the lead plans more parts than there are places',
      (call: Call) => {
        const plan = teamPlan();
        const extra = [4, 5, 6, 7, 8, 9].map((n) => ({ ...plan.subtasks[0]!, id: `s${n}`, title: `Part ${n}`, role: `Role ${n}` }));
        return call.phase === 'plan'
          ? fenced('', 'ai-collab-plan', { ...plan, subtasks: [...plan.subtasks, ...extra] })
          : undefined;
      },
    ],
  ])('says nothing when nobody was missing: %s', async (_name, script) => {
    const t = await bootEngine();
    t.h.script = script;
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('completed_degraded');
    expect(await said(t, run.id)).toBeNull();
  });
});

describe('a Work It Out that did not go as planned', () => {
  it('says whose draft was not waited for', async () => {
    const t = await bootEngine();
    t.h.during = (call) => (is('draft', 'grok')(call) ? never() : undefined);
    const run = await t.start(t.thread().id, 'council');
    await t.waitFor(() => t.messages(run.id).filter((m) => m.role === 'assistant' && m.status === 'completed').length === 2, 'two drafts');
    await t.api(`/api/runs/${run.id}/proceed`, 'POST', {});
    await t.finish(run.id);
    expect(await said(t, run.id)).toBe('You stopped Grok. Only Antigravity and Claude wrote a draft.');
  });

  it('says who checked the drafts when one was stopped', async () => {
    const t = await bootEngine();
    const run = await stopWhile(t, 'council', 'critique', 'grok');
    expect(await said(t, run.id)).toBe('You stopped Grok. Only Antigravity and Claude checked the drafts.');
  });

  it('says that the final answer is missing', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase }) => phase === 'synthesis';
    const run = await t.finish((await t.start(t.thread().id, 'council')).id);
    expect(run.status).toBe('completed_degraded');
    expect(await said(t, run.id)).toMatch(/could not finish\. There is no final answer yet\.$/);
  });
});
