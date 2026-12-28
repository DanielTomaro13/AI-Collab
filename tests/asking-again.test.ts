import { describe, expect, it } from 'vitest';
import type { MessageRecord, ProviderHealth, ProviderId, RunRecord } from '../src/shared/types.js';
import { choicesOfRun, otherAgents } from '../src/web/lib/again.js';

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
