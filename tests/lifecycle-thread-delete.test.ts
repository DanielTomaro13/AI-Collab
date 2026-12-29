import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  MessageRecord,
  ProviderId,
  RunMode,
  RunRecord,
  ThreadRecord,
} from '../src/shared/types.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { startServer, type RunningServer } from '../src/server/index.js';

const PROVIDERS: ProviderId[] = ['claude', 'grok', 'antigravity'];
const MODES: RunMode[] = ['parallel', 'council', 'relay', 'collaborate'];
const TITLE_MAX_OUTPUT_TOKENS = 40;
const SUMMARY_MAX_OUTPUT_TOKENS = 1500;

interface TrackedTurn {
  req: AdapterTurnRequest;
  finished: boolean;
}

/** Mock adapter that records its turns and can ignore the abort signal for chosen threads. */
class TrackedAdapter extends MockProviderAdapter {
  readonly turns: TrackedTurn[] = [];
  readonly stuckThreads = new Set<string>();
  private readonly releases: Array<() => void> = [];

  constructor(id: ProviderId, delayMs: number) {
    super({ id, delayMs, chunkSize: 24 });
  }

  releaseStuckTurns(): void {
    for (const release of this.releases.splice(0)) release();
  }

  override async *streamTurn(req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void> {
    const turn: TrackedTurn = { req, finished: false };
    this.turns.push(turn);
    try {
      if (this.stuckThreads.has(req.threadId)) {
        yield { type: 'init', provider: this.id, transport: 'mock', model: 'stuck' };
        yield { type: 'text_delta', text: 'early text ' };
        await new Promise<void>((resolve) => this.releases.push(resolve));
        yield { type: 'thinking_delta', text: 'late thinking' };
        yield { type: 'text_delta', text: 'late text' };
        yield { type: 'done', fullText: 'early text late text', thinking: 'late thinking', durationMs: 1 };
        return;
      }
      yield* super.streamTurn(req);
    } finally {
      turn.finished = true;
    }
  }
}

interface Harness {
  server: RunningServer;
  adapters: Record<ProviderId, TrackedAdapter>;
  dataDir: string;
}

let tmpRoot = '';
let harness: Harness | null = null;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-lifecycle-'));
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  if (harness) {
    for (const adapter of Object.values(harness.adapters)) adapter.releaseStuckTurns();
    await harness.server.shutdown();
    harness = null;
  }
  process.off('unhandledRejection', onUnhandled);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function boot(delayMs = 15, env: Record<string, string> = {}): Promise<Harness> {
  const dataDir = path.join(tmpRoot, 'data');
  const adapters = {
    claude: new TrackedAdapter('claude', delayMs),
    grok: new TrackedAdapter('grok', delayMs),
    antigravity: new TrackedAdapter('antigravity', delayMs),
    codex: new TrackedAdapter('codex', delayMs),
  };
  const server = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: dataDir,
      AI_COLLAB_SANDBOX_DIR: path.join(tmpRoot, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      AI_COLLAB_DEV_NO_AUTH: 'true',
      LOG_LEVEL: 'warn',
      MAX_CONCURRENT_CHILDREN: '32',
      MAX_CONCURRENT_PER_PROVIDER: '16',
      ...env,
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
    primaryAdapterOverrides: adapters,
  });
  harness = { server, adapters, dataDir };
  return harness;
}

async function api<T>(
  reqPath: string,
  method = 'GET',
  body?: Record<string, unknown>,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${harness!.server.baseUrl}${reqPath}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
  });
  return { status: res.status, body: (await res.json()) as T };
}

async function createThread(title: string | null = 'Lifecycle Thread'): Promise<string> {
  const res = await api<{ thread: ThreadRecord }>('/api/threads', 'POST', title ? { title } : {});
  expect(res.status).toBe(201);
  return res.body.thread.id;
}

async function startRun(
  threadId: string,
  mode: RunMode,
  agents: ProviderId[] = PROVIDERS,
  content = 'Compare two ways to store small config files.',
): Promise<string> {
  const res = await api<{ run: RunRecord }>(`/api/threads/${threadId}/runs`, 'POST', {
    content,
    mode,
    routing: 'manual',
    selectedAgents: agents,
  });
  expect(res.status).toBe(202);
  return res.body.run.id;
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function assistantMessages(threadId: string): MessageRecord[] {
  return harness!.server.repo.listMessages(threadId).filter((m) => m.role === 'assistant');
}

function waitForPartialText(threadId: string): Promise<void> {
  return waitFor('partial text', () =>
    assistantMessages(threadId).some((m) => m.status === 'streaming' && m.content.length > 0),
  );
}

function turnsFor(threadId: string): TrackedTurn[] {
  return Object.values(harness!.adapters).flatMap((a) =>
    a.turns.filter((t) => t.req.threadId === threadId),
  );
}

async function timedDelete(threadId: string): Promise<{ status: number; ms: number }> {
  const started = Date.now();
  const { status } = await api(`/api/threads/${threadId}`, 'DELETE');
  return { status, ms: Date.now() - started };
}

/** Lets every timer and microtask that a stopped run could still own run out. */
async function settle(): Promise<void> {
  await harness!.server.engine.waitForIdle();
  await new Promise((resolve) => setTimeout(resolve, 150));
}

function loggedProblems(): string[] {
  const file = path.join(harness!.dataDir, 'logs', 'server.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

function expectNoTrace(threadId: string): void {
  const { repo } = harness!.server;
  expect(repo.getThread(threadId)).toBeUndefined();
  expect(repo.listRuns(threadId)).toEqual([]);
  expect(repo.listMessages(threadId)).toEqual([]);
  expect(repo.getEventsAfter(threadId, 0)).toEqual([]);
}

describe('deleting a thread that is still working', () => {
  it.each(MODES)('stops a %s run first and leaves a run in another thread untouched', async (mode) => {
    const { server } = await boot();
    const doomed = await createThread();
    const other = await createThread();
    const doomedRun = await startRun(doomed, mode);
    const otherRun = await startRun(other, 'council');
    await waitForPartialText(doomed);

    const { status, ms } = await timedDelete(doomed);

    expect(status).toBe(200);
    expect(ms).toBeLessThan(2000);
    expect(server.engine.getActiveRunIds()).not.toContain(doomedRun);
    expect(turnsFor(doomed).every((t) => t.finished && t.req.signal.aborted)).toBe(true);
    expect((await api(`/api/threads/${doomed}`)).status).toBe(404);

    await server.engine.waitForRun(otherRun);
    await settle();
    expect(server.repo.getRun(otherRun)?.status).toBe('completed');
    expect(assistantMessages(other).every((m) => m.status === 'completed')).toBe(true);
    expectNoTrace(doomed);
    expect(unhandled).toEqual([]);
    expect(loggedProblems()).toEqual([]);
  });

  it('stops a card retry first', async () => {
    const { server } = await boot();
    const doomed = await createThread();
    await server.engine.waitForRun(await startRun(doomed, 'parallel', ['claude', 'grok']));
    const card = assistantMessages(doomed)[0]!;

    const retried = await api<{ message: MessageRecord }>(`/api/messages/${card.id}/retry`, 'POST', {});
    expect(retried.status).toBe(202);
    await waitForPartialText(doomed);

    const { status, ms } = await timedDelete(doomed);
    expect(status).toBe(200);
    expect(ms).toBeLessThan(2000);
    expect(turnsFor(doomed).at(-1)?.finished).toBe(true);
    expect(turnsFor(doomed).filter((t) => t.req.signal.aborted)).toHaveLength(1);

    await settle();
    expectNoTrace(doomed);
    expect(unhandled).toEqual([]);
    expect(loggedProblems()).toEqual([]);
  });

  it('stops an added agent first', async () => {
    const { server } = await boot();
    const doomed = await createThread();
    const runId = await startRun(doomed, 'parallel', ['claude']);
    await server.engine.waitForRun(runId);

    const added = await api(`/api/runs/${runId}/add-agent`, 'POST', { agentId: 'grok' });
    expect(added.status).toBe(202);
    await waitForPartialText(doomed);

    const { status, ms } = await timedDelete(doomed);
    expect(status).toBe(200);
    expect(ms).toBeLessThan(2000);
    const grokTurn = harness!.adapters.grok.turns.at(-1)!;
    expect(grokTurn.finished && grokTurn.req.signal.aborted).toBe(true);

    await settle();
    expectNoTrace(doomed);
    expect(unhandled).toEqual([]);
    expect(loggedProblems()).toEqual([]);
  });

  it('stops automatic title generation first', async () => {
    await boot(40);
    const doomed = await createThread(null);
    await startRun(doomed, 'parallel', ['claude']);
    const isTitle = (t: TrackedTurn): boolean => t.req.maxOutputTokens === TITLE_MAX_OUTPUT_TOKENS;
    await waitFor('title generation', () => turnsFor(doomed).some(isTitle));

    expect((await timedDelete(doomed)).status).toBe(200);
    const title = turnsFor(doomed).find(isTitle)!;
    expect(title.finished && title.req.signal.aborted).toBe(true);

    await settle();
    expectNoTrace(doomed);
    expect(unhandled).toEqual([]);
    expect(loggedProblems()).toEqual([]);
  });

  it('stops history compaction first', async () => {
    const { server } = await boot(15, { CONTEXT_BUDGET_TOKENS: '1000' });
    const doomed = await createThread();
    const longPrompt = `Summarize this. ${'The cache key includes the locale. '.repeat(60)}`;
    const isSummary = (t: TrackedTurn): boolean =>
      t.req.maxOutputTokens === SUMMARY_MAX_OUTPUT_TOKENS;
    for (let turn = 0; turn < 6 && !turnsFor(doomed).some(isSummary); turn += 1) {
      await server.engine.waitForRun(await startRun(doomed, 'parallel', ['claude'], longPrompt));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const summary = turnsFor(doomed).find(isSummary)!;
    expect(summary.finished).toBe(false);

    expect((await timedDelete(doomed)).status).toBe(200);
    expect(summary.finished && summary.req.signal.aborted).toBe(true);

    await settle();
    expectNoTrace(doomed);
    expect(unhandled).toEqual([]);
    expect(loggedProblems()).toEqual([]);
  });

  it('gives overlapping DELETEs the same answer and a later one 404', async () => {
    const { server, adapters } = await boot();
    const doomed = await createThread();
    adapters.claude.stuckThreads.add(doomed);
    await startRun(doomed, 'council');
    await waitForPartialText(doomed);

    const first = timedDelete(doomed);
    await waitFor('stop signal', () => turnsFor(doomed).every((t) => t.req.signal.aborted));
    const second = timedDelete(doomed);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.repo.getThread(doomed)).toBeDefined();
    adapters.claude.releaseStuckTurns();
    expect([(await first).status, (await second).status]).toEqual([200, 200]);
    expect((await timedDelete(doomed)).status).toBe(404);

    const next = await createThread();
    const nextRun = await startRun(next, 'parallel', ['claude']);
    await server.engine.waitForRun(nextRun);
    await settle();
    expect(server.repo.getRun(nextRun)?.status).toBe('completed');
    expect(unhandled).toEqual([]);
    expect(loggedProblems()).toEqual([]);
  });

  it('begins nothing new in it', async () => {
    const { server, adapters } = await boot();
    const doomed = await createThread();
    adapters.claude.stuckThreads.add(doomed);
    await startRun(doomed, 'parallel', ['claude']);
    await waitForPartialText(doomed);
    // Once its running answer has ended, and before the conversation is gone.
    let late = 0;
    const engine = server.engine as unknown as { stopThreadWork(id: string): Promise<void> };
    const stopThreadWork = engine.stopThreadWork.bind(engine);
    engine.stopThreadWork = async (id) => {
      adapters.claude.releaseStuckTurns();
      await stopThreadWork(id);
      adapters.claude.stuckThreads.clear();
      expect(server.repo.threadExists(id)).toBe(true);
      const body = { content: 'One more.', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'] };
      late = (await api(`/api/threads/${id}/runs`, 'POST', body)).status;
    };

    expect((await timedDelete(doomed)).status).toBe(200);
    expect(late).toBe(404);
    await settle();
    expect(turnsFor(doomed)).toHaveLength(1);
    expectNoTrace(doomed);
    expect(unhandled).toEqual([]);
  });

  it('deletes a paused relay', async () => {
    const { server } = await boot(2);
    const doomed = await createThread();
    harness!.adapters.grok.setFaultOptions({ failWithCode: 'CLI_CRASH' });
    const runId = await startRun(doomed, 'relay', ['claude', 'grok']);
    await waitFor('paused relay', () => server.repo.getRun(runId)?.status === 'paused_on_error');

    expect((await timedDelete(doomed)).status).toBe(200);
    expect((await api(`/api/runs/${runId}/relay-resume`, 'POST', { action: 'retry' })).status).toBe(404);
    await settle();
    expectNoTrace(doomed);
    expect(unhandled).toEqual([]);
  });

  it('returns within its time limit when a provider ignores the stop, and drops its late output', async () => {
    const { server, adapters } = await boot(15);
    const doomed = await Promise.all([...MODES, 'retry', 'add-agent'].map(() => createThread()));
    const [retryThread, addThread] = [doomed[4]!, doomed[5]!];
    const retryRun = await startRun(retryThread, 'parallel', ['claude']);
    const addRun = await startRun(addThread, 'parallel', ['claude']);
    await Promise.all([server.engine.waitForRun(retryRun), server.engine.waitForRun(addRun)]);

    for (const adapter of Object.values(adapters)) {
      for (const id of doomed) adapter.stuckThreads.add(id);
    }
    for (const [i, mode] of MODES.entries()) await startRun(doomed[i]!, mode);
    const card = assistantMessages(retryThread)[0]!;
    expect((await api(`/api/messages/${card.id}/retry`, 'POST', {})).status).toBe(202);
    expect((await api(`/api/runs/${addRun}/add-agent`, 'POST', { agentId: 'grok' })).status).toBe(202);
    for (const id of doomed) await waitForPartialText(id);

    const other = await createThread();
    const otherRun = await startRun(other, 'collaborate');
    const deletions = await Promise.all(doomed.map(timedDelete));

    for (const { status, ms } of deletions) {
      expect(status).toBe(200);
      expect(ms).toBeLessThan(5500);
    }
    expect(doomed.flatMap(turnsFor).some((t) => !t.finished)).toBe(true);

    for (const adapter of Object.values(adapters)) adapter.releaseStuckTurns();
    await server.engine.waitForRun(otherRun);
    await settle();
    expect(server.repo.getRun(otherRun)?.status).toBe('completed');
    expect(server.engine.getActiveRunIds()).toEqual([]);
    for (const id of doomed) expectNoTrace(id);
    expect(unhandled).toEqual([]);
    expect(loggedProblems()).toEqual([]);
  });

  it('answers 404 when the thread is deleted while its next run is still being routed', async () => {
    const { server } = await boot(300);
    const doomed = await createThread();
    const pending = api<{ error: { code: string } }>(`/api/threads/${doomed}/runs`, 'POST', {
      content:
        'Consider several competing constraints in this proposal carefully before choosing a path.',
      routing: 'auto',
    });
    await waitFor('router call', () => turnsFor(doomed).length > 0);

    expect((await timedDelete(doomed)).status).toBe(200);
    const res = await pending;
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    await settle();
    expect(server.engine.getActiveRunIds()).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('completes a DELETE that overlaps server shutdown', async () => {
    const { server, adapters, dataDir } = await boot();
    const before = await createThread();
    const during = await createThread();
    const kept = await createThread();
    // This run outlives the shutdown wait and finishes against a closed database.
    adapters.claude.stuckThreads.add(kept);
    for (const id of [before, during, kept]) await startRun(id, 'council');
    for (const id of [before, during, kept]) await waitForPartialText(id);

    const deleteBefore = timedDelete(before);
    await waitFor('stop signal', () => turnsFor(before).some((t) => t.req.signal.aborted));
    const stopping = server.shutdown();
    const deleteDuring = server.engine.deleteThread(during);

    expect((await deleteBefore).status).toBe(200);
    expect(await deleteDuring).toBe(true);
    await stopping;
    expect(server.db.isClosed).toBe(true);
    for (const adapter of Object.values(adapters)) adapter.releaseStuckTurns();
    await server.engine.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.engine.getActiveRunIds()).toEqual([]);
    expect(loggedProblems()).toEqual([]);
    harness = null;

    const db = new DbClient(path.join(dataDir, 'ai-collab.db'));
    try {
      const repo = new Repository(db);
      expect(repo.getThread(before)).toBeUndefined();
      expect(repo.getThread(during)).toBeUndefined();
      expect(repo.getThread(kept)).toBeDefined();
    } finally {
      db.close();
    }
    expect(unhandled).toEqual([]);
  });
});
