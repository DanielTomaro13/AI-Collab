import { describe, expect, it } from 'vitest';
import type { MessageRecord, ProviderHealth, ProviderId, RunRecord } from '../src/shared/types.js';
import { ThreadTeamSchema } from '../src/shared/saved-teams.js';
import { choicesOfRun, describeTryAgain, otherAgents } from '../src/web/lib/again.js';

const run = (overrides: Partial<RunRecord>): RunRecord =>
  ({ mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], configSnapshot: {}, ...overrides }) as RunRecord;
const answer = (agentId: ProviderId) => ({ agentId, kind: 'reply', status: 'completed' }) as MessageRecord;
const ready = (['antigravity', 'claude', 'grok', 'codex'] as const).map(
  (provider) =>
    ({ provider, enabled: true, ready: provider !== 'codex', authStatus: provider === 'codex' ? 'missing' : 'ok', circuitState: 'closed' }) as ProviderHealth,
);

describe('the choices of a question that goes back into the box', () => {
  it('keeps Auto on Auto, also when it had picked several agents', () => {
    const routing = {
      policy: 'auto',
      resolvedMode: 'collaborate',
      agents: ['claude', 'grok'],
      quality: 'deep',
      source: 'llm',
      reason: 'A plan',
      outcome: 'team',
      taskClass: 'reasoning',
      confidence: 0.9,
    };
    const auto = run({ mode: 'collaborate', selectedAgents: ['claude', 'grok'], configSnapshot: { routing } });
    expect(choicesOfRun(auto).intent).toBe('auto');
  });

  it('knows one agent alone, the ways of working, the web and the folder', () => {
    expect(choicesOfRun(run({}))).toMatchObject({ intent: 'single', agents: ['claude'], webAccess: false, workspaceId: null });
    const steps = [{ agentId: 'claude', role: 'Writer' }];
    const relay = run({
      mode: 'relay',
      quality: 'deep',
      selectedAgents: ['claude', 'grok'],
      configSnapshot: { relayConfig: steps, access: { web: true, projectId: 'p1', projectName: 'shop', agents: {} } },
    });
    expect(choicesOfRun(relay)).toMatchObject({
      intent: 'relay',
      quality: 'deep',
      relayConfig: steps,
      webAccess: true,
      workspaceId: 'p1',
    });
    expect(choicesOfRun(run({ mode: 'collaborate' })).intent).toBe('team');
    expect(choicesOfRun(run({ selectedAgents: ['claude', 'grok'] })).intent).toBe('parallel');
  });
});

describe('the team of a question that goes back into the box', () => {
  const teamOf = (settings: Record<string, unknown>) =>
    ThreadTeamSchema.parse({ id: 'team-1', name: 'Newsletter', agents: ['codex', 'claude', 'grok'], ...settings });
  const asked = (team: unknown, routing: Record<string, unknown>, overrides: Partial<RunRecord>, more = {}) =>
    run({
      ...overrides,
      configSnapshot: {
        team,
        routing: {
          policy: 'manual',
          outcome: 'team',
          agents: ['claude'],
          resolvedMode: 'parallel',
          quality: 'fast',
          taskClass: 'other',
          confidence: 1,
          source: 'manual',
          reason: 'Chosen',
          ...routing,
        },
        ...more,
      },
    });

  it('comes back whole, with those who could not take part', () => {
    const team = teamOf({ mode: 'council' });
    const away = (agent: ProviderId) => ({ agent, why: 'limit' });
    expect(
      choicesOfRun(asked(team, { leftOut: [away('grok')] }, { mode: 'council', selectedAgents: ['codex', 'claude'] })),
    ).toMatchObject({ team, intent: 'council', agents: ['codex', 'claude', 'grok'] });
    // Only one was left, so it answered alone.
    expect(
      choicesOfRun(asked(team, { leftOut: [away('grok'), away('codex')] }, { selectedAgents: ['claude'] })),
    ).toMatchObject({ team, intent: 'council', agents: ['claude', 'grok', 'codex'] });
  });

  it('keeps the steps of a relay with the agents they were given to', () => {
    const steps = [
      { agentId: 'codex', role: 'Write', job: 'Write a letter' },
      { agentId: 'claude', role: 'Check' },
      { agentId: 'grok', role: 'Shorten' },
    ];
    const team = teamOf({ mode: 'relay', steps });
    const covered = steps.map((step) => (step.agentId === 'claude' ? { ...step, agentId: 'grok' } : step));
    const overrides: Partial<RunRecord> = { mode: 'relay', selectedAgents: ['codex', 'grok'] };
    const leftOut = [{ agent: 'claude', why: 'login', standIns: ['grok'] }];
    expect(choicesOfRun(asked(team, { leftOut }, overrides, { relayConfig: covered })).relayConfig).toEqual(steps);
    // What the owner had changed in that conversation stays changed.
    const own = [{ agentId: 'grok', role: 'Rhyme' }, ...covered];
    expect(choicesOfRun(asked(team, { leftOut }, overrides, { relayConfig: own })).relayConfig).toEqual(own);
  });

  it('stays chosen when the text named one agent, and is none when there was none', () => {
    const team = teamOf({ mode: 'collaborate' });
    expect(choicesOfRun(asked(team, { source: 'mention' }, { selectedAgents: ['grok'] }))).toMatchObject({
      team,
      intent: 'team',
      agents: team.agents,
    });
    expect(choicesOfRun(run({})).team).toBeNull();
  });
});

describe('what Try again says it will do', () => {
  const access = { web: true, projectId: 'p1', projectName: 'shop', agents: {} };
  const run = (mode: string, configSnapshot = {}) => ({ mode, selectedAgents: ['claude'], configSnapshot }) as unknown as RunRecord;
  const step = { kind: 'relay_step', status: 'completed' } as MessageRecord;

  it('names the web and the folder that were on for the question', () => {
    expect(describeTryAgain(run('collaborate', { access }), [])).toMatch(/same question, agents and choices \(Web \+ shop\)\.$/);
    expect(describeTryAgain(run('relay', { access }), [step])).toMatch(/goes on after them, with the same choices \(Web \+ shop\)\.$/);
  });

  it('leaves out what none of its agents may use any more', () => {
    const supported = { web: true, files: true, changes: false };
    const said = (limits: Record<string, { web?: boolean; files?: boolean }>, available = true, agents = ['claude', 'grok']) =>
      describeTryAgain({ ...run('collaborate', { access }), selectedAgents: agents } as RunRecord, [], {
        agents: Object.entries(limits).map(([provider, limit]) => ({
          provider: provider as ProviderId,
          limit: { web: true, files: true, changes: false, ...limit },
          supported,
        })),
        projects: [{ id: 'p1', name: 'shop', available, changes: false }],
      }).replace(/^.*choices/, '');
    const off = { web: false, files: false };
    expect(said({ claude: {}, grok: {} })).toBe(' (Web + shop).');
    expect(said({ claude: off, grok: {} })).toBe(' (Web + shop).');
    expect(said({ claude: { web: false }, grok: { web: false }, codex: {} })).toBe(' (Reads: shop).');
    expect(said({ claude: { files: false }, grok: { files: false } })).toBe(' (Web).');
    expect(said({ claude: {}, grok: {} }, false)).toBe(' (Web).');
    expect(said({ claude: off, grok: off, codex: {} })).toBe('.');
  });

  it('names nothing for a chat', () => {
    expect(describeTryAgain(run('collaborate'), [])).toMatch(/agents and choices\.$/);
    expect(describeTryAgain(run('relay'), [step])).toMatch(/goes on after them\.$/);
  });
});

describe('who else can be asked', () => {
  it('offers the agents that did not answer yet, next to a single answer', () => {
    expect(otherAgents(run({}), [answer('claude'), answer('grok')], ready)).toEqual({
      agents: ['antigravity'],
      how: 'beside',
    });
  });

  it('offers each agent alone after a team', () => {
    expect(otherAgents(run({ mode: 'collaborate' }), [], ready)).toEqual({
      agents: ['antigravity', 'claude', 'grok'],
      how: 'alone',
    });
  });
});
