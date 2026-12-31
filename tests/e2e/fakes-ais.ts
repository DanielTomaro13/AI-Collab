import type { Page } from '@playwright/test';
import type { LinkedView, ProvidersAnswer } from '../../src/shared/linked.js';
import type { BuiltInId, ProviderHealth, ProviderId } from '../../src/shared/types.js';
import type { AgentJob } from '../../src/shared/workload.js';
import { RUN_ID, THREAD_ID } from './fakes.js';
import { stepAt } from './work-fakes.js';

/*
 * For the sheet "Your AIs". What is there already for it: `fakeWorkApi`, `fakeWorkload` (with what works now) and `USAGE`
 * in work-fakes, `FakeConnections` in connection-fakes, `startLinkedMac` with linked AIs in linked-mac, and `FakeMemory`
 * in fakes-memory.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type State = Partial<ProviderHealth>;
export const READY: State = { ready: true, enabled: true, authStatus: 'ok', circuitState: 'closed', resetsAtMs: null, cooldownUntilMs: null };
export const SIGNED_OUT: State = { ready: false, authStatus: 'expired' };
export const NOT_SET_UP: State = { ready: false, authStatus: 'missing', cliVersion: undefined };
export const SWITCHED_OFF: State = { ready: false, enabled: false };
export const atItsLimit = (resetsAtMs = Date.now() + 2 * HOUR): State => ({ ready: false, circuitState: 'open_quota', resetsAtMs });

/**
 * What the Mac says about its AIs, with some of the four changed. `linked`, on a Mac of `startLinkedMac`: only these
 * linked ones are there, by their short names, each with its changes.
 */
export async function aisAre(
  page: Page,
  four: Partial<Record<BuiltInId, State>> = {},
  linked?: Record<string, Partial<LinkedView>>,
): Promise<void> {
  await page.route('**/api/providers/health', async (route) => {
    const response = await route.fetch();
    const answer = (await response.json()) as ProvidersAnswer;
    await route.fulfill({
      response,
      json: {
        ...answer,
        providers: answer.providers.map((one) => ({ ...one, ...four[one.provider as BuiltInId] })),
        ...(linked && answer.linked
          ? {
              linked: {
                ...answer.linked,
                ais: answer.linked.ais.filter(({ short }) => short in linked).map((ai) => ({ ...ai, ...linked[ai.short] })),
              },
            }
          : {}),
      },
    });
  });
}

export const NOBODY_SET_UP: Partial<Record<BuiltInId, State>> = {
  antigravity: NOT_SET_UP, claude: NOT_SET_UP, grok: NOT_SET_UP, codex: NOT_SET_UP,
};

export function fakeJob(overrides: Partial<AgentJob> = {}): AgentJob {
  return {
    messageId: 'job',
    threadId: THREAD_ID,
    threadTitle: 'Plan the shop launch',
    kind: 'answer',
    status: 'completed',
    startedAt: Date.now() - 2 * HOUR,
    workingMs: 2 * MINUTE,
    modelId: 'mock-model',
    byItself: null,
    ...overrides,
  };
}

/** Twenty-three things it did, newest first: one still goes on, one was done by itself, one did not finish. */
export function someJobs(): AgentJob[] {
  const first: Partial<AgentJob>[] = [
    { messageId: 'draft-s1', threadTitle: 'Plan the shop launch', kind: 'part', status: 'streaming', startedAt: Date.now() - MINUTE, workingMs: MINUTE },
    { threadId: 'briefing', threadTitle: 'Morning briefing', startedAt: Date.now() - 5 * HOUR, workingMs: 48_000, byItself: 'Morning briefing' },
    { threadId: 'garden', threadTitle: 'Garden plan', kind: 'review', status: 'error', startedAt: Date.now() - 26 * HOUR, workingMs: 9_000 },
    { threadId: 'long', threadTitle: 'A question about the heating that somebody wrote without ever stopping to breathe', kind: 'merge', startedAt: Date.now() - 2 * DAY, workingMs: 11 * MINUTE },
  ];
  const older = Array.from({ length: 19 }, (_, i): Partial<AgentJob> => ({
    threadId: `older-${i}`,
    threadTitle: `Menu prices ${i + 1}`,
    startedAt: Date.now() - (3 + i) * DAY,
    workingMs: (1 + (i % 4)) * MINUTE,
  }));
  return [...first, ...older].map((job, i) => fakeJob({ messageId: `job-${i}`, ...job }));
}

/** Answers what an AI did lately. Gives back what was asked for, such as `claude 5`. */
export async function fakeJobsApi(page: Page, jobsOf: (agent: ProviderId) => AgentJob[] = someJobs): Promise<string[]> {
  const asked: string[] = [];
  await page.route('**/api/workload/jobs?**', (route) => {
    const query = new URL(route.request().url()).searchParams;
    const limit = Number(query.get('limit') ?? 5);
    asked.push(`${query.get('agent')} ${limit}`);
    return route.fulfill({ json: { jobs: jobsOf(query.get('agent') as ProviderId).slice(0, limit) } });
  });
  return asked;
}

/** The answer that the first of `someJobs` leads to, for the messages of a conversation from `fakes`. */
export const jobMessage = () => stepAt('draft-s1', 'claude', 60, null, { runId: RUN_ID, stepRoleLabel: 'Planner' });
