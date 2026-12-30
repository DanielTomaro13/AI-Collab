import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterRegistryLike } from '../src/server/adapters/types.js';
import { linkedHealth, type LinkedState } from '../src/shared/linked.js';
import type { ApiErrorEnvelope } from '../src/shared/errors.js';
import { isBuiltIn, type LinkedId, type ProviderHealth, type ProviderId, type RouteDecision, type RunRecord } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { CLOUD, GARAGE, STUDY, type LinkedInput } from './linked-harness.js';

/** Who answers a question on the real server when AIs are linked, and what the owner reads when nobody does. */

afterEach(closeAll);

const [STUDY_ID, CLOUD_ID] = [STUDY.id!, CLOUD.id!];
const TINY: LinkedInput = { ...STUDY, id: 'own:tiny000001', name: 'Tiny', settings: { ...STUDY.settings, context: 4_096 } };

type Server = Awaited<ReturnType<typeof bootEngine>>;

/** What a look at them would find now. The trial app itself never finds a linked AI away. */
function setStates(adapters: AdapterRegistryLike, states: Partial<Record<LinkedId, LinkedState>>): void {
  const [healthOf, linkedOf] = [adapters.getHealth.bind(adapters), adapters.getLinkedHealth.bind(adapters)];
  const now = (health: ProviderHealth): ProviderHealth => {
    const state = health.linked && states[health.linked.id];
    return state ? linkedHealth({ ...health.linked!, state }) : health;
  };
  adapters.getHealth = async (id, look) => now(await healthOf(id, look));
  adapters.getLinkedHealth = async (look) => (await linkedOf(look)).map(now);
}

/** Only these of the four can answer. The others are at a limit. */
function onlyReady(adapters: AdapterRegistryLike, ready: readonly ProviderId[]): void {
  const healthOf = adapters.getHealth.bind(adapters);
  adapters.getHealth = async (id, look) => {
    const health = await healthOf(id, look);
    return !isBuiltIn(id) || ready.includes(id) ? health : { ...health, ready: false, circuitState: 'open_quota' };
  };
}

async function ask(t: Server, body: Record<string, unknown>) {
  const { id } = t.thread();
  const res = await t.api<{ run: RunRecord } & ApiErrorEnvelope>(`/api/threads/${id}/runs`, 'POST', { content: 'What now?', ...body });
  if (res.status !== 202) return { status: res.status, error: res.body.error, agents: [], route: undefined };
  const route = res.body.run.configSnapshot.routing as RouteDecision;
  await t.finish(res.body.run.id);
  return { status: res.status, error: undefined, agents: res.body.run.selectedAgents, route };
}

describe('Auto', () => {
  it('takes one of the four as always while any of them can answer', async () => {
    const t = await bootEngine({ linked: [STUDY, CLOUD] });
    onlyReady(t.server.adapters, ['grok']);
    const { agents, route } = await ask(t, { routing: 'auto', shownCompanies: [CLOUD_ID] });
    expect(agents).toEqual(['grok']);
    expect(route!.reason).toBe('Only Grok is ready right now');
    expect(t.calls.every(({ agent }) => agent === 'grok')).toBe(true);
  });

  it('takes an own computer when none of the four can, and no company beside it', async () => {
    const t = await bootEngine({ linked: [CLOUD, STUDY], onlyLinked: true });
    expect((await ask(t, { routing: 'auto', shownCompanies: [CLOUD_ID] })).agents).toEqual([STUDY_ID]);
    expect((await ask(t, { routing: 'auto' })).agents).toEqual([STUDY_ID]);
  });

  it('has nobody sort the question when only linked AIs are there', async () => {
    const t = await bootEngine({ linked: [STUDY, { ...STUDY, id: 'own:study00002', name: 'Second' }], onlyLinked: true });
    const unclear = 'Think with me about the things that I told you before and about what they could mean for my next year';
    expect((await ask(t, { routing: 'auto', content: unclear })).agents.length).toBeGreaterThan(0);
    expect(t.calls.filter(({ system }) => /routing classifier/i.test(system))).toEqual([]);
  });

  it('makes teams of linked AIs, three of them at most, and none that takes in too little', async () => {
    const more = ['b', 'c', 'd'].map((x): LinkedInput => ({ ...STUDY, id: `own:study0000${x}`, name: `Study ${x}` }));
    const t = await bootEngine({ linked: [TINY, STUDY, ...more], onlyLinked: true });
    const { agents, route } = await ask(t, { routing: 'auto', content: 'Work together on a launch plan for a street party' });
    expect(route!.resolvedMode).toBe('collaborate');
    expect(agents).toEqual([STUDY_ID, 'own:study0000b']);
    expect(route!.leftOut).toBeUndefined();
  });

  it('asks a company that the screen named, and otherwise asks the owner first', async () => {
    const t = await bootEngine({ linked: [STUDY, CLOUD], onlyLinked: true });
    setStates(t.server.adapters, { [STUDY_ID]: 'away' });
    const question = await ask(t, { routing: 'auto', shownCompanies: [] });
    expect(question.status).toBe(409);
    expect(question.error).toMatchObject({
      code: 'AI_ASK_FIRST',
      companies: [CLOUD_ID],
      message: 'Study does not answer right now. Ask Cloud Example? It costs money.',
    });
    expect(t.calls).toEqual([]);
    expect((await ask(t, { routing: 'auto', shownCompanies: question.error!.companies })).agents).toEqual([CLOUD_ID]);
  });

  it('takes none that costs money where nobody saw a screen', async () => {
    const t = await bootEngine({ linked: [STUDY, CLOUD], onlyLinked: true });
    setStates(t.server.adapters, { [STUDY_ID]: 'off' });
    const { status, error } = await ask(t, { routing: 'auto' });
    expect([status, error!.code, error!.message]).toEqual([422, 'PROVIDER_UNAVAILABLE', 'No agent is ready to answer.']);
    expect(error!.actionHint).toBe('Cloud Example may cost money, so the app does not ask it by itself. Choose it yourself.');
    expect(t.calls).toEqual([]);
  });

  it('says what to do when it may take nobody', async () => {
    const t = await bootEngine({ linked: [{ ...STUDY, byItself: false }], onlyLinked: true });
    const hint = async () => (await ask(t, { routing: 'auto', shownCompanies: [] })).error!.actionHint;
    expect(await hint()).toBe('The app does not ask Study by itself. Choose it yourself.');
    t.server.repo.db.run('UPDATE linked_ais SET by_itself = 1');
    setStates(t.server.adapters, { [STUDY_ID]: 'away' });
    expect(await hint()).toBe('Study does not answer right now. Choose it yourself to try it all the same.');
    setStates(t.server.adapters, { [STUDY_ID]: 'key' });
    expect(await hint()).toBe('Enter a new key for Study on your Mac with `npm run ais`.');
  });

  it('gives a picture to a linked AI that sees it when none of the four does', async () => {
    const eyes = { ...STUDY, settings: { ...STUDY.settings, seesPictures: true } };
    const t = await bootEngine({ linked: [eyes] });
    const { adapters } = t.server;
    onlyReady(adapters, ['claude']);
    const canSee = adapters.getCapabilities.bind(adapters);
    adapters.getCapabilities = (id) => ({ ...canSee(id), supportsImages: !isBuiltIn(id) });
    const healthOf = adapters.getHealth.bind(adapters);
    adapters.getHealth = async (id, look) => {
      const health = await healthOf(id, look);
      return isBuiltIn(id) ? { ...health, capabilities: { ...health.capabilities, supportsImages: false } } : health;
    };
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const attachments = [{ filename: 'a.png', mimeType: 'image/png', dataBase64: pixel, sizeBytes: Buffer.from(pixel, 'base64').length }];
    expect((await ask(t, { routing: 'auto', attachments })).agents).toEqual([STUDY_ID]);
  });
});

describe('a choice of the owner', () => {
  it.each([
    ['off', 'Study is switched off.', 'Switch it on in Settings.'],
    ['not_here', 'Study is not linked on this Mac.', 'Look at Study on your Mac with `npm run ais`, or ask another agent.'],
    ['key', 'Study needs a new key.', 'Enter a new key for Study on your Mac with `npm run ais`, then tap Retry.'],
  ] as const)('of one that is %s is never answered by somebody else', async (state, message, hint) => {
    const t = await bootEngine({ linked: [STUDY] });
    setStates(t.server.adapters, { [STUDY_ID]: state });
    const { status, error } = await ask(t, { routing: 'manual', selectedAgents: [STUDY_ID] });
    expect([status, error!.message]).toEqual([422, message]);
    expect(error!.actionHint).toBe(`${hint} Ask Antigravity, Claude, Grok or ChatGPT instead.`);
    expect(t.calls).toEqual([]);
  });

  it('is told of by name when nobody else is there either', async () => {
    const t = await bootEngine({ linked: [STUDY], onlyLinked: true });
    setStates(t.server.adapters, { [STUDY_ID]: 'off' });
    const { error } = await ask(t, { routing: 'manual', selectedAgents: [STUDY_ID] });
    expect([error!.message, error!.actionHint]).toEqual(['Study is switched off.', 'Switch it on in Settings.']);
  });

  it('is tried also when its computer did not answer the last look', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    setStates(t.server.adapters, { [STUDY_ID]: 'away' });
    expect((await ask(t, { routing: 'manual', selectedAgents: [STUDY_ID] })).agents).toEqual([STUDY_ID]);
    expect((await ask(t, { routing: 'auto', content: '@study what now?' })).agents).toEqual([STUDY_ID]);
  });

  it('needs no question about money, because the owner saw whom they chose', async () => {
    const t = await bootEngine({ linked: [CLOUD, GARAGE], onlyLinked: true });
    expect((await ask(t, { routing: 'manual', selectedAgents: [CLOUD_ID], shownCompanies: [] })).agents).toEqual([CLOUD_ID]);
    expect((await ask(t, { routing: 'auto', content: '@cloud-example hi', shownCompanies: [] })).agents).toEqual([CLOUD_ID]);
    expect((await ask(t, { routing: 'auto', content: '@garage hi' })).agents).toEqual([GARAGE.id]);
  });

  it('of an own computer alone sends nothing to anybody else', async () => {
    const t = await bootEngine({ linked: [STUDY, CLOUD] });
    const { id } = t.thread();
    t.h.fail = () => true;
    for (const mode of ['parallel', 'collaborate'] as const) {
      const run = await t.start(id, mode, { selectedAgents: [STUDY_ID] });
      await t.finish(run.id);
    }
    expect(t.calls.length).toBeGreaterThan(0);
    expect(new Set(t.calls.map(({ agent }) => agent))).toEqual(new Set([STUDY_ID]));
  });

  it('of one that takes in too little leaves it out of teams, says so, and lets it answer alone', async () => {
    const t = await bootEngine({ linked: [TINY, STUDY] });
    const together = await ask(t, { routing: 'manual', mode: 'collaborate', selectedAgents: ['claude', STUDY_ID, TINY.id] });
    expect(together.agents).toEqual(['claude', STUDY_ID]);
    expect(together.route!.leftOut).toEqual([{ agent: TINY.id, why: 'too_small' }]);
    const two = await ask(t, { routing: 'manual', mode: 'council', selectedAgents: ['claude', TINY.id] });
    expect([two.agents, two.route!.resolvedMode]).toEqual([['claude'], 'parallel']);
    const sideBySide = await ask(t, { routing: 'manual', mode: 'parallel', selectedAgents: ['claude', TINY.id] });
    expect(sideBySide.agents).toEqual(['claude', TINY.id]);
    const alone = await ask(t, { routing: 'manual', mode: 'collaborate', selectedAgents: [TINY.id] });
    expect([alone.agents, alone.route!.resolvedMode]).toEqual([[TINY.id], 'parallel']);
    expect(alone.route!.reason).toBe('Tiny is too small for teamwork, so it answers alone');
  });
});

describe('@all', () => {
  it('calls the four that are set up and own computers, as many as there is room for', async () => {
    const t = await bootEngine({ linked: [{ ...STUDY, byItself: false }, GARAGE, CLOUD] });
    expect((await ask(t, { routing: 'auto', content: '@all hi' })).agents).toEqual(['antigravity', 'claude', 'grok', 'codex']);
    onlyReady(t.server.adapters, ['claude', 'grok']);
    const { agents, route } = await ask(t, { routing: 'auto', content: '@all hi', shownCompanies: [CLOUD_ID] });
    expect(agents).toEqual(['claude', 'grok', STUDY_ID]);
    expect(route!.leftOut!.map(({ agent, why }) => [agent, why])).toEqual([
      ['antigravity', 'limit'],
      ['codex', 'limit'],
    ]);
  });

  it('calls a company only when it was named, or when the screen said that nobody else is there', async () => {
    const t = await bootEngine({ linked: [CLOUD], onlyLinked: true });
    expect((await ask(t, { routing: 'auto', content: '@all hi', shownCompanies: [] })).status).toBe(409);
    expect((await ask(t, { routing: 'auto', content: '@all hi', shownCompanies: [CLOUD_ID] })).agents).toEqual([CLOUD_ID]);
    const four = await bootEngine({ linked: [CLOUD] });
    onlyReady(four.server.adapters, ['claude']);
    expect((await ask(four, { routing: 'auto', content: '@all and @cloud-example hi' })).agents).toEqual(['claude', CLOUD_ID]);
  });

  it('says so when more were called than can answer', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    for (const content of ['@all and @study hi', '@claude @grok @antigravity @codex @study hi']) {
      const { status, error } = await ask(t, { routing: 'auto', content });
      expect([status, error!.message]).toEqual([422, '4 agents can answer one question. Call fewer of them.']);
    }
    expect(t.calls).toEqual([]);
  });
});

describe('an agent at its limit', () => {
  const atLimit = async (t: Server, id: ProviderId) => {
    const adapter = (t.server.adapters as unknown as { getAdapter(id: ProviderId): { streamTurn: unknown } }).getAdapter(id);
    adapter.streamTurn = async function* () {
      yield { type: 'error', code: 'CLI_SUBSCRIPTION_CAP', message: 'Limit', retryable: false };
    };
  };
  const answered = async (linked: LinkedInput[], input: Record<string, unknown> = {}) => {
    const t = await bootEngine({ linked });
    onlyReady(t.server.adapters, ['claude']);
    await atLimit(t, 'claude');
    const run = await t.start(t.thread().id, 'parallel', { routing: 'auto', mode: undefined, selectedAgents: undefined, ...input });
    await t.finish(run.id);
    return t.calls.map(({ agent }) => agent);
  };

  it('gives its question to an own computer that the app may take, and never to a company', async () => {
    expect(await answered([CLOUD, STUDY])).toContain(STUDY_ID);
    expect(await answered([CLOUD])).toEqual([]);
    expect(await answered([{ ...STUDY, byItself: false }, GARAGE])).toEqual([]);
  });

  it('keeps it when the owner chose or named the agent', async () => {
    expect(await answered([STUDY], { routing: 'manual', selectedAgents: ['claude'] })).toEqual([]);
    expect(await answered([STUDY], { content: 'Ask Claude what now?' })).toEqual([]);
    expect(await answered([STUDY], { content: '@claude what now?' })).toEqual([]);
  });
});
