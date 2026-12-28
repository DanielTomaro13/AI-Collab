import { describe, expect, it } from 'vitest';
import type { ProviderHealth, ProviderId } from '../src/shared/types.js';
import { agentsToWaitFor, type MessageForLater } from '../src/shared/waiting.js';
import { agentsAtLimit, describeReturn, describeWaiting } from '../src/web/lib/waiting.js';

const SET_UP: ProviderId[] = ['antigravity', 'claude', 'grok', 'codex'];
const HOUR = 3_600_000;

const message = (overrides: Partial<MessageForLater>): MessageForLater => ({
  content: 'Which one is better?',
  mode: 'parallel',
  routing: 'manual',
  selectedAgents: ['claude'],
  ...overrides,
});

describe('whose limits a message waits for', () => {
  const some = new Map<ProviderId, number | null>([['claude', 5], ['grok', 2]]);
  const all = new Map<ProviderId, number | null>([['claude', 5], ['grok', 2], ['codex', null], ['antigravity', 9]]);
  const auto = message({ routing: 'auto', mode: undefined, selectedAgents: undefined });

  it.each([
    ['the chosen agents that are at their limit', message({ selectedAgents: ['claude', 'codex', 'grok'] }), some, ['grok', 'claude']],
    ['nobody, when the chosen agent can answer', message({ selectedAgents: ['codex'] }), some, []],
    ['the agent that is named in the text', message({ content: '@grok and you?' }), some, ['grok']],
    ['nobody with Auto, while another agent can answer', auto, some, []],
    ['the first that is back, with Auto', auto, all, ['grok']],
    ['the first two that are back, for a team', message({ mode: 'collaborate', selectedAgents: SET_UP }), all, ['grok', 'claude']],
    ['those of a team who are at their limit, and nobody who is not set up',
      message({ mode: 'collaborate', selectedAgents: ['claude', 'grok', 'codex'] }), new Map([['claude', 5], ['grok', 2]] as const), ['grok', 'claude'], ['claude', 'grok']],
    ['nobody for a team, while others can start', message({ mode: 'collaborate', selectedAgents: SET_UP }), some, []],
    [
      'the agents of the steps, for a relay',
      message({ mode: 'relay', relayConfig: [{ agentId: 'claude', role: 'Draft' }, { agentId: 'codex', role: 'Check' }] }),
      some,
      ['claude'],
    ],
  ] as Array<[string, MessageForLater, ReadonlyMap<ProviderId, number | null>, ProviderId[], ProviderId[]?]>)('%s', (_what, asked, backAt, expected, setUp = SET_UP) => {
    expect(agentsToWaitFor(asked, setUp, backAt)).toEqual(expected);
  });
});

describe('what the owner reads', () => {
  const health = (provider: ProviderId, resetsAtMs: number | null): ProviderHealth =>
    ({ provider, enabled: true, ready: false, authStatus: 'ok', circuitState: 'open_quota', resetsAtMs }) as ProviderHealth;
  const at = Date.now() + HOUR;
  const line = {
    id: 'w',
    text: 'x',
    pictures: 0, files: 0,
    waitsFor: 'agents' as const,
    agents: ['claude' as const],
    untilMs: null,
    problem: null,
  };

  it('names the agents and the time when the last of them is back', () => {
    const providers = [health('claude', at - HOUR / 2), health('grok', at)];
    expect(describeReturn(['claude', 'grok'], providers)).toMatch(/^Claude and Grok are back \(.*\d:\d\d.*\)$/);
    expect(describeReturn(['claude'], [health('claude', null)])).toBe('Claude is back');
    expect(describeWaiting(line, [])).toBe('Waits until Claude is back');
    expect(describeWaiting({ ...line, untilMs: at }, [])).toMatch(/^Waits until Claude is back \(/);
    expect(describeWaiting({ ...line, waitsFor: 'answer' }, [])).toBe('Waits until this answer is done');
  });

  it('offers nothing for a limit that is over', () => {
    expect(agentsAtLimit(message({}), [health('claude', at)])).toEqual(['claude']);
    expect(agentsAtLimit(message({}), [health('claude', Date.now() - 1)])).toEqual([]);
  });
});
