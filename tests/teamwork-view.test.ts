// @ts-expect-error -- @types/jsdom is not installed; jsdom is used directly in Node tests
import { JSDOM } from 'jsdom';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  MessageRecord,
  ProviderId,
  RunRecord,
  TeamPlanSubtask,
  WorkItemRecord,
} from '../src/shared/types.js';
import { buildTeamAgentRows } from '../src/web/lib/format.js';

const PLAN_SUBTASKS: TeamPlanSubtask[] = [
  subtask('s1', 'Schema design', 'claude'),
  subtask('s2', 'Session store', 'antigravity', ['s1']),
  subtask('s3', 'Threat list', 'grok'),
];

function subtask(
  id: string,
  title: string,
  owner: ProviderId,
  dependsOn: string[] = [],
): TeamPlanSubtask {
  return { id, title, owner, role: 'Specialist', instructions: 'Do it.', dependsOn };
}

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run-1',
    threadId: 'thread-1',
    mode: 'collaborate',
    status: 'completed_degraded',
    selectedAgents: ['antigravity', 'claude', 'grok'],
    moderatorAgent: 'claude',
    errorMessage: null,
    artifactMd: '## Schema design (Claude)\n\nUNMERGED_SECTION',
    planJson: JSON.stringify({
      goal: 'Ship login',
      execution: 'team',
      needsRevisionRound: false,
      successCriteria: [],
      subtasks: PLAN_SUBTASKS,
      sharedArtifactOutline: [],
    }),
    ...overrides,
  } as RunRecord;
}

function message(overrides: Partial<MessageRecord>): MessageRecord {
  return {
    id: `msg-${overrides.kind}-${overrides.status}`,
    threadId: 'thread-1',
    runId: 'run-1',
    role: 'assistant',
    agentId: 'claude',
    content: '',
    status: 'completed',
    starred: false,
    ...overrides,
  } as MessageRecord;
}

function item(
  subtaskId: string,
  status: WorkItemRecord['status'],
  owner = PLAN_SUBTASKS.find((s) => s.id === subtaskId)!.owner,
): WorkItemRecord {
  const planned = PLAN_SUBTASKS.find((s) => s.id === subtaskId)!;
  return {
    id: `item-${subtaskId}`,
    runId: 'run-1',
    subtaskId,
    title: planned.title,
    owner,
    role: planned.role,
    instructions: planned.instructions,
    status,
  } as WorkItemRecord;
}

const failedMerge = message({
  kind: 'team_converge',
  status: 'error',
  errorCode: 'CLI_EXIT_NONZERO',
  errorDetail: 'MERGE_ERROR_DETAIL',
});

describe('team answer', () => {
  const originals = { window: globalThis.window, document: globalThis.document };
  let View: ComponentType<Record<string, unknown>>;

  beforeAll(async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    (globalThis as Record<string, unknown>).window = dom.window;
    (globalThis as Record<string, unknown>).document = dom.window.document;
    const mod = await import('../src/web/components/CollaborateTurnView.js');
    View = mod.CollaborateTurnView as unknown as ComponentType<Record<string, unknown>>;
  });

  afterAll(() => {
    (globalThis as Record<string, unknown>).window = originals.window;
    (globalThis as Record<string, unknown>).document = originals.document;
  });

  const render = (runRecord: RunRecord, messages: MessageRecord[]) => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(View, {
        run: runRecord,
        rounds: [],
        messages,
        workItems: [],
        providers: [],
        onExpand: noop,
        onRetryMessage: noop,
        onCancelAgent: noop,
        onToggleStar: noop,
        onResolveDecision: async () => {},
        onApplyBrief: noop,
        onToast: noop,
      }),
    );
    return new JSDOM(html).window.document;
  };

  it('shows the assembled sections with a notice when the final step failed', () => {
    const doc = render(run(), [failedMerge]);
    expect(doc.body.textContent).toContain('Team answer');
    expect(doc.body.textContent).toContain('UNMERGED_SECTION');
    const notices = [...doc.querySelectorAll('[role="status"]')];
    expect(notices).toHaveLength(1);
    expect(notices[0]!.textContent).toMatch(/final merge failed/i);
    expect(doc.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows the text that one agent alone began when those after it wrote nothing', () => {
    const failed = { kind: 'reply', status: 'error', errorCode: 'CLI_EXIT_NONZERO' } as const;
    const begun = message({ ...failed, id: 'm1', agentId: 'grok', content: 'BEGUN_TEXT' });
    const nothing = message({ ...failed, id: 'm2', agentId: 'claude' });
    const alone = run({ status: 'failed', artifactMd: null, planJson: null });
    expect(render(alone, [begun, nothing]).body.textContent).toContain('BEGUN_TEXT');
    const again = message({ ...failed, id: 'm3', agentId: 'grok' });
    expect(render(alone, [begun, nothing, again]).body.textContent).toContain('Grok could not answer.');
  });

  it('says the final step was stopped when the user stopped it', () => {
    const doc = render(run({ status: 'aborted' }), [
      message({ kind: 'team_converge', status: 'aborted', content: 'HALF_AN_ANSWER' }),
    ]);
    expect(doc.body.textContent).toContain('UNMERGED_SECTION');
    expect(doc.body.textContent).not.toContain('HALF_AN_ANSWER');
    expect(doc.querySelector('[role="status"]')!.textContent).toMatch(/final merge was stopped/i);
  });

  it('says that the final step never started when the run ended before it', () => {
    for (const status of ['aborted', 'interrupted'] as const) {
      const doc = render(run({ status }), [message({ kind: 'team_review', status })]);
      expect(doc.body.textContent).toContain('UNMERGED_SECTION');
      expect(doc.querySelector('[role="status"]')!.textContent).toMatch(/final merge never started/i);
    }
  });

  it('says the final step is running again during a retry', () => {
    const doc = render(run(), [
      failedMerge,
      message({ kind: 'team_converge', status: 'streaming', content: 'PARTIAL' }),
    ]);
    expect(doc.body.textContent).toContain('UNMERGED_SECTION');
    expect(doc.querySelector('[role="status"]')!.textContent).toMatch(/final merge is running/i);
  });

  it('shows the merged answer, not the notice, once a later attempt succeeds', () => {
    const doc = render(run({ artifactMd: 'MERGED' }), [
      failedMerge,
      message({ kind: 'team_converge', status: 'completed', content: 'MERGED_ANSWER' }),
    ]);
    expect(doc.body.textContent).toContain('MERGED_ANSWER');
    expect(doc.body.textContent).not.toMatch(/final merge/i);
  });

  it('counts only drafts and critiques that were not given up', async () => {
    const { CouncilTurnView } = await import('../src/web/components/CouncilTurnView.js');
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(CouncilTurnView as unknown as ComponentType<Record<string, unknown>>, {
        run: run({ mode: 'council' }),
        rounds: [],
        messages: [
          message({ id: 'd1', kind: 'reply' }),
          message({ id: 'd2', kind: 'reply', agentId: 'grok' }),
          message({ id: 'd3', kind: 'reply', agentId: 'antigravity', status: 'error' }),
          message({ id: 'c1', kind: 'critique', status: 'aborted' }),
          message({ id: 'c2', kind: 'critique', agentId: 'grok' }),
          message({ id: 'end', kind: 'synthesis', content: 'THE_ANSWER' }),
        ],
        providers: [],
        onExpand: noop,
        onProceed: noop,
        onAddRound: noop,
        onSynthesize: noop,
        onRetryMessage: noop,
        onCancelAgent: noop,
        onToggleStar: noop,
        onResolveDecision: noop,
        onApplyBrief: noop,
        onToast: noop,
      }),
    );
    const strip = new JSDOM(html).window.document.querySelector('.debate-strip-btn');
    expect(strip!.textContent).toContain('2 drafts · 1 critique');
  });

  it('still shows the error card when there is no team work to show', () => {
    const doc = render(run({ artifactMd: null, status: 'failed' }), [failedMerge]);
    expect(doc.querySelector('[role="alert"]')!.textContent).toContain('MERGE_ERROR_DETAIL');
  });
});

describe('team progress rows', () => {
  const rowsFor = (workItems: WorkItemRecord[], messages: MessageRecord[] = []) =>
    Object.fromEntries(
      buildTeamAgentRows({
        run: run({ status: 'running' }),
        messages,
        workItems,
        phase: 'specialists',
      }).map((row) => [row.agentId, row]),
    );

  it('shows a subtask as waiting, and for what, until its inputs are finished', () => {
    const before = rowsFor([item('s1', 'running'), item('s2', 'pending'), item('s3', 'running')]);
    expect(before.antigravity!.status).toBe('waiting');
    expect(before.antigravity!.snippet).toBe('Waiting for Schema design');
    expect(before.claude!.status).toBe('streaming');

    const after = rowsFor([item('s1', 'completed'), item('s2', 'pending'), item('s3', 'running')]);
    expect(after.antigravity!.status).toBe('queued');
  });

  it('does not show an earlier message of an agent as the text of its waiting subtask', () => {
    const rows = rowsFor(
      [item('s1', 'running', 'grok'), item('s2', 'pending', 'claude')],
      [message({ kind: 'team_plan', content: 'EARLIER_PLAN' })],
    );
    expect(rows.claude!.status).toBe('waiting');
    expect(rows.claude!.snippet).toBe('Waiting for Schema design');
    expect(rows.claude!.message).toBeNull();
  });

  it('shows the running subtask of an agent that also has one waiting', () => {
    const rows = rowsFor([item('s1', 'running'), item('s2', 'pending', 'claude')]);
    expect(rows.claude!.title).toBe('Schema design');
    expect(rows.claude!.status).toBe('streaming');
  });

  it('says that an agent waits for a free place, and only that it writes once it has one', () => {
    const items = [item('s1', 'running'), { ...item('s3', 'running', 'claude'), role: 'Skeptic' }];
    const waits = { status: 'streaming', createdAt: 1000, queuedAt: 1000, gotPlaceAt: null } as const;
    const first = message({ id: 'a', kind: 'subtask', stepRoleLabel: 'Specialist', ...waits });
    const second = message({ id: 'b', kind: 'subtask', stepRoleLabel: 'Skeptic', ...waits });
    expect(rowsFor(items, [first, second]).claude).toMatchObject({
      status: 'waiting',
      step: 'Waiting for a free place. Next: “Schema design”',
      startedAt: null,
    });
    expect(rowsFor(items, [{ ...first, gotPlaceAt: 5000 }, second]).claude).toMatchObject({
      status: 'streaming',
      step: 'Writing “Schema design”',
      startedAt: 5000,
    });
    const check = message({ id: 'c', kind: 'team_review', ...waits });
    expect(rowsFor([item('s1', 'completed')], [check]).claude!.step).toBe("Waiting for a free place. Next: checking the others' work");
  });

  it('names both parts an agent writes at once, and the one that goes on afterwards', () => {
    const items = [item('s1', 'running'), { ...item('s3', 'running', 'claude'), role: 'Skeptic' }];
    const first = message({ id: 'a', kind: 'subtask', status: 'streaming', stepRoleLabel: 'Specialist', content: 'Three short words', createdAt: 1000 });
    const second = message({ id: 'b', kind: 'subtask', status: 'streaming', stepRoleLabel: 'Skeptic', content: 'Two words', createdAt: 2000 });
    expect(rowsFor(items, [first, second]).claude).toMatchObject({
      status: 'streaming',
      step: 'Writing “Schema design” and “Threat list”',
      wordCount: 5,
      startedAt: 1000,
    });
    const done = { ...second, status: 'completed' as const };
    expect(rowsFor([items[0]!, { ...items[1]!, status: 'completed' }], [first, done]).claude).toMatchObject({
      status: 'streaming',
      step: 'Writing “Schema design”',
      wordCount: 3,
    });
  });

  it('names a part that has to wait behind another one of the same agent', () => {
    const items = [item('s1', 'running'), { ...item('s3', 'running', 'claude'), role: 'Skeptic' }];
    const first = message({ id: 'a', kind: 'subtask', status: 'streaming', stepRoleLabel: 'Specialist', createdAt: 1000 });
    const waits = message({ id: 'b', kind: 'subtask', status: 'streaming', stepRoleLabel: 'Skeptic', createdAt: 2000, queuedAt: 2000 });
    expect(rowsFor(items, [first, waits]).claude).toMatchObject({
      step: 'Writing “Schema design”',
      later: ['Threat list'],
    });
    expect(rowsFor(items, [first, { ...waits, gotPlaceAt: 3000 }]).claude!.later).toEqual([]);
    expect(rowsFor([item('s1', 'completed'), item('s3', 'running')], [{ ...first, status: 'completed' }]).claude!.later).toEqual([]);
  });

  it('does not say that a part comes next for the agent that gave it away', () => {
    const given = message({ id: 'g', agentId: 'grok', kind: 'subtask', status: 'aborted', stepRoleLabel: 'Specialist' });
    expect(rowsFor([item('s3', 'running', 'claude')], [given]).grok).toMatchObject({
      status: 'free',
      step: 'Gave “Threat list” to Claude',
    });
    expect(rowsFor([item('s3', 'running', 'claude'), item('s2', 'pending', 'grok')], [given]).grok).toMatchObject({
      status: 'queued',
      step: 'Next: “Session store”',
    });
  });

  it('tells a part the owner stopped from one that failed', () => {
    const at = (status: MessageRecord['status']) =>
      rowsFor([item('s3', 'failed')], [message({ agentId: 'grok', kind: 'subtask', status, stepRoleLabel: 'Specialist' })]).grok;
    expect(at('aborted')).toMatchObject({ status: 'stopped', step: 'You stopped its work on “Threat list”' });
    expect(at('error')).toMatchObject({ status: 'error', step: 'Could not finish “Threat list”' });
  });

  it('puts the titles it waits for in quotes', () => {
    expect(rowsFor([item('s1', 'running'), item('s2', 'pending')]).antigravity!.step).toBe('Waiting for “Schema design”');
  });
});
