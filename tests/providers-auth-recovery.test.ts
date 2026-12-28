import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProviderCircuitBreaker,
  type CircuitStateStore,
} from '../src/server/adapters/circuit-breaker.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import { loadConfig } from '../src/server/config.js';
import type { ProviderCircuitRecord } from '../src/server/db/repo.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import { ERROR_CODES, getActionHint } from '../src/shared/errors.js';
import type {
  AdapterEvent,
  MessageRecord,
  ProviderHealth,
  ProviderId,
  RouteDecision,
  RunRecord,
  ThreadRecord,
} from '../src/shared/types.js';

function memoryStore(): CircuitStateStore {
  const rows = new Map<ProviderId, ProviderCircuitRecord>();
  return {
    getCircuitState: (id) => rows.get(id),
    upsertCircuitState: (record) => {
      const row = { updatedAt: Date.now(), ...record } as ProviderCircuitRecord;
      rows.set(record.provider, row);
      return row;
    },
  };
}

const USER = { userInitiated: true };

describe('circuit breaker while a login is expired', () => {
  function expired(): ProviderCircuitBreaker {
    const cb = new ProviderCircuitBreaker(memoryStore());
    cb.recordFailure('claude', ERROR_CODES.CLI_AUTH_EXPIRED);
    return cb;
  }

  it('lets one user-initiated turn through and closes on success', () => {
    const cb = expired();
    expect(cb.canExecute('claude')).toMatchObject({ allowed: false, state: 'open_auth' });

    expect(cb.canExecute('claude', undefined, USER)).toMatchObject({ allowed: true, state: 'open_auth' });
    expect(cb.canExecute('claude', undefined, USER)).toMatchObject({ allowed: false, state: 'open_auth' });
    expect(cb.canExecute('claude')).toMatchObject({ allowed: false, state: 'open_auth' });
    expect(cb.peekStatus('claude')).toMatchObject({ allowed: false, state: 'open_auth' });

    cb.recordSuccess('claude');
    expect(cb.canExecute('claude')).toMatchObject({ allowed: true, state: 'closed' });
  });

  it('stays open after another sign-in failure, and allows a later attempt', () => {
    const cb = expired();
    cb.canExecute('claude', undefined, USER);
    cb.recordFailure('claude', ERROR_CODES.CLI_AUTH_EXPIRED);
    expect(cb.canExecute('claude')).toMatchObject({ allowed: false, state: 'open_auth' });
    expect(cb.canExecute('claude', undefined, USER).allowed).toBe(true);
  });

  it('does not turn into a timed cooldown when the attempt fails for another reason', () => {
    const cb = expired();
    for (let i = 0; i < 4; i += 1) {
      expect(cb.canExecute('claude', undefined, USER).allowed).toBe(true);
      cb.recordFailure('claude', ERROR_CODES.CLI_TIMEOUT_WALL);
    }
    expect(cb.getState('claude')).toMatchObject({
      state: 'open_auth',
      lastErrorCode: ERROR_CODES.CLI_AUTH_EXPIRED,
    });
  });

  it('moves to the quota state when the login works but the allowance is used up', () => {
    const cb = expired();
    cb.canExecute('claude', undefined, USER);
    cb.recordFailure('claude', ERROR_CODES.CLI_SUBSCRIPTION_CAP);
    expect(cb.getState('claude').state).toBe('open_quota');
    expect(cb.canExecute('claude', undefined, USER).allowed).toBe(false);
  });

  it('leaves quota and infrastructure pauses in force for user-initiated turns', () => {
    const cb = new ProviderCircuitBreaker(memoryStore());
    for (let i = 0; i < 3; i += 1) cb.recordFailure('grok', ERROR_CODES.CLI_TIMEOUT_WALL);
    expect(cb.canExecute('grok', undefined, USER)).toMatchObject({ allowed: false, state: 'open_infra' });
  });
});

describe('adapter registry while a login is expired', () => {
  function setup(env: Record<string, string> = {}) {
    const config = loadConfig(
      { AI_COLLAB_DEFAULT_TRANSPORT: 'cli', ...env },
      { envFilePath: null, baseEnv: {} },
    );
    const cli = new MockProviderAdapter({ id: 'claude', delayMs: 0, supportsImages: false });
    Object.defineProperty(cli, 'transport', { value: 'cli-oneshot' });
    const api = new MockProviderAdapter({ id: 'claude', delayMs: 0, customResponse: 'from the API' });
    const registry = new AdapterRegistry({
      config,
      circuitStore: memoryStore(),
      primaryOverrides: { claude: cli },
      apiFallbackOverrides: { claude: env.AUTO_API_FALLBACK === 'true' ? api : null },
    });
    registry.getCircuitBreaker().recordFailure('claude', ERROR_CODES.CLI_AUTH_EXPIRED);
    const turn = async (
      opts: { userInitiated?: boolean; image?: boolean } = {},
    ): Promise<AdapterEvent[]> => {
      const events: AdapterEvent[] = [];
      for await (const ev of registry.streamTurn({
        ...(opts.userInitiated ? USER : {}),
        request: {
          runId: 'r',
          threadId: 't',
          provider: 'claude',
          systemPrompt: '',
          prompt: 'hi',
          quality: 'fast',
          signal: new AbortController().signal,
          ...(opts.image
            ? {
                attachments: [
                  { id: 'a', filename: 'a.png', mimeType: 'image/png', dataBase64: '' },
                ] as never,
              }
            : {}),
        },
      })) {
        events.push(ev);
      }
      return events;
    };
    return { cli, registry, turn };
  }
  const last = (events: AdapterEvent[]) => events.at(-1);

  it('runs the CLI again for a user-initiated turn only', async () => {
    const { registry, turn } = setup();
    expect(last(await turn())).toMatchObject({ type: 'error', code: ERROR_CODES.CLI_AUTH_EXPIRED });
    expect(last(await turn({ userInitiated: true }))).toMatchObject({ type: 'done' });
    expect(registry.getCircuitBreaker().getState('claude').state).toBe('closed');
  });

  it('frees the attempt when the turn is refused before the CLI starts', async () => {
    const { turn } = setup();
    expect(last(await turn({ userInitiated: true, image: true }))).toMatchObject({
      code: ERROR_CODES.PROVIDER_UNAVAILABLE,
    });
    expect(last(await turn({ userInitiated: true }))).toMatchObject({ type: 'done' });
  });

  it('still falls back to the API when that is switched on and the login is still expired', async () => {
    const { cli, registry, turn } = setup({ AUTO_API_FALLBACK: 'true' });
    cli.setFaultOptions({ failWithCode: ERROR_CODES.CLI_AUTH_EXPIRED });
    expect(last(await turn({ userInitiated: true }))).toMatchObject({
      type: 'done',
      fullText: 'from the API',
    });
    expect(registry.getCircuitBreaker().getState('claude').state).toBe('open_auth');
  });
});

describe('recovering a provider after logging in again', () => {
  const tempDirs: string[] = [];
  let server: RunningServer | null = null;

  afterEach(async () => {
    await server?.shutdown();
    server = null;
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function boot(): Promise<RunningServer> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-auth-recovery-'));
    tempDirs.push(root);
    const mock = { delayMs: 1, chunkSize: 64 };
    server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: path.join(root, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
        AI_COLLAB_DEV_NO_AUTH: 'true',
        LOG_LEVEL: 'error',
        CAFFEINATE_MODE: 'off',
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      skipPidLock: true,
      skipCaffeinate: true,
      skipStartupQr: true,
      skipSignalHandlers: true,
      pushSender: async () => {},
      mockOptions: { antigravity: mock, claude: mock, grok: mock },
    });
    return server;
  }

  const adapterOf = (id: ProviderId) => server!.adapters.getAdapter(id) as MockProviderAdapter;
  const circuitOf = (id: ProviderId) => server!.adapters.peekCircuit(id).state;
  const setLogin = (id: ProviderId, ok: boolean) =>
    adapterOf(id).setFaultOptions({ failWithCode: ok ? null : ERROR_CODES.CLI_AUTH_EXPIRED });

  function countCalls(id: ProviderId): () => number {
    const adapter = adapterOf(id);
    const original = adapter.streamTurn.bind(adapter);
    let calls = 0;
    adapter.streamTurn = async function* (req) {
      calls += 1;
      yield* original(req);
    };
    return () => calls;
  }

  async function post<T>(reqPath: string, body: unknown = {}): Promise<{ status: number; body: T }> {
    const res = await fetch(`${server!.baseUrl}${reqPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as T };
  }

  async function newThread(): Promise<ThreadRecord> {
    return (await post<{ thread: ThreadRecord }>('/api/threads', { title: 'Recovery' })).body.thread;
  }

  async function run(threadId: string, body: Record<string, unknown>) {
    const res = await post<{ run: RunRecord }>(`/api/threads/${threadId}/runs`, body);
    if (res.status === 202) await server!.engine.waitForRun(res.body.run.id);
    return res;
  }

  const replies = (runId: string): MessageRecord[] =>
    server!.repo.listMessagesByRun(runId).filter((m) => m.role === 'assistant');

  async function settled(messageId: string): Promise<MessageRecord> {
    for (let i = 0; i < 200; i += 1) {
      const msg = server!.repo.getMessage(messageId)!;
      if (msg.status !== 'streaming') return msg;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Message did not settle');
  }

  const statusEvents = (threadId: string): ProviderHealth[] =>
    server!.repo
      .getEventsAfter(threadId, 0)
      .filter((e) => e.type === 'provider.status')
      .map((e) => (e.payload as { health: ProviderHealth }).health);

  /** Runs one direct turn whose login has expired, leaving the provider paused. */
  async function expireLogin(id: ProviderId): Promise<{ thread: ThreadRecord; failed: MessageRecord }> {
    const thread = await newThread();
    setLogin(id, false);
    const res = await run(thread.id, { content: 'First question', mode: 'parallel', selectedAgents: [id] });
    expect(res.status).toBe(202);
    const [failed] = replies(res.body.run.id);
    expect(failed).toMatchObject({ status: 'error', errorCode: ERROR_CODES.CLI_AUTH_EXPIRED });
    expect(circuitOf(id)).toBe('open_auth');
    return { thread, failed: failed! };
  }

  it('Retry reaches the CLI, stays paused while logged out, and recovers once logged in', async () => {
    await boot();
    const { failed } = await expireLogin('claude');
    const calls = countCalls('claude');

    const stillOut = await post<{ message: MessageRecord }>(`/api/messages/${failed.id}/retry`);
    expect(await settled(stillOut.body.message.id)).toMatchObject({ status: 'error' });
    expect(calls()).toBe(1);
    expect(circuitOf('claude')).toBe('open_auth');

    setLogin('claude', true);
    const retried = await post<{ message: MessageRecord }>(`/api/messages/${failed.id}/retry`);
    expect(await settled(retried.body.message.id)).toMatchObject({ status: 'completed' });
    expect(calls()).toBe(2);
    expect(circuitOf('claude')).toBe('closed');
  });

  it('tells open clients when the login expires and when it works again', async () => {
    await boot();
    const { thread, failed } = await expireLogin('claude');
    setLogin('claude', true);
    const retried = await post<{ message: MessageRecord }>(`/api/messages/${failed.id}/retry`);
    await settled(retried.body.message.id);
    await vi.waitFor(() =>
      expect(statusEvents(thread.id)).toMatchObject([
        { provider: 'claude', ready: false, authStatus: 'expired' },
        { provider: 'claude', ready: true, authStatus: 'ok' },
      ]),
    );
  });

  it('finishes the reply without waiting for the health check behind that notice', async () => {
    await boot();
    const { thread, failed } = await expireLogin('claude');
    await vi.waitFor(() => expect(statusEvents(thread.id)).toHaveLength(1));
    setLogin('claude', true);
    const health = await server!.adapters.getHealth('claude');
    let finishCheck = (): void => {};
    const check = new Promise<void>((resolve) => {
      finishCheck = resolve;
    });
    vi.spyOn(server!.adapters, 'getHealth').mockImplementation(async () => {
      await check;
      return { ...health, ready: true, authStatus: 'ok' };
    });

    try {
      const retried = await post<{ message: MessageRecord }>(`/api/messages/${failed.id}/retry`);
      expect(await settled(retried.body.message.id)).toMatchObject({ status: 'completed' });
      // The end of the run may already follow the end of the reply.
      const latest = server!.repo.getEventsAfter(thread.id, 0).slice(-2).map((e) => e.type);
      expect(latest).toContain('message.done');
      expect(statusEvents(thread.id)).toHaveLength(1);
    } finally {
      finishCheck();
    }
    await vi.waitFor(() => expect(statusEvents(thread.id)).toHaveLength(2));
  });

  it('a new prompt sent only to that provider is let through, by selection or by @mention', async () => {
    await boot();
    for (const body of [
      { content: 'Are you back?', mode: 'parallel', selectedAgents: ['claude'] },
      { content: '@claude are you back?', routing: 'auto' },
    ]) {
      const { thread } = await expireLogin('claude');
      setLogin('claude', true);
      const res = await run(thread.id, body);
      expect(res.status).toBe(202);
      expect(replies(res.body.run.id)).toMatchObject([{ agentId: 'claude', status: 'completed' }]);
      expect(circuitOf('claude')).toBe('closed');
    }
  });

  it('works when it is the only provider connected', async () => {
    await boot();
    for (const id of ['antigravity', 'grok', 'codex'] as const) {
      adapterOf(id).setFaultOptions({ ready: false, authStatus: 'missing' });
    }
    const { thread } = await expireLogin('claude');
    const auto = await run(thread.id, { content: 'Hello again', routing: 'auto' });
    expect(auto.status).toBe(422);

    setLogin('claude', true);
    const direct = await run(thread.id, { content: 'Hello', mode: 'parallel', selectedAgents: ['claude'] });
    expect(direct.status).toBe(202);
    expect(replies(direct.body.run.id)).toMatchObject([{ status: 'completed' }]);
  });

  it('a direct prompt uses only one attempt per run', async () => {
    await boot();
    const { thread } = await expireLogin('claude');
    const calls = countCalls('claude');
    const res = await run(thread.id, { content: 'Hi', mode: 'parallel', selectedAgents: ['claude'] });
    expect(res.status).toBe(202);
    expect(replies(res.body.run.id)).toMatchObject([{ errorCode: ERROR_CODES.CLI_AUTH_EXPIRED }]);
    expect(calls()).toBe(1);
    expect(circuitOf('claude')).toBe('open_auth');
  });

  it('a run whose login expires part-way does not try the provider again', async () => {
    await boot();
    setLogin('claude', false);
    const calls = countCalls('claude');
    const thread = await newThread();
    const res = await run(thread.id, {
      content: 'Plan this, then do it',
      mode: 'collaborate',
      selectedAgents: ['claude'],
    });
    expect(res.status).toBe(202);
    expect(replies(res.body.run.id)).toMatchObject([
      { kind: 'team_plan', errorCode: ERROR_CODES.CLI_AUTH_EXPIRED },
      { kind: 'reply', errorCode: ERROR_CODES.CLI_AUTH_EXPIRED },
    ]);
    expect(calls()).toBe(1);
  });

  it('automatic routing and team runs keep skipping it', async () => {
    await boot();
    const { thread } = await expireLogin('claude');
    const calls = countCalls('claude');
    setLogin('claude', true);

    const auto = await run(thread.id, { content: 'Refactor this TypeScript function', routing: 'auto' });
    expect(auto.status).toBe(202);
    expect((auto.body.run.configSnapshot.routing as RouteDecision).agents).not.toContain('claude');

    const team = await run(thread.id, {
      content: 'Compare notes',
      mode: 'parallel',
      selectedAgents: ['claude', 'grok'],
    });
    expect(team.body.run.selectedAgents).toEqual(['grok']);
    const all = await run(thread.id, { content: '@all compare notes', routing: 'auto' });
    expect(all.body.run.selectedAgents).not.toContain('claude');
    const solo = await run(thread.id, {
      content: 'Work on this together',
      mode: 'collaborate',
      selectedAgents: ['claude'],
    });
    expect(solo.status).toBe(422);

    expect(calls()).toBe(0);
    expect(circuitOf('claude')).toBe('open_auth');
  });

  it('asking the missing agent and retrying a relay step count as user attempts', async () => {
    await boot();
    const thread = await newThread();
    const first = await run(thread.id, { content: 'Hello', mode: 'parallel', selectedAgents: ['grok'] });
    await expireLogin('claude');
    setLogin('claude', true);
    const added = await post<{ message: MessageRecord }>(
      `/api/runs/${first.body.run.id}/add-agent`,
      { agentId: 'claude' },
    );
    expect(added.status).toBeLessThan(300);
    expect(await settled(added.body.message.id)).toMatchObject({ status: 'completed' });

    setLogin('claude', false);
    const relay = await post<{ run: RunRecord }>(`/api/threads/${thread.id}/runs`, {
      content: 'Draft then critique',
      mode: 'relay',
      selectedAgents: ['grok', 'claude'],
      relayConfig: [
        { agentId: 'grok', role: 'Draft' },
        { agentId: 'claude', role: 'Critique' },
      ],
    });
    const relayId = relay.body.run.id;
    for (let i = 0; i < 200 && server!.repo.getRun(relayId)!.status !== 'paused_on_error'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(circuitOf('claude')).toBe('open_auth');
    setLogin('claude', true);
    await server!.engine.resumeRelay(relayId, 'retry');
    await server!.engine.waitForRun(relayId);
    expect(server!.repo.getRun(relayId)!.status).toBe('completed');
    expect(circuitOf('claude')).toBe('closed');
  });

  it('the reset route puts the provider back in use', async () => {
    await boot();
    await expireLogin('claude');
    const res = await post<{ ok: boolean; health: ProviderHealth }>('/api/providers/claude/reset');
    expect(res.body).toMatchObject({ ok: true, health: { ready: true, circuitState: 'closed' } });
  });
});

describe('login instructions', () => {
  it('name commands that exist for each CLI', () => {
    const hint = (id: ProviderId) => getActionHint(ERROR_CODES.CLI_AUTH_EXPIRED, id);
    expect(hint('claude')).toContain('`claude auth login`');
    expect(hint('grok')).toContain('`npm run grok:login`');
    expect(hint('antigravity')).toContain('`agy login`');
  });
});
