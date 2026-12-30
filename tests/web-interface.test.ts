import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AccessOverview, ToolActivity } from '../src/shared/access.js';
import type { UsageOverview } from '../src/shared/usage.js';
import type {
  MessageRecord,
  ProviderHealth,
  ProviderId,
  RunRecord,
  TeamPlan,
  WorkItemRecord,
} from '../src/shared/types.js';
import { UsedList } from '../src/web/components/AnswerExtras.js';
import {
  NEW_CONVERSATION,
  collectCitations,
  describeAgentAccess,
  describeChoices,
  findProject,
  readChoices,
  readRunAccess,
  summarizeActivity,
  toSafeLinks,
} from '../src/web/lib/access.js';
import {
  buildTeamAgentRows,
  defaultRelaySteps,
  joinNames,
  listAvailableAgents,
  selectDefaultAgentsFromHealth,
  usableAgents,
} from '../src/web/lib/format.js';
import { splitTrailers, visibleText } from '../src/web/lib/readable.js';
import {
  buildTeamReviews,
  buildTeamSections,
  describeTeamStep,
  summarizeTeamwork,
} from '../src/web/lib/team.js';
import { highestWarning, mergeUsageWindows, toPercent } from '../src/web/lib/usage.js';

const NOW = 1_760_000_000_000;

function message(overrides: Partial<MessageRecord>): MessageRecord {
  return {
    id: 'm',
    kind: 'reply',
    role: 'assistant',
    status: 'completed',
    agentId: 'claude',
    stepRoleLabel: null,
    content: '',
    parsedVerdictJson: null,
    citations: [],
    activity: [],
    createdAt: NOW,
    latencyMs: null,
    ...overrides,
  } as MessageRecord;
}

function health(provider: ProviderId, overrides: Partial<ProviderHealth> = {}): ProviderHealth {
  return {
    provider,
    enabled: true,
    ready: true,
    authStatus: 'ok',
    ...overrides,
  } as ProviderHealth;
}

const run = (overrides: Partial<RunRecord> = {}): RunRecord =>
  ({
    id: 'run',
    status: 'running',
    selectedAgents: ['claude', 'grok', 'codex'],
    moderatorAgent: 'claude',
    configSnapshot: {},
    planJson: null,
    ...overrides,
  }) as RunRecord;

const PLAN: TeamPlan = {
  goal: 'A launch plan',
  execution: 'team',
  needsRevisionRound: false,
  successCriteria: [],
  sharedArtifactOutline: [],
  subtasks: [
    { id: 's1', title: 'Weeks', owner: 'claude', role: 'Planner', instructions: 'Write it.', dependsOn: [] },
    { id: 's2', title: 'Budget', owner: 'codex', role: 'Accountant', instructions: 'Write it.', dependsOn: ['s1'] },
  ],
};

const item = (id: string, overrides: Partial<WorkItemRecord> = {}): WorkItemRecord => {
  const subtask = PLAN.subtasks.find((s) => s.id === id)!;
  return {
    id: `item-${id}`,
    runId: 'run',
    subtaskId: id,
    title: subtask.title,
    owner: subtask.owner,
    role: subtask.role,
    instructions: '',
    status: 'completed',
    messageId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
};

describe('text without the JSON for the app', () => {
  const block = '```ai-collab-review\n{"criticalGap": true, "gaps": ["s1: No dates"]}\n```';

  it('takes a finished block out and keeps the text around it', () => {
    const { visible, blocks } = splitTrailers(`Good work.\n\n${block}\n\nThat is all.`, false);
    expect(visible).toBe('Good work.\n\nThat is all.');
    expect(blocks).toHaveLength(1);
  });

  it('shows no part of a block at any moment while it streams in', () => {
    const text = `Good work.\n\n${block}`;
    for (let end = 1; end <= text.length; end += 1) {
      const visible = visibleText({ kind: 'team_review', status: 'streaming', content: text.slice(0, end) });
      expect('Good work.'.startsWith(visible.trim()), `after ${end} characters: ${visible}`).toBe(true);
    }
  });

  it('also finds a block that lacks its tag, or its fence', () => {
    const json = '{"stance": "agree", "points": ["a } b"]}';
    expect(splitTrailers(`Yes.\n${json}`, false).visible).toBe('Yes.');
    expect(splitTrailers(`Yes.\n\`\`\`json\n${json}\n\`\`\``, false).visible).toBe('Yes.');
    expect(splitTrailers(`Yes.\nai-collab-verdict\n${json}\nBye.`, false).visible).toBe('Yes.\nBye.');
  });

  it('leaves code in answers alone', () => {
    const code = 'Use this:\n\n```json\n{"name": "shop"}\n```\n\nDone.';
    expect(splitTrailers(code, false)).toEqual({ visible: code, blocks: [] });
    const answer = `Here is a plan:\n\n${block}`;
    expect(visibleText({ kind: 'reply', status: 'completed', content: answer })).toBe(answer);
  });
});

describe('what agents may use', () => {
  const overview: AccessOverview = {
    agents: [
      { provider: 'claude', limit: { web: true, files: true, changes: false }, supported: { web: true, files: true, changes: false } },
      { provider: 'grok', limit: { web: false, files: true, changes: false }, supported: { web: true, files: true, changes: false } },
      { provider: 'codex', limit: { web: true, files: true, changes: false }, supported: { web: true, files: false, changes: false } },
    ],
    projects: [
      { id: 'p1', name: 'shop', available: true, changes: false },
      { id: 'p2', name: 'old', available: false, changes: false },
    ],
  };
  const both = { ...NEW_CONVERSATION, webAccess: true, workspaceId: 'p1' };

  it('names the state of a conversation', () => {
    const shop = findProject(overview, 'p1');
    expect(describeChoices(NEW_CONVERSATION, null)).toBe('Chat only');
    expect(describeChoices({ ...NEW_CONVERSATION, webAccess: true }, null)).toBe('Web');
    expect(describeChoices({ ...NEW_CONVERSATION, workspaceId: 'p1' }, shop)).toBe('Reads: shop');
    expect(describeChoices(both, shop)).toBe('Web + shop');
    // The switch alone is not enough: the folder has to be open for changes on the Mac.
    const changing = { ...both, changeFiles: true };
    expect(describeChoices(changing, shop)).toBe('Web + shop');
    const open = shop && { ...shop, changes: true };
    expect(describeChoices(changing, open)).toBe('Web + changes: shop');
    expect(describeChoices({ ...changing, webAccess: false }, open)).toBe('Changes: shop');
  });

  it('gives the reason an agent does not get something', () => {
    expect(describeAgentAccess(overview, ['claude', 'grok', 'codex', 'antigravity'], both)).toEqual([
      { agentId: 'claude', web: null, files: null },
      { agentId: 'grok', web: 'settings', files: null },
      { agentId: 'codex', web: null, files: 'connection' },
      { agentId: 'antigravity', web: 'connection', files: 'connection' },
    ]);
    expect(describeAgentAccess(overview, ['claude'], NEW_CONVERSATION)).toEqual([
      { agentId: 'claude', web: 'not_chosen', files: 'not_chosen' },
    ]);
    expect(describeAgentAccess(overview, ['claude'], { ...both, workspaceId: 'p2' })[0]?.files).toBe('folder');
  });

  it('says who may suggest changes, and who gets files as text', () => {
    const may = { web: true, files: true, changes: true };
    const open: AccessOverview = {
      agents: [
        { provider: 'claude', limit: may, supported: may },
        { provider: 'grok', limit: { ...may, changes: false }, supported: may },
        { provider: 'codex', limit: may, supported: { ...may, files: false } },
        { provider: 'antigravity', limit: { ...may, files: false }, supported: may },
      ],
      projects: [{ id: 'p1', name: 'shop', available: true, changes: true }],
    };
    const changing = { ...both, changeFiles: true };
    expect(describeAgentAccess(open, ['claude', 'grok', 'codex', 'antigravity'], changing)).toEqual([
      { agentId: 'claude', web: null, files: null, changes: null },
      { agentId: 'grok', web: null, files: null, changes: 'settings' },
      { agentId: 'codex', web: null, files: null, changes: null, filesAsText: true },
      { agentId: 'antigravity', web: null, files: 'settings', changes: 'settings' },
    ]);
    expect(describeAgentAccess(open, ['codex'], both)[0]).toEqual({ agentId: 'codex', web: null, files: 'connection' });
  });

  it('says which files an answer changed in the copy, and which change did not fit', () => {
    const activity: ToolActivity[] = [
      { kind: 'change_file', detail: 'src/a.js', outcome: 'used' },
      { kind: 'change_file', detail: 'src/a.js', outcome: 'used' },
      { kind: 'change_file', detail: 'src/b.js', outcome: 'failed' },
    ];
    const summary = summarizeActivity(activity);
    expect(summary.changed).toEqual(['src/a.js']);
    expect(summary.problems).toEqual([
      {
        text: 'change a file: src/b.js',
        outcome: 'failed',
        note: 'The change did not fit, so the file stayed as it was.',
      },
    ]);
    expect(summarizeActivity([{ kind: 'change_file', outcome: 'refused' }]).problems).toEqual([
      { text: 'change a file', outcome: 'refused', note: 'None of the changes in this answer were kept.' },
    ]);
  });

  it('does not give a number as exact when an answer keeps no more entries', () => {
    const changes = (count: number): ToolActivity[] =>
      Array.from({ length: count }, (_, i) => ({ kind: 'change_file', detail: `page-${i}.txt`, outcome: 'used' }));
    const shown = (activity: ToolActivity[]) => renderToStaticMarkup(createElement(UsedList, { messageId: 'm-1', activity }));
    expect(shown(changes(59))).toContain('Changed 59 files in the copy');
    expect(shown(changes(60))).toContain('Changed at least 60 files in the copy');
  });

  it('reads conversations saved before these settings existed as chat only', () => {
    expect(readChoices({ id: 't' } as never)).toEqual(NEW_CONVERSATION);
    expect(readRunAccess(run())).toBeNull();
    expect(readRunAccess(run({ configSnapshot: { access: { web: false, projectName: 'shop' } } }))).toBe(
      'Reads: shop',
    );
  });

  it('links only to web pages, once each, by their real address', () => {
    expect(
      toSafeLinks([
        { url: 'https://www.example.com/a', title: 'A' },
        { url: 'https://www.example.com/a' },
        { url: 'javascript:alert(1)', title: 'B' },
        { url: 'file:///etc/hosts' },
        { url: 'not a link' },
        { url: 'https://shop.example@example.net/' },
      ]),
    ).toEqual([
      { href: 'https://www.example.com/a', host: 'example.com', title: 'A' },
      { href: 'https://example.net/', host: 'example.net', title: 'example.net' },
    ]);
  });

  it('sums up what was used and what was not allowed', () => {
    const summary = summarizeActivity([
      { kind: 'read_file', detail: 'a.md', outcome: 'used' },
      { kind: 'read_file', detail: 'a.md', outcome: 'used' },
      { kind: 'web_search', detail: 'prices', outcome: 'used' },
      { kind: 'read_file', detail: '.env', outcome: 'refused' },
      { kind: 'other', outcome: 'failed' },
    ]);
    expect(summary.files).toEqual(['a.md']);
    expect(summary.searches).toEqual(['prices']);
    expect(summary.problems).toEqual([
      { text: 'read a file: .env', outcome: 'refused' },
      { text: 'use a tool', outcome: 'failed' },
    ]);
  });

  it('keeps the title when several messages name the same source', () => {
    const url = 'https://example.com/a';
    expect(
      collectCitations([
        message({ citations: [{ url }] }),
        message({ citations: [{ url, title: 'A' }] }),
        // Messages cached before sources existed have none.
        message({ citations: undefined }),
      ]),
    ).toEqual([{ url, title: 'A' }]);
  });
});

describe('agents to choose from', () => {
  const four = (['antigravity', 'claude', 'grok', 'codex'] as const).map((id) => health(id));
  const withoutChatGpt = [
    ...four.slice(0, 3),
    health('codex', { ready: false, authStatus: 'missing' }),
  ];

  it('offers an agent only when it is set up, also when it cannot answer right now', () => {
    expect(listAvailableAgents(withoutChatGpt)).toEqual(['antigravity', 'claude', 'grok']);
    expect(listAvailableAgents([health('claude', { ready: false }), health('grok', { enabled: false })])).toEqual([
      'claude',
    ]);
    expect(selectDefaultAgentsFromHealth(withoutChatGpt)).not.toContain('codex');
  });

  it('drops chosen agents that are gone, and never leaves nobody', () => {
    expect(usableAgents(['claude', 'codex'], withoutChatGpt)).toEqual(['claude']);
    expect(usableAgents(['codex'], withoutChatGpt).length).toBeGreaterThan(0);
    expect(usableAgents(['codex'], four)).toEqual(['codex']);
  });

  it('fills the relay with three of them, and with fewer when there are fewer', () => {
    expect(defaultRelaySteps(['claude', 'grok', 'codex', 'antigravity']).map((s) => s.agentId)).toEqual([
      'claude',
      'grok',
      'codex',
    ]);
    expect(defaultRelaySteps(['claude'])).toEqual([{ agentId: 'claude', role: 'Draft' }]);
    expect(joinNames(['Claude', 'Grok', 'ChatGPT'], 'or')).toBe('Claude, Grok or ChatGPT');
  });
});

describe('the work of a team in words', () => {
  it('links drafts, fixes and take-overs to the sections of the plan', () => {
    const { sections, otherDrafts } = buildTeamSections(
      [item('s1'), item('s2', { owner: 'grok', messageId: 'budget' })],
      [
        message({ id: 'weeks', kind: 'subtask', stepRoleLabel: 'Planner' }),
        message({ id: 'failed', kind: 'subtask', agentId: 'codex', stepRoleLabel: 'Accountant', status: 'error' }),
        message({ id: 'budget', kind: 'subtask', agentId: 'grok', stepRoleLabel: 'Accountant' }),
        message({ id: 'fixed', kind: 'team_revision', agentId: 'claude', stepRoleLabel: 'Planner' }),
      ],
    );
    expect(otherDrafts).toEqual([]);
    expect(sections.map(({ title, owner, outcome, takenOverFrom }) => ({ title, owner, outcome, takenOverFrom }))).toEqual([
      { title: 'Weeks', owner: 'claude', outcome: 'fixed', takenOverFrom: null },
      { title: 'Budget', owner: 'grok', outcome: 'written', takenOverFrom: 'codex' },
    ]);
  });

  it('names sections by title in what reviewers found', () => {
    const [review] = buildTeamReviews(
      [
        message({
          kind: 'team_review',
          agentId: 'grok',
          parsedVerdictJson: JSON.stringify({
            criticalGap: true,
            gaps: ['s2: No advertising', 'Nothing about returns'],
            patchedSections: [{ section: 's1', patch: 'Add dates.' }],
          }),
        }),
      ],
      PLAN,
    );
    expect(review?.critical).toBe(true);
    expect(review?.gaps).toEqual([
      { section: 'Budget', text: 'No advertising' },
      { section: null, text: 'Nothing about returns' },
    ]);
    expect(review?.fixes).toEqual([{ section: 'Weeks', text: 'Add dates.' }]);
  });

  it('keeps the comments of a review whose findings are missing', () => {
    const [review] = buildTeamReviews([message({ kind: 'team_review', content: 'Looks fine.' })], PLAN);
    expect(review).toMatchObject({ critical: null, gaps: [], fixes: [], comments: 'Looks fine.' });
  });

  it('sums up only reviews that were not given up', () => {
    const sum = (...status: MessageRecord['status'][]) =>
      summarizeTeamwork(
        [],
        buildTeamReviews(status.map((s, i) => message({ id: `review-${i}`, kind: 'team_review', status: s })), PLAN),
        true,
      );
    expect(sum('completed', 'completed', 'error')).toBe('2 reviews');
    expect(sum('completed', 'aborted', 'interrupted')).toBe('1 review');
    // One that is being written counts from the start, so that the line does not change under way.
    expect(sum('completed', 'streaming')).toBe('2 reviews');
    expect(sum('error')).toBe('');
  });

  it('counts the steps, with one more for a fix round and fewer for one agent', () => {
    const step = (planJson: TeamPlan | null, phase: 'specialists' | 'revision' | 'converge') =>
      describeTeamStep(run({ planJson: planJson && JSON.stringify(planJson) }), [], [], phase);
    expect(step(PLAN, 'specialists')).toEqual({ number: 2, total: 4, label: 'writing' });
    expect(step(PLAN, 'revision')).toMatchObject({ number: 4, total: 5 });
    expect(step({ ...PLAN, execution: 'solo', soloAgent: 'grok' }, 'converge')).toMatchObject({
      number: 2,
      total: 2,
    });
  });

  it('gives no row to a part that was left out, or to agents that have nothing to do', () => {
    const rows = buildTeamAgentRows({
      run: run({ planJson: JSON.stringify(PLAN) }),
      messages: [],
      workItems: [item('s1', { status: 'running' }), item('s2', { status: 'skipped' })],
      phase: 'specialists',
    });
    expect(rows.find((r) => r.agentId === 'claude')?.step).toBe('Writing “Weeks”');
    expect(rows.find((r) => r.agentId === 'codex')?.step).toBe('Waiting for the next step');

    const alone = buildTeamAgentRows({
      run: run({ planJson: JSON.stringify({ ...PLAN, execution: 'solo', soloAgent: 'grok' }) }),
      messages: [],
      workItems: [item('s1', { status: 'skipped' }), item('s2', { status: 'skipped' })],
      phase: 'converge',
    });
    expect(alone.map((r) => r.agentId)).toEqual(['grok']);
  });
});

describe('subscription use', () => {
  const window = (key: string, utilization: number | null, resetsAtMs: number | null = NOW + 1000) => ({
    key,
    label: key,
    utilization,
    resetsAtMs,
    updatedAt: NOW,
  });
  const usage: UsageOverview = {
    providers: [
      {
        provider: 'claude',
        windows: [window('week', 0.9), window('five_hour', 0.95), window('old', 0.99, NOW - 1)],
        last7Days: { messages: 0, inputTokens: 0, outputTokens: 0 },
        canRefresh: true,
      },
    ],
  };

  it('warns about the fullest limit that still counts', () => {
    expect(highestWarning(usage, 'claude', NOW)?.key).toBe('five_hour');
    expect(highestWarning(usage, 'grok', NOW)).toBeNull();
    expect(highestWarning(null, 'claude', NOW)).toBeNull();
    expect(toPercent(1.2)).toBe(100);
  });

  it('replaces only the figures that are new', () => {
    const merged = mergeUsageWindows(usage, 'claude', [window('five_hour', 0.1)]);
    expect(merged?.providers[0]?.windows.map((w) => w.utilization)).toEqual([0.9, 0.1, 0.99]);
  });
});
