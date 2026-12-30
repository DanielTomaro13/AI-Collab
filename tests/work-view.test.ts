import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ToolCallView } from '../src/shared/connections.js';
import type { MessageRecord, ProviderId, RunRecord, WorkItemRecord } from '../src/shared/types.js';
import type { ActiveRun, AgentWork } from '../src/shared/workload.js';
import { MessageCard } from '../src/web/components/MessageCard.js';
import { TeamProgressCard } from '../src/web/components/TeamProgressCard.js';
import { WorkActions } from '../src/web/components/WorkActions.js';
import { WorkAmounts } from '../src/web/components/WorkAmounts.js';
import { WorkStrip } from '../src/web/components/WorkView.js';
import { ApiClientError } from '../src/web/lib/api.js';
import { withWaiting } from '../src/web/lib/tool-calls.js';
import {
  barLabel,
  buildRunSteps,
  buildTimeScale,
  countWorking,
  dayAxis,
  describeAmounts,
  describeAssignError,
  describeChange,
  describeDoing,
  describeKinds,
  describeLength,
  describeNext,
  describeRows,
  describeRun,
  describeWorkElsewhere,
  endOf,
  formatDay,
  formatSpan,
  listHelpers,
  measureRun,
  sortRuns,
  stackSteps,
  type AgentAmount,
} from '../src/web/lib/work.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = new Date(2026, 5, 16, 12).getTime();

const run = (over: Partial<RunRecord> = {}): RunRecord =>
  ({
    id: 'r1',
    threadId: 't1',
    mode: 'collaborate',
    status: 'running',
    selectedAgents: ['claude', 'grok'],
    moderatorAgent: 'claude',
    configSnapshot: {},
    currentRound: 1,
    planJson: null,
    startedAt: START,
    ...over,
  }) as RunRecord;

/** A step that started `at` seconds into the run and took `took` seconds. */
const message = (id: string, agentId: ProviderId, at: number, took: number | null, over: Partial<MessageRecord> = {}): MessageRecord =>
  ({
    id,
    runId: 'r1',
    role: 'assistant',
    kind: 'subtask',
    agentId,
    stepRoleLabel: null,
    content: 'Three short words',
    status: took === null ? 'streaming' : 'completed',
    latencyMs: took === null ? null : took * SECOND,
    createdAt: START + at * SECOND,
    ...over,
  }) as MessageRecord;

/** The same step, with a wait for a free place first. Without `until` it did not get one. */
const waited = (from: MessageRecord, until: number | null): MessageRecord => ({
  ...from,
  queuedAt: from.createdAt,
  gotPlaceAt: until === null ? null : START + until * SECOND,
});

const item = (id: string, owner: ProviderId, title: string, over: Partial<WorkItemRecord> = {}): WorkItemRecord =>
  ({ id, runId: 'r1', subtaskId: id, title, owner, role: `${title} writer`, instructions: '', status: 'running', messageId: null, ...over }) as WorkItemRecord;

const at = (seconds: number) => START + seconds * SECOND;

describe('the steps of a run', () => {
  it('knows the part a draft belongs to, also after another agent took it over', () => {
    const steps = buildRunSteps(
      run(),
      [
        message('m1', 'grok', 0, 10, { status: 'error', stepRoleLabel: 'Budget writer' }),
        message('m2', 'claude', 12, null, { stepRoleLabel: 'Budget writer' }),
      ],
      [item('w1', 'claude', 'Budget', { messageId: 'm2' })],
    );
    expect(steps.map((s) => [s.id, s.title, s.workItemId, s.state])).toEqual([
      ['m1', 'Budget', 'w1', 'failed'],
      ['m2', 'Budget', 'w1', 'working'],
    ]);
  });

  it('leaves out copies, people and agents it does not know, and sorts by time', () => {
    const steps = buildRunSteps(run(), [
      message('late', 'claude', 60, 5),
      message('early', 'claude', 5, 5),
      message('copy', 'claude', 0, 5, { latencyMs: null }),
      message('user', 'claude', 0, 5, { agentId: null, kind: 'prompt' }),
      message('new', 'someone' as ProviderId, 0, 5),
    ]);
    expect(steps.map((s) => s.id)).toEqual(['early', 'late']);
  });

  it('ends a step after the time it took, not when it was last changed', () => {
    const [step] = buildRunSteps(run(), [message('m', 'claude', 10, 20, { updatedAt: at(9000) })]);
    expect(endOf(step!, at(9000))).toBe(at(30));
    expect(describeLength(step!, at(9000))).toBe('20 s');
    const [cut] = buildRunSteps(run(), [message('m', 'claude', 10, null, { status: 'interrupted' })]);
    expect(describeLength(cut!, at(9000))).toBe('Not known');
    expect(cut!.state).toBe('stopped');
  });

  it('puts steps of one agent that overlap on lines of their own', () => {
    const steps = buildRunSteps(run(), [
      message('a', 'claude', 0, 30),
      message('b', 'claude', 10, 5),
      message('c', 'claude', 30, 5),
    ]);
    expect(stackSteps(steps, at(60)).map((line) => line.map((s) => s.id))).toEqual([['a', 'c'], ['b']]);
  });
});

describe('a wait for a yes of the owner', () => {
  const writing = message('a', 'claude', 0, null);
  const asked = (from: number, until?: number): ToolCallView =>
    ({
      id: `call-${from}`,
      messageId: 'a',
      state: until === undefined ? 'waiting' : 'done',
      askedAt: at(from),
      untilAt: at(from + 600),
      ...(until === undefined ? {} : { decidedAt: at(until) }),
    }) as ToolCallView;
  const stepsWith = (...calls: ToolCallView[]) => buildRunSteps(run(), withWaiting([writing, message('b', 'grok', 0, 30)], calls));
  const shareOf = (steps: ReturnType<typeof stepsWith>, now: number) => describeAmounts(measureRun(steps, ['claude', 'grok'], now), 'time');

  it('is no work, already while it waits', () => {
    const steps = stepsWith(asked(30));
    expect(measureRun(steps, ['claude', 'grok'], at(430)).map((a) => a.workingMs)).toEqual([30 * SECOND, 30 * SECOND]);
    expect(shareOf(steps, at(430))).toBe('Both did about the same.');
    expect(describeRows(run(), steps, { live: true, now: at(430) })[0]).toMatchObject({ detail: 'Waits for your yes', time: '0:30' });
    // The bar stands still, and behind it there is the thin line of an agent that waits.
    expect(endOf(steps[0]!, at(430))).toBe(at(30));
  });

  it('stays left out when the agent goes on', () => {
    const steps = stepsWith(asked(30, 430), asked(440, 450));
    expect(describeLength(steps[0]!, at(460))).toBe('50 s');
    expect(describeRows(run(), steps, { live: true, now: at(460) })[0]).toMatchObject({ time: '0:50' });
  });

  it('is not taken off once more when the answer is done', () => {
    const [step] = buildRunSteps(run(), withWaiting([message('a', 'claude', 0, 50)], [asked(30, 430)]));
    expect(describeLength(step!, at(9000))).toBe('50 s');
  });

  it('is not on the clock of a team either', () => {
    const show = (calls: ToolCallView[]) => {
      vi.setSystemTime(at(460));
      return renderToStaticMarkup(
        createElement(TeamProgressCard, {
          run: run(), rounds: [], messages: withWaiting([writing], calls), workItems: [item('w1', 'claude', 'Budget', { messageId: 'a' })], onExpand: () => {},
        }),
      );
    };
    vi.useFakeTimers();
    try {
      expect(show([])).toMatch(/team-agent-row-time[^>]*>7:40</);
      expect(show([asked(30, 430)])).toMatch(/team-agent-row-time[^>]*>1:00</);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a wait for a free place', () => {
  const live = run();
  const parts = [item('w1', 'claude', 'Budget', { messageId: 'a' })];
  const waits = waited(message('a', 'claude', 10, null, { content: '' }), null);

  it('is told apart from work and does not count', () => {
    const steps = buildRunSteps(live, [waits, message('b', 'grok', 10, null)], parts);
    expect(steps.map((s) => s.state)).toEqual(['queued', 'working']);
    expect(measureRun(steps, ['claude', 'grok'], at(70)).map((a) => a.workingMs)).toEqual([0, 60 * SECOND]);
    expect(describeRows(live, steps, { live: true, now: at(70) })).toMatchObject([
      { agentId: 'claude', status: 'waiting', text: 'Waiting for a free place. Next: “Budget”', detail: null, time: null },
      { agentId: 'grok', status: 'streaming', time: '1:00' },
    ]);
    expect(countWorking([waits, message('b', 'grok', 10, null)])).toBe(1);
    expect(countWorking([waits, message('b', 'claude', 10, null)])).toBe(1);
  });

  it('ends when the agent got its place, and the work is measured from there', () => {
    const [step] = buildRunSteps(live, [waited(message('a', 'claude', 10, 20), 50)], parts);
    expect([step!.start, step!.end]).toEqual([at(50), at(70)]);
    expect(describeLength(step!, at(99))).toBe('20 s');
    const [going] = buildRunSteps(live, [waited(message('a', 'claude', 10, null), 50)], parts);
    expect(describeRows(live, [going!], { live: true, now: at(55) })[0]).toMatchObject({ status: 'streaming', time: '0:05' });
  });

  it('took no time when it was stopped or cut off before that', () => {
    const steps = buildRunSteps(live, [
      waited(message('a', 'claude', 10, 0, { status: 'aborted' }), null),
      waited(message('b', 'claude', 10, null, { status: 'interrupted' }), null),
    ]);
    expect(steps.map((s) => [s.state, describeLength(s, at(99))])).toEqual([
      ['stopped', 'Did not start'],
      ['stopped', 'Did not start'],
    ]);
    expect(measureRun(steps, ['claude'], at(99))).toEqual([{ agentId: 'claude', workingMs: 0, words: 0, steps: 0 }]);
  });

  it('lets the time line go on while everybody waits, and cuts a long wait out afterwards', () => {
    const scaleOf = (m: MessageRecord, now: number) => buildTimeScale(buildRunSteps(live, [m]), { start: START, now, live: true });
    expect(scaleOf(waits, at(90)).pauses).toEqual([]);
    expect(scaleOf(waited(waits, 90), at(95)).pauses.map((p) => p.ms)).toEqual([90 * SECOND]);
  });

  it('keeps the next step of a relay in its place', () => {
    const relay = run({
      mode: 'relay',
      configSnapshot: { relayConfig: [{ agentId: 'grok', role: 'Draft' }, { agentId: 'claude', role: 'Edit' }] },
    } as Partial<RunRecord>);
    const steps = buildRunSteps(relay, [waited(message('a', 'grok', 0, null, { kind: 'relay_step', stepRoleLabel: 'Draft' }), null)]);
    expect(describeRows(relay, steps, { live: true, now: at(8) }).map((r) => r.text)).toEqual(['Next: “Edit”', 'Waiting for a free place. Next: “Draft”']);
  });

  it('is told where the owner chooses who else could do a part, and asks for new figures when it ends', () => {
    const [step] = buildRunSteps(live, [waits], parts);
    expect(listHelpers({ ready: ['claude'], except: 'grok', active: [step!], usage: null })).toEqual([
      { agentId: 'claude', note: 'Waiting for a free place. Next: “Budget”', busy: true },
    ]);
    expect(describeChange([waits], [])).not.toBe(describeChange([waited(waits, 20)], []));
  });

  it('is not called work on the time line or in the answer itself', () => {
    const parallel = run({ mode: 'parallel' });
    const strip = renderToStaticMarkup(
      createElement(WorkStrip, { run: parallel, messages: [{ ...waits, kind: 'reply' }, message('b', 'grok', 0, null, { kind: 'reply' })], onExpand: () => {} }),
    );
    expect(strip.match(/data-step="\w+"/g)).toEqual(['data-step="b"']);
    expect(strip).toContain('Waiting for a free place');
    const card = (m: MessageRecord) => renderToStaticMarkup(createElement(MessageCard, { message: m, onToast: () => {} }));
    expect(card(waits)).toContain('Waiting for a free place');
    expect(card(waits)).not.toContain('Thinking…');
    expect(card(waited(waits, 20))).toContain('Thinking…');
  });

  it('can be stopped, unlike a part that waits for another one', () => {
    const actions = (state: 'queued' | 'waiting') =>
      renderToStaticMarkup(createElement(WorkActions, { runId: 'r1', agentId: 'claude', part: null, state, helpers: [], onToast: () => {} }));
    expect(actions('queued')).toContain('Stop Claude');
    expect(actions('waiting')).toBe('');
  });
});

describe('the time line', () => {
  const scaleOf = (messages: MessageRecord[], now: number, live = false) =>
    buildTimeScale(buildRunSteps(run(), messages), { start: START, now, live });

  it('runs from the start to the end of the run', () => {
    const scale = scaleOf([message('a', 'claude', 0, 40), message('b', 'grok', 40, 60)], at(100));
    expect(scale.at(at(0))).toBe(0);
    expect(scale.at(at(50))).toBeCloseTo(0.5);
    expect(scale.at(at(100))).toBe(1);
    expect(scale.pauses).toEqual([]);
    expect(scale.ticks.map((t) => t.ms / SECOND)).toEqual([0, 30, 60, 90]);
  });

  it('keeps its length for a while when it is live, so bars grow instead of shrinking', () => {
    const live = [message('a', 'claude', 0, null)];
    const at50 = scaleOf(live, at(50), true);
    const at58 = scaleOf(live, at(58), true);
    expect(at50.at(at(25))).toBe(at58.at(at(25)));
    expect(at58.at(at(58))).toBeLessThan(1);
    expect(at58.at(at(58))).toBeGreaterThan(at50.at(at(50)));
  });

  it('cuts out the night between a run and its retry', () => {
    const scale = scaleOf([message('a', 'claude', 0, 60), message('b', 'claude', 60 + 9 * 3600, 60)], at(120 + 9 * 3600));
    expect(scale.pauses).toHaveLength(1);
    expect(scale.pauses[0]!.ms).toBe(9 * HOUR);
    expect(scale.lengthMs).toBe(2 * MINUTE);
    expect(scale.at(at(60))).toBeCloseTo(0.475);
    expect(scale.at(at(60 + 9 * 3600))).toBeCloseTo(0.525);
    expect(scale.at(at(120 + 9 * 3600))).toBeCloseTo(1);
  });

  it('stays inside its width for any moment and without steps', () => {
    for (const live of [true, false]) {
      const scale = scaleOf([], START, live);
      expect([scale.at(START - HOUR), scale.at(START), scale.at(START + HOUR)].every((x) => x >= 0 && x <= 1)).toBe(true);
    }
  });

  it('has a handful of times for runs of any length', () => {
    for (const seconds of [3, 20, 45, 130, 700, 4000, 40_000]) {
      const { ticks } = scaleOf([message('a', 'claude', 0, seconds)], at(seconds));
      expect(ticks.length, `${seconds} s`).toBeLessThanOrEqual(5);
      expect(ticks.length, `${seconds} s`).toBeGreaterThanOrEqual(seconds < 5 ? 1 : 2);
    }
  });
});

describe('how much each did', () => {
  const amount = (agentId: ProviderId, workingMs: number, over: Partial<AgentAmount> = {}): AgentAmount => ({ agentId, workingMs, words: 0, steps: 0, ...over });

  it('counts time that overlaps once and the step that goes on until now', () => {
    const steps = buildRunSteps(run(), [
      message('a', 'claude', 0, 30),
      message('b', 'claude', 10, 40),
      message('c', 'grok', 20, null),
    ]);
    expect(measureRun(steps, ['claude', 'grok', 'codex'], at(80))).toEqual([
      { agentId: 'claude', workingMs: 50 * SECOND, words: 6, steps: 2 },
      { agentId: 'grok', workingMs: 60 * SECOND, words: 3, steps: 0 },
      { agentId: 'codex', workingMs: 0, words: 0, steps: 0 },
    ]);
  });

  it('says it in one sentence', () => {
    expect(describeAmounts([amount('claude', 60), amount('grok', 40)], 'time')).toBe('Claude did the most: 60% of the working time.');
    expect(describeAmounts([amount('claude', 60), amount('grok', 58)], 'time')).toBe('Both did about the same.');
    expect(describeAmounts([amount('claude', 60), amount('grok', 0)], 'time')).toBe('Only Claude worked here.');
    expect(describeAmounts([amount('claude', 0), amount('grok', 0)], 'time')).toBeNull();
    expect(describeAmounts([], 'steps')).toBeNull();
  });

  it('shows figures and shares as text, and nothing odd for zero', () => {
    const html = (amounts: AgentAmount[]) => renderToStaticMarkup(createElement(WorkAmounts<AgentAmount>, { amounts, measure: 'time' }));
    expect(html([amount('claude', 90 * SECOND), amount('grok', 30 * SECOND)])).toMatch(/75%.*1 min 30 s.*25%.*30 s/);
    const zero = html([amount('claude', 0), amount('grok', 0)]);
    expect(zero).not.toMatch(/NaN|%/);
    expect(zero).toContain('0 s');
  });
});

describe('the words', () => {
  it('formats lengths', () => {
    expect([0, 300, 900, 59_400, 60_000, 185_000, 605_000, 59.6 * MINUTE, 134 * MINUTE, 120 * MINUTE].map(formatSpan)).toEqual([
      '0 s', 'under 1 s', '1 s', '59 s', '1 min', '3 min 5 s', '10 min', '1 h', '2 h 14 min', '2 h',
    ]);
  });

  it('names what an agent does, did and does next', () => {
    expect(describeDoing({ kind: 'part', title: 'Budget' })).toBe('Writing “Budget”');
    expect(describeDoing({ kind: 'answer', title: null }, 'council')).toBe('Writing a draft');
    expect(describeNext({ kind: 'part', title: 'Marketing', waitsFor: [{ agentId: 'claude', title: 'Budget' }] })).toBe('Next: “Marketing”. Waits for Claude (“Budget”)');
    expect(describeNext({ kind: 'merge', title: null, waitsFor: [] })).toBe('Next: the final answer');
    expect(barLabel({ kind: 'part', title: 'Critique' }, 'relay')).toBe('Critique');
    expect(barLabel({ kind: 'review', title: null }, 'collaborate')).toBe('Check');
  });

  it('describes every agent of a finished run in a sentence', () => {
    const done = run({ status: 'completed' });
    const steps = buildRunSteps(
      done,
      [
        message('p', 'claude', 0, 5, { kind: 'team_plan' }),
        message('d', 'claude', 5, 5, { stepRoleLabel: 'Budget writer' }),
        message('r', 'grok', 10, 5, { kind: 'team_review' }),
        message('x', 'grok', 15, 5, { status: 'aborted', kind: 'team_answer' }),
      ],
      [item('w1', 'claude', 'Budget', { messageId: 'd', status: 'completed' })],
    );
    expect(describeRows(done, steps, { live: false, now: at(20) }).map((r) => r.text)).toEqual([
      'Made the plan and wrote “Budget”',
      "Checked the others' work and did not finish helping teammates",
    ]);
  });

  it('says who took a part over, and does not call that unfinished', () => {
    const done = run({ status: 'completed' });
    const steps = buildRunSteps(
      done,
      [
        message('a', 'claude', 0, 5, { stepRoleLabel: 'Budget writer', status: 'aborted' }),
        message('b', 'grok', 5, 9, { stepRoleLabel: 'Budget writer' }),
      ],
      [item('w1', 'grok', 'Budget', { messageId: 'b', status: 'completed' })],
    );
    expect(describeRows(done, steps, { live: false, now: at(20) }).map((r) => r.text)).toEqual(['Passed “Budget” to Grok', 'Wrote “Budget”']);
  });

  it('tells a retry that worked from something that never got done', () => {
    const sentence = (...messages: MessageRecord[]) => {
      const done = run({ mode: 'parallel', status: 'completed' });
      return describeRows(done, buildRunSteps(done, messages), { live: false, now: at(99) })[0]!.text;
    };
    const failed = message('a', 'claude', 0, 5, { kind: 'reply', status: 'error' });
    expect(sentence(failed)).toBe('Did not finish answering');
    expect(sentence(failed, message('b', 'claude', 9, 5, { kind: 'reply' }))).toBe('Answered after a try that did not work');
  });

  it('says who is next in a relay that goes on', () => {
    const relay = run({
      mode: 'relay',
      configSnapshot: { relayConfig: [{ agentId: 'grok', role: 'Draft' }, { agentId: 'claude', role: 'Edit' }] },
    } as Partial<RunRecord>);
    const steps = buildRunSteps(relay, [message('a', 'grok', 0, null, { kind: 'relay_step', stepRoleLabel: 'Draft' })]);
    expect(describeRows(relay, steps, { live: true, now: at(8) })).toMatchObject([
      { agentId: 'claude', status: 'waiting', text: 'Next: “Edit”' },
      { agentId: 'grok', status: 'streaming', text: 'Writing “Draft”', detail: '3 words', time: '0:08' },
    ]);
  });

  it('says who is next in a relay that waits for the owner, and after a retry', () => {
    const relayConfig = [{ agentId: 'grok', role: 'Draft' }, { agentId: 'codex', role: 'Check' }, { agentId: 'claude', role: 'Edit' }];
    const relay = (status: RunRecord['status']) =>
      run({ mode: 'relay', status, selectedAgents: ['grok', 'codex', 'claude'], configSnapshot: { relayConfig } } as Partial<RunRecord>);
    const texts = (r: RunRecord, live: boolean, ...more: MessageRecord[]) => {
      const steps = buildRunSteps(r, [
        message('a', 'grok', 0, 5, { kind: 'relay_step', stepRoleLabel: 'Draft' }),
        message('b', 'codex', 5, 5, { kind: 'relay_step', stepRoleLabel: 'Check', status: 'aborted' }),
        ...more,
      ]);
      return Object.fromEntries(describeRows(r, steps, { live, now: at(20) }).map((row) => [row.agentId, row.text]));
    };
    expect(texts(relay('paused_on_error'), false)).toEqual({ claude: 'Next: “Edit”', grok: 'Wrote “Draft”', codex: 'Did not finish writing “Check”' });
    const retry = message('c', 'codex', 12, null, { kind: 'relay_step', stepRoleLabel: 'Check' });
    expect(texts(relay('running'), true, retry)).toMatchObject({ claude: 'Next: “Edit”', codex: 'Writing “Check”' });
    // Nobody comes next once it is over.
    expect(texts(relay('aborted'), false)).not.toHaveProperty('claude');
  });

  it('lists kinds of work by their length', () => {
    const work = { byKind: { part: { steps: 1, workingMs: 2 * MINUTE }, review: { steps: 2, workingMs: 5 * MINUTE }, plan: { steps: 1, workingMs: 0 } } } as unknown as AgentWork;
    expect(describeKinds(work)).toBe('checking 5 min, writing 2 min');
  });

  it('says when a run waits for the owner', () => {
    const active = (over: Partial<ActiveRun>) => describeRun({ mode: 'collaborate', status: 'running', steps: [], ...over } as ActiveRun);
    expect(active({ status: 'waiting_steer' }).needsYou).toMatch(/plan/);
    expect(active({ status: 'running' })).toEqual({ mode: 'Team', needsYou: null });
    const step = { agentId: 'claude', kind: 'part', title: 'Budget', state: 'working' } as ActiveRun['steps'][number];
    expect(active({ steps: [step] }).needsYou).toBeNull();
    expect(active({ steps: [step, { ...step, agentId: 'grok', waitsForYes: true }] }).needsYou).toBe('Grok waits for your yes');
    expect(active({ steps: (['claude', 'grok'] as const).map((agentId) => ({ ...step, agentId, waitsForYes: true })) }).needsYou).toBe('Claude and Grok wait for your yes');
    expect(describeDoing({ ...step, waitsForYes: true })).toBe('Writing “Budget” · Waits for your yes');
    expect(active({ mode: 'parallel', agentCount: 1 }).mode).toBe('One agent');
    expect(active({ mode: 'parallel', agentCount: 4 }).mode).toBe('Ask Selected');
    expect(active({ team: 'Newsletter' }).mode).toBe('Newsletter · Team');
  });

  it('puts runs that wait for the owner first and keeps the order of the others', () => {
    const active = (runId: string, status: ActiveRun['status']) => ({ runId, status, mode: 'relay', steps: [] as ActiveRun['steps'] }) as ActiveRun;
    const runs = [active('a', 'running'), active('b', 'paused_on_error'), active('c', 'queued'), active('d', 'waiting_steer')];
    expect(sortRuns(runs).map((r) => r.runId)).toEqual(['b', 'd', 'a', 'c']);
  });

  it('knows whether other conversations are at work or wait for the owner', () => {
    const thread = (id: string, activeRunStatus: ActiveRun['status'] | null) => ({ id, activeRunStatus });
    expect(describeWorkElsewhere([thread('open', 'running'), thread('b', null)], 'open')).toBeNull();
    expect(describeWorkElsewhere([thread('open', null), thread('b', 'running')], 'open')).toBe('working');
    expect(describeWorkElsewhere([thread('b', 'running'), thread('c', 'waiting_steer')], null)).toBe('waiting');
    expect(describeWorkElsewhere([thread('open', 'paused_on_error')], 'open')).toBeNull();
    expect(describeWorkElsewhere([thread('open', 'running'), thread('b', 'queued')], 'open')).toBe('queued');
    expect(describeWorkElsewhere([thread('b', 'queued'), thread('c', 'running')], null)).toBe('working');
  });

  it('explains why a part could not be handed over', () => {
    const error = (status: number, code: string, message = 'x') => describeAssignError(new ApiClientError({ status, code, message } as never));
    expect(error(404, 'HTTP_404')).toMatch(/not there any more/);
    expect(error(409, 'HTTP_409')).toMatch(/cannot be handed over any more/);
    expect(error(409, 'RUN_CONFLICT', 'This part is done.')).toBe('This part is done.');
    expect(error(402, 'BUDGET_EXCEEDED', 'The daily limit is reached.')).toBe('The daily limit is reached.');
    expect(describeAssignError(new Error('boom'))).toBe('Could not hand this over. Try again.');
  });

  it('offers everybody else, and says who is busy or nearly out of its limit', () => {
    const helpers = listHelpers({
      ready: ['antigravity', 'claude', 'grok'],
      except: 'claude',
      active: [{ agentId: 'grok', kind: 'part', title: 'Budget', state: 'working' }],
      usage: { providers: [{ provider: 'antigravity', canRefresh: false, last7Days: { messages: 0, inputTokens: 0, outputTokens: 0 }, windows: [{ key: 'w', label: 'Week', utilization: 0.93, resetsAtMs: null, updatedAt: 0 }] }] },
    });
    expect(helpers).toEqual([
      { agentId: 'antigravity', note: 'Free now · 93% of its limit used', busy: false },
      { agentId: 'grok', note: 'Writing “Budget”', busy: true },
    ]);
  });
});

describe('the work screen', () => {
  it('counts agents, not texts', () => {
    expect(countWorking([message('a', 'claude', 0, null), message('b', 'claude', 0, null), message('c', 'grok', 0, 5)])).toBe(1);
  });

  it('asks for new figures when a step starts or ends, not for every word', () => {
    const live = message('a', 'claude', 0, null);
    const before = describeChange([live], [item('w', 'claude', 'Budget')]);
    expect(describeChange([{ ...live, content: 'More words' }], [item('w', 'claude', 'Budget')])).toBe(before);
    expect(describeChange([{ ...live, status: 'completed' }], [item('w', 'claude', 'Budget')])).not.toBe(before);
    expect(describeChange([live], [item('w', 'grok', 'Budget')])).not.toBe(before);
  });

  it('has a chart that is a bit higher than the longest day', () => {
    for (const minutes of [0.5, 3, 77, 200, 2000]) {
      const lines = dayAxis(minutes * MINUTE);
      expect(lines).toHaveLength(3);
      expect(lines[2]).toBeGreaterThanOrEqual(minutes * MINUTE);
      expect(lines[1]! * 2).toBe(lines[2]);
    }
  });

  it('keeps the day of the Mac', () => {
    expect(formatDay('2026-06-16')).toContain('16');
  });
});

describe('the strip below other runs', () => {
  const strip = (runRecord: RunRecord, messages: MessageRecord[]) =>
    renderToStaticMarkup(createElement(WorkStrip, { run: runRecord, messages, onExpand: () => {} }));

  it('is not there for one agent with one answer', () => {
    const single = run({ mode: 'parallel', status: 'completed', selectedAgents: ['claude'] });
    expect(strip(single, [message('a', 'claude', 0, 5, { kind: 'reply' })])).toBe('');
  });

  it('is open while they work and one line afterwards', () => {
    const messages = [message('a', 'claude', 0, 5, { kind: 'reply' }), message('b', 'grok', 0, 9, { kind: 'reply' })];
    expect(strip(run({ mode: 'parallel' }), messages)).toContain('work-timeline');
    const closed = strip(run({ mode: 'parallel', status: 'completed' }), messages);
    expect(closed).not.toContain('work-timeline');
    expect(closed.replaceAll('\u00a0', ' ')).toContain('Claude 5 s · Grok 9 s');
  });
});
