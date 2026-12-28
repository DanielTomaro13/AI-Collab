import { ERROR_CODES } from '../../shared/errors.js';
import type { CircuitState, ProviderId } from '../../shared/types.js';
import type { ProviderCircuitRecord } from '../db/repo.js';

export interface CircuitStateStore {
  getCircuitState(provider: ProviderId): ProviderCircuitRecord | undefined;
  upsertCircuitState(
    record: Omit<ProviderCircuitRecord, 'updatedAt'> & { updatedAt?: number },
  ): ProviderCircuitRecord;
}

export interface CircuitBreakerOptions {
  /** Number of consecutive infra/timeout failures before opening `open_infra` (default: 3). */
  infraFailureThreshold?: number;
  /** Cooldown duration in ms for `open_infra` before allowing a single `half_open` probe (default: 60s). */
  infraCooldownMs?: number;
  /** Fallback cooldown duration in ms for `open_quota` if `resetsAtMs` is missing/unparseable (default: 15m). */
  defaultQuotaCooldownMs?: number;
  /** Default mode string persisted when not explicitly supplied (default: 'cli-oneshot'). */
  defaultMode?: string;
  /** Injectable clock for deterministic testing (default: Date.now). */
  now?: () => number;
}

export interface CircuitCheckResult {
  allowed: boolean;
  state: CircuitState;
  code?: string;
  message?: string;
  resetsAtMs: number | null;
  cooldownUntilMs: number | null;
}

const DEFAULT_INFRA_FAILURE_THRESHOLD = 3;
const DEFAULT_INFRA_COOLDOWN_MS = 60_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;

const AUTH_ERROR_CODES = new Set<string>([
  ERROR_CODES.CLI_AUTH_EXPIRED,
  ERROR_CODES.API_AUTH_INVALID,
]);

/**
 * Outcomes that say nothing bad about the provider's health: the owner stopped, a setting is
 * wrong, the request itself was refused, or the model gave no answer because of the request's
 * output limit or content.
 */
const NEUTRAL_ERROR_CODES = new Set<string>([
  ERROR_CODES.RUN_ABORTED,
  ERROR_CODES.CLI_MODEL_UNAVAILABLE,
  ERROR_CODES.MODEL_NO_ANSWER,
  ERROR_CODES.VALIDATION_ERROR,
]);

const QUOTA_ERROR_CODES = new Set<string>([
  ERROR_CODES.CLI_SUBSCRIPTION_CAP,
  ERROR_CODES.API_QUOTA_EXCEEDED,
]);

/**
 * Subscription-aware, SQLite-persisted 3-way provider circuit breaker.
 *
 * Error taxonomy:
 * 1. `CLI_SUBSCRIPTION_CAP` (or `API_QUOTA_EXCEEDED`) -> opens `open_quota` until `resetsAtMs`
 *    (default 15 minutes if unparseable), ZERO retries.
 * 2. `CLI_AUTH_EXPIRED` / `API_AUTH_INVALID` -> opens `open_auth`. It never closes by itself:
 *    only a manual reset, or a user-initiated turn (one at a time) that succeeds, closes it.
 * 3. Infra / timeout failures -> increments `consecutiveFailures`; opens `open_infra` after 3
 *    consecutive failures for 60s, then transitions to `half_open` for a single probe.
 * 4. Success -> resets to `closed` with 0 consecutive failures.
 */
export class ProviderCircuitBreaker {
  private readonly store: CircuitStateStore;
  private readonly infraFailureThreshold: number;
  private readonly infraCooldownMs: number;
  private readonly defaultQuotaCooldownMs: number;
  private readonly defaultMode: string;
  private readonly now: () => number;
  /** Providers with a recovery probe running, for `half_open` and `open_auth` alike. */
  private readonly halfOpenProbeInFlight = new Set<ProviderId>();

  constructor(store: CircuitStateStore, opts: CircuitBreakerOptions = {}) {
    this.store = store;
    this.infraFailureThreshold = Math.max(
      1,
      opts.infraFailureThreshold ?? DEFAULT_INFRA_FAILURE_THRESHOLD,
    );
    this.infraCooldownMs = Math.max(1_000, opts.infraCooldownMs ?? DEFAULT_INFRA_COOLDOWN_MS);
    this.defaultQuotaCooldownMs = Math.max(
      1_000,
      opts.defaultQuotaCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS,
    );
    this.defaultMode = opts.defaultMode ?? 'cli-oneshot';
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Returns the persisted circuit state for a provider, normalizing expired
   * quota/infra timers into their effective live view without consuming a
   * `half_open` probe slot.
   */
  getState(provider: ProviderId): ProviderCircuitRecord {
    const existing = this.store.getCircuitState(provider);
    if (!existing) {
      return {
        provider,
        mode: this.defaultMode,
        state: 'closed',
        cooldownUntilMs: null,
        resetsAtMs: null,
        consecutiveFailures: 0,
        lastErrorCode: null,
        updatedAt: 0,
      };
    }

    const nowMs = this.now();
    if (existing.state === 'open_quota') {
      const deadline = existing.resetsAtMs ?? existing.cooldownUntilMs;
      if (deadline !== null && nowMs >= deadline) {
        return {
          ...existing,
          state: 'closed',
          cooldownUntilMs: null,
          resetsAtMs: null,
          consecutiveFailures: 0,
          lastErrorCode: null,
        };
      }
    }

    if (
      existing.state === 'open_infra' &&
      existing.cooldownUntilMs !== null &&
      nowMs >= existing.cooldownUntilMs
    ) {
      return {
        ...existing,
        state: 'half_open',
      };
    }

    return existing;
  }

  /**
   * Non-mutating check used by readiness / preflight checks (`isUsable`) so
   * inspecting availability does not consume a `half_open` probe slot.
   */
  peekStatus(provider: ProviderId): CircuitCheckResult {
    const current = this.getState(provider);
    switch (current.state) {
      case 'closed':
        return {
          allowed: true,
          state: 'closed',
          resetsAtMs: null,
          cooldownUntilMs: null,
        };

      case 'half_open':
        if (this.halfOpenProbeInFlight.has(provider)) {
          return {
            allowed: false,
            state: 'half_open',
            code: ERROR_CODES.CIRCUIT_OPEN,
            message: `Provider ${provider} is currently running a half-open health probe.`,
            resetsAtMs: current.resetsAtMs,
            cooldownUntilMs: current.cooldownUntilMs,
          };
        }
        return {
          allowed: true,
          state: 'half_open',
          resetsAtMs: null,
          cooldownUntilMs: null,
        };

      case 'open_quota':
        return {
          allowed: false,
          state: 'open_quota',
          code: current.lastErrorCode ?? ERROR_CODES.CLI_SUBSCRIPTION_CAP,
          message: current.resetsAtMs
            ? `Provider ${provider} reached its subscription quota window until ${new Date(current.resetsAtMs).toISOString()}.`
            : `Provider ${provider} reached its subscription quota window.`,
          resetsAtMs: current.resetsAtMs,
          cooldownUntilMs: current.cooldownUntilMs,
        };

      case 'open_auth':
        return {
          allowed: false,
          state: 'open_auth',
          code: current.lastErrorCode ?? ERROR_CODES.CLI_AUTH_EXPIRED,
          message: `Provider ${provider} authentication is expired or invalid and requires re-login.`,
          resetsAtMs: null,
          cooldownUntilMs: null,
        };

      case 'open_infra':
        return {
          allowed: false,
          state: 'open_infra',
          code: ERROR_CODES.CIRCUIT_OPEN,
          message: current.cooldownUntilMs
            ? `Provider ${provider} circuit is open after repeated failures until ${new Date(current.cooldownUntilMs).toISOString()}.`
            : `Provider ${provider} circuit is open after repeated failures.`,
          resetsAtMs: null,
          cooldownUntilMs: current.cooldownUntilMs,
        };
    }
  }

  /**
   * Checks whether `provider` may execute now. Transitions expired `open_quota`
   * circuits back to `closed` and expired `open_infra` circuits to `half_open`
   * (reserving the single in-flight probe slot). In `open_auth`, only a turn the user
   * asked this provider for (`userInitiated`) is allowed, one at a time.
   */
  canExecute(
    provider: ProviderId,
    mode?: string,
    opts: { userInitiated?: boolean } = {},
  ): CircuitCheckResult {
    const stored = this.store.getCircuitState(provider);
    if (!stored || stored.state === 'closed') {
      return {
        allowed: true,
        state: 'closed',
        resetsAtMs: null,
        cooldownUntilMs: null,
      };
    }

    const nowMs = this.now();
    const effectiveMode = mode ?? stored.mode ?? this.defaultMode;

    if (stored.state === 'open_quota') {
      const deadline = stored.resetsAtMs ?? stored.cooldownUntilMs;
      if (deadline !== null && nowMs >= deadline) {
        this.halfOpenProbeInFlight.delete(provider);
        this.store.upsertCircuitState({
          provider,
          mode: effectiveMode,
          state: 'closed',
          cooldownUntilMs: null,
          resetsAtMs: null,
          consecutiveFailures: 0,
          lastErrorCode: null,
          updatedAt: nowMs,
        });
        return {
          allowed: true,
          state: 'closed',
          resetsAtMs: null,
          cooldownUntilMs: null,
        };
      }
      return {
        allowed: false,
        state: 'open_quota',
        code: stored.lastErrorCode ?? ERROR_CODES.CLI_SUBSCRIPTION_CAP,
        message: deadline
          ? `Provider ${provider} reached its subscription quota window until ${new Date(deadline).toISOString()}.`
          : `Provider ${provider} reached its subscription quota window.`,
        resetsAtMs: stored.resetsAtMs,
        cooldownUntilMs: stored.cooldownUntilMs,
      };
    }

    if (stored.state === 'open_auth') {
      if (opts.userInitiated && !this.halfOpenProbeInFlight.has(provider)) {
        this.halfOpenProbeInFlight.add(provider);
        return {
          allowed: true,
          state: 'open_auth',
          resetsAtMs: null,
          cooldownUntilMs: null,
        };
      }
      return {
        allowed: false,
        state: 'open_auth',
        code: stored.lastErrorCode ?? ERROR_CODES.CLI_AUTH_EXPIRED,
        message: `Provider ${provider} authentication is expired or invalid and requires re-login.`,
        resetsAtMs: null,
        cooldownUntilMs: null,
      };
    }

    if (stored.state === 'open_infra') {
      if (stored.cooldownUntilMs !== null && nowMs >= stored.cooldownUntilMs) {
        if (this.halfOpenProbeInFlight.has(provider)) {
          return {
            allowed: false,
            state: 'half_open',
            code: ERROR_CODES.CIRCUIT_OPEN,
            message: `Provider ${provider} is already running a half-open recovery probe.`,
            resetsAtMs: null,
            cooldownUntilMs: stored.cooldownUntilMs,
          };
        }
        this.halfOpenProbeInFlight.add(provider);
        this.store.upsertCircuitState({
          provider,
          mode: effectiveMode,
          state: 'half_open',
          cooldownUntilMs: null,
          resetsAtMs: null,
          consecutiveFailures: stored.consecutiveFailures,
          lastErrorCode: stored.lastErrorCode,
          updatedAt: nowMs,
        });
        return {
          allowed: true,
          state: 'half_open',
          resetsAtMs: null,
          cooldownUntilMs: null,
        };
      }
      return {
        allowed: false,
        state: 'open_infra',
        code: ERROR_CODES.CIRCUIT_OPEN,
        message: stored.cooldownUntilMs
          ? `Provider ${provider} circuit is open after repeated failures until ${new Date(stored.cooldownUntilMs).toISOString()}.`
          : `Provider ${provider} circuit is open after repeated failures.`,
        resetsAtMs: null,
        cooldownUntilMs: stored.cooldownUntilMs,
      };
    }

    // stored.state === 'half_open'
    if (this.halfOpenProbeInFlight.has(provider)) {
      return {
        allowed: false,
        state: 'half_open',
        code: ERROR_CODES.CIRCUIT_OPEN,
        message: `Provider ${provider} is already running a half-open recovery probe.`,
        resetsAtMs: null,
        cooldownUntilMs: null,
      };
    }

    this.halfOpenProbeInFlight.add(provider);
    return {
      allowed: true,
      state: 'half_open',
      resetsAtMs: null,
      cooldownUntilMs: null,
    };
  }

  /** Whether the provider is at a limit that has not reset yet. */
  private isAtLimit(record: ProviderCircuitRecord | undefined): boolean {
    if (record?.state !== 'open_quota') return false;
    const deadline = record.resetsAtMs ?? record.cooldownUntilMs;
    return deadline === null || this.now() < deadline;
  }

  /**
   * Records a successful execution, closing the circuit and resetting failures to 0. A turn that
   * began at `startedAt` says nothing about a limit or an expired login that was found after that.
   */
  recordSuccess(
    provider: ProviderId,
    mode?: string,
    opts: { startedAt?: number } = {},
  ): ProviderCircuitRecord {
    const existing = this.store.getCircuitState(provider);
    if (
      opts.startedAt !== undefined &&
      existing &&
      (existing.state === 'open_quota' || existing.state === 'open_auth') &&
      existing.updatedAt >= opts.startedAt
    ) {
      return existing;
    }
    this.halfOpenProbeInFlight.delete(provider);
    const nowMs = this.now();
    return this.store.upsertCircuitState({
      provider,
      mode: mode ?? existing?.mode ?? this.defaultMode,
      state: 'closed',
      cooldownUntilMs: null,
      resetsAtMs: null,
      consecutiveFailures: 0,
      lastErrorCode: null,
      updatedAt: nowMs,
    });
  }

  /**
   * Immediately opens `open_quota` until `resetsAtMs` (defaulting to `now + 15m`
   * when missing, NaN, or not in the future). Zero retries.
   */
  recordQuotaCap(
    provider: ProviderId,
    resetsAtMs?: number | null,
    opts?: { mode?: string; errorCode?: string },
  ): ProviderCircuitRecord {
    this.halfOpenProbeInFlight.delete(provider);
    const existing = this.store.getCircuitState(provider);
    const nowMs = this.now();
    const resolvedReset =
      typeof resetsAtMs === 'number' && Number.isFinite(resetsAtMs) && resetsAtMs > nowMs
        ? Math.floor(resetsAtMs)
        : nowMs + this.defaultQuotaCooldownMs;

    return this.store.upsertCircuitState({
      provider,
      mode: opts?.mode ?? existing?.mode ?? this.defaultMode,
      state: 'open_quota',
      cooldownUntilMs: resolvedReset,
      resetsAtMs: resolvedReset,
      consecutiveFailures: (existing?.consecutiveFailures ?? 0) + 1,
      lastErrorCode: opts?.errorCode ?? ERROR_CODES.CLI_SUBSCRIPTION_CAP,
      updatedAt: nowMs,
    });
  }

  /**
   * Records a provider error according to the 3-way circuit classification:
   * - `RUN_ABORTED` / `CLI_MODEL_UNAVAILABLE` / `MODEL_NO_ANSWER`: does not penalize the
   *   circuit (only releases the probe lock).
   * - `CLI_SUBSCRIPTION_CAP` / `API_QUOTA_EXCEEDED`: opens `open_quota` immediately.
   * - `CLI_AUTH_EXPIRED` / `API_AUTH_INVALID`: opens `open_auth` immediately.
   * - Infra / timeout failures: increments `consecutiveFailures`; opens `open_infra`
   *   after threshold (or immediately on a failed `half_open` probe) for 60s. While
   *   `open_auth` or at a limit, they change nothing: a turn from before still failed.
   */
  recordFailure(
    provider: ProviderId,
    errorCode: string,
    opts?: { mode?: string; resetsAtMs?: number | null },
  ): ProviderCircuitRecord {
    this.halfOpenProbeInFlight.delete(provider);
    const existing = this.store.getCircuitState(provider);
    const nowMs = this.now();
    const effectiveMode = opts?.mode ?? existing?.mode ?? this.defaultMode;

    if (NEUTRAL_ERROR_CODES.has(errorCode)) {
      return existing ?? this.getState(provider);
    }

    if (QUOTA_ERROR_CODES.has(errorCode)) {
      return this.recordQuotaCap(provider, opts?.resetsAtMs, {
        mode: effectiveMode,
        errorCode,
      });
    }

    if (AUTH_ERROR_CODES.has(errorCode)) {
      return this.store.upsertCircuitState({
        provider,
        mode: effectiveMode,
        state: 'open_auth',
        cooldownUntilMs: null,
        resetsAtMs: null,
        consecutiveFailures: (existing?.consecutiveFailures ?? 0) + 1,
        lastErrorCode: errorCode,
        updatedAt: nowMs,
      });
    }

    if (existing && (existing.state === 'open_auth' || this.isAtLimit(existing))) {
      return existing;
    }

    const prevState = existing?.state ?? 'closed';
    const nextFailures = (existing?.consecutiveFailures ?? 0) + 1;
    const shouldOpen =
      prevState === 'half_open' ||
      prevState === 'open_infra' ||
      nextFailures >= this.infraFailureThreshold;

    if (shouldOpen) {
      return this.store.upsertCircuitState({
        provider,
        mode: effectiveMode,
        state: 'open_infra',
        cooldownUntilMs: nowMs + this.infraCooldownMs,
        resetsAtMs: null,
        consecutiveFailures: nextFailures,
        lastErrorCode: errorCode,
        updatedAt: nowMs,
      });
    }

    return this.store.upsertCircuitState({
      provider,
      mode: effectiveMode,
      state: 'closed',
      cooldownUntilMs: null,
      resetsAtMs: null,
      consecutiveFailures: nextFailures,
      lastErrorCode: errorCode,
      updatedAt: nowMs,
    });
  }

  /**
   * Manually resets a provider circuit back to `closed` (used after re-auth or manual override).
   */
  reset(provider: ProviderId, mode?: string): ProviderCircuitRecord {
    return this.recordSuccess(provider, mode);
  }
}
