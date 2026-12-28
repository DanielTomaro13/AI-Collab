import { afterEach, describe, expect, it } from 'vitest';
import {
  ProviderCircuitBreaker,
  type CircuitStateStore,
} from '../src/server/adapters/circuit-breaker.js';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import type { ProviderCircuitRecord } from '../src/server/db/repo.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { ProviderHealth, ProviderId } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';

/** What the app knows about an agent at its limit, and what it does with that. */

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const HOUR = 3_600_000;

function atLimit(t: Engine, agent: ProviderId, resetsAtMs: number): void {
  (t.server.adapters.getAdapter(agent) as MockProviderAdapter).setFaultOptions({
    failWithCode: ERROR_CODES.CLI_SUBSCRIPTION_CAP,
    resetsAtMs,
  });
}

const ask = (t: Engine, agent: ProviderId) => t.start(t.thread().id, 'parallel', { selectedAgents: [agent] });

function memoryStore(): CircuitStateStore {
  const rows = new Map<ProviderId, ProviderCircuitRecord>();
  return {
    getCircuitState: (id) => rows.get(id),
    upsertCircuitState: (record) => {
      const row = { updatedAt: 0, ...record } as ProviderCircuitRecord;
      rows.set(record.provider, row);
      return row;
    },
  };
}

describe('a limit that was found while an older answer was still being written', () => {
  it('stays known when the older answer is finished', async () => {
    const t = await bootEngine();
    let finishOlder = () => {};
    t.h.during = () => new Promise<void>((resolve) => (finishOlder = resolve));
    const older = await ask(t, 'claude');
    await t.waitFor(() => t.messages(older.id, 'reply')[0]?.content, 'the first words');
    t.h.during = undefined;

    const resetsAtMs = Date.now() + 2 * HOUR;
    atLimit(t, 'claude', resetsAtMs);
    expect((await t.finish((await ask(t, 'claude')).id)).errorCode).toBe('CLI_SUBSCRIPTION_CAP');
    finishOlder();
    expect((await t.finish(older.id)).status).toBe('completed');

    expect(await t.server.adapters.getHealth('claude')).toMatchObject({
      ready: false,
      circuitState: 'open_quota',
      resetsAtMs,
    });
    const next = await t.start(t.thread().id, 'parallel', { mode: undefined, routing: 'auto', selectedAgents: undefined, content: 'Fix this TypeScript function' });
    expect((await t.finish(next.id)).selectedAgents).not.toContain('claude');
  });

  it('stays known when the older turn fails, and until it resets', () => {
    let now = 1_000;
    const cb = new ProviderCircuitBreaker(memoryStore(), { now: () => now });
    const olderStartedAt = now;
    now += 10;
    cb.recordFailure('claude', ERROR_CODES.CLI_SUBSCRIPTION_CAP, { resetsAtMs: 9_000 });
    now += 10;
    cb.recordFailure('claude', ERROR_CODES.CLI_TIMEOUT_WALL);
    cb.recordSuccess('claude', undefined, { startedAt: olderStartedAt });
    expect(cb.getState('claude')).toMatchObject({ state: 'open_quota', resetsAtMs: 9_000 });

    now = 9_000;
    expect(cb.canExecute('claude').allowed).toBe(true);
    cb.recordSuccess('claude', undefined, { startedAt: now });
    expect(cb.getState('claude')).toMatchObject({ state: 'closed', resetsAtMs: null });
  });

  it('does not bring back an agent whose login expired meanwhile', () => {
    let now = 1_000;
    const cb = new ProviderCircuitBreaker(memoryStore(), { now: () => now });
    now += 10;
    cb.recordFailure('grok', ERROR_CODES.CLI_AUTH_EXPIRED);
    cb.recordSuccess('grok', undefined, { startedAt: 1_000 });
    expect(cb.getState('grok').state).toBe('open_auth');
    now += 10;
    cb.recordSuccess('grok', undefined, { startedAt: now });
    expect(cb.getState('grok').state).toBe('closed');
  });
});

describe('what an open page hears about an agent that has to rest', () => {
  const heard = (t: Engine, runId: string) =>
    t.events(runId, 'provider.status').flatMap((e) => (e.payload.health as ProviderHealth | undefined) ?? []);

  it('is the reset time, as soon as the limit is reached', async () => {
    const t = await bootEngine();
    const resetsAtMs = Date.now() + 2 * HOUR;
    atLimit(t, 'claude', resetsAtMs);
    const run = await t.finish((await ask(t, 'claude')).id);
    await t.server.engine.waitForIdle();
    expect(heard(t, run.id)).toMatchObject([{ provider: 'claude', ready: false, resetsAtMs }]);
  });

  it('is nothing as long as nothing changes, and that it rests after several failures', async () => {
    const t = await bootEngine();
    t.h.fail = () => true;
    const heardOf = [];
    for (let i = 0; i < 3; i += 1) {
      const run = await t.finish((await ask(t, 'grok')).id);
      await t.server.engine.waitForIdle();
      heardOf.push(heard(t, run.id).map((h) => h.circuitState));
    }
    expect(heardOf).toEqual([[], [], ['open_infra']]);
  });
});
