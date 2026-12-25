import type { ProviderId, ThreadSSEEvent } from '../../shared/types.js';
import type { AppendEventInput, MessageDeltaUpdate, Repository } from '../db/repo.js';
import type { Logger } from '../logger.js';

export type ThreadEventListener = (event: ThreadSSEEvent) => void | Promise<void>;

export interface ThreadEventBusOptions {
  /** Batch flush interval in milliseconds for `message.delta` / `message.thinking` (default: 60). */
  flushIntervalMs?: number;
  /** Bounded per-subscriber queue size for slow-consumer eviction (default: 500). */
  maxQueueSize?: number;
  logger?: Logger;
}

export interface BufferDeltaInput {
  threadId: string;
  runId?: string | null;
  roundId?: string | null;
  messageId: string;
  agentId?: ProviderId | null;
  kind: 'content' | 'thinking';
  text: string;
}

interface PendingDeltaEntry {
  threadId: string;
  runId: string | null;
  roundId: string | null;
  messageId: string;
  agentId: ProviderId | null;
  contentDelta: string;
  thinkingDelta: string;
}

interface Subscriber {
  readonly id: number;
  readonly threadId: string;
  readonly onEvent: ThreadEventListener;
  readonly onEvict?: () => void;
  replaying: boolean;
  pendingLive: ThreadSSEEvent[];
  queue: ThreadSSEEvent[];
  draining: boolean;
  closed: boolean;
  lastDeliveredSeq: number;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Thread-scoped pub/sub + SQLite-backed SSE event bus.
 *
 * Guarantees:
 * - Batched 60ms `BEGIN IMMEDIATE` writes for streaming token deltas, flushed immediately
 *   before any structural lifecycle event.
 * - Zero-gap / zero-duplicate `Last-Event-ID` replay (subscribe-before-query + `sync_required`
 *   when `afterSeq` falls behind `min_retained_seq`).
 * - Bounded per-subscriber queues isolating slow consumers via eviction without blocking
 *   the orchestrator or healthy subscribers.
 * - Unsubscribing an SSE client NEVER cancels an active run.
 */
export class ThreadEventBus {
  private readonly repo: Repository;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly logger?: Logger;

  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly pendingDeltas = new Map<string, PendingDeltaEntry>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private nextSubscriberId = 1;
  private disposed = false;

  constructor(repo: Repository, opts: ThreadEventBusOptions = {}) {
    this.repo = repo;
    this.flushIntervalMs = Math.max(1, Math.floor(opts.flushIntervalMs ?? 60));
    this.maxQueueSize = Math.max(1, Math.floor(opts.maxQueueSize ?? 500));
    this.logger = opts.logger;
  }

  /**
   * Buffers a streaming `message.delta` or `message.thinking` chunk in memory.
   * Flushed automatically in a single `BEGIN IMMEDIATE` transaction every `flushIntervalMs`
   * (60ms default), or immediately before any structural lifecycle event.
   */
  bufferDelta(input: BufferDeltaInput): void {
    if (this.disposed || !input.text) return;

    let entry = this.pendingDeltas.get(input.messageId);
    if (!entry) {
      entry = {
        threadId: input.threadId,
        runId: input.runId ?? null,
        roundId: input.roundId ?? null,
        messageId: input.messageId,
        agentId: input.agentId ?? null,
        contentDelta: '',
        thinkingDelta: '',
      };
      this.pendingDeltas.set(input.messageId, entry);
    }

    if (input.kind === 'thinking') {
      entry.thinkingDelta += input.text;
    } else {
      entry.contentDelta += input.text;
    }

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        try {
          this.flush();
        } catch (err) {
          this.logger?.error('Failed to flush buffered streaming deltas', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }, this.flushIntervalMs);
      if (typeof this.flushTimer.unref === 'function') {
        this.flushTimer.unref();
      }
    }
  }

  /**
   * Synchronously flushes all buffered `message.delta` / `message.thinking` updates
   * to SQLite in a single `BEGIN IMMEDIATE` transaction and fans out persisted events
   * to thread subscribers.
   */
  flush(): ThreadSSEEvent[] {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    if (this.pendingDeltas.size === 0 || this.repo.db.isClosed) {
      return [];
    }

    const entries = Array.from(this.pendingDeltas.values());
    this.pendingDeltas.clear();

    const deltaUpdates: MessageDeltaUpdate[] = [];
    const eventInputs: AppendEventInput[] = [];
    const now = Date.now();

    for (const entry of entries) {
      if (entry.contentDelta.length === 0 && entry.thinkingDelta.length === 0) continue;

      deltaUpdates.push({
        messageId: entry.messageId,
        ...(entry.contentDelta.length > 0 ? { contentDelta: entry.contentDelta } : {}),
        ...(entry.thinkingDelta.length > 0 ? { thinkingDelta: entry.thinkingDelta } : {}),
      });

      if (entry.thinkingDelta.length > 0) {
        eventInputs.push({
          threadId: entry.threadId,
          runId: entry.runId,
          type: 'message.thinking',
          payload: {
            messageId: entry.messageId,
            ...(entry.roundId ? { roundId: entry.roundId } : {}),
            ...(entry.agentId ? { agentId: entry.agentId } : {}),
            delta: entry.thinkingDelta,
          },
          createdAt: now,
        });
      }

      if (entry.contentDelta.length > 0) {
        eventInputs.push({
          threadId: entry.threadId,
          runId: entry.runId,
          type: 'message.delta',
          payload: {
            messageId: entry.messageId,
            ...(entry.roundId ? { roundId: entry.roundId } : {}),
            ...(entry.agentId ? { agentId: entry.agentId } : {}),
            delta: entry.contentDelta,
          },
          createdAt: now,
        });
      }
    }

    if (deltaUpdates.length === 0 && eventInputs.length === 0) {
      return [];
    }

    const persistedEvents = this.repo.db.transaction(() => {
      this.repo.appendDeltaBatch(deltaUpdates);
      return this.repo.appendEventsBatch(eventInputs);
    });

    for (const event of persistedEvents) {
      this.dispatchLive(event);
    }

    return persistedEvents;
  }

  /**
   * Publishes a structural/lifecycle event immediately.
   * Always flushes any buffered streaming deltas FIRST so ordering is strictly preserved
   * (e.g., all `message.delta` events are persisted and delivered before `message.done`).
   */
  publish(input: AppendEventInput): ThreadSSEEvent {
    // Flush pending deltas before persisting any structural lifecycle event
    this.flush();

    const event = this.repo.appendEvent(input);
    this.dispatchLive(event);
    return event;
  }

  /**
   * Subscribes to a thread's event stream with zero-gap / zero-duplicate `Last-Event-ID`
   * replay and bounded slow-consumer isolation.
   *
   * Unsubscribing only detaches the SSE listener — it NEVER cancels an active run.
   */
  subscribe(
    threadId: string,
    afterSeq: number,
    onEvent: ThreadEventListener,
    onEvict?: () => void,
  ): () => void {
    const safeAfterSeq = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;

    const sub: Subscriber = {
      id: this.nextSubscriberId++,
      threadId,
      onEvent,
      onEvict,
      replaying: true,
      pendingLive: [],
      queue: [],
      draining: false,
      closed: false,
      lastDeliveredSeq: 0,
    };

    // 1. Register live subscriber FIRST so no live events emitted during replay are missed.
    let set = this.subscribers.get(threadId);
    if (!set) {
      set = new Set<Subscriber>();
      this.subscribers.set(threadId, set);
    }
    set.add(sub);

    // Flush pending streaming deltas so SQLite reflects the latest state immediately.
    try {
      this.flush();
    } catch {
      // Best-effort flush on subscribe
    }

    let maxReplayedSeq = safeAfterSeq;

    try {
      // 2. Check retained event floor for pruned history.
      const minFloor = this.repo.getMinRetainedSeq(threadId);
      if (safeAfterSeq > 0 && safeAfterSeq < minFloor) {
        const latestSeq = this.repo.getLatestSeq(threadId);
        const syncEvent: ThreadSSEEvent = {
          seq: latestSeq,
          threadId,
          type: 'sync_required',
          payload: {
            afterSeq: safeAfterSeq,
            minRetainedSeq: minFloor,
            latestSeq,
            reason: 'events_pruned',
          },
          createdAt: Date.now(),
        };
        maxReplayedSeq = latestSeq;
        this.enqueueForSubscriber(sub, syncEvent, false);
      } else {
        // 3. Query persisted events after `safeAfterSeq` in order (paginated).
        let cursor = safeAfterSeq;
        const pageSize = 1000;
        while (!sub.closed) {
          const batch = this.repo.getEventsAfter(threadId, cursor, pageSize);
          if (batch.length === 0) break;

          for (const ev of batch) {
            if (sub.closed) break;
            maxReplayedSeq = Math.max(maxReplayedSeq, ev.seq);
            this.enqueueForSubscriber(sub, ev, false);
          }

          const last = batch[batch.length - 1];
          if (!last || batch.length < pageSize) break;
          cursor = last.seq;
        }
      }

      // 4. Drain buffered live events, dropping any already covered by replay.
      sub.replaying = false;
      const buffered = sub.pendingLive;
      sub.pendingLive = [];
      for (const ev of buffered) {
        if (sub.closed) break;
        if (ev.seq <= maxReplayedSeq) continue;
        this.enqueueForSubscriber(sub, ev, true);
      }
    } catch (err) {
      this.removeSubscriber(sub);
      this.logger?.error('Error during SSE subscribe replay', {
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return () => {
      this.removeSubscriber(sub);
    };
  }

  /**
   * Returns the count of currently connected subscribers (optionally filtered by `threadId`).
   */
  getSubscriberCount(threadId?: string): number {
    if (threadId !== undefined) {
      return this.subscribers.get(threadId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.subscribers.values()) {
      total += set.size;
    }
    return total;
  }

  /**
   * Disconnects all active SSE subscribers for a specific thread (e.g., thread deleted).
   */
  disconnectThread(threadId: string): void {
    const set = this.subscribers.get(threadId);
    if (!set) return;
    for (const sub of Array.from(set)) {
      this.evictSubscriber(sub, false);
    }
    this.subscribers.delete(threadId);
  }

  /**
   * Disconnects all active SSE subscribers across all threads (e.g., auth revocation/shutdown).
   */
  disconnectAll(invokeEvict = true): void {
    for (const set of Array.from(this.subscribers.values())) {
      for (const sub of Array.from(set)) {
        this.evictSubscriber(sub, invokeEvict);
      }
    }
    this.subscribers.clear();
  }

  /**
   * Flushes any pending deltas, cancels timers, and detaches subscribers cleanly.
   */
  dispose(): void {
    if (this.disposed) return;
    try {
      this.flush();
    } catch {
      // Ignore flush errors on shutdown
    }
    this.disposed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.disconnectAll(false);
  }

  private dispatchLive(event: ThreadSSEEvent): void {
    const set = this.subscribers.get(event.threadId);
    if (!set || set.size === 0) return;

    for (const sub of Array.from(set)) {
      if (sub.closed) continue;

      if (sub.replaying) {
        if (sub.pendingLive.length >= this.maxQueueSize) {
          this.evictSubscriber(sub, true);
          continue;
        }
        sub.pendingLive.push(event);
        continue;
      }

      this.enqueueForSubscriber(sub, event, true);
    }
  }

  private enqueueForSubscriber(
    sub: Subscriber,
    event: ThreadSSEEvent,
    enforceQueueCap: boolean,
  ): void {
    if (sub.closed) return;

    // Deduplicate non-synthetic events by monotonic seq
    if (event.type !== 'sync_required' && event.seq <= sub.lastDeliveredSeq) {
      return;
    }

    if (enforceQueueCap && sub.queue.length >= this.maxQueueSize) {
      this.evictSubscriber(sub, true);
      return;
    }

    sub.queue.push(event);
    if (!sub.draining) {
      this.drainSubscriber(sub);
    }
  }

  private drainSubscriber(sub: Subscriber): void {
    if (sub.closed || sub.draining) return;
    sub.draining = true;

    while (!sub.closed && sub.queue.length > 0) {
      const next = sub.queue.shift();
      if (!next) break;

      if (next.type !== 'sync_required') {
        if (next.seq <= sub.lastDeliveredSeq) continue;
        sub.lastDeliveredSeq = next.seq;
      }

      try {
        const result = sub.onEvent(next);
        if (isThenable(result)) {
          result.then(
            () => {
              sub.draining = false;
              if (!sub.closed && sub.queue.length > 0) {
                this.drainSubscriber(sub);
              }
            },
            () => {
              sub.draining = false;
              this.removeSubscriber(sub);
            },
          );
          return;
        }
      } catch {
        sub.draining = false;
        this.removeSubscriber(sub);
        return;
      }
    }

    sub.draining = false;
  }

  private removeSubscriber(sub: Subscriber): void {
    if (sub.closed) return;
    sub.closed = true;
    sub.queue.length = 0;
    sub.pendingLive.length = 0;

    const set = this.subscribers.get(sub.threadId);
    if (set) {
      set.delete(sub);
      if (set.size === 0) {
        this.subscribers.delete(sub.threadId);
      }
    }
  }

  private evictSubscriber(sub: Subscriber, notifyEvict: boolean): void {
    if (sub.closed) return;
    this.removeSubscriber(sub);
    if (notifyEvict && sub.onEvict) {
      try {
        sub.onEvict();
      } catch {
        // Never allow evict callback errors to disrupt the bus
      }
    }
  }
}
