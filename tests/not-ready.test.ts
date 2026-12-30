import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES, getActionHint } from '../src/shared/errors.js';
import { describeNoneReady, describeNotReady } from '../src/shared/readiness.js';
import type { ProviderHealth, ProviderId, RouteDecision, RunMode, RunRecord } from '../src/shared/types.js';
import { formatMoment } from '../src/shared/wording.js';
import { describeStandIns, failureDetail, formatRoutingBadgeLabel, getProviderChipBadge } from '../src/web/lib/format.js';
import { bootEngine, closeAll } from './engine-harness.js';

/** What the owner reads when an agent that was asked for cannot answer. */

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const HOUR = 3_600_000;

function atLimit(t: Engine, agent: ProviderId, resetsAtMs = Date.now() + HOUR): string {
  t.server.adapters.getCircuitBreaker().recordQuotaCap(agent, resetsAtMs);
  return formatMoment(resetsAtMs);
}

const signedOut = (t: Engine, agent: ProviderId) =>
  t.server.adapters.getCircuitBreaker().recordFailure(agent, ERROR_CODES.CLI_AUTH_EXPIRED);

async function refusal(ask: Promise<unknown>): Promise<{ message: string; actionHint?: string }> {
  return ask.then(
    () => Promise.reject(new Error('The message was accepted.')),
    (err: { message: string; actionHint?: string }) => err,
  );
}

describe('chosen agents that cannot take part', () => {
  it.each<[RunMode, ProviderId[], string]>([
    ['parallel', ['claude', 'grok'], 'so Claude answers alone.'],
    ['relay', ['claude', 'grok'], 'so Claude answers alone.'],
    ['collaborate', ['claude', 'grok'], 'so Claude does the work alone.'],
    ['council', ['antigravity', 'claude', 'grok'], 'so only Antigravity and Claude take part.'],
  ])('are named with the reason and with who goes on (%s)', async (mode, selectedAgents, then) => {
    const t = await bootEngine();
    const until = atLimit(t, 'grok');
    const run = await t.finish((await t.start(t.thread().id, mode, { selectedAgents })).id);
    expect(describeStandIns(run)).toBe(`Grok is at its limit until ${until}, ${then}`);
    expect(t.events(run.id, 'run.notice')).toEqual([]);
  });

  it('are named together, each with its own reason', async () => {
    const t = await bootEngine();
    const until = atLimit(t, 'claude');
    signedOut(t, 'grok');
    const run = await t.start(t.thread().id, 'parallel', { content: '@all hello' });
    expect(describeStandIns(run)).toBe(
      `Claude is at its limit until ${until} and Grok needs a new login, so only Antigravity and ChatGPT take part.`,
    );
  });

  it('are not mentioned when everybody takes part, nor when a relay keeps their step', async () => {
    const t = await bootEngine();
    const all = await t.finish((await t.start(t.thread().id, 'parallel')).id);
    expect(describeStandIns(all)).toBeNull();

    atLimit(t, 'grok');
    const relay = await t.start(t.thread().id, 'relay', {
      selectedAgents: ['antigravity', 'claude', 'grok'],
      relayConfig: (['antigravity', 'claude', 'grok'] as const).map((agentId) => ({ agentId, role: 'Step' })),
    });
    expect(relay.selectedAgents).toContain('grok');
    expect(describeStandIns(relay)).toBeNull();
  });
});

describe('a message that nobody can answer', () => {
  it('says until when the agent is at its limit, and who can be asked instead', async () => {
    const t = await bootEngine();
    const until = atLimit(t, 'claude');
    expect(await refusal(t.start(t.thread().id, 'parallel', { content: '@claude hello' }))).toMatchObject({
      message: `Claude is at its limit until ${until}.`,
      actionHint: 'Ask Antigravity, Grok or ChatGPT instead.',
    });
  });

  it('says who is back first when all are at their limit', async () => {
    const t = await bootEngine();
    const agents: ProviderId[] = ['antigravity', 'claude', 'grok', 'codex'];
    agents.forEach((id, i) => atLimit(t, id, Date.now() + (4 - i) * HOUR));
    const { message, actionHint } = await refusal(t.start(t.thread().id, 'parallel'));
    expect(message).toBe('No agent is ready to answer.');
    expect(actionHint).toMatch(/^ChatGPT is back first, at .+\.$/);
  });

  it('sends the owner to the Mac only for a login or a missing program', () => {
    const health = (provider: ProviderId, patch: Partial<ProviderHealth>) =>
      ({ provider, enabled: true, ready: false, authStatus: 'ok', circuitState: 'closed', resetsAtMs: null, cooldownUntilMs: null, ...patch }) as ProviderHealth;
    const out = health('claude', { circuitState: 'open_auth' });
    const missing = health('grok', { authStatus: 'missing' });
    const capped = health('antigravity', { circuitState: 'open_quota', resetsAtMs: Date.now() + HOUR });
    expect(describeNoneReady([out, missing])).toBe('Log in to Claude on your Mac, then try again.');
    expect(describeNoneReady([missing])).toBe('On your Mac, sign in to Claude, Antigravity, Grok or ChatGPT, or link another AI with `npm run ais`.');
    expect(describeNoneReady([out, capped])).toMatch(/^Antigravity is back at .+\.$/);
    expect(describeNoneReady([health('antigravity', { circuitState: 'open_quota' })])).not.toContain('Mac');
  });
});

describe('the reset time', () => {
  it('names the day when it is not today', () => {
    const now = new Date(2026, 11, 28, 15, 0).getTime();
    const at = (day: number) => formatMoment(new Date(2026, 11, day, 21, 52).getTime(), now);
    expect(at(28)).toMatch(/^\D*9:52\sPM$|^21:52$/);
    expect(at(31)).toMatch(/^Thu, /);
    expect(at(38)).toMatch(/Jan 7|7 Jan/);
    const health = { provider: 'claude', enabled: true, ready: false, authStatus: 'ok', circuitState: 'open_quota', resetsAtMs: Date.now() + 72 * HOUR };
    expect(getProviderChipBadge(health as ProviderHealth).badgeText).toMatch(/^Resets \w{3}, /);
  });
});

describe('the card of an agent that has to rest', () => {
  it('says when a retry makes sense, and nothing technical', async () => {
    const t = await bootEngine();
    t.h.fail = () => true;
    const ask = () => t.start(t.thread().id, 'parallel', { selectedAgents: ['grok'] });
    let failed = await t.finish((await ask()).id);
    for (let i = 0; i < 2; i += 1) failed = await t.finish((await ask()).id);
    const card = t.messages(failed.id, 'reply')[0]!;
    const { message: retried, error } = await t.retry(card.id);
    expect(error).toBeUndefined();
    expect(retried).toMatchObject({ errorCode: 'CIRCUIT_OPEN', errorDetail: expect.stringMatching(/^Grok takes a short break until / ) });
    expect(failureDetail(retried!)).toBeNull();
    const atLimit = { agentId: 'grok', errorCode: 'CLI_SUBSCRIPTION_CAP' } as const;
    expect(failureDetail({ ...atLimit, errorDetail: 'Grok is at its limit until 9:52 PM.' })).toBeNull();
    expect(failureDetail({ ...atLimit, errorDetail: 'Your weekly plan is used up.' })).toBe('Your weekly plan is used up.');
    const { cooldownUntilMs } = await t.server.adapters.getHealth('grok');
    expect(getActionHint('CIRCUIT_OPEN', 'grok', cooldownUntilMs!)).toBe(
      `Grok failed several times and takes a short break. Tap Retry after ${formatMoment(cooldownUntilMs!)}, or ask another agent.`,
    );
    expect(getActionHint('CIRCUIT_OPEN', 'grok', 1)).toContain('Tap Retry, or');
  });
});

describe('the line under a question', () => {
  const run = (routing: Partial<RouteDecision>) =>
    ({
      mode: 'parallel', selectedAgents: ['claude'],
      configSnapshot: { routing: { policy: 'auto', outcome: 'single', provider: 'claude', agents: ['claude'], resolvedMode: 'parallel', quality: 'fast', taskClass: 'coding', confidence: 1, source: 'heuristic', reason: 'Coding task', ...routing } },
    }) as unknown as RunRecord;

  it('explains what Auto chose, and nothing that the owner chose', async () => {
    expect(formatRoutingBadgeLabel(run({}))).toBe('Auto → Claude · Coding task');
    expect(formatRoutingBadgeLabel(run({ reason: 'Uncertain routing; heuristic fallback' }))).toBe('Auto → Claude · Coding task');
    expect(formatRoutingBadgeLabel(run({ policy: 'manual', source: 'manual' }))).toBeNull();
    expect(formatRoutingBadgeLabel(run({ source: 'mention' }))).toBeNull();
  });

  it('names the agent that takes a short break or does not start', () => {
    expect(describeNotReady({ agent: 'grok', why: 'rest' })).toBe('Grok takes a short break');
    expect(describeNotReady({ agent: 'codex', why: 'missing' })).toBe('ChatGPT is not set up on your Mac');
  });
});
