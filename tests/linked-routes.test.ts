import { afterEach, describe, expect, it } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import type { ApiErrorEnvelope } from '../src/shared/errors.js';
import type { LinkedView, ProvidersAnswer } from '../src/shared/linked.js';
import type { ProviderHealth, ProviderId, ThreadRecord } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { CLOUD, STUDY, removeLinked } from './linked-harness.js';
import { setStates } from './linked-states.js';

/** What a phone can do with linked AIs, and what it is told when one is not there any more. */

afterEach(closeAll);

const [STUDY_ID, CLOUD_ID] = [STUDY.id!, CLOUD.id!];
type Server = Awaited<ReturnType<typeof bootEngine>>;
type Answer = { linked: LinkedView } & ApiErrorEnvelope;

const switchTo = (t: Server, id: string, body: unknown) => t.api<Answer>(`/api/linked/${id}`, 'PATCH', body);
const isOn = (t: Server, id: ProviderId) => t.server.adapters.linkedOf(id)?.isOn;

describe('switching on and off', () => {
  it('counts from the next question on', async () => {
    const t = await bootEngine({ linked: [STUDY, CLOUD] });
    const off = await switchTo(t, STUDY_ID, { isOn: false });
    expect(off).toMatchObject({ status: 200, body: { linked: { id: STUDY_ID, name: 'Study', isOn: false, state: 'off' } } });
    expect((await t.server.adapters.getHealth(STUDY_ID)).ready).toBe(false);
    expect(isOn(t, CLOUD_ID)).toBe(true);
    const on = await switchTo(t, STUDY_ID, { isOn: true });
    expect(on.body.linked).toMatchObject({ isOn: true, state: 'ready' });
  });

  it.each([
    [{ isOn: true, address: 'http://mini.local:11434' }, 'This can only be changed on your Mac.'],
    [{ isOn: true, byItself: true }, 'This can only be changed on your Mac.'],
    [{ name: 'Other' }, 'This can only be changed on your Mac.'],
    [{ isOn: 'yes' }, 'Choose on or off.'],
    [{}, 'Choose on or off.'],
  ])('takes nothing else: %j', async (body, message) => {
    const t = await bootEngine({ linked: [{ ...STUDY, isOn: false }] });
    const { status, body: answer } = await switchTo(t, STUDY_ID, body);
    expect([status, answer.error.message]).toEqual([400, message]);
    expect(isOn(t, STUDY_ID)).toBe(false);
  });

  it('knows only what is linked now', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    removeLinked(t.server.repo.db, STUDY_ID);
    for (const id of [STUDY_ID, 'own:nobody0001', 'claude', 'x']) {
      const { status, body } = await switchTo(t, id, { isOn: true });
      expect([id, status, body.error.message]).toEqual([id, 404, 'This AI is not linked any more.']);
    }
  });

  it('leads to the Mac when an AI was never tested or has no address on this Mac', async () => {
    const t = await bootEngine({
      linked: [
        { ...STUDY, isOn: false },
        { ...CLOUD, isOn: false, settings: { ...CLOUD.settings, testedAt: null } },
      ],
    });
    setStates(t.server.adapters, { [STUDY_ID]: 'not_here' });
    const notHere = await switchTo(t, STUDY_ID, { isOn: true });
    expect(notHere).toMatchObject({
      status: 409,
      body: { error: { message: 'Study is not linked on this Mac.', actionHint: 'Link it again on your Mac: `npm run ais`' } },
    });
    const notTested = await switchTo(t, CLOUD_ID, { isOn: true });
    expect(notTested).toMatchObject({ status: 409, body: { error: { message: 'Cloud Example was not tested yet.' } } });
    expect([isOn(t, STUDY_ID), isOn(t, CLOUD_ID)]).toEqual([false, false]);
  });
});

describe('trying to connect again', () => {
  const reset = (t: Server, id: string) => t.api<Answer & { ok: boolean; health?: ProviderHealth }>(`/api/providers/${id}/reset`, 'POST', {});

  it('looks at a linked AI anew, and says how it is apart from what older apps read', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const { adapters } = t.server;
    const looks: unknown[] = [];
    const healthOf = adapters.getHealth.bind(adapters);
    adapters.getHealth = (id, look) => (looks.push([id, look]), healthOf(id, look));
    const { status, body } = await reset(t, STUDY_ID);
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, linked: expect.objectContaining({ id: STUDY_ID, state: 'ready' }) });
    expect(looks).toEqual([[STUDY_ID, true]]);
    expect(Object.keys((await reset(t, 'claude')).body)).toEqual(['ok', 'health']);
  });

  it('does not know one that is gone', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    removeLinked(t.server.repo.db, STUDY_ID);
    const { status, body } = await reset(t, STUDY_ID);
    expect([status, body.error.message]).toEqual([422, 'Study is not linked any more.']);
  });
});

it('own computers are looked at anew when the list of agents is', async () => {
  const t = await bootEngine({ linked: [STUDY] });
  const { adapters } = t.server;
  const looks: unknown[] = [];
  const linkedOf = adapters.getLinkedHealth.bind(adapters);
  adapters.getLinkedHealth = (look) => (looks.push(look), linkedOf(look));
  const { body } = await t.api<ProvidersAnswer>('/api/providers/health');
  expect([body.linked!.ais.length, looks]).toEqual([1, []]);
  await t.api('/api/providers/health?refresh=1');
  expect(looks).toEqual([true]);
});

describe('what it may use', () => {
  const patch = (t: Server, id: string, body: object) => t.api<AccessOverview & ApiErrorEnvelope>(`/api/access/${id}`, 'PUT', body);

  it('never includes the web, and changes only when the owner allows them', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const web = await patch(t, STUDY_ID, { web: true, changes: true });
    expect([web.status, web.body.error.message]).toEqual([422, 'Study cannot search the web.']);
    const limit = async () => (await t.api<AccessOverview>('/api/access')).body.linked![0]!.limit;
    expect(await limit()).toEqual({ web: false, files: false, changes: false });
    expect((await patch(t, STUDY_ID, { web: false, changes: true })).status).toBe(200);
    expect(await limit()).toEqual({ web: false, files: false, changes: true });
    expect((await patch(t, 'claude', { web: true })).status).toBe(200);
  });
});

describe('an AI that is not linked any more', () => {
  const gone = 'own:nobody0001' as const;

  it('is refused by every route that takes an agent, before anybody is asked', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    const run = await t.start(id, 'council', { selectedAgents: ['claude', 'grok'] });
    await t.finish(run.id);
    const draft = t.messages(run.id).find(({ agentId }) => agentId === 'grok')!;
    const [asked, saved] = [t.calls.length, t.server.repo.listMessages(id).length];
    const byChoice = { content: 'Hi', routing: 'manual', mode: 'parallel' };
    const steps = [{ agentId: 'claude', role: 'Draft' }, { agentId: gone, role: 'Check' }];
    for (const [method, route, body] of [
      ['POST', '/api/threads', { councilConfig: { moderator: gone } }],
      ['PATCH', `/api/threads/${id}`, { councilConfig: { moderator: gone } }],
      ['POST', `/api/threads/${id}/runs`, { ...byChoice, selectedAgents: [gone] }],
      ['POST', `/api/threads/${id}/runs`, { ...byChoice, mode: 'relay', relayConfig: steps }],
      ['POST', `/api/threads/${id}/runs`, { ...byChoice, mode: 'council', councilConfig: { moderator: gone } }],
      ['POST', `/api/threads/${id}/waiting`, { id: 'w-1', ...byChoice, selectedAgents: [gone], waitsFor: 'answer' }],
      ['POST', `/api/runs/${run.id}/again`, { agentId: gone }],
      ['POST', `/api/runs/${run.id}/add-agent`, { agentId: gone }],
      ['POST', `/api/runs/${run.id}/synthesize`, { moderator: gone }],
      ['POST', `/api/runs/${run.id}/promote`, { councilConfig: { moderator: gone } }],
      ['POST', `/api/runs/${run.id}/work-items/part-1/assign`, { owner: gone }],
      ['PUT', `/api/access/${gone}`, { changes: true }],
      ['PUT', `/api/workload/share/${gone}`, { share: 'more' }],
    ] as const) {
      const answer = await t.api<ApiErrorEnvelope>(route, method, body);
      expect([route, answer.status, answer.body.error?.code]).toEqual([route, 422, 'AI_NOT_LINKED']);
      expect(answer.body.error.message).toMatch(/^This AI is not linked any more\./);
    }
    t.server.repo.db.run('UPDATE messages SET agent_id = ? WHERE id = ?', gone, draft.id);
    expect(await t.retry(draft.id)).toMatchObject({ status: 422, error: 'This AI is not linked any more. Nobody was asked.' });
    expect(t.calls).toHaveLength(asked);
    expect(t.server.repo.listMessages(id)).toHaveLength(saved);
  });

  it('is refused by name when it is switched off and somebody taps on it', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const run = await t.start(t.thread().id, 'parallel', { selectedAgents: [STUDY_ID, 'claude'] });
    await t.finish(run.id);
    const [answer] = t.messages(run.id, 'reply').filter(({ agentId }) => agentId === STUDY_ID);
    await switchTo(t, STUDY_ID, { isOn: false });
    const asked = t.calls.length;
    expect((await t.retry(answer!.id)).error).toBe('Study is switched off. Nobody was asked.');
    const added = await t.api<ApiErrorEnvelope>(`/api/runs/${run.id}/add-agent`, 'POST', { agentId: STUDY_ID });
    expect(added).toMatchObject({ status: 422, body: { error: { actionHint: 'Switch it on under Your AIs.' } } });
    expect(t.calls).toHaveLength(asked);
  });
});

describe('a new conversation without a choice', () => {
  const agentsOf = async (t: Server) => (await t.api<{ thread: ThreadRecord }>('/api/threads', 'POST', {})).body.thread.defaultAgents;
  const USUAL = ['antigravity', 'claude', 'grok'];

  it('begins with the usual agents as soon as one of the four is set up', async () => {
    expect(await agentsOf(await bootEngine())).toEqual(USUAL);
    expect(await agentsOf(await bootEngine({ linked: [STUDY] }))).toEqual(USUAL);
  });

  it('begins with own computers when none of the four is there, and never with a company', async () => {
    expect(await agentsOf(await bootEngine({ linked: [CLOUD, STUDY], onlyLinked: true }))).toEqual([STUDY_ID]);
    expect(await agentsOf(await bootEngine({ linked: [CLOUD], onlyLinked: true }))).toEqual(USUAL);
  });
});

describe('a question from a shortcut, which no screen shows', () => {
  async function shortcut(t: Server, body: object) {
    const { token } = (await t.api<{ token: string }>('/api/tokens', 'POST', { label: 'Phone' })).body;
    const res = await fetch(`${t.server.baseUrl}/api/shortcuts/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt: 'What is a comet?', ...body }),
    });
    const answer = (await res.json()) as { runId: string } & ApiErrorEnvelope;
    return { status: res.status, ...answer, agents: answer.runId ? (await t.finish(answer.runId)).selectedAgents : [] };
  }

  it.each([{}, { mode: 'parallel' }])('is answered by an own computer when none of the four is there: %j', async (body) => {
    const t = await bootEngine({ linked: [CLOUD, STUDY], onlyLinked: true });
    expect(await shortcut(t, body)).toMatchObject({ status: 202, agents: [STUDY_ID] });
  });

  it('asks no company by itself, and leaves no empty conversation behind', async () => {
    const t = await bootEngine({ linked: [CLOUD], onlyLinked: true });
    for (const body of [{}, { mode: 'parallel' }]) expect((await shortcut(t, body)).status).toBeGreaterThanOrEqual(400);
    expect(t.calls).toEqual([]);
    expect(t.server.repo.listThreadSummaries()).toEqual([]);
    expect(await shortcut(t, { agents: [CLOUD_ID] })).toMatchObject({ status: 202, agents: [CLOUD_ID] });
  });
});
