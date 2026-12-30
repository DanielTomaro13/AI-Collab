import type { Page } from '@playwright/test';
import type { BuiltInId, MessageRecord, ProviderId } from '../../src/shared/types.js';
import type { ProviderUsage, UsageWindow } from '../../src/shared/usage.js';
import type { ActiveStep, AgentWork, WorkloadOverview } from '../../src/shared/workload.js';
import {
  PLAN,
  RUN_ID,
  THREAD_ID,
  fakeMessage,
  fakeRun,
  fakeWorkItems,
  teamConversation,
  type FakeConversation,
} from './fakes.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const WORDS = 'The checkout needs a test with a real card before anybody is invited to the shop. ';
export const text = (words: number) => WORDS.repeat(Math.ceil(words / 15)).split(' ').slice(0, words).join(' ');

/** A message that started `ago` seconds before now and took `took` seconds, or still goes on. */
export function stepAt(
  id: string,
  agentId: ProviderId,
  ago: number,
  took: number | null,
  overrides: Partial<MessageRecord> = {},
): MessageRecord {
  return fakeMessage({
    id,
    agentId,
    kind: 'subtask',
    content: `## ${id}\n\n${text(120)}`,
    status: took === null ? 'streaming' : 'completed',
    latencyMs: took === null ? null : took * SECOND,
    createdAt: Date.now() - ago * SECOND,
    ...overrides,
  });
}

/** Three minutes into a team run: the plan and one part are done, two agents write. */
export function teamAtWork(): FakeConversation {
  const items = fakeWorkItems({ s1: 'completed', s2: 'running', s3: 'running' });
  return teamConversation({
    runs: [
      fakeRun({
        planJson: JSON.stringify(PLAN),
        startedAt: Date.now() - 185 * SECOND,
        currentRound: 2,
      }),
    ],
    workItems: items.map((item) => ({ ...item, messageId: `draft-${item.subtaskId}` })),
    messages: [
      ...teamConversation().messages,
      stepAt('plan', 'claude', 184, 22, { kind: 'team_plan', content: '' }),
      stepAt('draft-s1', 'claude', 161, 74, { stepRoleLabel: 'Planner', inputTokens: 5200, outputTokens: 640 }),
      stepAt('draft-s3', 'grok', 161, null, {
        stepRoleLabel: 'Skeptic',
        activity: [{ kind: 'web_search', detail: 'payment provider approval time', outcome: 'used' }],
      }),
      stepAt('draft-s2', 'codex', 86, null, { stepRoleLabel: 'Accountant', content: text(48) }),
      stepAt('answer-1', 'claude', 52, 15, { kind: 'team_answer', content: text(30) }),
    ],
  });
}

/** The same moment, but ChatGPT waits for a free place and has not written anything. */
export function teamInLine(): FakeConversation {
  const conversation = teamAtWork();
  return {
    ...conversation,
    messages: conversation.messages.map((m) =>
      m.id === 'draft-s2' ? { ...m, content: '', queuedAt: m.createdAt } : m,
    ),
  };
}

/** The same team when it is through, with a failed attempt, checks and a fix. */
export function teamDone(): FakeConversation {
  const conversation = teamAtWork();
  const items = fakeWorkItems({ s1: 'completed', s2: 'completed', s3: 'completed' });
  return {
    ...conversation,
    runs: [
      fakeRun({
        status: 'completed',
        planJson: JSON.stringify(PLAN),
        artifactMd: '## Launch plan',
        startedAt: Date.now() - 400 * SECOND,
        finishedAt: Date.now() - 30 * SECOND,
      }),
    ],
    workItems: items,
    messages: [
      ...teamConversation().messages,
      stepAt('plan', 'claude', 399, 22, { kind: 'team_plan', content: '' }),
      stepAt('failed-s3', 'antigravity', 376, 31, {
        stepRoleLabel: 'Skeptic',
        status: 'error',
        errorDetail: 'It stopped answering.',
        content: text(12),
      }),
      stepAt('draft-s1', 'claude', 376, 74, { stepRoleLabel: 'Planner', content: `## Week by week plan\n\n${text(410)}` }),
      stepAt('draft-s3', 'grok', 344, 96, { stepRoleLabel: 'Skeptic', content: `## Risks\n\n${text(280)}` }),
      stepAt('draft-s2', 'codex', 301, 88, { stepRoleLabel: 'Accountant', content: `## Budget\n\n${text(190)}` }),
      stepAt('answer-1', 'claude', 262, 15, { kind: 'team_answer', content: text(30) }),
      stepAt('review-1', 'claude', 210, 41, { kind: 'team_review', content: text(60) }),
      stepAt('review-2', 'grok', 210, 58, { kind: 'team_review', content: text(85) }),
      stepAt('review-3', 'codex', 210, 35, { kind: 'team_review', content: text(40) }),
      stepAt('fix-s2', 'codex', 150, 38, {
        kind: 'team_revision',
        stepRoleLabel: 'Accountant',
        content: `## Budget\n\n${text(220)}`,
      }),
      stepAt('final', 'claude', 110, 79, { kind: 'team_converge', content: `## Launch plan\n\n${text(620)}` }),
    ],
  };
}

const activeStep = (step: Partial<ActiveStep> & Pick<ActiveStep, 'agentId'>): ActiveStep => ({
  kind: 'part',
  title: null,
  state: 'working',
  startedAt: null,
  messageId: null,
  workItemId: null,
  waitsFor: [],
  ...step,
});

const work = (agentId: ProviderId, minutes: number, more: Partial<AgentWork> = {}): AgentWork => ({
  agentId,
  steps: 0,
  failed: 0,
  workingMs: minutes * MINUTE,
  words: 0,
  inputTokens: 0,
  outputTokens: 0,
  toolUses: 0,
  byKind: {},
  ...more,
});

const PER_DAY: Array<Partial<Record<BuiltInId, number>>> = [
  { claude: 14, grok: 6, codex: 3 },
  {},
  { claude: 31, grok: 12, codex: 9, antigravity: 4 },
  { claude: 22, codex: 17 },
  { claude: 9, grok: 5, antigravity: 6 },
  { claude: 38, grok: 21, codex: 12, antigravity: 5 },
  { claude: 26, grok: 14, codex: 8 },
];

function day(daysAgo: number): string {
  const today = new Date();
  const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function fakeWorkload(days: number, overrides: Partial<WorkloadOverview> = {}): WorkloadOverview {
  const now = Date.now();
  const kinds = (entries: Record<string, number>): AgentWork['byKind'] =>
    Object.fromEntries(Object.entries(entries).map(([k, m]) => [k, { steps: 1, workingMs: m * MINUTE }]));
  return {
    since: now - days * 24 * HOUR,
    now: [
      {
        runId: RUN_ID,
        threadId: THREAD_ID,
        threadTitle: 'Plan the shop launch',
        mode: 'collaborate',
        agentCount: 3,
        status: 'running',
        startedAt: now - 185 * SECOND,
        steps: [
          activeStep({ agentId: 'grok', title: 'Risks and how to handle them', startedAt: now - 161 * SECOND, messageId: 'draft-s3', workItemId: 'item-s3' }),
          activeStep({ agentId: 'claude', title: 'Week by week plan', startedAt: now - 48 * SECOND, messageId: 'draft-s1', workItemId: 'item-s1' }),
          activeStep({ agentId: 'codex', title: 'Budget', state: 'waiting', workItemId: 'item-s2', waitsFor: [{ agentId: 'claude', title: 'Week by week plan' }] }),
          activeStep({ agentId: 'claude', kind: 'merge', state: 'waiting' }),
        ],
      },
      {
        runId: 'other-run',
        threadId: 'other-thread',
        threadTitle: 'Names for the summer campaign',
        mode: 'council',
        agentCount: 3,
        status: 'running',
        startedAt: now - 34 * SECOND,
        steps: [
          activeStep({ agentId: 'antigravity', kind: 'answer', startedAt: now - 33 * SECOND, messageId: 'o1' }),
        ],
      },
    ],
    agents: [
      work('antigravity', 15, { steps: 9, failed: 2, words: 2140, byKind: kinds({ answer: 15 }) }),
      work('claude', 140, { steps: 58, failed: 1, words: 31_420, byKind: kinds({ part: 71, merge: 38, plan: 17, review: 14 }) }),
      work('grok', 58, { steps: 31, words: 12_870, byKind: kinds({ part: 33, review: 25 }) }),
      work('codex', 49, { steps: 26, words: 9_460, byKind: kinds({ part: 30, revision: 11, review: 8 }) }),
    ],
    days: Array.from({ length: days }, (_, i) => {
      const daysAgo = days - 1 - i;
      const minutes = PER_DAY[(PER_DAY.length * 10 - 1 - daysAgo) % PER_DAY.length]!;
      return {
        day: day(daysAgo),
        workingMs: Object.fromEntries(Object.entries(minutes).map(([id, m]) => [id, m * MINUTE])),
      };
    }),
    shares: { antigravity: 'normal', claude: 'less', grok: 'normal', codex: 'more' },
    ...overrides,
  };
}

const limit = (key: string, label: string, utilization: number, hours: number): UsageWindow => ({
  key,
  label,
  utilization,
  resetsAtMs: Date.now() + hours * HOUR,
  updatedAt: Date.now(),
});

const usageOf = (provider: ProviderId, windows: UsageWindow[], note?: string): ProviderUsage => ({
  provider,
  windows,
  note,
  last7Days: { messages: 12, inputTokens: 0, outputTokens: 0 },
  canRefresh: true,
});

export const USAGE = {
  providers: [
    usageOf('antigravity', [limit('week', 'Week', 0.12, 70)]),
    usageOf('claude', [limit('five_hour', '5 hours', 0.44, 2), limit('seven_day', 'Week', 0.91, 40)]),
    usageOf('grok', [], 'Grok does not say how much is used.'),
    usageOf('codex', [limit('week', 'Week', 0.37, 90)]),
  ],
};

export const ALL_READY = {
  providers: (['antigravity', 'claude', 'grok', 'codex'] as const).map((provider) => ({
    provider,
    enabled: true,
    ready: true,
    authStatus: 'ok',
    capabilities: { supportsImages: provider === 'codex' },
  })),
};

/** Answers `/api/workload` with made-up figures. */
export async function fakeWorkApi(
  page: Page,
  answer: (query: URLSearchParams) => WorkloadOverview = (query) => fakeWorkload(Number(query.get('days') ?? 7)),
): Promise<void> {
  await page.route('**/api/workload?**', (route) =>
    route.fulfill({ json: answer(new URL(route.request().url()).searchParams) }),
  );
}
