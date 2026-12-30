import { afterEach, describe, expect, it } from 'vitest';
import { steerByUsage, type AgentReadings } from '../src/server/orchestrator/lead.js';
import { moveExtraParts } from '../src/server/orchestrator/teamwork.js';
import { entriesOf, type ProviderId, type RouteDecision, type TeamPlan } from '../src/shared/types.js';
import type { WorkShare } from '../src/shared/workload.js';
import { describeMissing } from '../src/web/lib/missing.js';
import { bootEngine, closeAll, fenced, teamPlan } from './engine-harness.js';

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const FOUR: ProviderId[] = ['antigravity', 'claude', 'grok', 'codex'];
const part = (id: string, title: string, owner: ProviderId, instructions = `Do ${id}.`) => ({
  id,
  title,
  owner,
  role: `Role ${id}`,
  instructions,
  dependsOn: [],
});

const planWith = (...subtasks: TeamPlan['subtasks']) =>
  fenced('PLAN_PROSE', 'ai-collab-plan', teamPlan({ subtasks }));
const answersPlan = (t: Engine, plan: string) => {
  t.h.script = ({ phase }) => (phase === 'plan' ? plan : undefined);
};
const notices = (t: Engine, runId: string) =>
  t.events(runId, 'run.notice').map((e) => String(e.payload.message));
const owners = (t: Engine, runId: string) =>
  Object.fromEntries(t.server.repo.listWorkItemsByRun(runId).map((i) => [i.title, i.owner]));
const weekly = (utilization: number) => ({
  key: 'seven_day',
  label: 'Week',
  utilization,
  resetsAtMs: Date.now() + 86_400_000,
  updatedAt: Date.now(),
});

describe('how many parts a team plan has', () => {
  it('gives four agents a part each', async () => {
    const t = await bootEngine();
    answersPlan(
      t,
      planWith(
        part('s1', 'Budget', 'claude'),
        part('s2', 'Food', 'antigravity'),
        part('s3', 'Permits', 'grok'),
        part('s4', 'Music', 'codex'),
        part('s5', 'Extra', 'claude'),
      ),
    );
    const run = await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: FOUR })).id);
    expect(owners(t, run.id)).toEqual({
      Budget: 'claude',
      Food: 'antigravity',
      Permits: 'grok',
      'Music + Extra': 'codex',
    });
    expect(t.of('plan')[0]!.system).toContain('at most 4 specialist subtasks');
    expect(notices(t, run.id)).toEqual([]);
  });

  it('hands the parts beyond that to the last one, so that nothing the lead planned is lost', async () => {
    const t = await bootEngine();
    const music = { ...part('s4', 'Music', 'claude', 'Find a band.'), dependsOn: ['s1', 's3'] };
    const food = { ...part('s2', 'Food', 'antigravity'), dependsOn: ['music'] };
    answersPlan(t, planWith(part('s1', 'Budget', 'claude'), food, part('s3', 'Permits', 'grok'), music));
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);

    expect(run.status).toBe('completed');
    const parts = t.server.repo.listWorkItemsByRun(run.id);
    expect(parts.map((p) => [p.title, p.owner])).toEqual([
      ['Budget', 'claude'],
      ['Food', 'antigravity'],
      ['Permits + Music', 'grok'],
    ]);
    expect(t.of('subtask', 'grok')[0]!.prompt).toContain('Also write "Music": Find a band.');
    const plan = JSON.parse(run.planJson!) as TeamPlan;
    expect(plan.subtasks.map((s) => s.dependsOn)).toEqual([[], ['s3'], ['s1']]);
    expect(notices(t, run.id)).toEqual([]);
  });

  it('says so when a part of the plan cannot be used', async () => {
    const t = await bootEngine();
    const many = Array.from({ length: 9 }, (_, i) => part(`s${i + 1}`, `Part ${i + 1}`, 'claude'));
    answersPlan(t, planWith(...many));
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('completed_degraded');
    expect(notices(t, run.id)[0]).toBe('A part of the plan could not be read, so the team works without it.');
  });

  it('has the lead write ChatGPT where the user reads it, and the id only in the JSON', async () => {
    const t = await bootEngine();
    const rule = 'write ChatGPT in the text, and codex only in the JSON trailer';
    answersPlan(t, planWith(part('s1', 'Budget', 'claude'), part('s2', 'Food', 'codex')));
    await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: ['claude', 'codex'] })).id);
    expect(t.of('plan')[0]!.system).toContain(rule);
    expect(t.of('converge')[0]!.system).toContain(rule);
    await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: ['claude', 'grok'] })).id);
    expect(t.of('plan')[1]!.system).not.toContain('ChatGPT');
  });

  it('says who has nothing to do, and lets them check the work of a single author', async () => {
    const t = await bootEngine();
    answersPlan(t, planWith(part('s1', 'Budget', 'claude'), part('s2', 'Food', 'grok')));
    const some = await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: FOUR })).id);
    expect(notices(t, some.id)).toEqual([
      'This plan has no part for Antigravity and ChatGPT. The others share the work.',
    ]);

    answersPlan(t, planWith(part('s1', 'All of it', 'claude')));
    const one = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(t.of('plan').at(-1)!.system).toContain('at most 3 specialist subtasks');
    expect(notices(t, one.id)).toEqual([
      'This plan has no part for Antigravity and Grok, who will check the work instead.',
    ]);
    expect(t.of('review').filter((c) => c.req.runId === one.id).map((c) => c.agent).sort()).toEqual([
      'antigravity',
      'grok',
    ]);
  });
});

describe('a planner that cannot be reached', () => {
  it('is replaced by a teammate, who then leads the team', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase, agent }) => phase === 'plan' && agent === 'claude';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(t.of('plan').map((c) => c.agent)).toEqual(['claude', 'antigravity']);
    expect(owners(t, run.id)).toEqual({ Budget: 'claude', Food: 'antigravity', Permits: 'grok' });
    expect(run).toMatchObject({ moderatorAgent: 'antigravity', status: 'completed_degraded' });
    expect(t.of('converge').map((c) => c.agent)).toEqual(['antigravity']);
    expect(t.events(run.id, 'run.degraded')[0]!.payload.message).toBe(
      'Claude could not make the plan, so Antigravity leads the team.',
    );
  });

  it('asks only one teammate before the team works without a written plan', async () => {
    const t = await bootEngine();
    t.h.fail = ({ phase }) => phase === 'plan';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(t.of('plan')).toHaveLength(2);
    expect(run.status).toBe('completed_degraded');
    expect(run.artifactMd).toBe('MERGED ANSWER');
  });
});

describe('parts that nobody has written yet', () => {
  const one = [part('s1', 'All of it', 'claude')];
  const both = [part('s1', 'Budget', 'claude'), part('s2', 'Food', 'claude')];
  const split = [part('s1', 'Budget', 'claude'), part('s2', 'Food', 'grok')];
  const lost = (t: Engine, runId: string) => t.messages(runId, 'subtask').map((m) => [m.agentId, m.status]);

  it.each([
    { name: 'one part', subtasks: one, agents: ['claude', 'grok'], failing: ['claude'], taker: 'grok' },
    { name: 'two parts of one agent', subtasks: both, agents: ['claude', 'grok'], failing: ['claude'], taker: 'grok' },
    { name: 'parts of two agents', subtasks: split, agents: ['claude', 'grok', 'codex'], failing: ['claude', 'grok'], taker: 'codex' },
    { name: 'one part, with only the last one ready', subtasks: one, agents: FOUR, failing: ['claude', 'antigravity', 'grok'], taker: 'codex' },
  ] as const)('go to an agent that was not asked: $name', async ({ subtasks, agents, failing, taker }) => {
    const t = await bootEngine();
    answersPlan(t, planWith(...subtasks));
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && (failing as readonly ProviderId[]).includes(agent);
    const run = await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: [...agents] })).id);
    expect(run).toMatchObject({ status: 'completed_degraded', artifactMd: 'MERGED ANSWER', errorMessage: null });
    expect(new Set(Object.values(owners(t, run.id)))).toEqual(new Set([taker]));
    expect(t.of('converge')).toHaveLength(1);
    // Nobody is asked for a second part after a failure.
    const tries = lost(t, run.id).filter(([, status]) => status === 'error');
    expect(tries).toHaveLength(Math.max(subtasks.length, failing.length));
  });

  it('end the run when really nobody could write one, and each agent is asked once', async () => {
    const t = await bootEngine();
    answersPlan(t, planWith(...split));
    t.h.fail = ({ phase }) => phase === 'subtask';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: FOUR })).id);
    expect(run).toMatchObject({ status: 'failed', errorMessage: 'None of the agents could do its part.' });
    expect(t.of('subtask').map((c) => c.agent).sort()).toEqual([...FOUR].sort());
  });

  it('go to the agent that could not make the plan, when no other is left', async () => {
    const t = await bootEngine();
    t.h.script = ({ phase }) => (phase === 'plan' ? planWith(part('s1', 'All of it', 'grok')) : undefined);
    t.h.fail = ({ phase, agent }) => (phase === 'plan' ? agent === 'claude' : phase === 'subtask' && agent === 'grok');
    const run = await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: ['claude', 'grok'] })).id);
    expect(run.status).toBe('completed_degraded');
    expect(owners(t, run.id)).toEqual({ 'All of it': 'claude' });
  });

  it('are not handed on once the run is stopped', async () => {
    const t = await bootEngine();
    answersPlan(t, planWith(...one));
    let runId = '';
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'claude';
    t.h.before = ({ phase, agent }) => {
      if (phase !== 'subtask' || agent !== 'antigravity') return;
      void t.server.engine.stopRun(runId);
      return new Promise(() => {});
    };
    const run = await t.start(t.thread().id, 'collaborate', { selectedAgents: ['antigravity', 'claude', 'codex'] });
    runId = run.id;
    expect((await t.finish(runId)).status).toBe('aborted');
    expect(t.of('subtask').map((c) => c.agent)).toEqual(['claude', 'antigravity']);
  });
});

describe('a plan that gives the work to one agent', () => {
  const alone = (soloAgent: ProviderId) =>
    fenced('PLAN_PROSE', 'ai-collab-plan', teamPlan({ execution: 'solo', soloAgent, subtasks: [] }));
  const answers = (t: Engine, runId: string) => t.messages(runId, 'reply').map((m) => [m.agentId, m.status]);

  it('has another agent answer when that one cannot, and says so', async () => {
    const t = await bootEngine();
    answersPlan(t, alone('grok'));
    t.h.fail = ({ phase, agent }) => phase === 'direct' && agent === 'grok';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: ['claude', 'grok'] })).id);
    expect(run).toMatchObject({ status: 'completed_degraded', artifactMd: 'DIRECT_claude', errorMessage: null });
    expect(answers(t, run.id)).toEqual([['grok', 'error'], ['claude', 'completed']]);
    expect(describeMissing(run, t.messages(run.id))).toBe('Grok could not finish. Claude wrote the final answer instead.');
  });

  it('asks one first that may read the folder as well', async () => {
    const t = await bootEngine();
    t.server.repo.setAccessLimit('antigravity', { web: true, files: false, changes: false });
    answersPlan(t, alone('grok'));
    t.h.fail = ({ phase, agent }) => phase === 'direct' && agent === 'grok';
    const run = await t.finish((await t.start(t.openThread().id, 'collaborate')).id);
    expect(run.artifactMd).toBe('DIRECT_claude');
    expect(t.of('direct').map((c) => Boolean(c.req.access?.projectDir))).toEqual([true, true]);
  });

  it('ends when nobody could answer, and each agent is asked once', async () => {
    const t = await bootEngine();
    answersPlan(t, alone('grok'));
    t.h.fail = ({ phase }) => phase === 'direct';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate', { selectedAgents: FOUR })).id);
    expect(run.status).toBe('failed');
    expect(t.of('direct').map((c) => c.agent).sort()).toEqual([...FOUR].sort());
  });

  it('has the same agent answer with what is left when the folder is removed', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    answersPlan(t, alone('grok'));
    t.h.before = ({ phase, req }) => {
      if (phase !== 'direct' || !req.access?.projectDir) return;
      t.server.repo.deleteProject(thread.workspaceId!);
      return new Promise(() => {});
    };
    const run = await t.finish((await t.start(thread.id, 'collaborate')).id);
    expect(run).toMatchObject({ status: 'completed', artifactMd: 'DIRECT_grok' });
    expect(answers(t, run.id)).toEqual([['grok', 'error'], ['grok', 'completed']]);
  });

  it('asks nobody else once it is stopped', async () => {
    const t = await bootEngine();
    answersPlan(t, alone('grok'));
    t.h.before = ({ phase, req }) => {
      if (phase !== 'direct') return;
      void t.server.engine.stopRun(req.runId);
      return new Promise(() => {});
    };
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.status).toBe('aborted');
    expect(t.of('direct')).toHaveLength(1);
  });
});

describe('how much each agent should do', () => {
  const setShares = (t: Engine, shares: Partial<Record<ProviderId, WorkShare>>) => {
    for (const [id, share] of entriesOf(shares)) t.server.repo.setWorkShare(id, share);
  };
  const reasonOf = (t: Engine, runId: string) =>
    (t.events(runId, 'run.routed')[0]!.payload.routeDecision as RouteDecision).reason;

  it('keeps an agent that should do less at one small part and out of the lead', async () => {
    const t = await bootEngine();
    setShares(t, { claude: 'less' });
    answersPlan(
      t,
      planWith(
        part('s1', 'Long budget', 'claude', 'A long list of things to work out. '.repeat(5)),
        part('s2', 'Short note', 'claude'),
        part('s3', 'Permits', 'grok'),
      ),
    );
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(run.moderatorAgent).toBe('antigravity');
    expect(reasonOf(t, run.id)).toContain('Claude is set to do less, so Antigravity leads');
    expect(t.of('plan')[0]!.system).toContain('Give claude at most one small subtask');
    expect(owners(t, run.id)).toEqual({ 'Long budget': 'antigravity', 'Short note': 'claude', Permits: 'grok' });
    expect(notices(t, run.id)).toEqual([
      'Claude is set to do less, so Antigravity does "Long budget" instead.',
    ]);
  });

  it('lets an agent that should do more lead, unless its plan is nearly used up', async () => {
    const t = await bootEngine();
    setShares(t, { grok: 'more' });
    const eager = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(eager.moderatorAgent).toBe('grok');
    expect(reasonOf(t, eager.id)).toContain('Grok is set to do more, so it leads');
    expect(t.of('plan')[0]!.system).toContain('extra or larger subtasks to grok first');

    t.server.repo.upsertUsageWindow('grok', weekly(0.95));
    const full = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(full.moderatorAgent).toBe('claude');
    expect(t.of('plan').at(-1)!.system).toContain('Give grok at most one small subtask');
    expect(t.of('plan').at(-1)!.system).not.toContain('to grok first');
  });

  it('hands a failed part to an agent that is not to do less', async () => {
    const t = await bootEngine();
    setShares(t, { claude: 'less' });
    t.h.fail = ({ phase, agent }) => phase === 'subtask' && agent === 'antigravity';
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(owners(t, run.id).Food).toBe('grok');
  });

  it('keeps the usual plan and prompt while nothing is set', async () => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'collaborate')).id);
    expect(t.of('plan')[0]!.system).not.toMatch(/small subtask|larger subtasks/);
    expect(run.moderatorAgent).toBe('claude');
  });

  it('leaves a part where it is when no teammate can use what its owner can', () => {
    const subtasks = [part('s1', 'A', 'claude'), part('s2', 'B', 'claude', 'Search the web for prices.')];
    const move = (canReplace: boolean) =>
      moveExtraParts(subtasks, { spared: ['claude'], takers: ['grok'], canReplace: () => canReplace }).subtasks.map(
        (s) => s.owner,
      );
    expect(move(false)).toEqual(['claude', 'claude']);
    expect(move(true)).toEqual(['claude', 'grok']);
  });
});

describe('who Auto picks', () => {
  const readings = (
    shares: Partial<Record<ProviderId, WorkShare>>,
    used: Partial<Record<ProviderId, number>> = {},
  ): AgentReadings => ({
    listUsageWindows: (id) => (used[id] === undefined ? [] : [weekly(used[id])]),
    getWorkShare: (id) => shares[id] ?? 'normal',
  });
  const route = (change: Partial<RouteDecision> = {}): RouteDecision =>
    ({
      policy: 'auto',
      outcome: 'single',
      provider: 'claude',
      agents: ['claude'],
      resolvedMode: 'parallel',
      reason: 'Coding task',
      source: 'heuristic',
      ...change,
    }) as RouteDecision;
  const steer = (r: RouteDecision, given: AgentReadings, prompt = 'Fix it') =>
    steerByUsage(r, { prompt, healthy: FOUR, readings: given, pick: (ids) => ids[0]! });

  it('prefers another agent over one that should do less, but never over a named one', () => {
    const less = readings({ claude: 'less', antigravity: 'less' });
    expect(steer(route(), less)).toMatchObject({
      agents: ['grok'],
      reason: 'Claude is set to do less, so Grok answers',
    });
    expect(steer(route(), less, 'What would Claude say?').agents).toEqual(['claude']);
    expect(steer(route({ policy: 'manual' }), less).agents).toEqual(['claude']);
    expect(steer(route({ source: 'mention' }), less).agents).toEqual(['claude']);
    expect(steer(route(), readings({ antigravity: 'less', claude: 'less', codex: 'less', grok: 'less' }))).toEqual(
      route(),
    );
  });

  const team = (change: Partial<RouteDecision> = {}) =>
    route({ outcome: 'team', resolvedMode: 'collaborate', agents: ['claude', 'grok', 'codex'], ...change });

  it('gives the places in its own team to the agents that should get the work', () => {
    const less = steer(team(), readings({ codex: 'less' }));
    expect(less.agents).toEqual(['antigravity', 'claude', 'grok']);
    expect(less.reason).toBe('Coding task. ChatGPT is set to do less, so Antigravity joins in place of ChatGPT');
    const more = steer(team({ agents: ['antigravity', 'grok', 'codex'] }), readings({ claude: 'more' }));
    expect(more.agents).toContain('claude');
    expect(more.reason).toContain('Claude is set to do more, so it joins');
  });

  it('keeps a team that the owner chose or named, whatever the shares say', () => {
    const less = readings({ codex: 'less' });
    expect(steer(team({ policy: 'manual' }), less).agents).toEqual(team().agents);
    expect(steer(team({ source: 'mention' }), less).agents).toEqual(team().agents);
    expect(steer(team(), less, 'Work together, Claude, Grok and ChatGPT').agents).toEqual(team().agents);
  });

  it('counts a plan that is nearly used up more than a wish for more', () => {
    const full = steer(team({ agents: ['antigravity', 'grok', 'codex'] }), readings({ claude: 'more' }, { claude: 0.9 }));
    expect(full.agents).not.toContain('claude');
  });
});
