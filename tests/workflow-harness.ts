import type { ProviderId } from '../src/shared/types.js';
import { castWorkflow, type WorkflowPlan, type WorkflowState, type WorkflowStep } from '../src/shared/workflows.js';
import { bootEngine } from './engine-harness.js';

/** Each step says S_<NAME> in its words, and the agent that does it answers OUT_<NAME>_<agent>. */
const step = (title: string, rest: Partial<WorkflowStep> = {}): WorkflowStep => ({
  title, agents: 1, who: 'any', reads: 'conversation', text: `S_${title.toUpperCase()}`, ...rest,
});

export const READERS = [step('Read', { agents: 2 }), step('Compare', { who: { not: [1] }, reads: [1] })];
export const WRITE = [
  step('Write'),
  step('Check', { who: { not: [1] }, reads: [1] }),
  step('Finish', { who: { same: 1 }, reads: [1, 2] }),
];
export const SIDES = [
  step('For'),
  step('Against', { who: { not: [1] } }),
  step('Weigh', { who: { not: [1, 2] }, reads: [1, 2] }),
];
export const DRAFTS = [step('Write', { agents: 3 }), step('Choose', { who: { not: [1] }, reads: [1] })];

export const THREE: ProviderId[] = ['claude', 'grok', 'antigravity'];

export const planOf = (steps: WorkflowStep[], ready: ProviderId[] = THREE, rest: Partial<WorkflowPlan> = {}): WorkflowPlan => ({
  title: 'My workflow', question: 'LEASE fair?', steps, note: '', ceiling: {}, ...castWorkflow(steps, ready), ...rest,
});

export async function bootWorkflows(opts: Parameters<typeof bootEngine>[0] = {}) {
  const t = await bootEngine(opts);
  const { repo, workflows, adapters } = t.server;
  t.h.script = ({ system }) => {
    const name = /S_([A-Z]+)/.exec(system)?.[1];
    return name ? `OUT_${name}_<agent>` : 'PLAIN';
  };
  const answer = t.h.script;
  t.h.script = (call) => answer(call)?.replace('<agent>', call.agent);

  const view = (threadId: string, id = 'w') => workflows.view(threadId).find((one) => one.id === id)!;
  const isStep = (call: { system: string }, name: string) => call.system.includes(`S_${name}`);
  return {
    ...t,
    workflows,
    view,
    isStep,
    until: (threadId: string, state: WorkflowState, id = 'w') =>
      t
        .waitFor(() => view(threadId, id)?.state === state && view(threadId, id), state)
        .catch(() => Promise.reject(new Error(`Not ${state} but ${JSON.stringify(view(threadId, id))}`))),
    /** Holds the step until the returned function is called, and says when it has begun. */
    hold(name: string) {
      let go = () => {};
      const open = new Promise<void>((resolve) => (go = resolve));
      const state = { isHeld: false, go: () => go() };
      const before = t.h.before;
      t.h.before = (call) => {
        if (!isStep(call, name)) return before(call);
        state.isHeld = true;
        return open;
      };
      return state;
    },
    /** `1.2 done` is the second try, which was for part 1. */
    tries: (id = 'w') =>
      repo.db
        .all<{ part: number; try: number; state: string; why: string | null }>(
          `SELECT * FROM workflow_tries WHERE workflow_run_id = ? AND state <> 'old' ORDER BY try`,
          id,
        )
        .map((one) => `${one.part}.${one.try} ${one.state}${one.why ? ` (${one.why})` : ''}`),
    /** Who was asked for what, and which texts of others it could read. */
    asked: () =>
      t.calls
        .filter(({ phase }) => phase === 'direct')
        .map(({ system, prompt, agent }) => ({
          step: /S_([A-Z]+)/.exec(system)?.[1] ?? '-',
          agent,
          reads: [...new Set([...prompt.matchAll(/(OUT|PLAIN|EARLIER|ASIDE|NOTE)\w*/g)].map(([word]) => word))].sort(),
          hasQuestion: prompt.includes('LEASE'),
        })),
    questions: (threadId: string) =>
      repo.listMessages(threadId).filter(({ kind, content }) => kind === 'prompt' && content.includes('LEASE')).length,
    atLimit: (agent: ProviderId, untilMs = Date.now() + 3_600_000) =>
      adapters.getCircuitBreaker().recordQuotaCap(agent, untilMs),
    ready: (agent: ProviderId) => adapters.getCircuitBreaker().reset(agent),
    /** Everybody but these is at a limit. */
    only(...agents: ProviderId[]) {
      for (const agent of ['claude', 'grok', 'antigravity', 'codex'] as const) {
        if (!agents.includes(agent)) adapters.getCircuitBreaker().recordQuotaCap(agent, Date.now() + 3_600_000);
      }
    },
  };
}
