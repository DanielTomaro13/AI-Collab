import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadSSEEvent } from '../src/shared/types.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { createLogger } from '../src/server/logger.js';
import { OrchestrationEngine } from '../src/server/orchestrator/engine.js';
import { ThreadEventBus } from '../src/server/orchestrator/event-bus.js';

let tmpRoot = '';
let db: DbClient;
let repo: Repository;
let bus: ThreadEventBus;
let logLines: string[] = [];

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-bus-'));
  db = new DbClient(path.join(tmpRoot, 'bus.db'));
  repo = new Repository(db);
  logLines = [];
  const logger = createLogger('warn', undefined, { stdoutWriter: (line) => logLines.push(line) });
  bus = new ThreadEventBus(repo, { flushIntervalMs: 60_000, logger });
});

afterEach(() => {
  vi.restoreAllMocks();
  bus.dispose();
  if (!db.isClosed) db.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function streamingMessage(): { threadId: string; messageId: string } {
  const thread = repo.createThread({ title: 'Bus Thread' });
  const message = repo.createMessage({
    threadId: thread.id,
    role: 'assistant',
    kind: 'reply',
    agentId: 'claude',
    status: 'streaming',
  });
  return { threadId: thread.id, messageId: message.id };
}

function buffer(target: { threadId: string; messageId: string }, text: string): void {
  bus.bufferDelta({ ...target, agentId: 'claude', kind: 'content', text });
}

describe('event bus isolation between threads', () => {
  it('keeps buffered text of a live thread when another thread was deleted', () => {
    const gone = streamingMessage();
    const live = streamingMessage();
    const received: ThreadSSEEvent[] = [];
    bus.subscribe(live.threadId, 0, (ev) => void received.push(ev));

    buffer(gone, 'late');
    buffer(live, 'hello');
    repo.deleteThread(gone.threadId);

    expect(bus.flush().map((ev) => ev.threadId)).toEqual([live.threadId]);
    expect(repo.getMessage(live.messageId)?.content).toBe('hello');
    expect(received.map((ev) => ev.type)).toEqual(['message.delta']);
    expect(logLines).toEqual([]);
  });

  it('publishes for a live thread while text of a deleted thread is still buffered', () => {
    const gone = streamingMessage();
    const live = streamingMessage();
    buffer(gone, 'late');
    buffer(live, 'hello');
    repo.deleteThread(gone.threadId);

    const event = bus.publish({ threadId: live.threadId, type: 'run.notice', payload: {} });
    expect(event.seq).toBeGreaterThan(0);
    expect(repo.getEventsAfter(live.threadId, 0).map((ev) => ev.type)).toEqual([
      'message.delta',
      'run.notice',
    ]);
  });

  it('contains a failed write to the thread it belongs to', () => {
    const broken = streamingMessage();
    const live = streamingMessage();
    const append = repo.appendEventsBatch.bind(repo);
    vi.spyOn(repo, 'appendEventsBatch').mockImplementation((inputs) => {
      if (inputs.some((i) => i.threadId === broken.threadId)) throw new Error('simulated write error');
      return append(inputs);
    });

    buffer(broken, 'lost');
    buffer(live, 'hello');
    bus.publish({ threadId: live.threadId, type: 'run.notice', payload: {} });

    expect(repo.getMessage(live.messageId)?.content).toBe('hello');
    expect(repo.getMessage(broken.messageId)?.content).toBe('');
    expect(logLines.filter((l) => l.includes('simulated write error'))).toHaveLength(1);
  });

  it('drops an event for a deleted thread without delivering or logging it', () => {
    const gone = streamingMessage();
    const received: ThreadSSEEvent[] = [];
    bus.subscribe(gone.threadId, 0, (ev) => void received.push(ev));
    repo.deleteThread(gone.threadId);

    const event = bus.publish({ threadId: gone.threadId, type: 'run.completed', payload: {} });
    expect(event.seq).toBe(0);
    expect(received).toEqual([]);
    expect(logLines).toEqual([]);
  });

  it('drops events once the database is closed', () => {
    const live = streamingMessage();
    db.close();
    buffer(live, 'late');
    expect(bus.flush()).toEqual([]);
    expect(bus.publish({ threadId: live.threadId, type: 'run.notice', payload: {} }).seq).toBe(0);
  });
});

describe('where a page goes on', () => {
  const follow = (threadId: string, afterSeq: number) => {
    const received: ThreadSSEEvent[] = [];
    bus.subscribe(threadId, afterSeq, (ev) => void received.push(ev));
    return received;
  };
  const notice = (threadId: string) => bus.publish({ threadId, type: 'run.notice', payload: {} }).seq;

  it('loads again when it knows later events than there are, as after an older backup was restored', () => {
    const { id } = repo.createThread({ title: 'Restored' });
    const latest = notice(id);
    const [ahead, upToDate] = [follow(id, latest + 150), follow(id, latest)];
    expect(ahead).toMatchObject([
      { seq: latest, type: 'sync_required', payload: { latestSeq: latest, reason: 'events_unknown' } },
    ]);
    expect(upToDate).toEqual([]);

    const next = notice(id);
    for (const page of [ahead, upToDate]) expect(page.at(-1)).toMatchObject({ seq: next, type: 'run.notice' });
  });

  it('is up to date when all events it has seen were cleaned up since', () => {
    const { id } = repo.createThread({ title: 'Quiet for a week' });
    const latest = notice(id);
    repo.pruneOldEvents(Date.now() + 1000);
    const page = follow(id, latest);
    expect(page).toEqual([]);
    expect(notice(id)).toBeGreaterThan(latest);
    expect(page.map((ev) => ev.type)).toEqual(['run.notice']);
  });
});

it('cleaning up old events leaves a conversation unread until somebody opens it', () => {
  const [unread, read] = ['Holiday answer', 'Seen'].map((title) => repo.createThread({ title }).id) as [string, string];
  const events = ['run.started', 'message.delta', 'message.done', 'run.completed', 'thread.updated'] as const;
  const seqs = [unread, read].map((threadId) => events.map((type) => bus.publish({ threadId, type, payload: {} }).seq));
  repo.markRead(read);
  const cleanUp = () => repo.pruneOldEvents(Date.now() + 1000).deletedCount;
  const left = (threadId: string) => repo.getEventsAfter(threadId, 0).map((ev) => ev.type);
  const news = (threadId: string) => repo.listThreadSummaries().find((t) => t.id === threadId)!.unreadCount;

  // Only what the mark needs stays, however often it is cleaned up.
  expect([cleanUp(), cleanUp()]).toEqual([8, 0]);
  expect([left(unread), left(read)]).toEqual([['run.completed', 'thread.updated'], []]);
  expect([news(unread), news(read)]).toEqual([1, 0]);

  // Whoever opens it now is up to date, and whoever was in the middle of it loads it again.
  const seenBy = (afterSeq: number) => {
    const received: ThreadSSEEvent[] = [];
    bus.subscribe(unread, afterSeq, (ev) => void received.push(ev));
    return received.map((ev) => ev.type);
  };
  expect(seenBy(repo.getLatestSeq(unread))).toEqual([]);
  expect(seenBy(seqs[0]![0]!)).toEqual(['sync_required']);

  repo.markRead(unread);
  expect([news(unread), cleanUp(), left(unread)]).toEqual([0, 2, []]);
});

it('cleaning up keeps no old events of a conversation with newer ones', () => {
  const { id } = repo.createThread({ title: 'Goes on' });
  const DAY = 86_400_000;
  const answer = (createdAt: number) => bus.publish({ threadId: id, type: 'run.completed', payload: {}, createdAt }).seq;
  answer(Date.now() - 9 * DAY);
  const recent = answer(Date.now() - DAY);
  repo.pruneOldEvents(Date.now() - 7 * DAY);
  expect(repo.getEventsAfter(id, 0).map((ev) => ev.seq)).toEqual([recent]);
});

describe('work whose result cannot be saved', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
  let engine: OrchestrationEngine;

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
    const config = loadConfig(
      {
        AI_COLLAB_DATA_DIR: path.join(tmpRoot, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(tmpRoot, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      },
      { envFilePath: null, baseEnv: {} },
    );
    const logger = createLogger('warn', undefined, { stdoutWriter: (line) => logLines.push(line) });
    const adapters = new AdapterRegistry({ config, circuitStore: repo, logger });
    engine = new OrchestrationEngine({ config, repo, eventBus: bus, logger, adapters });
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  async function start(): Promise<string> {
    const thread = repo.createThread({ title: 'Unsaved Thread' });
    const { run } = await engine.startRun({
      threadId: thread.id,
      content: 'Say hello.',
      mode: 'parallel',
      routing: 'manual',
      selectedAgents: ['claude'],
    });
    return run.id;
  }

  /** Polls instead of awaiting the work, because the server does not await it either. */
  async function expectLogged(text: string): Promise<void> {
    await vi.waitFor(() => expect(logLines.some((l) => l.includes(text))).toBe(true), 5000);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  it('settles a run, logs the failure, and keeps other threads running', async () => {
    const broken = await start();
    const healthy = await start();
    const update = repo.updateRunStatus.bind(repo);
    vi.spyOn(repo, 'updateRunStatus').mockImplementation((id, status, extra) => {
      if (id === broken) throw new Error('simulated disk error');
      return update(id, status, extra);
    });

    await vi.waitFor(() => expect(engine.getActiveRunIds()).toEqual([]), 5000);
    await expectLogged('simulated disk error');
    expect(repo.getRun(healthy)?.status).toBe('completed');
    expect(unhandled).toEqual([]);
  });

  it('settles a card retry and frees the thread for the next prompt', async () => {
    const runId = await start();
    await engine.waitForRun(runId);
    const run = repo.getRun(runId)!;
    const card = repo.listMessagesByRun(runId).find((m) => m.role === 'assistant')!;
    vi.spyOn(repo, 'finalizeMessage').mockImplementation(() => {
      throw new Error('simulated disk error');
    });

    await engine.retryMessage(card.id);
    await expectLogged('simulated disk error');
    expect(repo.getActiveRun(run.threadId)).toBeUndefined();
    expect(unhandled).toEqual([]);
  });
});
