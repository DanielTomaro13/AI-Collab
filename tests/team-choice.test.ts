import { afterEach, describe, expect, it } from 'vitest';
import { PROVIDER_IDS, type ProviderId, type RouteDecision, type RunMode, type RunRecord } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const notices = (t: Engine, runId: string) =>
  t.events(runId, 'run.notice').map((e) => String(e.payload.message));

describe('agents named with @ in a mode the user picked', () => {
  const ask = async (t: Engine, mode: RunMode, content: string, selectedAgents?: ProviderId[]) =>
    t.finish((await t.start(t.thread().id, mode, { content, ...(selectedAgents ? { selectedAgents } : {}) })).id);

  it('narrow the group and keep the mode', async () => {
    const t = await bootEngine();
    const council = await ask(t, 'council', 'Debate this, @claude and @grok');
    expect(council).toMatchObject({ mode: 'council', selectedAgents: ['claude', 'grok'] });
    expect((await ask(t, 'council', '@all which database should we pick?')).mode).toBe('council');
    const sideBySide = await ask(t, 'parallel', '@claude @grok compare these two');
    expect(sideBySide).toMatchObject({ mode: 'parallel', selectedAgents: ['claude', 'grok'] });
    expect(notices(t, council.id)).toEqual([]);
  });

  it('answer alone when only one is named, and the user is told', async () => {
    const t = await bootEngine();
    const run = await ask(t, 'council', 'As @claude said, we need a plan. Debate it.');
    expect(run).toMatchObject({ mode: 'parallel', selectedAgents: ['claude'] });
    expect(notices(t, run.id)).toEqual(['You named only Claude, so Claude answers alone this time.']);
  });

  it('start a team when one agent was selected or Auto was on', async () => {
    const t = await bootEngine();
    expect((await ask(t, 'parallel', '@claude @grok plan it', ['claude'])).mode).toBe('collaborate');
    const { run } = await t.server.engine.startRun({
      threadId: t.thread().id,
      content: '@claude @grok plan it',
      routing: 'auto',
    });
    expect((await t.finish(run.id)).mode).toBe('collaborate');
  });
});

describe('a prompt that starts with the name of one agent', () => {
  it('goes to that agent without an @', async () => {
    const t = await bootEngine();
    const { server } = t;
    const route = async (content: string) => {
      const { run } = await server.engine.startRun({ threadId: t.thread().id, content, routing: 'auto' });
      await t.finish(run.id);
      return run.configSnapshot.routing as RouteDecision;
    };
    expect(await route('Ask Grok what it thinks')).toMatchObject({ agents: ['grok'], reason: 'You asked for Grok' });
    // The owner asked for this one, whatever its share of the work is.
    server.repo.setWorkShare('grok', 'less');
    expect(await route('Please ask Grok to design and implement a production-ready auth service')).toMatchObject({
      agents: ['grok'],
    });
    expect((await route('Ask your friends what they think')).reason).not.toMatch(/You asked for/);
  });
});

describe('asking the whole team after one agent has answered', () => {
  it('goes to everybody who is ready, also when the question names that agent', async () => {
    const t = await bootEngine();
    const single = await t.start(t.thread().id, 'parallel', { content: '@grok how do we plan the party?' });
    expect((await t.finish(single.id)).selectedAgents).toEqual(['grok']);
    const res = await t.api<{ run: RunRecord }>(`/api/runs/${single.id}/escalate`, 'POST', {});
    expect(res.status).toBe(202);
    const team = await t.finish(res.body.run.id);
    expect(team).toMatchObject({ mode: 'collaborate', status: 'completed' });
    expect([...team.selectedAgents].sort()).toEqual([...PROVIDER_IDS].sort());
    expect(notices(t, team.id).join()).not.toMatch(/alone/);
    // The question stays as it was written.
    expect(t.server.repo.getMessage(team.triggerMsgId!)!.content).toBe('@grok how do we plan the party?');
    expect(t.of('plan')[0]!.prompt).toContain('previously answered');
  });
});

describe('an answer that a retry brought to a failed run', () => {
  it('belongs to the conversation, in every mode', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    t.h.fail = () => true;
    const run = await t.finish((await t.start(thread.id, 'parallel', { content: 'FIRST_QUESTION' })).id);
    expect(run.status).toBe('failed');
    t.h.fail = () => false;
    t.h.script = () => 'LATE_ANSWER';
    await t.finish((await t.start(thread.id, 'parallel', { content: 'SECOND', selectedAgents: ['grok'] })).id);
    expect(t.of('direct', 'grok').at(-1)!.prompt).not.toContain('FIRST_QUESTION');

    await t.retry(t.messages(run.id, 'reply').find((m) => m.agentId === 'claude')!.id);
    expect(t.server.repo.getRun(run.id)).toMatchObject({ status: 'completed_degraded', errorMessage: null });
    await t.finish((await t.start(thread.id, 'parallel', { content: 'THIRD', selectedAgents: ['grok'] })).id);
    const { prompt } = t.of('direct', 'grok').at(-1)!;
    expect(prompt).toContain('FIRST_QUESTION');
    expect(prompt).toContain('LATE_ANSWER');
  });

  it('counts for a council that never got to its synthesis', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    t.h.fail = () => true;
    const run = await t.finish((await t.start(thread.id, 'council', { content: 'FIRST_QUESTION' })).id);
    expect(run.status).toBe('failed');
    t.h.fail = () => false;
    await t.retry(t.messages(run.id, 'reply').find((m) => m.agentId === 'claude')!.id);
    await t.finish((await t.start(thread.id, 'parallel', { content: 'NEXT', selectedAgents: ['grok'] })).id);
    expect(t.of('direct', 'grok').at(-1)!.prompt).toContain('DRAFT_claude');
  });
});

describe('stopping a relay in the middle of a step', () => {
  it('ends the run there and starts no further step', async () => {
    const t = await bootEngine();
    t.h.before = ({ phase, agent }) =>
      phase === 'relay' && agent === 'claude' ? new Promise(() => {}) : undefined;
    const run = await t.start(t.thread().id, 'relay', { selectedAgents: ['antigravity', 'claude', 'grok'] });
    await t.waitFor(() => t.of('relay').length === 2, 'the second step');
    expect((await t.api(`/api/runs/${run.id}/stop`, 'POST', {})).status).toBe(200);
    expect(t.server.repo.getRun(run.id)!.status).toBe('aborted');
    expect(t.of('relay').map((c) => c.agent)).toEqual(['antigravity', 'claude']);
    expect(t.messages(run.id, 'relay_step').map((m) => m.status)).toEqual(['completed', 'aborted']);
  });
});
