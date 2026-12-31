import { afterEach, describe, expect, it } from 'vitest';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import type { OnRunCompleteContext } from '../src/server/hooks/registry.js';
import { describeRunNews, newsLifetimeSeconds } from '../src/server/push/run-news.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { ProviderId, RunMode } from '../src/shared/types.js';
import { formatMoment, setLinkedNames } from '../src/shared/wording.js';
import { AGENTS, bootEngine, closeAll, fenced, teamPlan } from './engine-harness.js';
import { STUDY, linkedAi } from './linked-harness.js';

/** What the lock screen says when agents finish, fail or need the owner. */

afterEach(closeAll);

const UNTIL = Date.now() + 3_600_000;
const ended = (patch: Partial<OnRunCompleteContext>): OnRunCompleteContext => ({
  runId: 'r', threadId: 't', mode: 'collaborate', status: 'completed', selectedAgents: AGENTS, durationMs: 1, timestamp: 1, ...patch,
});

describe('the line on the lock screen', () => {
  it.each<[string, Partial<OnRunCompleteContext>, string]>([
    ['one answer', { mode: 'parallel', selectedAgents: ['claude'] }, 'Claude has answered'],
    ['several answers', { mode: 'parallel' }, 'The answers are ready'],
    ['a team', {}, 'The team is done'],
    ['a relay', { mode: 'relay' }, 'The relay is finished'],
    ['Work It Out', { mode: 'council', consensus: 'unanimous' }, 'The agents have worked it out'],
    ['an agreed answer with a next step', { consensus: 'majority', hasPendingDecision: true }, 'The team is done. A decision waits for you.'],
    ['a disagreement', { mode: 'council', consensus: 'split' }, 'The agents are done, but they disagree'],
    ['a disagreement to decide', { mode: 'council', consensus: 'split', hasPendingDecision: true }, 'The agents disagree. A decision waits for you.'],
    ['an answer without everybody', { status: 'completed_degraded' }, 'The team is done, but not everything worked'],
    ['a plan', { status: 'waiting_steer' }, "Your team's plan is ready to check"],
    ['a plan with questions', { status: 'waiting_steer', asksQuestions: true }, 'The team has questions for you'],
    ['a relay that waits', { mode: 'relay', status: 'paused_on_error', failedAgent: 'grok', errorCode: 'CLI_TIMEOUT_WALL' }, 'Grok could not do its step. Choose how to go on.'],
    ['a relay that waits for a limit', { mode: 'relay', status: 'paused_on_error', failedAgent: 'grok', errorCode: 'CLI_SUBSCRIPTION_CAP' }, 'Grok is at its limit. Choose how to go on.'],
    ['a failed team', { status: 'failed', errorCode: 'CLI_EXIT_NONZERO' }, 'It did not work. Open the app to try again.'],
    ['a failed Work It Out', { mode: 'council', status: 'failed', errorCode: 'CLI_SUBSCRIPTION_CAP' }, 'It did not work. Open the app to try again.'],
    ['a missing login', { mode: 'parallel', status: 'failed', failedAgent: 'claude', errorCode: 'CLI_AUTH_EXPIRED' }, 'Claude needs a new login'],
    ['a limit', { mode: 'parallel', status: 'failed', failedAgent: 'grok', errorCode: 'CLI_SUBSCRIPTION_CAP', untilMs: UNTIL }, `Grok is at its limit until ${formatMoment(UNTIL)}`],
  ])('fits %s', (_what, patch, text) => {
    expect(describeRunNews(ended(patch))).toBe(text);
  });

  it.each<[string, Partial<OnRunCompleteContext>, string]>([
    ['an answer', { selectedAgents: ['own:study00001'] }, 'Study has answered'],
    ['a computer that sleeps', { status: 'failed', errorCode: 'AI_AWAY' }, 'Study does not answer right now'],
    ['a key', { status: 'failed', errorCode: 'API_AUTH_INVALID' }, 'Study needs a new key'],
    ['no credit', { status: 'failed', errorCode: 'API_QUOTA_EXCEEDED' }, 'Study has no credit left'],
    ['a relay', { mode: 'relay', status: 'paused_on_error', errorCode: 'AI_AWAY' }, 'Study does not answer right now. Choose how to go on.'],
    ['a key of one of the four', { status: 'failed', failedAgent: 'claude', errorCode: 'API_AUTH_INVALID' }, 'It did not work. Open the app to try again.'],
  ])('names a linked AI and what to do about it: %s', (_what, patch, text) => {
    setLinkedNames([linkedAi(STUDY)]);
    expect(describeRunNews(ended({ mode: 'parallel', failedAgent: 'own:study00001', ...patch }))).toBe(text);
  });

  it('adds how many files wait, but not to a failure or a plan', () => {
    expect(describeRunNews(ended({}), { waiting: 30 })).toBe('The team is done. 30 files are waiting for you.');
    expect(describeRunNews(ended({ consensus: 'majority', hasPendingDecision: true }), { waiting: 1 })).toBe(
      'The team is done. A decision waits for you. 1 file is waiting for you.',
    );
    expect(describeRunNews(ended({ status: 'waiting_steer' }), { waiting: 2 })).toBe("Your team's plan is ready to check");
    expect(describeRunNews(ended({ status: 'failed' }), { waiting: 2 })).toBe('It did not work. Open the app to try again.');
  });

  it('adds how many finished files came out of a workspace, and says when it stopped', () => {
    const one = { mode: 'parallel' as const, selectedAgents: AGENTS.slice(0, 1) };
    expect(describeRunNews(ended(one), { made: 1 })).toMatch(/ has answered\. 1 file is ready for you\.$/);
    expect(describeRunNews(ended({ mode: 'relay' }), { made: 3 })).toBe('The relay is finished. 3 files are ready for you.');
    expect(describeRunNews(ended({ ...one, status: 'failed', errorCode: 'MACHINE_ENDED' }), { made: 1 })).toBe(
      'The workspace stopped before the answer was finished. Open the app to go on.',
    );
  });

  it('keeps for a day, or as long as the plan waits', () => {
    const now = 1_000_000;
    expect(newsLifetimeSeconds(ended({}), now)).toBe(86_400);
    expect(newsLifetimeSeconds(ended({ status: 'failed' }), now)).toBe(86_400);
    expect(newsLifetimeSeconds(ended({ status: 'waiting_steer', untilMs: now + 90_000 }), now)).toBe(90);
    expect(newsLifetimeSeconds(ended({ status: 'waiting_steer', untilMs: now - 1 }), now)).toBe(0);
  });
});

describe('what a phone gets', () => {
  async function boot() {
    const t = await bootEngine();
    const session = t.server.repo.createSession({ tokenHash: 'h', deviceLabel: 'Phone', expiresAt: Date.now() + 60_000 });
    t.server.repo.upsertPushSubscription({ sessionId: session.id, endpoint: 'https://push.example.com/a', p256dh: 'k', auth: 'a' });
    const run = async (mode: RunMode, selectedAgents?: ProviderId[]) => {
      await t.finish((await t.start(t.thread().id, mode, selectedAgents ? { selectedAgents } : {})).id);
      await t.waitFor(() => t.pushes[0], 'the push message');
      return { body: t.pushes[0]!.body, lifetime: t.pushLifetimes[0]! };
    };
    return { t, run };
  }

  it('is that the team is done and that a decision waits', async () => {
    const { t, run } = await boot();
    t.h.script = ({ phase }) =>
      phase === 'converge'
        ? fenced('The party is planned.', 'ai-collab-verdict', {
            consensus: 'unanimous',
            confidence: 0.9,
            recommended_action: 'Go',
            decision_card: { id: 'd', prompt: 'Next?', options: [{ id: 'a', label: 'Book it', action: 'followup', promptText: 'Book' }, { id: 'b', label: 'Wait', action: 'dismiss' }] },
          })
        : undefined;
    expect(await run('collaborate')).toEqual({ body: 'The team is done. A decision waits for you.', lifetime: 86_400 });
  });

  it('is until when the only agent is at its limit', async () => {
    const { t, run } = await boot();
    (t.server.adapters.getAdapter('claude') as MockProviderAdapter).setFaultOptions({ failWithCode: ERROR_CODES.CLI_SUBSCRIPTION_CAP, resetsAtMs: UNTIL });
    expect((await run('parallel', ['claude'])).body).toBe(`Claude is at its limit until ${formatMoment(UNTIL)}`);
  });

  it('is that Work It Out did not work', async () => {
    const { t, run } = await boot();
    t.h.fail = () => true;
    expect((await run('council')).body).toBe('It did not work. Open the app to try again.');
  });

  it('is that the team asks something, for as long as it waits', async () => {
    const { t } = await boot();
    const questions = [{ id: 'q1', question: 'How many guests?' }];
    t.h.script = ({ phase }) => (phase === 'plan' ? fenced('Plan.', 'ai-collab-plan', { ...teamPlan(), questions }) : undefined);
    const { id } = await t.start(t.thread().id, 'collaborate');
    await t.waitFor(() => t.pushes[0], 'the push message');
    expect(t.pushes[0]!.body).toBe('The team has questions for you');
    expect(t.pushLifetimes[0]).toBeGreaterThan(200);
    expect(t.pushLifetimes[0]).toBeLessThanOrEqual(300);
    t.server.engine.stopRun(id);
    await t.finish(id);
  });
});
