import type { ChangeSet } from '../../src/shared/changes.js';
import type { Page } from '@playwright/test';
import { EMPTY_MEMORY } from '../../src/shared/memory.js';
import type {
  MessageRecord,
  ProviderId,
  RunRecord,
  RunRoundRecord,
  TeamPlan,
  TeamReview,
  ThreadRecord,
  ThreadSSEEvent,
  WorkItemRecord,
} from '../../src/shared/types.js';
import type { UsageOverview } from '../../src/shared/usage.js';

/**
 * A conversation the server does not know, so a test can hold a run at any moment and send the
 * events it wants. Everything else still comes from the real server.
 */
export interface FakeConversation {
  thread: ThreadRecord;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  /** Read again for every answer, so what the owner did is still there after a reload. */
  readonly changeSets?: ChangeSet[];
}

export const THREAD_ID = 'fake-thread';
export const RUN_ID = 'fake-run';

export function fakeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: THREAD_ID,
    title: 'Plan the shop launch',
    pinned: false,
    archived: false,
    defaultAgents: ['claude', 'grok', 'codex'],
    defaultMode: 'collaborate',
    defaultQuality: 'fast',
    councilConfig: { maxRounds: 2, anonymizePeers: true, lens: 'balanced', moderator: 'auto' },
    relayConfig: [],
    briefMd: '',
    briefUpdatedAt: null,
    profileId: null,
    useUserProfile: true,
    lastReadSeq: 0,
    workspaceId: null,
    webAccess: false,
    changeFiles: false,
    planCheck: 'deep',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    ...overrides,
  };
}

export function fakeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: RUN_ID,
    threadId: THREAD_ID,
    triggerMsgId: 'prompt',
    idempotencyKey: null,
    mode: 'collaborate',
    quality: 'deep',
    status: 'running',
    selectedAgents: ['claude', 'grok', 'codex'],
    moderatorAgent: 'claude',
    currentRound: 1,
    configSnapshot: {},
    planJson: null,
    artifactMd: null,
    errorCode: null,
    errorMessage: null,
    forkedFromRunId: null,
    promptBundleVersion: 'test',
    serverBootId: null,
    parentTurnId: null,
    startedAt: Date.now() - 42_000,
    finishedAt: null,
    ...overrides,
  };
}

export function fakeMessage(overrides: Partial<MessageRecord>): MessageRecord {
  return {
    id: 'message',
    threadId: THREAD_ID,
    runId: RUN_ID,
    roundId: null,
    role: 'assistant',
    kind: 'reply',
    agentId: 'claude',
    transportMode: 'mock',
    modelId: null,
    stepRoleLabel: null,
    content: '',
    thinking: '',
    parsedVerdictJson: null,
    status: 'completed',
    errorCode: null,
    errorDetail: null,
    starred: false,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    ttftMs: null,
    latencyMs: null,
    estimatedCostUsd: null,
    citations: [],
    activity: [],
    queuedAt: null,
    gotPlaceAt: null,
    createdAt: Date.now() - 20_000,
    updatedAt: Date.now(),
    ...overrides,
  };
}

const PROMPT = fakeMessage({
  id: 'prompt',
  role: 'user',
  kind: 'prompt',
  agentId: null,
  content: 'Write a launch plan for our web shop, with risks and a budget.',
  createdAt: Date.now() - 45_000,
});

export const PLAN: TeamPlan = {
  goal: 'A launch plan for the web shop that a small team can follow in four weeks.',
  execution: 'team',
  needsRevisionRound: false,
  successCriteria: ['Every week has an owner', 'The budget adds up'],
  subtasks: [
    subtask('s1', 'Week by week plan', 'claude', 'Planner'),
    subtask('s2', 'Budget', 'codex', 'Accountant', ['s1']),
    subtask('s3', 'Risks and how to handle them', 'grok', 'Skeptic'),
  ],
  sharedArtifactOutline: [],
};

function subtask(
  id: string,
  title: string,
  owner: ProviderId,
  role: string,
  dependsOn: string[] = [],
): TeamPlan['subtasks'][number] {
  return { id, title, owner, role, instructions: 'Write it.', dependsOn };
}

export function fakeWorkItems(
  statuses: Record<string, WorkItemRecord['status']>,
  owners: Partial<Record<string, ProviderId>> = {},
): WorkItemRecord[] {
  return PLAN.subtasks.map((s) => ({
    id: `item-${s.id}`,
    runId: RUN_ID,
    subtaskId: s.id,
    title: s.title,
    owner: owners[s.id] ?? s.owner,
    role: s.role,
    instructions: s.instructions,
    status: statuses[s.id] ?? 'pending',
    messageId: statuses[s.id] === 'completed' ? `draft-${s.id}` : null,
    createdAt: Date.now(),
    updatedAt: Date.now() - 12_000,
  }));
}

export function teamConversation(overrides: Partial<FakeConversation> = {}): FakeConversation {
  return {
    thread: fakeThread(),
    runs: [fakeRun({ planJson: JSON.stringify(PLAN) })],
    rounds: [],
    messages: [PROMPT],
    workItems: [],
    ...overrides,
  };
}

export const REVIEW: TeamReview = {
  criticalGap: true,
  gaps: ['s2: The advertising costs are missing.', 'The return policy is not mentioned.'],
  patchedSections: [{ section: 's2', patch: 'Add **500 euros** for advertising in week 4.' }],
};

/** A finished team run the way the server stores it. */
export function finishedTeamConversation(): FakeConversation {
  const draft = (id: string, agentId: ProviderId, role: string, content: string) =>
    fakeMessage({ id: `draft-${id}`, kind: 'subtask', agentId, stepRoleLabel: role, content });
  return teamConversation({
    runs: [
      fakeRun({
        status: 'completed',
        planJson: JSON.stringify(PLAN),
        artifactMd: '## Launch plan\n\nEverything in one place.',
        configSnapshot: {
          access: { web: true, projectId: 'p1', projectName: 'shop', agents: {} },
        },
        finishedAt: Date.now(),
      }),
    ],
    workItems: fakeWorkItems({ s1: 'completed', s2: 'completed', s3: 'completed' }),
    messages: [
      PROMPT,
      fakeMessage({ id: 'plan', kind: 'team_plan', content: '' }),
      fakeMessage({
        id: 'failed-s3',
        kind: 'subtask',
        agentId: 'antigravity',
        stepRoleLabel: 'Skeptic',
        status: 'error',
        errorCode: 'CLI_TIMEOUT_STALL',
        errorDetail: 'It stopped answering.',
      }),
      draft('s1', 'claude', 'Planner', '## Week by week\n\n1. Test the checkout.\n2. Open for friends.'),
      {
        ...draft('s2', 'codex', 'Accountant', '## Budget\n\nHosting costs 40 euros a month.'),
        activity: [
          { kind: 'read_file', detail: 'docs/costs.md', outcome: 'used' },
          { kind: 'read_file', detail: 'docs/prices.md', outcome: 'used' },
          { kind: 'web_search', detail: 'shop hosting prices', outcome: 'used' },
        ],
      },
      draft('s3', 'grok', 'Skeptic', '## Risks\n\nThe payment provider may need two weeks.'),
      fakeMessage({
        id: 'review-1',
        kind: 'team_review',
        agentId: 'grok',
        content: 'Good work overall. The budget needs one more line.',
        parsedVerdictJson: JSON.stringify(REVIEW),
      }),
      fakeMessage({
        id: 'review-2',
        kind: 'team_review',
        agentId: 'codex',
        content: 'Nothing is missing.',
        parsedVerdictJson: JSON.stringify({ criticalGap: false, gaps: [], patchedSections: [] }),
      }),
      fakeMessage({
        id: 'final',
        kind: 'team_converge',
        content: '## Launch plan\n\nOpen in four weeks. Start with the checkout test.',
        latencyMs: 31_000,
        citations: [
          { url: 'https://example.com/hosting', title: 'What shop hosting costs' },
          { url: 'https://example.org/launch-checklist' },
          { url: 'javascript:alert(1)', title: 'Not a page' },
        ],
      }),
    ],
  });
}

/** Opens the conversation. The page gets its events from `emit` instead of the network. */
export async function openFake(
  page: Page,
  conversation: FakeConversation,
  usage: UsageOverview = { providers: [] },
): Promise<void> {
  await page.addInitScript(() => {
    class FakeEventSource extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      constructor() {
        super();
        (window as unknown as { __events: EventTarget }).__events = this;
        setTimeout(() => this.onopen?.(), 0);
      }
      close() {
        this.readyState = 2;
      }
    }
    (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  });
  await page.route('**/api/usage**', (route) => route.fulfill({ json: usage }));
  // On the context, so that what a test itself serves on the page counts more, whichever came first.
  const context = page.context();
  await context.route(/\/api\/memory$/, (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: EMPTY_MEMORY }) : route.fallback(),
  );
  await context.route('**/api/memory/goes-along?**', (route) => route.fulfill({ json: { parts: [], leftOut: 0 } }));
  await context.route('**/api/workload/jobs?**', (route) => route.fulfill({ json: { jobs: [] } }));
  await page.route(`**/api/threads/${THREAD_ID}/read`, (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  await page.route(`**/api/threads/${THREAD_ID}`, (route) =>
    route.fulfill({ json: { ...conversation, latestSeq: 1 } }),
  );
  await page.goto(`/t/${THREAD_ID}`);
  await page.waitForFunction(() => '__events' in window);
}

let seq = 1;

/** Sends events the way the server does: each under its own name. */
export async function emitAll(
  page: Page,
  events: Array<{ type: ThreadSSEEvent['type']; payload: Record<string, unknown> }>,
  pauseMs = 0,
): Promise<void> {
  const numbered = events.map((ev) => {
    seq += 1;
    return { ...ev, seq, threadId: THREAD_ID, runId: RUN_ID, createdAt: Date.now() };
  });
  await page.evaluate(
    async ({ list, pause }) => {
      const target = (window as unknown as { __events: EventTarget }).__events;
      for (const ev of list) {
        target.dispatchEvent(new MessageEvent(ev.type, { data: JSON.stringify(ev) }));
        if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
      }
    },
    { list: numbered, pause: pauseMs },
  );
}

export const emit = (
  page: Page,
  type: ThreadSSEEvent['type'],
  payload: Record<string, unknown>,
): Promise<void> => emitAll(page, [{ type, payload }]);
