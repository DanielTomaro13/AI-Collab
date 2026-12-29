import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../src/shared/errors.js';
import type {
  MessageRecord,
  ProviderId,
  RoundKind,
  RunRecord,
  RunRoundRecord,
  ThreadRecord,
  ThreadSSEEvent,
} from '../src/shared/types.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { HookRegistry } from '../src/server/hooks/registry.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import { createLogger } from '../src/server/logger.js';
import { TraceStore } from '../src/server/observability/trace.js';
import { OrchestrationEngine } from '../src/server/orchestrator/engine.js';
import { ThreadEventBus } from '../src/server/orchestrator/event-bus.js';
import { WebPushService } from '../src/server/push/web-push.js';
import { createApp } from '../src/server/routes/app.js';

// =============================================================================
// SSE Client Helper (real HTTP streaming over 127.0.0.1:0)
// =============================================================================

interface RawSSEMessage {
  id?: string;
  event?: string;
  data: string;
  parsed?: ThreadSSEEvent;
}

interface SSEClientHandle {
  readonly events: RawSSEMessage[];
  waitFor(
    predicate: (msg: RawSSEMessage, all: RawSSEMessage[]) => boolean,
    timeoutMs?: number,
  ): Promise<RawSSEMessage>;
  close(): void;
  readonly done: Promise<void>;
}

async function openSSE(
  url: string,
  headers: Record<string, string> = {},
): Promise<SSEClientHandle> {
  const controller = new AbortController();
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'text/event-stream',
      ...headers,
    },
    signal: controller.signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(`SSE connect failed: HTTP ${res.status}`);
  }

  const events: RawSSEMessage[] = [];
  const waiters: Array<{
    predicate: (msg: RawSSEMessage, all: RawSSEMessage[]) => boolean;
    resolve: (msg: RawSSEMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const notifyWaiters = (msg: RawSSEMessage): void => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (w.predicate(msg, events)) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(msg);
      }
    }
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const done = (async () => {
    try {
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });

        let splitIdx: number;
        while ((splitIdx = buffer.indexOf('\n\n')) !== -1) {
          const rawBlock = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);

          const lines = rawBlock.split(/\r?\n/);
          let id: string | undefined;
          let eventName: string | undefined;
          const dataLines: string[] = [];

          for (const line of lines) {
            if (!line || line.startsWith(':')) continue;
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            const val = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
            if (field === 'id') id = val;
            else if (field === 'event') eventName = val;
            else if (field === 'data') dataLines.push(val);
          }

          if (dataLines.length === 0) continue;
          const data = dataLines.join('\n');
          if (eventName === 'heartbeat') continue;

          let parsed: ThreadSSEEvent | undefined;
          try {
            parsed = JSON.parse(data) as ThreadSSEEvent;
          } catch {
            // Non-JSON payload
          }

          const msg: RawSSEMessage = { id, event: eventName, data, parsed };
          events.push(msg);
          notifyWaiters(msg);
        }
      }
    } catch {
      // Expected on abort/close
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
      for (const w of waiters.splice(0, waiters.length)) {
        clearTimeout(w.timer);
        w.reject(new Error('SSE stream closed before expected event arrived.'));
      }
    }
  })();

  return {
    events,
    waitFor(predicate, timeoutMs = 10_000) {
      const existing = events.find((ev) => predicate(ev, events));
      if (existing) return Promise.resolve(existing);

      return new Promise<RawSSEMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for SSE event. Received types: [${events
                .map((e) => e.event ?? e.parsed?.type ?? 'unknown')
                .join(', ')}]`,
            ),
          );
        }, timeoutMs);

        waiters.push({ predicate, resolve, reject, timer });
      });
    },
    close() {
      controller.abort();
      void reader.cancel().catch(() => {});
    },
    done,
  };
}

// =============================================================================
// JSON Fetch Helper
// =============================================================================

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  reqPath: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers = new Headers(init.headers);
  const method = (init.method ?? 'GET').toUpperCase();
  if (
    (method === 'POST' || method === 'PATCH' || method === 'PUT') &&
    !headers.has('content-type')
  ) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${baseUrl}${reqPath}`, {
    ...init,
    headers,
  });
  const text = await res.text();
  const body = (text.trim().length > 0 ? JSON.parse(text) : {}) as T;
  return { status: res.status, body, headers: res.headers };
}

// =============================================================================
// Test Suite (Layer 4)
// =============================================================================

describe('Layer 4: API, SSE, Shortcuts & Concurrency Integration', () => {
  let tmpRoot: string;
  let server: RunningServer;
  let agyAdapter: MockProviderAdapter;
  let claudeAdapter: MockProviderAdapter;
  let grokAdapter: MockProviderAdapter;

  // Dynamic per-test phase fault predicate and synthesis prompt capture
  let adapterFaultPredicate:
    | ((ctx: {
        runId: string;
        roundKind?: RoundKind;
        provider: ProviderId;
      }) => { code: string; message: string; retryable?: boolean } | null)
    | null = null;
  let capturedSynthesisPrompts: Array<{ runId: string; prompt: string; moderator: ProviderId }> =
    [];

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-l4-'));
    const dataDir = path.join(tmpRoot, 'data');
    const sandboxDir = path.join(tmpRoot, 'sandbox');

    server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: dataDir,
        AI_COLLAB_SANDBOX_DIR: sandboxDir,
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
      mockOptions: {
        antigravity: { delayMs: 4, chunkSize: 36 },
        claude: { delayMs: 4, chunkSize: 36 },
        grok: { delayMs: 4, chunkSize: 36 },
        codex: { ready: false },
      },
    });

    agyAdapter = server.adapters.getAdapter('antigravity') as MockProviderAdapter;
    claudeAdapter = server.adapters.getAdapter('claude') as MockProviderAdapter;
    grokAdapter = server.adapters.getAdapter('grok') as MockProviderAdapter;

    // Install deterministic phase-fault and synthesis-capture hooks
    server.hooks.onBeforeAdapterCall('test-phase-faults', (ctx) => {
      if (!adapterFaultPredicate) return { action: 'allow' };
      const fault = adapterFaultPredicate({
        runId: ctx.runId,
        roundKind: ctx.roundKind,
        provider: ctx.provider,
      });
      if (fault) {
        return {
          action: 'veto',
          code: fault.code,
          message: fault.message,
          retryable: fault.retryable ?? false,
        };
      }
      return { action: 'allow' };
    });

    server.hooks.onBeforeSynthesis('test-capture-synthesis', (ctx) => {
      capturedSynthesisPrompts.push({
        runId: ctx.runId,
        prompt: ctx.prompt ?? '',
        moderator: ctx.moderator,
      });
      return { action: 'allow' };
    });
  });

  beforeEach(() => {
    adapterFaultPredicate = null;
    capturedSynthesisPrompts = [];
    for (const adapter of [agyAdapter, claudeAdapter, grokAdapter]) {
      adapter.clearFaultOptions();
      adapter.setFaultOptions({ delayMs: 4, chunkSize: 36 });
    }
    for (const id of ['antigravity', 'claude', 'grok'] as const) {
      server.adapters.resetCircuit(id);
    }
  });

  afterEach(async () => {
    adapterFaultPredicate = null;
    await server.engine.waitForIdle();
  });

  afterAll(async () => {
    await server.shutdown();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  async function createThread(body: Record<string, unknown> = {}): Promise<ThreadRecord> {
    const res = await apiJson<{ thread: ThreadRecord }>(server.baseUrl, '/api/threads', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    return res.body.thread;
  }

  async function getThreadSnapshot(threadId: string) {
    const res = await apiJson<{
      thread: ThreadRecord;
      runs: RunRecord[];
      rounds: RunRoundRecord[];
      messages: MessageRecord[];
      latestSeq: number;
    }>(server.baseUrl, `/api/threads/${threadId}`);
    expect(res.status).toBe(200);
    return res.body;
  }

  // ---------------------------------------------------------------------------
  // 1. SSE Last-Event-ID disconnect & replay + sync_required pruned floor
  // ---------------------------------------------------------------------------

  it('replays SSE events across mid-stream disconnect using Last-Event-ID with 0 gaps and 0 duplicates', async () => {
    // Slow down chunk streaming so client 1 disconnects genuinely mid-stream
    agyAdapter.setFaultOptions({ delayMs: 14, chunkSize: 12 });
    claudeAdapter.setFaultOptions({ delayMs: 14, chunkSize: 12 });

    const thread = await createThread({
      title: 'SSE Replay Test',
      defaultAgents: ['antigravity', 'claude'],
      defaultMode: 'parallel',
    });

    const client1 = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

    const startRes = await apiJson<{ run: RunRecord }>(
      server.baseUrl,
      `/api/threads/${thread.id}/runs`,
      {
        method: 'POST',
        body: JSON.stringify({
          content: 'Compare WAL checkpoint strategies in SQLite.',
          selectedAgents: ['antigravity', 'claude'],
          mode: 'parallel',
        }),
      },
    );
    expect(startRes.status).toBe(202);
    const runId = startRes.body.run.id;

    // Wait for at least 2 message.delta events mid-stream, then disconnect client 1
    await client1.waitFor(
      (_ev, all) => all.filter((e) => e.parsed?.type === 'message.delta').length >= 2,
    );
    const client1Snapshot = [...client1.events];
    const lastId = client1Snapshot[client1Snapshot.length - 1]?.id;
    expect(lastId).toBeDefined();
    client1.close();
    await client1.done;

    // Reconnect client 2 with Last-Event-ID and read until run.completed
    const client2 = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`, {
      'Last-Event-ID': lastId!,
    });

    const completedFrame = await client2.waitFor(
      (ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId,
    );
    const completedSeq = completedFrame.parsed!.seq;
    client2.close();
    await client2.done;

    const combined = [...client1Snapshot, ...client2.events].filter(
      (ev) => ev.parsed && ev.parsed.seq <= completedSeq,
    );
    const receivedSeqs = combined.map((ev) => ev.parsed!.seq);

    // 0 duplicates & strictly increasing
    expect(new Set(receivedSeqs).size).toBe(receivedSeqs.length);
    for (let i = 1; i < receivedSeqs.length; i++) {
      expect(receivedSeqs[i]!).toBeGreaterThan(receivedSeqs[i - 1]!);
    }

    // 0 gaps compared to persisted SQLite run_events up through run.completed
    const persistedSeqs = server.repo
      .getEventsAfter(thread.id, 0, 10_000)
      .filter((ev) => ev.seq <= completedSeq)
      .map((ev) => ev.seq);

    expect(receivedSeqs).toEqual(persistedSeqs);
    expect(client2.events.length).toBeGreaterThan(0);
  });

  it('emits sync_required when Last-Event-ID is below the pruned min_retained_seq floor', async () => {
    const thread = await createThread({ title: 'Pruned Floor Test' });

    const published: ThreadSSEEvent[] = [];
    for (let i = 0; i < 6; i++) {
      published.push(
        server.eventBus.publish({
          threadId: thread.id,
          type: 'run.notice',
          payload: { index: i },
        }),
      );
    }

    const staleSeq = published[0]!.seq;
    const prunedFloor = published[5]!.seq;

    // Of a conversation that was not read, the last one would stay.
    server.repo.markRead(thread.id);
    // Prune all 6 events, setting thread_event_floor.min_retained_seq = prunedFloor
    const pruneRes = server.repo.pruneOldEvents(Date.now() + 60_000);
    expect(pruneRes.deletedCount).toBeGreaterThanOrEqual(6);
    expect(server.repo.getMinRetainedSeq(thread.id)).toBe(prunedFloor);

    // Append one fresh event after pruning
    const fresh = server.eventBus.publish({
      threadId: thread.id,
      type: 'run.notice',
      payload: { index: 99 },
    });

    const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`, {
      'Last-Event-ID': String(staleSeq),
    });

    const syncFrame = await sse.waitFor((ev) => ev.event === 'sync_required');
    sse.close();
    await sse.done;

    expect(syncFrame.parsed?.type).toBe('sync_required');
    expect(syncFrame.parsed?.payload.reason).toBe('events_pruned');
    expect(syncFrame.parsed?.payload.afterSeq).toBe(staleSeq);
    expect(syncFrame.parsed?.payload.minRetainedSeq).toBe(prunedFloor);
    expect(syncFrame.parsed?.payload.latestSeq).toBe(fresh.seq);
  });

  it('tells pages that still show a deleted conversation to load it again', async () => {
    const thread = await createThread({ title: 'Deleted elsewhere' });
    const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);
    const deleted = await apiJson(server.baseUrl, `/api/threads/${thread.id}`, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    await sse.waitFor((ev) => ev.event === 'sync_required');
    sse.close();
    await sse.done;
    const gone = await apiJson(server.baseUrl, `/api/threads/${thread.id}`, { method: 'HEAD' });
    expect(gone.status).toBe(404);
  });

  // ---------------------------------------------------------------------------
  // 2. Multi-subscriber SSE fan-out & slow-consumer eviction
  // ---------------------------------------------------------------------------

  it('fans out SSE events to multiple subscribers and evicts slow consumers without stalling healthy subscribers', async () => {
    // Part A: Multi-subscriber HTTP fan-out on the main server
    const thread = await createThread({
      title: 'Fan-out Test',
      defaultAgents: ['antigravity', 'claude'],
      defaultMode: 'parallel',
    });

    const subA = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);
    const subB = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

    const startRes = await apiJson<{ run: RunRecord }>(
      server.baseUrl,
      `/api/threads/${thread.id}/runs`,
      {
        method: 'POST',
        body: JSON.stringify({
          content: 'Fan out this parallel turn.',
          selectedAgents: ['antigravity', 'claude'],
          mode: 'parallel',
        }),
      },
    );
    expect(startRes.status).toBe(202);
    const runId = startRes.body.run.id;

    const [doneA, doneB] = await Promise.all([
      subA.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId),
      subB.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId),
    ]);
    subA.close();
    subB.close();
    await Promise.all([subA.done, subB.done]);

    const seqsA = subA.events
      .filter((e) => e.parsed && e.parsed.seq <= doneA.parsed!.seq)
      .map((e) => e.parsed!.seq);
    const seqsB = subB.events
      .filter((e) => e.parsed && e.parsed.seq <= doneB.parsed!.seq)
      .map((e) => e.parsed!.seq);
    expect(seqsA).toEqual(seqsB);
    expect(seqsA.length).toBeGreaterThanOrEqual(5);

    // Part B: Slow-consumer eviction on a real Hono HTTP server with bounded queue
    const subTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-l4-evict-'));
    const cfg = loadConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: path.join(subTmp, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(subTmp, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
        AI_COLLAB_DEV_NO_AUTH: 'true',
        LOG_LEVEL: 'error',
      },
      { envFilePath: null, baseEnv: {} },
    );
    fs.mkdirSync(cfg.paths.dataDir, { recursive: true });
    const db = new DbClient(cfg.paths.dbPath);
    const repo = new Repository(db);
    const logger = createLogger('error');
    const boundedBus = new ThreadEventBus(repo, { maxQueueSize: 8, logger });
    const adapters = new AdapterRegistry({ config: cfg, circuitStore: repo, logger });
    const hooks = new HookRegistry();
    const traceStore = new TraceStore({ dataDir: cfg.dataDir });
    const pushService = new WebPushService({
      config: cfg,
      repo,
      logger,
      disableDiskVapid: true,
      sender: async () => {},
    });
    const engine = new OrchestrationEngine({
      config: cfg,
      repo,
      adapters,
      eventBus: boundedBus,
      hooks,
      traceStore,
      logger,
    });

    let port = 0;
    const { app, closeAllStreams } = createApp({
      config: cfg,
      repo,
      adapters,
      eventBus: boundedBus,
      engine,
      traceStore,
      pushService,
      logger,
      getBoundPort: () => port,
    });

    const httpSrv = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
        port = info.port;
        resolve(s);
      });
    });

    try {
      const evictThread = repo.createThread({ title: 'Slow Consumer Isolation' });

      // Attach a slow consumer whose handler never resolves
      let slowEvicted = false;
      let slowDelivered = 0;
      boundedBus.subscribe(
        evictThread.id,
        0,
        () => {
          slowDelivered += 1;
          return new Promise<void>(() => {});
        },
        () => {
          slowEvicted = true;
        },
      );

      // Attach a healthy HTTP SSE client to the same thread
      const healthySse = await openSSE(`http://127.0.0.1:${port}/api/threads/${evictThread.id}/events`);
      expect(boundedBus.getSubscriberCount(evictThread.id)).toBe(2);

      // Publish 20 events across async ticks so the healthy HTTP subscriber drains normally
      // while the stalled slow consumer overflows maxQueueSize (8) and gets evicted.
      const totalEvents = 20;
      for (let i = 1; i <= totalEvents; i++) {
        boundedBus.publish({
          threadId: evictThread.id,
          type: 'run.notice',
          payload: { index: i },
        });
        await new Promise((r) => setTimeout(r, 2));
      }

      // Slow consumer must be evicted without stalling the healthy HTTP SSE subscriber
      expect(slowEvicted).toBe(true);
      expect(slowDelivered).toBe(1);
      expect(boundedBus.getSubscriberCount(evictThread.id)).toBe(1);

      await healthySse.waitFor((ev) => ev.parsed?.payload.index === totalEvents, 5_000);
      expect(healthySse.events.map((e) => e.parsed?.payload.index)).toEqual(
        Array.from({ length: totalEvents }, (_, idx) => idx + 1),
      );

      healthySse.close();
      await healthySse.done;
    } finally {
      closeAllStreams();
      boundedBus.dispose();
      await adapters.dispose();
      await new Promise<void>((resolve) => {
        httpSrv.close(() => resolve());
        if ('closeAllConnections' in httpSrv && typeof httpSrv.closeAllConnections === 'function') {
          httpSrv.closeAllConnections();
        }
      });
      db.close();
      fs.rmSync(subTmp, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 3. SSE disconnect != cancel vs POST /api/runs/:id/stop preserves partial text
  // ---------------------------------------------------------------------------

  it('does NOT abort running orchestration when SSE disconnects, while POST /api/runs/:id/stop aborts and preserves partial text', async () => {
    // Part A: SSE disconnect does NOT cancel the run
    agyAdapter.setFaultOptions({ delayMs: 20, chunkSize: 16 });
    claudeAdapter.setFaultOptions({ delayMs: 20, chunkSize: 16 });

    const threadA = await createThread({ title: 'Disconnect Does Not Cancel' });
    const sseA = await openSSE(`${server.baseUrl}/api/threads/${threadA.id}/events`);

    const runARes = await apiJson<{ run: RunRecord }>(
      server.baseUrl,
      `/api/threads/${threadA.id}/runs`,
      {
        method: 'POST',
        body: JSON.stringify({
          content: 'Finish cleanly even if my phone drops SSE.',
          selectedAgents: ['antigravity', 'claude'],
          mode: 'parallel',
        }),
      },
    );
    expect(runARes.status).toBe(202);
    const runAId = runARes.body.run.id;

    // Wait for streaming to begin, then abruptly disconnect SSE
    await sseA.waitFor((ev) => ev.parsed?.type === 'message.delta');
    sseA.close();
    await sseA.done;

    // Orchestration must finish cleanly in the background
    await server.engine.waitForRun(runAId);
    const snapA = await getThreadSnapshot(threadA.id);
    const finishedA = snapA.runs.find((r) => r.id === runAId);
    expect(finishedA?.status).toBe('completed');
    const repliesA = snapA.messages.filter((m) => m.runId === runAId && m.role === 'assistant');
    expect(repliesA).toHaveLength(2);
    for (const msg of repliesA) {
      expect(msg.status).toBe('completed');
      expect(msg.content.length).toBeGreaterThan(40);
    }

    // Part B: Explicit POST /api/runs/:id/stop aborts and preserves partial text
    agyAdapter.setFaultOptions({ delayMs: 35, chunkSize: 8 });
    claudeAdapter.setFaultOptions({ delayMs: 35, chunkSize: 8 });

    const threadB = await createThread({ title: 'Explicit Stop Preserves Partial' });
    const sseB = await openSSE(`${server.baseUrl}/api/threads/${threadB.id}/events`);

    const runBRes = await apiJson<{ run: RunRecord }>(
      server.baseUrl,
      `/api/threads/${threadB.id}/runs`,
      {
        method: 'POST',
        body: JSON.stringify({
          content: 'Stream slowly so we can stop mid-flight.',
          selectedAgents: ['antigravity', 'claude'],
          mode: 'parallel',
        }),
      },
    );
    expect(runBRes.status).toBe(202);
    const runBId = runBRes.body.run.id;

    // Wait until partial chunks have actually streamed and flushed
    await sseB.waitFor((ev) => ev.parsed?.type === 'message.delta' && ev.parsed.runId === runBId);

    const stopRes = await apiJson<{ ok: boolean; run: RunRecord }>(
      server.baseUrl,
      `/api/runs/${runBId}/stop`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: 'user_stop_test' }),
      },
    );
    expect(stopRes.status).toBe(200);
    expect(stopRes.body.ok).toBe(true);
    expect(stopRes.body.run.status).toBe('aborted');

    sseB.close();
    await sseB.done;

    const snapB = await getThreadSnapshot(threadB.id);
    const abortedRun = snapB.runs.find((r) => r.id === runBId);
    expect(abortedRun?.status).toBe('aborted');

    const assistantMsgsB = snapB.messages.filter(
      (m) => m.runId === runBId && m.role === 'assistant',
    );
    expect(assistantMsgsB.length).toBe(2);
    expect(assistantMsgsB.some((m) => m.status === 'aborted' && m.content.length > 0)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 4. Idempotency-Key double-POST dedupe & 409 Conflict active-run lock
  // ---------------------------------------------------------------------------

  it('deduplicates double-POST with Idempotency-Key and rejects concurrent second run with 409 Conflict { activeRunId }', async () => {
    agyAdapter.setFaultOptions({ delayMs: 40, chunkSize: 10 });
    claudeAdapter.setFaultOptions({ delayMs: 40, chunkSize: 10 });

    const thread = await createThread({ title: 'Idempotency & Conflict Lock' });
    const idempotencyKey = crypto.randomUUID();

    // Concurrent double-POST with identical Idempotency-Key
    const [res1, res2] = await Promise.all([
      apiJson<{ run: RunRecord; deduplicated: boolean }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify({
            content: 'Deduplicate this 5G double-tap.',
            selectedAgents: ['antigravity', 'claude'],
            mode: 'parallel',
          }),
        },
      ),
      apiJson<{ run: RunRecord; deduplicated: boolean }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify({
            content: 'Deduplicate this 5G double-tap.',
            selectedAgents: ['antigravity', 'claude'],
            mode: 'parallel',
          }),
        },
      ),
    ]);

    expect(res1.status).toBe(202);
    expect(res2.status).toBe(202);
    expect(res1.body.run.id).toBe(res2.body.run.id);
    expect([res1.body.deduplicated, res2.body.deduplicated].sort()).toEqual([false, true]);

    const activeRunId = res1.body.run.id;

    // Concurrent second POST with a different key on the same thread must return 409 Conflict
    const conflictRes = await apiJson<{
      activeRunId: string;
      error: { code: string; message: string };
    }>(server.baseUrl, `/api/threads/${thread.id}/runs`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'different-key-002' },
      body: JSON.stringify({
        content: 'Second overlapping prompt from another device.',
        selectedAgents: ['antigravity'],
        mode: 'parallel',
      }),
    });

    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.activeRunId).toBe(activeRunId);
    expect(conflictRes.body.error.code).toBe(ERROR_CODES.RUN_CONFLICT);

    await server.engine.waitForRun(activeRunId);

    // Ensure zero duplicate runs or dangling user messages were left behind
    const snap = await getThreadSnapshot(thread.id);
    expect(snap.runs).toHaveLength(1);
    expect(snap.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // 5. POST /api/shortcuts/ask <200ms fire-and-forget + background execution
  // ---------------------------------------------------------------------------

  it('handles POST /api/shortcuts/ask with 202 in <200ms and executes the run in background', async () => {
    // Slow down mock streaming so background execution takes well over 250ms
    claudeAdapter.setFaultOptions({ delayMs: 35, chunkSize: 12 });
    grokAdapter.setFaultOptions({ delayMs: 35, chunkSize: 12 });

    const tokenRes = await apiJson<{ token: string }>(server.baseUrl, '/api/tokens', {
      method: 'POST',
      body: JSON.stringify({
        label: 'iOS Action Button',
        scopes: ['shortcuts:ask'],
      }),
    });
    expect(tokenRes.status).toBe(201);
    const bearerToken = tokenRes.body.token;

    const startMs = performance.now();
    const askRes = await apiJson<{ threadId: string; runId: string; url: string }>(
      server.baseUrl,
      '/api/shortcuts/ask',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearerToken}`,
        },
        body: JSON.stringify({
          prompt: 'Summarize our offline-first PWA sync checklist.',
          agents: ['claude', 'grok'],
          mode: 'parallel',
          title: 'Walking Note',
        }),
      },
    );
    const elapsedMs = performance.now() - startMs;

    expect(askRes.status).toBe(202);
    expect(elapsedMs).toBeLessThan(200);
    expect(askRes.body.threadId).toBeTruthy();
    expect(askRes.body.runId).toBeTruthy();
    expect(askRes.body.url).toContain(`/t/${encodeURIComponent(askRes.body.threadId)}`);

    // Wait for background run to finish and verify outputs persisted
    await server.engine.waitForRun(askRes.body.runId);
    const snap = await getThreadSnapshot(askRes.body.threadId);
    const run = snap.runs.find((r) => r.id === askRes.body.runId);
    expect(run?.status).toBe('completed');
    const assistants = snap.messages.filter(
      (m) => m.runId === askRes.body.runId && m.role === 'assistant',
    );
    expect(assistants.map((m) => m.agentId).sort()).toEqual(['claude', 'grok']);
    expect(assistants.every((m) => m.status === 'completed' && m.content.length > 20)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 6. Full Council Partial-Failure Matrix & Interactive Controls
  // ---------------------------------------------------------------------------

  describe('Council partial-failure matrix & controls', () => {
    it('3->2 R1 failure emits run.degraded and proceeds through R2 and Synthesis', async () => {
      grokAdapter.setFaultOptions({
        delayMs: 3,
        failWithCode: ERROR_CODES.CLI_EXIT_NONZERO,
        failMessage: 'Simulated Grok R1 crash',
      });

      const thread = await createThread({
        title: 'Council 3->2',
        defaultMode: 'council',
        defaultAgents: ['antigravity', 'claude', 'grok'],
      });
      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Evaluate SQLite WAL vs Postgres for local-first desktop apps.',
            mode: 'council',
            selectedAgents: ['antigravity', 'claude', 'grok'],
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const degradedEvents = sse.events.filter((e) => e.parsed?.type === 'run.degraded');
      expect(degradedEvents.length).toBeGreaterThanOrEqual(1);
      expect(degradedEvents[0]?.parsed?.payload.reason).toBe('agent_degraded');
      expect(degradedEvents[0]?.parsed?.payload.failedAgents).toEqual(['grok']);

      const snap = await getThreadSnapshot(thread.id);
      const run = snap.runs.find((r) => r.id === runId)!;
      expect(run.status).toBe('completed_degraded');

      const roundKinds = snap.rounds.filter((r) => r.runId === runId).map((r) => r.roundKind);
      expect(roundKinds).toEqual(['independent', 'critique', 'synthesis']);

      const critiques = snap.messages.filter((m) => m.runId === runId && m.kind === 'critique');
      expect(critiques.map((m) => m.agentId).sort()).toEqual(['antigravity', 'claude']);

      const synthesis = snap.messages.find((m) => m.runId === runId && m.kind === 'synthesis');
      expect(synthesis?.status).toBe('completed');
    });

    it('2->1 R1 failure auto-downgrades to completed_degraded without running R2 or Synthesis', async () => {
      claudeAdapter.setFaultOptions({
        delayMs: 3,
        failWithCode: ERROR_CODES.CLI_EXIT_NONZERO,
        failMessage: 'Simulated Claude R1 failure',
      });

      const thread = await createThread({
        title: 'Council 2->1',
        defaultMode: 'council',
        defaultAgents: ['antigravity', 'claude'],
      });
      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Should we use SSE or WebSockets for single-direction streaming?',
            mode: 'council',
            selectedAgents: ['antigravity', 'claude'],
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const degraded = sse.events.find((e) => e.parsed?.type === 'run.degraded');
      expect(degraded?.parsed?.payload.reason).toBe('insufficient_peers_for_council');

      const snap = await getThreadSnapshot(thread.id);
      const run = snap.runs.find((r) => r.id === runId)!;
      expect(run.status).toBe('completed_degraded');

      const roundKinds = snap.rounds.filter((r) => r.runId === runId).map((r) => r.roundKind);
      expect(roundKinds).toEqual(['independent']);

      const agyReply = snap.messages.find(
        (m) => m.runId === runId && m.agentId === 'antigravity' && m.kind === 'reply',
      );
      expect(agyReply?.status).toBe('completed');
    });

    it('R2 failure proceeds to Synthesis noting the missing critique', async () => {
      const thread = await createThread({
        title: 'Council R2 Failure',
        defaultMode: 'council',
        defaultAgents: ['antigravity', 'claude', 'grok'],
      });

      // Fail Grok ONLY during Round 2 critique
      adapterFaultPredicate = (ctx) => {
        if (ctx.roundKind === 'critique' && ctx.provider === 'grok') {
          return {
            code: ERROR_CODES.CLI_EXIT_NONZERO,
            message: 'Simulated Grok R2 critique failure',
            retryable: false,
          };
        }
        return null;
      };

      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Compare Seatbelt targeted-deny vs default-deny on macOS.',
            mode: 'council',
            selectedAgents: ['antigravity', 'claude', 'grok'],
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const r2Degraded = sse.events.find(
        (e) =>
          e.parsed?.type === 'run.degraded' && e.parsed.payload.reason === 'r2_partial_failure',
      );
      expect(r2Degraded).toBeDefined();
      expect(r2Degraded?.parsed?.payload.failedAgents).toEqual(['grok']);

      // Synthesis prompt must explicitly report the missing critique in critique_tally
      const synthCapture = capturedSynthesisPrompts.find((c) => c.runId === runId);
      expect(synthCapture).toBeDefined();
      expect(synthCapture!.prompt).toContain('Missing R2 Critiques (failed/aborted): grok');

      const snap = await getThreadSnapshot(thread.id);
      const run = snap.runs.find((r) => r.id === runId)!;
      expect(run.status).toBe('completed_degraded');
      const synthesis = snap.messages.find(
        (m) => m.runId === runId && m.kind === 'synthesis' && m.status === 'completed',
      );
      expect(synthesis).toBeDefined();
    });

    it('falls back automatically to next healthy participant when Moderator fails in Synthesis', async () => {
      const thread = await createThread({
        title: 'Moderator Fallback',
        defaultMode: 'council',
        defaultAgents: ['antigravity', 'claude', 'grok'],
        councilConfig: { moderator: 'claude' },
      });

      // Fail explicit moderator `claude` ONLY during synthesis
      adapterFaultPredicate = (ctx) => {
        if (ctx.roundKind === 'synthesis' && ctx.provider === 'claude') {
          return {
            code: ERROR_CODES.CLI_AUTH_EXPIRED,
            message: 'Simulated moderator failure during synthesis',
            retryable: false,
          };
        }
        return null;
      };

      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Design a resilient retry policy for mobile PWA push notifications.',
            mode: 'council',
            selectedAgents: ['antigravity', 'claude', 'grok'],
            councilConfig: { moderator: 'claude' },
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const fallbackEvent = sse.events.find(
        (e) =>
          e.parsed?.type === 'run.degraded' && e.parsed.payload.reason === 'moderator_fallback',
      );
      expect(fallbackEvent).toBeDefined();
      expect(fallbackEvent?.parsed?.payload.failedModerator).toBe('claude');
      expect(['antigravity', 'grok']).toContain(fallbackEvent?.parsed?.payload.fallbackModerator);
      expect(String(fallbackEvent?.parsed?.payload.badge)).toContain('(fallback)');

      const snap = await getThreadSnapshot(thread.id);
      const run = snap.runs.find((r) => r.id === runId)!;
      expect(run.status).toBe('completed_degraded');

      const completedSynth = snap.messages.find(
        (m) => m.runId === runId && m.kind === 'synthesis' && m.status === 'completed',
      );
      expect(completedSynth).toBeDefined();
      expect(completedSynth!.agentId).not.toBe('claude');
      expect(completedSynth!.stepRoleLabel).toContain('(fallback)');
    });

    it('promotes late steer submitted after R1 finishes (never drops) and returns appliedTo', async () => {
      // Slightly slower R2/Synthesis so we deterministically interject during R2 after R1 finishes
      agyAdapter.setFaultOptions({ delayMs: 18, chunkSize: 28 });
      claudeAdapter.setFaultOptions({ delayMs: 18, chunkSize: 28 });

      const thread = await createThread({
        title: 'Late Steer Promotion',
        defaultMode: 'council',
        defaultAgents: ['antigravity', 'claude'],
      });
      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Design a safe schema migration rollout.',
            mode: 'council',
            selectedAgents: ['antigravity', 'claude'],
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      // Wait until Round 2 (critique) has started — R1 is already finished!
      await sse.waitFor(
        (ev) =>
          ev.parsed?.type === 'round.started' &&
          ev.parsed.runId === runId &&
          (ev.parsed.payload.round as RunRoundRecord | undefined)?.roundKind === 'critique',
      );

      const steerRes = await apiJson<{ ok: boolean; appliedTo: string; message: MessageRecord }>(
        server.baseUrl,
        `/api/runs/${runId}/interject`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Prioritize zero-downtime backward compatibility.',
            mode: 'steer',
          }),
        },
      );
      expect(steerRes.status).toBe(202);
      expect(steerRes.body.ok).toBe(true);
      expect(['synthesis', 'next_round']).toContain(steerRes.body.appliedTo);
      expect(steerRes.body.appliedTo).toBe('synthesis');

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const steerApplied = sse.events.find(
        (e) =>
          e.parsed?.type === 'steer.applied' && e.parsed.payload.appliedTo === 'synthesis',
      );
      expect(steerApplied).toBeDefined();

      const synthCapture = capturedSynthesisPrompts.find((c) => c.runId === runId);
      expect(synthCapture?.prompt).toMatch(/<user_steer nonce="[a-f0-9]{32}">/);
      expect(synthCapture?.prompt).toContain('Prioritize zero-downtime backward compatibility.');

      // A steer sent even after completion promotes cleanly to `next_round`
      const postSteerRes = await apiJson<{ ok: boolean; appliedTo: string }>(
        server.baseUrl,
        `/api/runs/${runId}/interject`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Include rollback metrics in the next round.',
            mode: 'steer',
          }),
        },
      );
      expect(postSteerRes.status).toBe(202);
      expect(postSteerRes.body.appliedTo).toBe('next_round');

      const nextRoundRes = await apiJson<{ ok: boolean; run: RunRecord }>(
        server.baseUrl,
        `/api/runs/${runId}/round`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      expect(nextRoundRes.status).toBe(202);
      await server.engine.waitForRun(runId);

      const nextRoundSynth = [...capturedSynthesisPrompts]
        .reverse()
        .find((c) => c.runId === runId);
      expect(nextRoundSynth?.prompt).toContain('Include rollback metrics in the next round.');
    });

    it('applies a mid-R1 Steer Gate interjection to Round 2 with appliedTo r2', async () => {
      agyAdapter.setFaultOptions({ delayMs: 25, chunkSize: 20 });
      claudeAdapter.setFaultOptions({ delayMs: 25, chunkSize: 20 });

      const thread = await createThread({
        title: 'Mid R1 Steer Gate',
        defaultMode: 'council',
        defaultAgents: ['antigravity', 'claude'],
      });
      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Design a bounded retry budget for mobile uploads.',
            mode: 'council',
            selectedAgents: ['antigravity', 'claude'],
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      await sse.waitFor(
        (ev) =>
          ev.parsed?.type === 'round.started' &&
          ev.parsed.runId === runId &&
          (ev.parsed.payload.round as RunRoundRecord | undefined)?.roundKind === 'independent',
      );

      const steerRes = await apiJson<{ ok: boolean; appliedTo: string }>(
        server.baseUrl,
        `/api/runs/${runId}/interject`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Keep the retry budget under 3 attempts.',
            mode: 'steer',
          }),
        },
      );
      expect(steerRes.status).toBe(202);
      expect(steerRes.body.appliedTo).toBe('r2');

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const steerApplied = sse.events.find(
        (e) => e.parsed?.type === 'steer.applied' && e.parsed.payload.appliedTo === 'r2',
      );
      expect(steerApplied).toBeDefined();
    });

    it('supports POST /api/runs/:id/proceed ("Proceed with 2") early escape hatch cleanly', async () => {
      // Antigravity & Claude finish fast; Grok stalls in R1
      agyAdapter.setFaultOptions({ delayMs: 2, chunkSize: 80 });
      claudeAdapter.setFaultOptions({ delayMs: 2, chunkSize: 80 });
      grokAdapter.setFaultOptions({ delayMs: 4000, chunkSize: 4 });

      const thread = await createThread({
        title: 'Proceed Early Escape Hatch',
        defaultMode: 'council',
        defaultAgents: ['antigravity', 'claude', 'grok'],
      });
      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Compare fast-fail vs retry queues on flaky cellular connections.',
            mode: 'council',
            selectedAgents: ['antigravity', 'claude', 'grok'],
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      // Wait until 2 R1 drafts finish while Grok is still streaming
      await sse.waitFor((_ev, all) => {
        const doneMsgs = all.filter(
          (e) =>
            e.parsed?.type === 'message.done' &&
            e.parsed.runId === runId &&
            (e.parsed.payload.message as MessageRecord | undefined)?.status === 'completed',
        );
        return doneMsgs.length >= 2;
      });

      const proceedRes = await apiJson<{
        ok: boolean;
        completedAgents: ProviderId[];
        skippedAgents: ProviderId[];
      }>(server.baseUrl, `/api/runs/${runId}/proceed`, {
        method: 'POST',
        body: JSON.stringify({}),
      });

      expect(proceedRes.status).toBe(200);
      expect(proceedRes.body.ok).toBe(true);
      expect(proceedRes.body.completedAgents.sort()).toEqual(['antigravity', 'claude']);
      expect(proceedRes.body.skippedAgents).toEqual(['grok']);

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const degraded = sse.events.find(
        (e) => e.parsed?.type === 'run.degraded' && e.parsed.payload.reason === 'proceed_early',
      );
      expect(degraded).toBeDefined();

      const snap = await getThreadSnapshot(thread.id);
      const run = snap.runs.find((r) => r.id === runId)!;
      expect(run.status).toBe('completed_degraded');

      const grokR1 = snap.messages.find(
        (m) => m.runId === runId && m.agentId === 'grok' && m.kind === 'reply',
      );
      expect(grokR1?.status).toBe('aborted');

      const synth = snap.messages.find(
        (m) => m.runId === runId && m.kind === 'synthesis' && m.status === 'completed',
      );
      expect(synth).toBeDefined();
    });

    it('supports POST /api/runs/:id/add-agent (+ Ask Missing) and POST /api/runs/:id/promote (Work It Out ->) end-to-end', async () => {
      const thread = await createThread({
        title: 'Add Missing & Promote',
        defaultMode: 'parallel',
        defaultAgents: ['antigravity', 'claude'],
      });

      // Step 1: Run a 2-agent parallel turn
      const parallelRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'How should we structure local-first state caching?',
            mode: 'parallel',
            selectedAgents: ['antigravity', 'claude'],
          }),
        },
      );
      expect(parallelRes.status).toBe(202);
      const parallelRunId = parallelRes.body.run.id;
      await server.engine.waitForRun(parallelRunId);

      // Step 2: + Ask Missing (grok)
      const addRes = await apiJson<{ ok: boolean; message: MessageRecord }>(
        server.baseUrl,
        `/api/runs/${parallelRunId}/add-agent`,
        {
          method: 'POST',
          body: JSON.stringify({ agentId: 'grok' }),
        },
      );
      expect(addRes.status).toBe(202);
      expect(addRes.body.ok).toBe(true);
      expect(addRes.body.message.agentId).toBe('grok');
      await server.engine.waitForIdle();

      const afterAdd = await getThreadSnapshot(thread.id);
      const parallelReplies = afterAdd.messages.filter(
        (m) => m.runId === parallelRunId && m.role === 'assistant' && m.status === 'completed',
      );
      expect(parallelReplies.map((m) => m.agentId).sort()).toEqual([
        'antigravity',
        'claude',
        'grok',
      ]);

      // Step 3: Work It Out -> promote completed parallel replies directly to Council R2 + Synthesis
      const promoteRes = await apiJson<{ ok: boolean; run: RunRecord }>(
        server.baseUrl,
        `/api/runs/${parallelRunId}/promote`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      );
      expect(promoteRes.status).toBe(202);
      expect(promoteRes.body.ok).toBe(true);
      const promotedRun = promoteRes.body.run;
      expect(promotedRun.mode).toBe('council');
      expect(promotedRun.forkedFromRunId).toBe(parallelRunId);
      expect(promotedRun.selectedAgents.sort()).toEqual(['antigravity', 'claude', 'grok']);

      await server.engine.waitForRun(promotedRun.id);

      const afterPromote = await getThreadSnapshot(thread.id);
      const finishedPromoted = afterPromote.runs.find((r) => r.id === promotedRun.id)!;
      expect(finishedPromoted.status).toBe('completed');

      // Zero wasted R1 calls: promoted run executes ONLY critique + synthesis rounds
      const promotedRoundKinds = afterPromote.rounds
        .filter((r) => r.runId === promotedRun.id)
        .map((r) => r.roundKind);
      expect(promotedRoundKinds).toEqual(['independent', 'critique', 'synthesis']);

      const promotedR1 = afterPromote.messages.filter(
        (m) => m.runId === promotedRun.id && m.kind === 'reply' && m.status === 'completed',
      );
      expect(promotedR1.map((m) => m.agentId).sort()).toEqual(['antigravity', 'claude', 'grok']);

      const synthMsg = afterPromote.messages.find(
        (m) => m.runId === promotedRun.id && m.kind === 'synthesis' && m.status === 'completed',
      );
      expect(synthMsg).toBeDefined();
      expect(synthMsg!.parsedVerdictJson).toBeTruthy();
    });

    it('resolves a Council Decision Card via POST /api/decisions/:msgId/resolve and emits decision.resolved', async () => {
      const thread = await createThread({
        title: 'Decision Card Resolution',
        defaultMode: 'council',
        defaultAgents: ['antigravity', 'claude', 'grok'],
      });

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Decide between modular monolith and microservices for v1.',
            mode: 'council',
            selectedAgents: ['antigravity', 'claude', 'grok'],
          }),
        },
      );
      expect(startRes.status).toBe(202);
      await server.engine.waitForRun(startRes.body.run.id);

      const snap = await getThreadSnapshot(thread.id);
      const synthMsg = snap.messages.find(
        (m) => m.runId === startRes.body.run.id && m.kind === 'synthesis',
      );
      expect(synthMsg).toBeDefined();
      expect(synthMsg!.parsedVerdictJson).toBeTruthy();

      const sse = await openSSE(
        `${server.baseUrl}/api/threads/${thread.id}/events?afterSeq=${snap.latestSeq}`,
      );

      const resolveRes = await apiJson<{
        ok: boolean;
        resolvedOptionId: string;
        decisionCard: { resolvedOptionId?: string; resolvedLabel?: string };
        run?: RunRecord;
      }>(server.baseUrl, `/api/decisions/${synthMsg!.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ optionId: 'adopt-recommended' }),
      });

      expect(resolveRes.status).toBe(200);
      expect(resolveRes.body.ok).toBe(true);
      expect(resolveRes.body.resolvedOptionId).toBe('adopt-recommended');
      expect(resolveRes.body.decisionCard.resolvedOptionId).toBe('adopt-recommended');

      const resolvedEvent = await sse.waitFor((ev) => ev.parsed?.type === 'decision.resolved');
      expect(resolvedEvent.parsed?.payload.messageId).toBe(synthMsg!.id);
      expect(resolvedEvent.parsed?.payload.optionId).toBe('adopt-recommended');

      sse.close();
      await sse.done;
      await server.engine.waitForIdle();

      const updatedSnap = await getThreadSnapshot(thread.id);
      const updatedSynth = updatedSnap.messages.find((m) => m.id === synthMsg!.id)!;
      const parsedVerdict = JSON.parse(updatedSynth.parsedVerdictJson!) as {
        decision_card?: { resolvedOptionId?: string };
      };
      expect(parsedVerdict.decision_card?.resolvedOptionId).toBe('adopt-recommended');
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Relay paused_on_error on Step 2 failure -> retry & skip resume paths
  // ---------------------------------------------------------------------------

  describe('Relay paused_on_error & resume paths', () => {
    const relayConfig = [
      { agentId: 'antigravity' as const, role: 'Draft' },
      { agentId: 'claude' as const, role: 'Critique' },
      { agentId: 'grok' as const, role: 'Refine' },
    ];

    it('pauses on Step 2 failure and completes cleanly via retry resume', async () => {
      claudeAdapter.setFaultOptions({
        delayMs: 3,
        failWithCode: ERROR_CODES.CLI_EXIT_NONZERO,
        failMessage: 'Simulated Relay Step 2 failure',
      });

      const thread = await createThread({
        title: 'Relay Retry Path',
        defaultMode: 'relay',
        relayConfig,
      });
      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Draft, critique, and refine a disaster recovery runbook.',
            mode: 'relay',
            relayConfig,
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      const pausedEv = await sse.waitFor(
        (ev) => ev.parsed?.type === 'run.paused' && ev.parsed.runId === runId,
      );
      expect(pausedEv.parsed?.payload.status).toBe('paused_on_error');
      expect(pausedEv.parsed?.payload.failedStepIndex).toBe(2);
      expect(pausedEv.parsed?.payload.failedAgentId).toBe('claude');
      expect(pausedEv.parsed?.payload.actions).toEqual(['retry', 'skip']);

      await server.engine.waitForRun(runId);

      const pausedSnap = await getThreadSnapshot(thread.id);
      expect(pausedSnap.runs.find((r) => r.id === runId)?.status).toBe('paused_on_error');

      const conflictRes = await apiJson<{ activeRunId?: string }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'This prompt must wait until the paused Relay is resolved.',
            mode: 'parallel',
          }),
        },
      );
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.body.activeRunId).toBe(runId);

      // Heal Step 2 provider and resume with `retry`
      claudeAdapter.clearFaultOptions();
      claudeAdapter.setFaultOptions({ delayMs: 4, chunkSize: 36 });

      const retryRes = await apiJson<{ ok: boolean; run: RunRecord }>(
        server.baseUrl,
        `/api/runs/${runId}/relay-resume`,
        {
          method: 'POST',
          body: JSON.stringify({ action: 'retry' }),
        },
      );
      expect(retryRes.status).toBe(202);
      expect(retryRes.body.ok).toBe(true);

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const finalSnap = await getThreadSnapshot(thread.id);
      expect(finalSnap.runs.find((r) => r.id === runId)?.status).toBe('completed');

      const completedSteps = finalSnap.messages.filter(
        (m) => m.runId === runId && m.kind === 'relay_step' && m.status === 'completed',
      );
      expect(completedSteps.map((m) => m.agentId)).toEqual(['antigravity', 'claude', 'grok']);
    });

    it('pauses on Step 2 failure and finishes Step 3 as completed_degraded via skip resume', async () => {
      claudeAdapter.setFaultOptions({
        delayMs: 3,
        failWithCode: ERROR_CODES.CLI_EXIT_NONZERO,
        failMessage: 'Simulated Relay Step 2 failure for skip',
      });

      const thread = await createThread({
        title: 'Relay Skip Path',
        defaultMode: 'relay',
        relayConfig,
      });
      const sse = await openSSE(`${server.baseUrl}/api/threads/${thread.id}/events`);

      const startRes = await apiJson<{ run: RunRecord }>(
        server.baseUrl,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'Draft and refine an incident triage checklist.',
            mode: 'relay',
            relayConfig,
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const runId = startRes.body.run.id;

      await sse.waitFor((ev) => ev.parsed?.type === 'run.paused' && ev.parsed.runId === runId);
      await server.engine.waitForRun(runId);

      // Resume with `skip` (skipping failed Step 2 and handing off Step 1 -> Step 3)
      const skipRes = await apiJson<{ ok: boolean; run: RunRecord }>(
        server.baseUrl,
        `/api/runs/${runId}/relay-resume`,
        {
          method: 'POST',
          body: JSON.stringify({ action: 'skip' }),
        },
      );
      expect(skipRes.status).toBe(202);
      expect(skipRes.body.ok).toBe(true);

      await sse.waitFor((ev) => ev.parsed?.type === 'run.completed' && ev.parsed.runId === runId);
      sse.close();
      await sse.done;

      const skipDegraded = sse.events.find(
        (e) =>
          e.parsed?.type === 'run.degraded' &&
          e.parsed.payload.reason === 'relay_step_skipped',
      );
      expect(skipDegraded).toBeDefined();
      expect(skipDegraded?.parsed?.payload.skippedStepIndex).toBe(2);
      expect(skipDegraded?.parsed?.payload.skippedAgentId).toBe('claude');

      const finalSnap = await getThreadSnapshot(thread.id);
      expect(finalSnap.runs.find((r) => r.id === runId)?.status).toBe('completed_degraded');

      const completedSteps = finalSnap.messages.filter(
        (m) => m.runId === runId && m.kind === 'relay_step' && m.status === 'completed',
      );
      expect(completedSteps.map((m) => m.agentId)).toEqual(['antigravity', 'grok']);
    });
  });
});
