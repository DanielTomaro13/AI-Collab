import { afterEach, describe, expect, it } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import type { ProvidersAnswer } from '../src/shared/linked.js';
import type { ApiErrorEnvelope } from '../src/shared/errors.js';
import type { ProviderId, RunRecord, ThreadRecord } from '../src/shared/types.js';
import type { UsageOverview } from '../src/shared/usage.js';
import type { WorkloadOverview } from '../src/shared/workload.js';
import { bootEngine, closeAll, fenced, review, teamPlan } from './engine-harness.js';
import { CLOUD, GARAGE, STUDY, addLinked, removeLinked } from './linked-harness.js';

/** What routes and the registry say with and without linked AIs. An app from before them has to go on working. */

afterEach(closeAll);

const FOUR = ['antigravity', 'claude', 'grok', 'codex'];
const [STUDY_ID, CLOUD_ID] = [STUDY.id!, CLOUD.id!];

async function answers(t: Awaited<ReturnType<typeof bootEngine>>) {
  const get = async <T>(route: string) => (await t.api<T>(route)).body;
  return {
    health: await get<ProvidersAnswer>('/api/providers/health'),
    access: await get<AccessOverview>('/api/access'),
    usage: await get<UsageOverview>('/api/usage'),
    work: await get<WorkloadOverview>('/api/workload?days=7'),
  };
}

describe('answers to devices', () => {
  it('are as they always were while nothing is linked', async () => {
    const { health, access, usage, work } = await answers(await bootEngine());
    expect(Object.keys(health)).toEqual(['providers']);
    for (const answer of [access, usage, work]) expect(answer).not.toHaveProperty('linked');
  });

  it('have linked AIs in a list of their own, and only there', async () => {
    const t = await bootEngine({ linked: [STUDY, GARAGE, CLOUD] });
    const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [STUDY_ID, 'claude'] });
    await t.finish(run.id);
    removeLinked(t.server.repo.db, GARAGE.id!);
    const { health, access, usage, work } = await answers(t);

    expect(health.providers.map(({ provider }) => provider)).toEqual(FOUR);
    expect(health.linked!.ais.map(({ id, state }) => [id, state])).toEqual([
      [STUDY_ID, 'ready'],
      [CLOUD_ID, 'ready'],
    ]);
    expect(health.linked!.gone).toEqual([expect.objectContaining({ id: GARAGE.id, name: 'Garage', short: 'garage' })]);
    expect(access.agents.map(({ provider }) => provider)).toEqual(FOUR);
    expect(access.linked).toEqual([
      expect.objectContaining({ provider: STUDY_ID, supported: { web: false, files: false, changes: true }, text: true }),
      expect.objectContaining({ provider: CLOUD_ID }),
    ]);
    expect(usage.linked!.find(({ provider }) => provider === STUDY_ID)).toMatchObject({
      windows: [],
      last7Days: { messages: 1, costUsd: 0 },
    });
    expect(work.agents.map(({ agentId }) => agentId)).toEqual(FOUR);
    expect(work.linked!.find(({ agentId }) => agentId === STUDY_ID)).toMatchObject({ steps: 1 });
    expect(JSON.stringify([health.providers, access.agents, usage.providers, work.agents, work.shares])).not.toContain('own:');
  });

  it('say while it works what a linked AI does, apart from the others', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    let goOn = () => {};
    const held = new Promise<void>((resolve) => (goOn = resolve));
    t.h.before = () => held;
    const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [STUDY_ID, 'claude'] });
    await t.waitFor(() => t.calls.length === 2, 'both to be asked');
    const { now } = (await t.api<WorkloadOverview>('/api/workload?days=7')).body;
    goOn();
    await t.finish(run.id);
    expect(now[0]!.steps.map(({ agentId }) => agentId)).toEqual(['claude']);
    expect(now[0]!.linkedSteps!.map(({ agentId }) => agentId)).toEqual([STUDY_ID]);
  });

  it('tell a page about a linked AI without the field that older apps read', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [STUDY_ID, 'claude'] });
    await t.finish(run.id);
    // It tells this whenever a turn changed how an agent is.
    const engine = t.server.engine as unknown as { publishProviderHealth(about: object): void };
    for (const agentId of [STUDY_ID, 'claude']) engine.publishProviderHealth({ threadId: run.threadId, runId: run.id, agentId });
    const told = await t.waitFor(() => {
      const events = t.events(run.id, 'provider.status').map(({ payload }) => payload as Record<string, unknown>);
      return events.length === 2 && events;
    }, 'the state of both');
    const of = (id: string) => told.find(({ provider }) => provider === id)!;
    expect(of('claude')).toHaveProperty('health');
    expect(of(STUDY_ID)).toEqual({ provider: STUDY_ID, linked: expect.objectContaining({ id: STUDY_ID, name: 'Study' }) });
  });
});

describe('the registry', () => {
  it('knows the four, then what is linked now, and what costs money', async () => {
    const t = await bootEngine({ linked: [STUDY, CLOUD] });
    const { adapters } = t.server;
    expect(adapters.ids()).toEqual([...FOUR, STUDY_ID, CLOUD_ID]);
    expect((await adapters.getAllHealth()).map(({ provider }) => provider)).toEqual(FOUR);
    expect((await adapters.getLinkedHealth()).map(({ provider }) => provider)).toEqual([STUDY_ID, CLOUD_ID]);
    expect([...FOUR.slice(0, 1), STUDY_ID, CLOUD_ID].map((id) => adapters.placeOf(id as typeof STUDY_ID))).toEqual([
      'built-in',
      'this-mac',
      'company',
    ]);
    expect(adapters.ids().filter((id) => adapters.costsMoney(id))).toEqual([CLOUD_ID]);
    expect([adapters.roomOf('claude', 'fast'), adapters.roomOf(STUDY_ID, 'fast')]).toEqual([null, 11_059]);
    expect(adapters.getConfiguredTransport(STUDY_ID)).toBe('mock');
  });

  it('has an answer for one that is gone, and never an exception', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const { adapters, repo } = t.server;
    removeLinked(repo.db, STUDY_ID);
    expect(adapters.has(STUDY_ID)).toBe(false);
    expect(adapters.linkedOf(STUDY_ID)).toBeNull();
    expect(adapters.getCapabilities(STUDY_ID).models).toEqual({ fast: '', deep: '' });
    expect(await adapters.getHealth(STUDY_ID)).toMatchObject({ enabled: false, ready: false });
    expect(await adapters.isUsable(STUDY_ID)).toMatchObject({ ok: false, code: 'AI_NOT_LINKED', message: 'Study is not linked any more.' });
    expect(adapters.peekCircuit(STUDY_ID)).toMatchObject({ allowed: true, state: 'closed' });
    expect(adapters.getConfiguredTransport(STUDY_ID)).toBe('linked');
    expect(adapters.hasApiFallback(STUDY_ID)).toBe(false);
  });

  it('sends nothing yet outside the trial app', async () => {
    const t = await bootEngine({ env: { AI_COLLAB_DEFAULT_TRANSPORT: 'cli' } });
    const { adapters, repo } = t.server;
    addLinked(repo.db);
    expect(await adapters.getHealth(STUDY_ID)).toMatchObject({ ready: false, linked: { state: 'not_here' } });
    const events = [];
    for await (const event of adapters.getAdapter(STUDY_ID).streamTurn({} as never)) events.push(event);
    expect(events).toEqual([{ type: 'error', code: 'AI_NOT_LINKED', message: 'Study is not linked here.', retryable: false }]);
  });

  it('asks nobody who costs money where nothing may be spent', async () => {
    const t = await bootEngine({ linked: [CLOUD] });
    const events = [];
    const request = { runId: 'r', messageId: 'm', provider: CLOUD_ID, prompt: 'Hi', systemPrompt: '', quality: 'fast', signal: new AbortController().signal } as const;
    for await (const event of t.server.adapters.streamTurn({ request, neverPaid: true } as never)) events.push(event);
    expect(events).toEqual([expect.objectContaining({ type: 'error', message: expect.stringMatching(/Cloud Example may cost money/) })]);
    expect(t.calls).toEqual([]);
  });
});

describe('an AI that is not linked any more', () => {
  const gone = 'own:nobody0001' as const;
  const problemOf = ({ status, body }: { status: number; body: unknown }) => [status, (body as ApiErrorEnvelope).error?.code];

  it('is refused wherever something is asked or saved', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    const team = { name: 'Two', mode: 'parallel', agents: ['claude', gone] };
    for (const [route, method, body] of [
      [`/api/threads/${id}/runs`, 'POST', { content: 'Hi', routing: 'manual', selectedAgents: ['claude', gone] }],
      ['/api/threads', 'POST', { defaultAgents: [gone] }],
      [`/api/threads/${id}`, 'PATCH', { defaultAgents: [gone] }],
      ['/api/teams/team-00001', 'PUT', { team }],
      ['/api/workflows/any', 'POST', { do: 'from', part: 1, agent: gone }],
      [`/api/access/${gone}`, 'PUT', { web: true }],
      [`/api/workload/share/${gone}`, 'PUT', { share: 'less' }],
      [`/api/providers/${gone}/reset`, 'POST', {}],
    ] as const) {
      expect(problemOf(await t.api(route, method, body)), route).toEqual([422, 'AI_NOT_LINKED']);
    }
    expect(t.calls).toEqual([]);
  });

  it('is why a message that waited is not sent, whatever it would have cost', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const { id } = t.thread();
    const breaker = t.server.adapters.getCircuitBreaker();
    breaker.recordQuotaCap('claude', Date.now() + 60_000);
    const waiting = { id: 'wait-1', content: 'Hi', waitsFor: 'agents', agents: ['claude'], routing: 'manual', selectedAgents: ['claude', STUDY_ID] };
    expect((await t.api(`/api/threads/${id}/waiting`, 'POST', waiting)).status).toBe(202);
    removeLinked(t.server.repo.db, STUDY_ID);
    breaker.reset('claude');
    const problem = () => t.server.repo.db.get<{ problem: string | null }>('SELECT problem FROM waiting_messages')?.problem;
    expect(await t.waitFor(problem, 'the message to be held back')).toBe('Study is not linked any more. Nobody was asked.');
    expect(t.calls).toEqual([]);
  });

  it('is not answered for by somebody else when it was called by name', async () => {
    const t = await bootEngine({ linked: [STUDY, { ...CLOUD, isOn: false }] });
    const { id } = t.thread();
    removeLinked(t.server.repo.db, STUDY_ID);
    const ask = (content: string) => t.api<ApiErrorEnvelope>(`/api/threads/${id}/runs`, 'POST', { content, routing: 'auto' });
    const wasRemoved = await ask('@study and @claude: what now?');
    expect(wasRemoved.status).toBe(422);
    expect(wasRemoved.body.error).toMatchObject({
      message: 'Study is not linked any more. Nobody was asked.',
      actionHint: 'Link it again on your Mac with `npm run ais`, or ask another agent.',
    });
    const isOff = await ask('@cloud-example what now?');
    expect(isOff.body.error.message).toBe('Cloud Example is switched off. Nobody was asked.');
    expect(t.calls).toEqual([]);
  });
});

it('that was linked again under its old name is called differently, and the owner reads how', async () => {
  const t = await bootEngine({ linked: [STUDY] });
  removeLinked(t.server.repo.db, STUDY_ID);
  const { short } = addLinked(t.server.repo.db, { ...STUDY, id: 'own:study00002' });
  const { id } = t.thread();
  const answer = await t.api<ApiErrorEnvelope>(`/api/threads/${id}/runs`, 'POST', { content: '@study what now?', routing: 'auto' });
  expect([answer.status, answer.body.error.message]).toEqual([422, 'You removed that Study. The one that is linked now is @study-2. Nobody was asked.']);
  expect(short).toBe('study-2');
  expect(t.calls).toEqual([]);
});

it('answers alone, by its name, in every way that works with one', async () => {
  const t = await bootEngine({ linked: [STUDY], onlyLinked: true });
  const { body: thread } = await t.api<{ thread: ThreadRecord }>('/api/threads', 'POST', { defaultAgents: [STUDY_ID] });
  const asked = await t.api<{ run: RunRecord }>(`/api/threads/${thread.thread.id}/runs`, 'POST', {
    content: '@study what now?',
    routing: 'auto',
    shownCompanies: [],
  });
  expect(asked.status).toBe(202);
  await t.finish(asked.body.run.id);
  expect(t.messages(asked.body.run.id, 'reply').map(({ agentId, status }) => [agentId, status])).toEqual([[STUDY_ID, 'completed']]);
  const again = await t.start(thread.thread.id, 'parallel', { selectedAgents: [STUDY_ID] });
  await t.finish(again.id);
  const last = t.of('direct', STUDY_ID).at(-1);
  expect(last!.system).toContain('you are Study. Earlier replies labelled "study" are yours');
  expect(last!.prompt).toContain('study');
  expect(t.calls.map(({ system, prompt }) => system + prompt).join('\n')).not.toContain('own:');
});

it('is known to the others by its short name in whatever they read', async () => {
  const lead = { ...STUDY, settings: { ...STUDY.settings, context: 64_000, mayLead: true } };
  const t = await bootEngine({ linked: [lead, GARAGE] });
  const { id } = t.thread();
  const parts = teamPlan({ needsRevisionRound: true });
  t.h.script = ({ phase }) => {
    if (phase === 'plan') return fenced('Parts.', 'ai-collab-plan', parts);
    return phase === 'review' ? review({ criticalGap: true, gaps: ['The sum is missing'] }) : undefined;
  };
  const withClaude: ProviderId[] = [STUDY_ID, 'claude'];
  const twoLinked: ProviderId[] = [STUDY_ID, GARAGE.id!];
  for (const [mode, selectedAgents] of [
    ['parallel', withClaude],
    ['council', withClaude],
    ['collaborate', withClaude],
    // Without one of the four, a linked AI leads and gets the parts.
    ['collaborate', twoLinked],
  ] as const) {
    await t.finish((await t.start(id, mode, { selectedAgents })).id);
  }
  const relayConfig = withClaude.map((agentId, i) => ({ agentId, role: `Step ${i}` }));
  await t.finish((await t.start(id, 'relay', { selectedAgents: undefined, relayConfig })).id);
  const work = { id: 'w', workflowId: 'write-check-finish', question: 'Is it fair?', agents: withClaude };
  expect((await t.api(`/api/threads/${id}/workflows`, 'POST', work)).status).toBe(202);
  await t.waitFor(() => t.server.workflows.view(id)[0]?.state === 'done', 'the end of the workflow');

  const read = t.calls.map(({ system, prompt }) => `${system}\n${prompt}`);
  expect(read.filter((text) => text.includes('own:'))).toEqual([]);
  for (const named of ['"owner": "study"', 'agent="study"', 'by="study"']) {
    expect(read.some((text) => text.includes(named)), named).toBe(true);
  }
});
