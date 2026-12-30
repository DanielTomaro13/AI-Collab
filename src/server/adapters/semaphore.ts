import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { PROVIDER_IDS, type AgentMap, type ProviderId } from '../../shared/types.js';

export interface ProviderSemaphoreOptions {
  maxGlobal?: number;
  maxPerProvider?: number;
  perProviderLimits?: AgentMap<number>;
}

export interface ProviderConcurrencyStats {
  active: number;
  queued: number;
  max: number;
}

export interface SemaphoreStats {
  globalActive: number;
  globalQueued: number;
  maxGlobal: number;
  maxPerProvider: number;
  providers: AgentMap<ProviderConcurrencyStats>;
}

/** What a turn sits on besides a place among all. */
export interface Seat {
  /** Shared by everybody who names the same one, such as two linked AIs on one computer. Otherwise by agent. */
  key?: string;
  /** Turns on this seat at a time. */
  most?: number;
  /** Goes before others that wait for the same seat, and before nobody else. */
  goesFirst?: boolean;
}

interface Waiter {
  provider: ProviderId;
  seat: Seat;
  settled: boolean;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

const PositiveIntSchema = z.number().int().min(1).max(100);

/**
 * Combined global + per-provider async semaphore.
 *
 * - Caps total concurrent child processes (`maxGlobal`, default 6).
 * - Caps per-provider concurrency (`maxPerProvider`, default 2) to prevent
 *   concurrent invocations of the same CLI from racing on Keychain OAuth refreshes.
 * - Supports `AbortSignal` while waiting in the queue without leaking listeners.
 * - Avoids head-of-line blocking: wakes the earliest queued waiter whose provider
 *   currently has available capacity.
 */
export class ProviderSemaphore {
  readonly maxGlobal: number;
  readonly maxPerProvider: number;

  private readonly providerLimits: AgentMap<number>;
  private readonly providerActive = new Map<ProviderId, number>();
  /** By the key of a seat that has one. */
  private readonly seatActive = new Map<string, number>();
  private globalActive = 0;
  private readonly waitQueue: Waiter[] = [];

  constructor(opts: ProviderSemaphoreOptions = {}) {
    this.maxGlobal = PositiveIntSchema.parse(opts.maxGlobal ?? 6);
    this.maxPerProvider = PositiveIntSchema.parse(opts.maxPerProvider ?? 2);

    this.providerLimits = Object.fromEntries(
      Object.entries(opts.perProviderLimits ?? {}).map(([id, most]) => [id, PositiveIntSchema.parse(most)]),
    );
  }

  /**
   * Acquires both a global slot and a slot for `provider`, or for its `seat` when that has a key.
   * Resolves to an idempotent `release()` function that MUST be called in a `finally` block.
   * `onWait` is called when no slot is free, before the wait begins.
   */
  acquire(provider: ProviderId, signal?: AbortSignal, onWait?: () => void, seat: Seat = {}): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(
        new AppError({
          code: ERROR_CODES.RUN_ABORTED,
          message: `Aborted while waiting for ${provider} concurrency slot`,
          provider,
          status: 499,
          retryable: false,
        }),
      );
    }

    if (this.canGrant(provider, seat)) {
      this.count(provider, seat, 1);
      return Promise.resolve(this.createReleaser(provider, seat));
    }

    onWait?.();
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        provider,
        seat,
        settled: false,
        resolve,
        reject,
      };

      if (signal) {
        const onAbort = (): void => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = this.waitQueue.indexOf(waiter);
          if (idx !== -1) {
            this.waitQueue.splice(idx, 1);
          }
          reject(
            new AppError({
              code: ERROR_CODES.RUN_ABORTED,
              message: `Aborted while queued for ${provider} concurrency slot`,
              provider,
              status: 499,
              retryable: false,
            }),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanupAbort = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      this.waitQueue.push(waiter);
    });
  }

  /**
   * Runs `fn` while holding a global + per-provider permit, guaranteeing release
   * via `try / finally` even if `fn` throws or rejects.
   */
  async withPermit<T>(
    provider: ProviderId,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const release = await this.acquire(provider, signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getProviderStats(provider: ProviderId): ProviderConcurrencyStats {
    let queued = 0;
    for (const waiter of this.waitQueue) {
      if (waiter.provider === provider) {
        queued += 1;
      }
    }
    return {
      active: this.activeOf(provider),
      queued,
      max: this.mostOf(provider),
    };
  }

  /**
   * Exposes current global and per-provider counts for `/api/providers/health`.
   */
  getStats(): SemaphoreStats {
    const providers: AgentMap<ProviderConcurrencyStats> = {};
    for (const id of new Set<ProviderId>([...PROVIDER_IDS, ...this.providerActive.keys()])) {
      providers[id] = this.getProviderStats(id);
    }

    return {
      globalActive: this.globalActive,
      globalQueued: this.waitQueue.length,
      maxGlobal: this.maxGlobal,
      maxPerProvider: this.maxPerProvider,
      providers,
    };
  }

  private activeOf(id: ProviderId): number {
    return this.providerActive.get(id) ?? 0;
  }

  private mostOf(id: ProviderId): number {
    return this.providerLimits[id] ?? this.maxPerProvider;
  }

  private canGrant(provider: ProviderId, { key, most }: Seat): boolean {
    const isFree =
      key === undefined
        ? this.activeOf(provider) < (most ?? this.mostOf(provider))
        : (this.seatActive.get(key) ?? 0) < (most ?? this.maxPerProvider);
    return isFree && this.globalActive < this.maxGlobal;
  }

  /** `change`: 1 when a turn begins, -1 when it ends. */
  private count(provider: ProviderId, { key }: Seat, change: 1 | -1): void {
    this.globalActive = Math.max(0, this.globalActive + change);
    this.providerActive.set(provider, Math.max(0, this.activeOf(provider) + change));
    if (key === undefined) return;
    const active = (this.seatActive.get(key) ?? 0) + change;
    if (active > 0) this.seatActive.set(key, active);
    else this.seatActive.delete(key);
  }

  private createReleaser(provider: ProviderId, seat: Seat): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count(provider, seat, -1);
      this.drainQueue();
    };
  }

  /** Whoever goes first takes the turn of the first in the queue for the same seat, and nobody else's. */
  private nextFor(waiter: Waiter): Waiter {
    const nameOf = ({ provider, seat }: Waiter): string => seat.key ?? provider;
    const first = this.waitQueue.find((one) => !one.settled && one.seat.goesFirst && nameOf(one) === nameOf(waiter));
    return waiter.seat.goesFirst || !first ? waiter : first;
  }

  private drainQueue(): void {
    let idx = 0;
    while (idx < this.waitQueue.length && this.globalActive < this.maxGlobal) {
      const waiter = this.waitQueue[idx];
      if (!waiter) {
        break;
      }

      if (waiter.settled) {
        this.waitQueue.splice(idx, 1);
        continue;
      }

      if (this.canGrant(waiter.provider, waiter.seat)) {
        const next = this.nextFor(waiter);
        this.waitQueue.splice(this.waitQueue.indexOf(next), 1);
        next.settled = true;
        next.cleanupAbort?.();
        this.count(next.provider, next.seat, 1);
        next.resolve(this.createReleaser(next.provider, next.seat));
        // Keep idx at the same position: either this one is gone, or it can have the next place.
      } else {
        idx += 1;
      }
    }
  }
}
