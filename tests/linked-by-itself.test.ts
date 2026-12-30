import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterRegistryLike } from '../src/server/adapters/types.js';
import type { LinkedAi } from '../src/server/linked/types.js';
import { viewOf } from '../src/server/linked/view.js';
import { pickLead, whoMayLead, type AgentReadings } from '../src/server/orchestrator/lead.js';
import { listRoutableProviders, listTeam } from '../src/server/orchestrator/router.js';
import { costsMoney, goneHealth, linkedHealth, type LinkedState } from '../src/shared/linked.js';
import { PROVIDER_IDS, isBuiltIn, type LinkedId, type ProviderHealth, type ProviderId } from '../src/shared/types.js';
import { closeAll } from './engine-harness.js';
import { CLOUD, GARAGE, STUDY, linkedAi, noLinked, type LinkedInput } from './linked-harness.js';

/** Whom the app asks when linked AIs are there: nobody who costs money without a word, and nobody in place of a choice. */

afterEach(closeAll);

const [STUDY_ID, GARAGE_ID, CLOUD_ID] = [STUDY.id!, GARAGE.id!, CLOUD.id!];
const FOUR = [...PROVIDER_IDS];

const four = (provider: ProviderId, more: Partial<ProviderHealth> = {}): ProviderHealth => ({
  provider,
  enabled: true,
  transport: 'cli-oneshot',
  ready: true,
  authStatus: 'ok',
  circuitState: 'closed',
  resetsAtMs: null,
  cooldownUntilMs: null,
  hasApiFallback: false,
  capabilities: { supportsImages: provider === 'codex', supportsJsonSchema: false, models: { fast: 'a', deep: 'b' } },
  lastCheckedAt: 0,
  ...more,
});

/** A made-up registry: which of the four are ready, and how the linked ones are. */
function registry(ready: readonly ProviderId[], linked: Array<[LinkedInput, LinkedState?]> = []) {
  const ais = linked.reduce<LinkedAi[]>((all, [input]) => [...all, linkedAi(input, all)], []);
  const looks: string[] = [];
  const linkedHealths = () => ais.map((ai, i) => linkedHealth(viewOf(ai, { state: linked[i]![1] ?? 'ready' }, ais, 24_000)));
  const healthOf = (id: ProviderId): ProviderHealth =>
    isBuiltIn(id)
      ? four(id, ready.includes(id) ? {} : { ready: false, authStatus: 'missing' })
      : (linkedHealths().find(({ provider }) => provider === id) ?? goneHealth(id as LinkedId));
  const adapters = {
    ...noLinked(),
    getHealth: async (id: ProviderId) => healthOf(id),
    getAllHealth: async () => FOUR.map(healthOf),
    getLinkedHealth: async (look = false) => {
      if (look) looks.push('look');
      return linkedHealths();
    },
    ids: () => [...FOUR, ...ais.map(({ id }) => id)],
    linkedOf: (id: ProviderId) => ais.find((ai) => ai.id === id) ?? null,
    costsMoney: (id: ProviderId) => costsMoney(healthOf(id)),
    isUsable: async () => ({ ok: true }),
    hasApiFallback: () => false,
  } as unknown as AdapterRegistryLike;
  return { adapters, looks };
}

const idsOf = (all: ReadonlyArray<{ id: ProviderId }>) => all.map(({ id }) => id);
const list = async (adapters: AdapterRegistryLike, ...rest: [ProviderId[]?, ('auto' | 'stand-in' | 'all')?]) =>
  idsOf(await listRoutableProviders(adapters, null, ...rest));

describe('who can be asked', () => {
  it('is nobody who was linked, unless the owner chose or called it', async () => {
    const { adapters, looks } = registry(['claude'], [[STUDY], [GARAGE], [CLOUD]]);
    expect(await list(adapters)).toEqual(['claude']);
    expect(await list(adapters, [CLOUD_ID, GARAGE_ID])).toEqual(['claude', GARAGE_ID, CLOUD_ID]);
    // One that did not answer the last look can be asked all the same, and nobody has to look again for that.
    expect(await list(registry([], [[STUDY, 'away']]).adapters, [STUDY_ID])).toEqual([STUDY_ID]);
    expect(looks).toEqual([]);
  });

  it.each(['off', 'not_here', 'key', 'no_credit', 'rest'] as const)('is not one whose state is %s, also when it was chosen', async (state) => {
    const { adapters } = registry(['claude'], [[STUDY, state]]);
    expect(await list(adapters, [STUDY_ID])).toEqual(['claude']);
    expect(await list(adapters, [STUDY_ID, 'own:nobody0001'], 'all')).toEqual(['claude']);
  });

  it('for Auto is one of the four, else own computers, else a company', async () => {
    const all: Array<[LinkedInput, LinkedState?]> = [[CLOUD], [STUDY]];
    const withClaude = registry(['claude'], all);
    expect(await list(withClaude.adapters, [], 'auto')).toEqual(['claude']);
    // With one of the four ready nobody waits for a computer that may sleep.
    expect(withClaude.looks).toEqual([]);
    expect(await list(registry([], all).adapters, [], 'auto')).toEqual([STUDY_ID]);
    expect(await list(registry([], [[CLOUD], [STUDY, 'away']]).adapters, [], 'auto')).toEqual([CLOUD_ID]);
    expect(await list(registry([], [[{ ...CLOUD, byItself: false }], [{ ...STUDY, byItself: false }]]).adapters, [], 'auto')).toEqual([]);
  });

  it('for a stand-in is never a company, and never one that only the owner chooses', async () => {
    expect(await list(registry([], [[CLOUD], [STUDY]]).adapters, [], 'stand-in')).toEqual([STUDY_ID]);
    expect(await list(registry([], [[CLOUD]]).adapters, [], 'stand-in')).toEqual([]);
    const garage = { ...GARAGE, byItself: true };
    for (const why of ['auto', 'stand-in', 'all'] as const) expect(await list(registry([], [[garage]]).adapters, [], why)).toEqual([]);
    const home = { ...garage, settings: { ...GARAGE.settings, staysHome: true } };
    expect(await list(registry([], [[home]]).adapters, [], 'stand-in')).toEqual([GARAGE_ID]);
  });

  it('for everybody is also each own computer that is ready, and a company only where Auto would take it', async () => {
    const onlyByHand = { ...STUDY, byItself: false };
    expect(await list(registry(['claude', 'grok'], [[onlyByHand], [CLOUD]]).adapters, [], 'all')).toEqual(['claude', 'grok', STUDY_ID]);
    expect(await list(registry(['claude'], [[STUDY, 'away'], [CLOUD]]).adapters, [], 'all')).toEqual(['claude']);
    expect(await list(registry([], [[STUDY, 'away'], [CLOUD]]).adapters, [], 'all')).toEqual([CLOUD_ID]);
    expect(await list(registry(['claude'], [[CLOUD]]).adapters, [CLOUD_ID], 'all')).toEqual(['claude', CLOUD_ID]);
  });

  it('counts only those that are able to do it', async () => {
    const { adapters } = registry(['claude'], [[STUDY], [{ ...CLOUD, settings: { ...CLOUD.settings, seesPictures: true } }]]);
    const seen = await listRoutableProviders(adapters, null, [], 'auto', ({ health }) => health.capabilities.supportsImages);
    expect(idsOf(seen)).toEqual(['claude', CLOUD_ID]);
  });

  it('for a team that takes over an answer is whoever gave it and whom Auto may ask, without a company nobody chose', async () => {
    const ais: Array<[LinkedInput]> = [[STUDY], [CLOUD]];
    expect(await listTeam(registry(FOUR, ais).adapters, 'grok')).toEqual(FOUR);
    expect(await listTeam(registry(['claude', 'grok'], ais).adapters, STUDY_ID)).toEqual(['claude', 'grok', STUDY_ID]);
    expect(await listTeam(registry(FOUR, ais).adapters, CLOUD_ID)).toEqual(['antigravity', 'claude', 'grok', CLOUD_ID]);
    expect(await listTeam(registry([], ais).adapters, CLOUD_ID)).toEqual([STUDY_ID, CLOUD_ID]);
    expect(await listTeam(registry([], [[CLOUD], [{ ...CLOUD, id: 'own:cloud00002', name: 'Other' }]]).adapters, CLOUD_ID)).toEqual([CLOUD_ID]);
  });
});

describe('who leads a team', () => {
  const usage: AgentReadings = { listUsageWindows: () => [] };
  const large = { ...STUDY, settings: { ...STUDY.settings, mayLead: true, context: 200_000 } };
  const small = { ...STUDY, id: 'own:small00001', name: 'Small', settings: { ...STUDY.settings, mayLead: true, context: 8_192 } } as const;

  it('is one of the four as always, whoever else takes part', () => {
    const { adapters } = registry([], [[large], [CLOUD]]);
    expect(pickLead([STUDY_ID, CLOUD_ID, 'grok', 'claude'], usage, adapters)).toBe('claude');
    expect(pickLead(['grok', STUDY_ID], usage, adapters)).toBe('grok');
    expect(pickLead(['claude', 'grok'], { ...usage, getWorkShare: (id) => (id === 'claude' ? 'less' : 'normal') })).toBe('grok');
  });

  it('is a linked AI that may, a company first and then whoever takes in most', () => {
    const { adapters } = registry([], [[small], [large], [CLOUD]]);
    expect(whoMayLead(['claude', small.id, STUDY_ID, CLOUD_ID], adapters)).toEqual(['claude', STUDY_ID, CLOUD_ID]);
    expect(pickLead([small.id, STUDY_ID, CLOUD_ID], usage, adapters)).toBe(CLOUD_ID);
    expect(pickLead([small.id, STUDY_ID], usage, adapters)).toBe(STUDY_ID);
  });

  it('is somebody to join the answers when nobody may divide the work', () => {
    const { adapters } = registry([], [[small], [STUDY]]);
    expect(whoMayLead([small.id, STUDY_ID], adapters)).toEqual([]);
    expect(pickLead([small.id, STUDY_ID], usage, adapters)).toBe(STUDY_ID);
  });
});
