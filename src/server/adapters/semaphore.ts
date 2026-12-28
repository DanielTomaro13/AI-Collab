import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { PROVIDER_IDS, type ProviderId } from '../../shared/types.js';

export interface ProviderSemaphoreOptions {
  maxGlobal?: number;
  maxPerProvider?: number;
  perProviderLimits?: Partial<Record<ProviderId, number>>;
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
  providers: Record<ProviderId, ProviderConcurrencyStats>;
}

interface Waiter {
  provider: ProviderId;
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

  private readonly providerLimits: Record<ProviderId, number>;
  private readonly providerActive: Record<ProviderId, number> = {
    antigravity: 0,
    claude: 0,
    grok: 0,
    codex: 0,
  };
  private globalActive = 0;
  private readonly waitQueue: Waiter[] = [];

  constructor(opts: ProviderSemaphoreOptions = {}) {
    this.maxGlobal = PositiveIntSchema.parse(opts.maxGlobal ?? 6);
    this.maxPerProvider = PositiveIntSchema.parse(opts.maxPerProvider ?? 2);

    this.providerLimits = {
      antigravity: PositiveIntSchema.parse(
        opts.perProviderLimits?.antigravity ?? this.maxPerProvider,
      ),
      claude: PositiveIntSchema.parse(opts.perProviderLimits?.claude ?? this.maxPerProvider),
      grok: PositiveIntSchema.parse(opts.perProviderLimits?.grok ?? this.maxPerProvider),
      codex: PositiveIntSchema.parse(opts.perProviderLimits?.codex ?? this.maxPerProvider),
    };
  }

  /**
   * Acquires both a global slot and a slot for `provider`.
   * Resolves to an idempotent `release()` function that MUST be called in a `finally` block.
   * `onWait` is called when no slot is free, before the wait begins.
   */
  acquire(provider: ProviderId, signal?: AbortSignal, onWait?: () => void): Promise<() => void> {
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

    if (this.canGrant(provider)) {
      this.grantCounters(provider);
      return Promise.resolve(this.createReleaser(provider));
    }

    onWait?.();
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        provider,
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
      active: this.providerActive[provider],
      queued,
      max: this.providerLimits[provider],
    };
  }

  /**
   * Exposes current global and per-provider counts for `/api/providers/health`.
   */
  getStats(): SemaphoreStats {
    const providers = {} as Record<ProviderId, ProviderConcurrencyStats>;
    for (const id of PROVIDER_IDS) {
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

  private canGrant(provider: ProviderId): boolean {
    return (
      this.globalActive < this.maxGlobal &&
      this.providerActive[provider] < this.providerLimits[provider]
    );
  }

  private grantCounters(provider: ProviderId): void {
    this.globalActive += 1;
    this.providerActive[provider] += 1;
  }

  private createReleaser(provider: ProviderId): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;

      this.globalActive = Math.max(0, this.globalActive - 1);
      this.providerActive[provider] = Math.max(0, this.providerActive[provider] - 1);
      this.drainQueue();
    };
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

      if (this.canGrant(waiter.provider)) {
        this.waitQueue.splice(idx, 1);
        waiter.settled = true;
        waiter.cleanupAbort?.();
        this.grantCounters(waiter.provider);
        waiter.resolve(this.createReleaser(waiter.provider));
        // Keep idx at the same position since element was removed.
      } else {
        idx += 1;
      }
    }
  }
}
