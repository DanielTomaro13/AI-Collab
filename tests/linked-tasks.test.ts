import { beforeEach, describe, expect, it } from 'vitest';
import type { AdapterRegistryLike } from '../src/server/adapters/types.js';
import type { LinkedAi } from '../src/server/linked/types.js';
import { viewOf } from '../src/server/linked/view.js';
import type { ScheduleDeps } from '../src/server/schedules/index.js';
import { goneHealth, linkedHealth, type LinkedState } from '../src/shared/linked.js';
import type { ScheduledTask } from '../src/shared/schedules.js';
import { isBuiltIn, type LinkedId, type ProviderHealth, type ProviderId } from '../src/shared/types.js';
import { setLinkedNames } from '../src/shared/wording.js';
import { CLOUD, FREE, GARAGE, STUDY, linkedAi, noLinked, type LinkedInput } from './linked-harness.js';
import { FakeMac, HOUR, LESSON, MINUTE } from './schedule-harness.js';

/** Scheduled tasks with linked AIs: own computers do them, and nobody who costs money. */

const [STUDY_ID, GARAGE_ID, CLOUD_ID] = [STUDY.id!, GARAGE.id!, CLOUD.id!];
const FOUR = ['antigravity', 'claude', 'grok', 'codex'] as const;
const ATTIC: LinkedInput = { ...STUDY, id: 'own:attic00001', name: 'Attic' };

let mac: FakeMac;
/** Who is linked, and how a look finds them. Everybody is ready who is not in `states`. */
let ais: LinkedAi[];
let states: Partial<Record<LinkedId, LinkedState>>;

function link(...inputs: LinkedInput[]): void {
  ais = inputs.reduce<LinkedAi[]>((all, input) => [...all, linkedAi(input, all)], []);
  setLinkedNames(ais);
}

beforeEach(() => {
  mac = new FakeMac();
  states = {};
  link(STUDY, GARAGE, CLOUD);
  const { adapters } = (mac.scheduler as unknown as { deps: ScheduleDeps }).deps;
  const healthOf = adapters.getHealth.bind(adapters);
  const viewed = (ai: LinkedAi): ProviderHealth => linkedHealth(viewOf(ai, { state: states[ai.id] ?? 'ready' }, ais, 24_000));
  const linked: Partial<AdapterRegistryLike> = {
    ...noLinked((provider) => mac.transports[provider] ?? 'cli-oneshot'),
    has: (id) => isBuiltIn(id) || ais.some((ai) => ai.id === id),
    ids: () => [...FOUR, ...ais.map(({ id }) => id)],
    linkedOf: (id) => ais.find((ai) => ai.id === id) ?? null,
    costsMoney: (id) => (isBuiltIn(id) ? mac.transports[id] === 'api' : ais.find((ai) => ai.id === id)?.place === 'company'),
    getLinkedHealth: async () => ais.map(viewed),
    getHealth: async (id) => {
      const ai = ais.find((one) => one.id === id);
      return ai ? viewed(ai) : isBuiltIn(id) ? healthOf(id) : goneHealth(id);
    },
  };
  Object.assign(adapters, linked);
});

const add = (task: Partial<ScheduledTask> = {}) => mac.add({ ...LESSON, ...task }, undefined);
const whoStarted = () => mac.plans.map(({ plan }) => [plan.seats.map(({ agent }) => agent), plan.task!.who]);
const limitAll = (agents: readonly ProviderId[] = FOUR) => {
  for (const agent of agents) mac.health[agent] = { ready: false, circuitState: 'open_quota', resetsAtMs: mac.now + 90 * MINUTE };
};
/** Why the time that is due does not start. */
const holds = (id: string) => {
  const [line] = mac.view(id).history;
  return [line?.state, line?.why, line?.about?.agent];
};

describe('a task that names a linked AI', () => {
  it('is done by it, also without a connection to the internet', async () => {
    mac.isOffline = true;
    const id = add({ who: [STUDY_ID] });
    await mac.until('2027-01-04 07:00');
    expect(whoStarted()).toEqual([[[STUDY_ID], [STUDY_ID]]]);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
  });

  it('is done by it while one of the four beside it cannot be reached, and otherwise by the first', async () => {
    add({ who: ['claude', STUDY_ID] });
    await mac.until('2027-01-04 07:00');
    mac.isOffline = true;
    await mac.until('2027-01-05 07:00');
    expect(whoStarted()).toEqual([
      [['claude'], ['claude', STUDY_ID]],
      [[STUDY_ID], [STUDY_ID]],
    ]);
  });

  it.each(['away', 'off', 'key', 'not_here'] as const)('waits while it is %s, and nobody else does it', async (state) => {
    states[STUDY_ID] = state;
    const id = add({ who: [STUDY_ID] });
    await mac.until('2027-01-04 07:00');
    expect(holds(id)).toEqual(['waiting', 'nobody_ready', STUDY_ID]);
    states = {};
    await mac.pass(5 * MINUTE);
    expect(whoStarted()).toEqual([[[STUDY_ID], [STUDY_ID]]]);
  });

  it('pauses once it was removed, with its name', async () => {
    const id = add({ who: [STUDY_ID] });
    const both = add({ who: [STUDY_ID, 'grok'] });
    link(CLOUD);
    await mac.pass(MINUTE);
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'nobody_ready', about: { agent: STUDY_ID } });
    await mac.until('2027-01-04 07:00');
    expect(mac.view(both).state).toBe('on');
    expect(whoStarted()).toEqual([[['grok'], ['grok']]]);
  });

  it('is refused for a company, and for a computer that means another one in another network', () => {
    expect(() => add({ who: ['claude', CLOUD_ID] })).toThrow('Cloud Example may cost money, so it cannot do scheduled tasks.');
    expect(() => add({ who: [GARAGE_ID] })).toThrow('Garage does scheduled tasks only if this Mac never leaves your home network.');
    const steps = [{ title: 'Write', agents: 1, who: CLOUD_ID, reads: 'conversation' as const, text: 'Write.' }];
    expect(() => add({ steps })).toThrow('Cloud Example may cost money');
    link({ ...GARAGE, settings: { ...GARAGE.settings, staysHome: true } });
    expect(mac.view(add({ who: [GARAGE_ID] })).state).toBe('on');
    // Also when it costs nothing, because the question would leave the house while nobody is looking.
    link(FREE);
    expect(() => add({ who: [CLOUD_ID] })).toThrow('Cloud Example answers at a company, so it cannot do scheduled tasks.');
  });

  it('is refused for one that is gone, and can still be switched off', () => {
    const id = add({ who: [STUDY_ID, 'grok'] });
    const { task, updatedAt } = mac.view(id);
    link(CLOUD);
    const save = (on: boolean) => mac.scheduler.save(id, { task, on, basedOn: updatedAt }, { sessionId: null, label: 'Phone' });
    expect(() => save(true)).toThrow('Study is not linked any more.');
    expect(save(false).state).toBe('paused');
    expect(() => add({ who: [STUDY_ID] })).toThrow('Study is not linked any more.');
  });

  it('for one of its steps gives that step to nobody else', async () => {
    const step = { agents: 1, reads: 'conversation' as const, text: 'Do it.' };
    const id = add({ steps: [{ ...step, title: 'Draft', who: 'any' }, { ...step, title: 'Check', who: STUDY_ID }] });
    states[STUDY_ID] = 'away';
    await mac.until('2027-01-04 07:00');
    expect(holds(id)).toEqual(['waiting', 'nobody_ready', STUDY_ID]);
    states = {};
    await mac.pass(5 * MINUTE);
    expect(whoStarted()).toEqual([[['antigravity', STUDY_ID], [...FOUR, STUDY_ID]]]);
  });
});

describe('a task for anybody', () => {
  it('is done by the four as always, whoever is linked', async () => {
    limitAll(['antigravity', 'claude', 'codex']);
    add();
    await mac.until('2027-01-04 07:00');
    expect(whoStarted()).toEqual([[['grok'], [...FOUR]]]);
  });

  it.each([
    ['is at a limit', () => limitAll()],
    ['is signed in', () => FOUR.forEach((agent) => (mac.health[agent] = { ready: false, authStatus: 'missing' }))],
    ['can be reached', () => (mac.isOffline = true)],
    ['is free of charge', () => FOUR.forEach((agent) => (mac.transports[agent] = 'api'))],
  ])('goes to own computers that the app may take when none of the four %s', async (words, happens) => {
    link(CLOUD, { ...ATTIC, byItself: false }, STUDY, GARAGE);
    happens();
    if (words === 'is at a limit' || words === 'can be reached') limitAll();
    add();
    await mac.until('2027-01-04 07:00');
    expect(whoStarted()).toEqual([[[STUDY_ID], [STUDY_ID]]]);
  });

  it('goes to nobody else when that computer does not answer', async () => {
    limitAll();
    states[STUDY_ID] = 'away';
    const id = add();
    await mac.until('2027-01-04 07:00');
    expect(holds(id)).toEqual(['waiting', 'limit', 'antigravity']);
    await mac.pass(HOUR);
    expect(mac.plans).toEqual([]);
  });

  it('that needs the web is not for a linked AI', async () => {
    limitAll();
    const id = mac.add();
    await mac.until('2027-01-04 07:00');
    expect(holds(id).slice(0, 2)).toEqual(['waiting', 'limit']);
    expect(mac.plans).toEqual([]);
  });
});
