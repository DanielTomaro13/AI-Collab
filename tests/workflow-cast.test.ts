import { describe, expect, it } from 'vitest';
import { LIBRARY_LIMITS } from '../src/shared/library.js';
import type { ProviderId } from '../src/shared/types.js';
import type { UsageOverview } from '../src/shared/usage.js';
import {
  castLater,
  castWorkflow,
  orderAgents,
  tooFewAgents,
  workflowProblem,
  type WorkflowStep,
} from '../src/shared/workflows.js';
import { DRAFTS, READERS, SIDES, THREE, WRITE } from './workflow-harness.js';

/** `1c+1g 2a`: Claude and Grok do step 1 together, then Antigravity does step 2. ChatGPT is `o`. */
function say(steps: WorkflowStep[], ready: ProviderId[]): string {
  const { seats, parts } = castWorkflow(steps, ready);
  const letter = (agent: ProviderId) => (agent === 'codex' ? 'o' : agent[0]);
  return parts.map((part) => part.map((i) => `${seats[i]!.step}${letter(seats[i]!.agent)}`).join('+')).join(' ');
}

const everybody = (rest: Partial<WorkflowStep> = {}): WorkflowStep => ({ ...READERS[0]!, agents: 'all', ...rest });

describe('who does which step', () => {
  it.each<[string, WorkflowStep[], ProviderId[], string]>([
    ['two read, a third compares', READERS, THREE, '1c+1g 2a'],
    ['two agents: the second one compares', READERS, ['claude', 'grok'], '1c+1g 2g'],
    ['one agent does all of it, each time fresh', READERS, ['claude'], '1c 1c 2c'],
    ['somebody else checks, the writer finishes', WRITE, THREE, '1c 2g 3c'],
    ['one writes and checks', WRITE, ['grok'], '1g 2g 3g'],
    ['steps that read the same go together', SIDES, THREE, '1c+2g 3a'],
    ['and still do with two', SIDES, ['claude', 'grok'], '1c+2g 3g'],
    ['three drafts, and somebody who wrote none', DRAFTS, [...THREE, 'codex'], '1c+1g+1a 2o'],
    ['three drafts by three', DRAFTS, THREE, '1c+1g+1a 2g'],
    ['three drafts by two', DRAFTS, ['claude', 'grok'], '1c+1g 1c 2g'],
    ['everybody is four at most', [everybody()], [...THREE, 'codex'], '1c+1g+1a+1o'],
    ['everybody is three at least', [everybody()], ['claude'], '1c 1c 1c'],
    ['an agent that is named', [{ ...WRITE[0]!, who: 'grok' }], THREE, '1g'],
    ['a named one that is not ready', [{ ...WRITE[0]!, who: 'codex' }], THREE, '1c'],
  ])('%s', (_what, steps, ready, expected) => {
    expect(say(steps, ready)).toBe(expected);
  });

  it('shows a linked AI that a step names also while it is not ready, and not somebody else', () => {
    const { seats } = castWorkflow([{ ...WRITE[0]!, who: 'own:study00001' }], THREE);
    expect(seats.map(({ agent }) => agent)).toEqual(['own:study00001']);
  });

  it('is empty when nobody is ready', () => {
    expect(castWorkflow(WRITE, [])).toEqual({ seats: [], parts: [] });
  });
});

describe('who does the later steps when somebody else did an earlier one', () => {
  /** Who does each step after `writer` wrote in place of the first of `planned`. */
  const after = (steps: WorkflowStep[], planned: ProviderId[], writer: ProviderId, ready: ProviderId[] = planned) => {
    const plan = { steps, ...castWorkflow(steps, planned) };
    const later = castLater(plan, 1, [{ ...plan.seats[0]!, agent: writer }], ready);
    return later && { agents: later.seats.map(({ agent }) => agent), parts: later.parts };
  };

  it('nobody checks their own text, and the writer finishes it', () => {
    expect(after(WRITE, THREE, 'grok', ['claude', 'antigravity'])).toEqual({
      agents: ['claude', 'claude', 'grok'], parts: [[0], [1], [2]],
    });
    expect(after(WRITE, THREE, 'antigravity')!.agents).toEqual(['claude', 'grok', 'antigravity']);
  });

  it('nobody changes when it went as planned, or when it was one of the writers from the start', () => {
    expect(after(WRITE, THREE, 'claude')).toBeNull();
    expect(after([WRITE[0]!, WRITE[1]!], ['claude'], 'claude', THREE)).toBeNull();
  });

  it('somebody who wrote it checks it when nobody else can', () => {
    expect(after(WRITE, THREE, 'grok', ['grok'])!.agents).toEqual(['claude', 'grok', 'grok']);
  });

  it('two who check stay two', () => {
    const steps = [WRITE[0]!, { ...WRITE[1]!, agents: 2 }];
    expect(after(steps, THREE, 'grok', [...THREE, 'codex'])).toEqual({ agents: ['claude', 'claude', 'antigravity'], parts: [[0], [1, 2]] });
  });
});

describe('the order of the agents', () => {
  const usage = (provider: ProviderId, utilization: number, resetsAtMs: number | null = null): UsageOverview['providers'][number] => ({
    provider,
    windows: [{ key: 'five_hour', label: '5 hours', utilization, resetsAtMs, updatedAt: 0 }],
    last7Days: { messages: 0, inputTokens: 0, outputTokens: 0 },
    canRefresh: false,
  });

  it('begins with those that are best at it, and only with whoever is ready', () => {
    expect(orderAgents(['codex', 'grok'], THREE, { providers: [] })).toEqual(['grok', 'claude', 'antigravity']);
    expect(orderAgents([], THREE, { providers: [] })).toEqual(THREE);
  });

  it('ends with whoever has used more than 85% of a limit that still counts', () => {
    const providers = [usage('grok', 0.86), usage('claude', 0.85), usage('antigravity', 0.99, Date.now() - 1)];
    expect(orderAgents(['grok'], THREE, { providers })).toEqual(['claude', 'antigravity', 'grok']);
  });
});

describe('too few agents', () => {
  it('is said with who is there', () => {
    const ideas = { title: 'Fresh ideas', minAgents: 2 };
    expect(tooFewAgents(ideas, ['claude', 'grok'])).toBeNull();
    expect(tooFewAgents(ideas, ['grok'])).toBe('Fresh ideas needs 2 agents. Only Grok can answer now.');
    expect(tooFewAgents(ideas, [])).toBe('No agent is ready to answer.');
    expect(tooFewAgents({ title: 'Write, check, finish' }, ['grok'])).toBeNull();
  });
});

describe('steps that cannot work', () => {
  const [write, check, finish] = WRITE as [WorkflowStep, WorkflowStep, WorkflowStep];

  it.each<[string, WorkflowStep[], string | null]>([
    ['every kind of step', [...WRITE, ...SIDES.slice(0, 1)], null],
    ['none', [], 'A workflow needs at least one step.'],
    ['too many', Array.from({ length: LIBRARY_LIMITS.steps + 1 }, () => write), 'A workflow can have 6 steps.'],
    ['reads itself', [write, { ...check, reads: [2] }], 'A step can only read steps before it.'],
    ['is done by whoever does a later step', [{ ...write, who: { same: 2 } }, check], 'A step can only read steps before it.'],
    ['is not done by whoever does a later step', [{ ...write, who: { not: [3] } }, check, finish], 'A step can only read steps before it.'],
    ['a step 0', [write, { ...check, reads: [0] }], 'A step can only read steps before it.'],
    ['five agents', [{ ...write, agents: 5 }], 'A step can have 4 agents.'],
    ['twelve answers', [everybody(), everybody(), everybody()], null],
    ['thirteen answers', [everybody(), everybody(), everybody(), write], 'A workflow can ask for 12 answers. Take a step or an agent away.'],
  ])('%s', (_what, steps, problem) => {
    expect(workflowProblem(steps)).toBe(problem);
  });
});
