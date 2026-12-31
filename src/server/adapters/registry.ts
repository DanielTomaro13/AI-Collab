import { ERROR_CODES } from '../../shared/errors.js';
import { goneHealth, type LinkedAnswer, type Place } from '../../shared/linked.js';
import type { LinkedMention } from '../../shared/mentions.js';
import { describeNotReady, whyNotReady } from '../../shared/readiness.js';
import {
  PROVIDER_IDS,
  isBuiltIn,
  type AdapterEvent,
  type AdapterTurnRequest,
  type AgentMap,
  type BuiltInId,
  type LeftOut,
  type LinkedId,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderHealth,
  type ProviderId,
  type QualityTier,
  type TransportMode,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { AppConfig } from '../config.js';
import { OWN_PORTS } from '../connections/safe-fetch.js';
import type { DbClient } from '../db/client.js';
import { LinkedAdapter } from '../linked/adapter.js';
import type { LinkedLimits } from '../linked/asking.js';
import { LinkedAis } from '../linked/linked-ais.js';
import { whyNoCompany } from '../linked/money.js';
import type { LinkedAi } from '../linked/types.js';
import { serverOf } from '../linked/view.js';
import type { Logger } from '../logger.js';
import { probeSeatbelt } from '../sandbox/seatbelt.js';
import { AntigravityApiAdapter, AntigravityCliAdapter, parseAgyNdjsonLine } from './antigravity.js';
import {
  ProviderCircuitBreaker,
  type CircuitBreakerOptions,
  type CircuitStateStore,
} from './circuit-breaker.js';
import {
  ClaudeApiAdapter,
  ClaudeCliAdapter,
  parseClaudeNdjsonLine,
  type StreamTurnRuntimeOptions,
} from './claude.js';
import { CodexCliAdapter } from './codex.js';
import { GrokApiAdapter, GrokCliAdapter, parseGrokNdjsonLine } from './grok.js';
import { MockProviderAdapter, type MockFaultOptions } from './mock.js';
import { ProviderSemaphore, type SemaphoreStats } from './semaphore.js';
import type {
  AdapterRegistryLike,
  ProcessLifecycleCallbacks,
  StreamWithControlOptions,
} from './types.js';
import { takesMachine, takesTools } from './turn-gateway.js';
import { askPlan, canAskPlan, type RateLimitListener } from './usage.js';
import type { UsageAnswer } from './usage-readings.js';

export { parseClaudeNdjsonLine, parseAgyNdjsonLine, parseGrokNdjsonLine };

export const DEFAULT_HEALTH_CACHE_TTL_MS = 45_000;
/** A run does not wait longer for a program that does not say its version. */
const VERSION_WAIT_MS = 5_000;

export interface AdapterRegistryOptions {
  config: AppConfig;
  /** SQLite-backed store (`Repository`) for circuit-breaker state persistence. */
  circuitStore: CircuitStateStore;
  logger?: Logger;
  lifecycle?: ProcessLifecycleCallbacks;
  /** Told about every plan reading that arrives while a subscription answers. */
  onRateLimit?: RateLimitListener;
  semaphore?: ProviderSemaphore;
  circuitBreaker?: ProviderCircuitBreaker;
  circuitBreakerOptions?: CircuitBreakerOptions;
  healthCacheTtlMs?: number;
  versionWaitMs?: number;
  /** Replaces the check whether the macOS sandbox works here (for tests). */
  probeSandbox?: typeof probeSeatbelt;
  /** Where the linked AIs are. Without it there are only the four. */
  linked?: { db: DbClient; dataDir: string };
  /** How long linked AIs may take (for tests). */
  linkedLimits?: Partial<LinkedLimits>;
  /** Optional custom primary adapters (useful for unit/integration tests). */
  primaryOverrides?: AgentMap<ProviderAdapter>;
  /** Optional custom API fallback adapters. */
  apiFallbackOverrides?: AgentMap<ProviderAdapter | null>;
  /** Optional default fault options applied when constructing MockProviderAdapters. */
  mockOptions?: AgentMap<MockFaultOptions>;
}

/** The codes of what keeps a linked AI from answering. */
const LINKED_CODES: Partial<Record<LeftOut['why'], string>> = {
  gone: ERROR_CODES.AI_NOT_LINKED,
  off: ERROR_CODES.AI_NOT_LINKED,
  not_here: ERROR_CODES.AI_NOT_LINKED,
  away: ERROR_CODES.AI_AWAY,
  login: ERROR_CODES.API_AUTH_INVALID,
  limit: ERROR_CODES.API_QUOTA_EXCEEDED,
  rest: ERROR_CODES.CIRCUIT_OPEN,
};

/** Endings of a linked AI that are no sign that it needs a rest: the owner changed something, or a picture did not fit. */
const NOT_ABOUT_THE_AI = new Set<string>([ERROR_CODES.ACCESS_LOWERED, ERROR_CODES.PROVIDER_UNAVAILABLE]);

interface HealthCacheEntry {
  base: ProviderHealth;
  fetchedAt: number;
}

type RuntimeAwareAdapter = ProviderAdapter & {
  streamTurn(
    req: AdapterTurnRequest,
    runtimeOpts?: StreamTurnRuntimeOptions,
  ): AsyncGenerator<AdapterEvent, void, void>;
};

/** The request for the plan's own CLI, with the project's texts and the rules for changes in it. */
export function withProjectText(request: AdapterTurnRequest): AdapterTurnRequest {
  if (!request.projectText && !request.changeRules) return request;
  const { projectText, changeRules, ...rest } = request;
  // Both come first: the end of a prompt says what to do now, and which trailer to write.
  return {
    ...rest,
    systemPrompt: [changeRules, request.systemPrompt].filter(Boolean).join('\n\n'),
    prompt: [projectText, request.prompt].filter(Boolean).join('\n\n'),
  };
}

/**
 * The paid API has no tools and gets nothing from the project folder, so a turn that moves there
 * must not be told that it has some.
 */
function withoutAccess(request: AdapterTurnRequest): AdapterTurnRequest {
  if (!request.access && !request.projectText && !request.changeRules && !request.gateway) return request;
  const { access: _access, projectText: _projectText, changeRules: _changeRules, gateway, ...rest } = request;
  const missing = gateway ? 'web search, project files and connected services' : 'web search and project files';
  const note = `Correction: ${missing} are not available for this answer. Say so where it matters.`;
  return { ...rest, systemPrompt: [request.systemPrompt, note].filter(Boolean).join('\n\n') };
}

export class AdapterRegistry implements AdapterRegistryLike {
  private readonly config: AppConfig;
  private readonly logger?: Logger;
  private readonly lifecycle?: ProcessLifecycleCallbacks;
  private readonly onRateLimit?: RateLimitListener;
  private readonly semaphore: ProviderSemaphore;
  private readonly circuitBreaker: ProviderCircuitBreaker;
  private readonly healthCacheTtlMs: number;

  private readonly primaryAdapters: AgentMap<ProviderAdapter>;
  private readonly apiFallbackAdapters: AgentMap<ProviderAdapter | null>;
  private readonly healthCache = new Map<ProviderId, HealthCacheEntry>();
  /** What each program last answered to `--version`. */
  private readonly versions = new Map<ProviderId, string>();
  private readonly versionWaitMs: number;
  private readonly probeSandbox: typeof probeSeatbelt;
  private sandboxNote?: Promise<string | null>;
  private readonly linked: LinkedAis | null;

  constructor(opts: AdapterRegistryOptions) {
    this.config = opts.config;
    this.logger = opts.logger;
    this.lifecycle = opts.lifecycle;
    this.onRateLimit = opts.onRateLimit;
    this.healthCacheTtlMs = opts.healthCacheTtlMs ?? DEFAULT_HEALTH_CACHE_TTL_MS;
    this.versionWaitMs = opts.versionWaitMs ?? VERSION_WAIT_MS;
    this.probeSandbox = opts.probeSandbox ?? probeSeatbelt;

    this.semaphore =
      opts.semaphore ??
      new ProviderSemaphore({
        maxGlobal: opts.config.maxConcurrentChildren,
        maxPerProvider: opts.config.maxConcurrentPerProvider,
      });

    this.circuitBreaker =
      opts.circuitBreaker ??
      new ProviderCircuitBreaker(opts.circuitStore, opts.circuitBreakerOptions);

    this.linked = opts.linked
      ? new LinkedAis({
          ...opts.linked,
          isMock: opts.config.defaultTransport === 'mock',
          contextBudgetTokens: opts.config.contextBudgetTokens,
          circuit: (id) => this.circuitBreaker.getState(id),
          overrides: opts.primaryOverrides,
          ...(opts.linkedLimits ? { limits: opts.linkedLimits } : {}),
        })
      : null;
    // Nobody may link the app itself.
    if (this.linked) OWN_PORTS.add(opts.config.port);

    this.primaryAdapters = {
      antigravity:
        opts.primaryOverrides?.antigravity ??
        this.buildPrimaryAdapter('antigravity', opts.mockOptions?.antigravity),
      claude:
        opts.primaryOverrides?.claude ??
        this.buildPrimaryAdapter('claude', opts.mockOptions?.claude),
      grok:
        opts.primaryOverrides?.grok ??
        this.buildPrimaryAdapter('grok', opts.mockOptions?.grok),
      codex:
        opts.primaryOverrides?.codex ??
        this.buildPrimaryAdapter('codex', opts.mockOptions?.codex),
    };

    this.apiFallbackAdapters = {
      antigravity:
        opts.apiFallbackOverrides?.antigravity !== undefined
          ? opts.apiFallbackOverrides.antigravity
          : this.buildApiFallbackAdapter('antigravity'),
      claude:
        opts.apiFallbackOverrides?.claude !== undefined
          ? opts.apiFallbackOverrides.claude
          : this.buildApiFallbackAdapter('claude'),
      grok:
        opts.apiFallbackOverrides?.grok !== undefined
          ? opts.apiFallbackOverrides.grok
          : this.buildApiFallbackAdapter('grok'),
      codex: opts.apiFallbackOverrides?.codex ?? null,
    };
  }

  private buildPrimaryAdapter(
    provider: BuiltInId,
    mockOpts?: MockFaultOptions,
  ): ProviderAdapter {
    const providerCfg = this.config.providers[provider];
    if (providerCfg.transport === 'mock') {
      return new MockProviderAdapter({
        id: provider,
        models: {
          fast: providerCfg.models.fast,
          deep: providerCfg.models.deep,
        },
        ...mockOpts,
      });
    }

    if (providerCfg.transport === 'api') {
      switch (provider) {
        case 'claude':
          return new ClaudeApiAdapter(this.config, this.logger);
        case 'antigravity':
          return new AntigravityApiAdapter(this.config, this.logger);
        case 'grok':
          return new GrokApiAdapter(this.config, this.logger);
        case 'codex':
          break;
      }
    }

    switch (provider) {
      case 'claude':
        return new ClaudeCliAdapter(this.config, this.logger);
      case 'antigravity':
        return new AntigravityCliAdapter(this.config, this.logger);
      case 'grok':
        return new GrokCliAdapter(this.config, this.logger);
      case 'codex':
        return new CodexCliAdapter(this.config, this.logger);
    }
  }

  private buildApiFallbackAdapter(provider: BuiltInId): ProviderAdapter | null {
    const providerCfg = this.config.providers[provider];
    if (!providerCfg.apiKey) return null;

    switch (provider) {
      case 'claude':
        return new ClaudeApiAdapter(this.config, this.logger);
      case 'antigravity':
        return new AntigravityApiAdapter(this.config, this.logger);
      case 'grok':
        return new GrokApiAdapter(this.config, this.logger);
      case 'codex':
        return null;
    }
  }

  getAdapter(provider: ProviderId): ProviderAdapter {
    if (!isBuiltIn(provider)) return this.linked?.adapterOf(provider) ?? new LinkedAdapter(provider);
    return this.primaryAdapters[provider]!;
  }

  private hasKey(provider: ProviderId): boolean {
    return isBuiltIn(provider) && Boolean(this.config.providers[provider].apiKey);
  }

  getApiFallbackAdapter(provider: ProviderId): ProviderAdapter | null {
    const primary = this.getAdapter(provider);
    if (primary.transport === 'api') {
      return this.hasKey(provider) ? primary : null;
    }
    return this.apiFallbackAdapters[provider] ?? null;
  }

  getSemaphoreStats(): SemaphoreStats {
    return this.semaphore.getStats();
  }

  getCircuitBreaker(): ProviderCircuitBreaker {
    return this.circuitBreaker;
  }

  getCapabilities(provider: ProviderId): ProviderCapabilities {
    if (!isBuiltIn(provider)) return (this.linked?.known(provider) ?? goneHealth(provider)).capabilities;
    const { capabilities, transport } = this.getAdapter(provider);
    if (transport !== 'cli-oneshot' || capabilities.connections) return capabilities;
    const version = this.versions.get(provider);
    return {
      ...capabilities,
      connections: takesTools(provider, version) ? 'yes' : 'too_old',
      machine: takesMachine(provider, version) ? 'yes' : 'too_old',
    };
  }

  async learnVersions(providers: readonly ProviderId[]): Promise<void> {
    const unsure = providers.filter((provider) => {
      const { connections, machine } = this.getCapabilities(provider);
      return connections === 'too_old' || machine === 'too_old';
    });
    if (unsure.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.versionWaitMs);
    });
    // A program that was too old is looked at again like any other, so that an update counts.
    const checks = unsure.map((provider) => this.getHealth(provider));
    await Promise.race([Promise.allSettled(checks), enough]);
    clearTimeout(timer);
  }

  getConfiguredTransport(provider: ProviderId): TransportMode {
    return this.getAdapter(provider).transport;
  }

  hasApiFallback(provider: ProviderId): boolean {
    return this.getApiFallbackAdapter(provider) !== null;
  }

  async getHealth(provider: ProviderId, forceRefresh = false): Promise<ProviderHealth> {
    if (!isBuiltIn(provider)) return this.linked?.health(provider, forceRefresh) ?? goneHealth(provider);
    const now = Date.now();
    const cached = this.healthCache.get(provider);

    let base: ProviderHealth;
    if (!forceRefresh && cached && now - cached.fetchedAt < this.healthCacheTtlMs) {
      base = cached.base;
    } else {
      base = await this.getAdapter(provider).healthCheck();
      if (base.cliVersion) this.versions.set(provider, base.cliVersion);
      if (base.transport === 'cli-oneshot' && base.ready) {
        const note = await (this.sandboxNote ??= this.checkSandbox());
        if (note) base = { ...base, detail: [base.detail, note].filter(Boolean).join(' ') };
      }
      this.healthCache.set(provider, { base, fetchedAt: now });
    }

    const circuit = this.circuitBreaker.getState(provider);
    const hasApi = this.hasApiFallback(provider);
    const circuitAllows = circuit.state === 'closed' || circuit.state === 'half_open';
    // A CLI that says it is signed out is shown like one whose last turn failed for that reason.
    const signedOut = base.authStatus === 'expired' && circuitAllows;
    const canAutoFallback =
      this.config.autoApiFallback && base.transport === 'cli-oneshot' && hasApi;

    return {
      ...base,
      hasApiFallback: hasApi,
      circuitState: signedOut ? 'open_auth' : circuit.state,
      resetsAtMs: circuit.resetsAtMs,
      cooldownUntilMs: circuit.cooldownUntilMs,
      authStatus: circuit.state === 'open_auth' ? 'expired' : base.authStatus,
      ready: signedOut ? canAutoFallback : base.ready && (circuitAllows || canAutoFallback),
      ...(circuit.lastErrorCode
        ? { lastErrorCode: circuit.lastErrorCode }
        : base.lastErrorCode
          ? { lastErrorCode: base.lastErrorCode }
          : {}),
    };
  }

  /** Says so when CLIs run without the macOS sandbox. It does not change while the server runs. */
  private async checkSandbox(): Promise<string | null> {
    const mode = this.config.sandboxMode;
    if (mode === 'off') return 'Runs without the macOS sandbox, because SANDBOX_MODE is off.';
    const probe = await this.probeSandbox();
    // In strict mode a turn is refused with its own message.
    if (probe.available || mode === 'strict') return null;
    this.logger?.warn('sandbox_unavailable', { sandboxMode: mode, reason: probe.reason });
    return 'Runs without the macOS sandbox, which does not work here. `npm run doctor` shows why.';
  }

  async getAllHealth(forceRefresh = false): Promise<ProviderHealth[]> {
    return Promise.all(PROVIDER_IDS.map((provider) => this.getHealth(provider, forceRefresh)));
  }

  async getLinkedHealth(look = false): Promise<ProviderHealth[]> {
    return this.linked?.allHealth(look) ?? [];
  }

  ids(): ProviderId[] {
    return [...PROVIDER_IDS, ...(this.linked?.there() ?? []).map(({ id }) => id)];
  }

  has(provider: ProviderId): boolean {
    return isBuiltIn(provider) || this.linkedOf(provider) !== null;
  }

  linkedOf(provider: ProviderId): LinkedAi | null {
    return this.linked?.get(provider) ?? null;
  }

  linkedMentions(): LinkedMention[] {
    return this.linked?.mentions() ?? [];
  }

  async linkedAnswer(): Promise<LinkedAnswer | null> {
    return this.linked?.answer() ?? null;
  }

  /** One that is gone counts as a company, which may do least. */
  placeOf(provider: ProviderId): Place | 'built-in' {
    return isBuiltIn(provider) ? 'built-in' : (this.linkedOf(provider)?.place ?? 'company');
  }

  costsMoney(provider: ProviderId): boolean {
    return isBuiltIn(provider) ? this.getConfiguredTransport(provider) === 'api' : this.placeOf(provider) === 'company';
  }

  roomOf(provider: ProviderId, quality: QualityTier): number | null {
    return this.linked?.roomOf(provider, quality) ?? null;
  }

  canAskUsage(provider: ProviderId): boolean {
    if (!isBuiltIn(provider)) return false;
    const primary = this.getAdapter(provider);
    return primary.readUsage !== undefined || canAskPlan(provider, primary.transport);
  }

  async askUsage(provider: ProviderId): Promise<UsageAnswer> {
    const primary = this.getAdapter(provider);
    if (!primary.readUsage) {
      return askPlan(provider, {
        config: this.config,
        ...(this.logger ? { logger: this.logger } : {}),
        ...(this.lifecycle ? { lifecycle: this.lifecycle } : {}),
      });
    }
    const windows = await primary.readUsage().catch(() => null);
    return windows ? { windows } : { note: 'There are no figures right now.' };
  }

  peekCircuit(provider: ProviderId): { allowed: boolean; state: string; untilMs?: number; resetsAtMs?: number } {
    // An own computer has to work the second it is switched on, so it never rests.
    if (!isBuiltIn(provider) && !this.costsMoney(provider)) return { allowed: true, state: 'closed' };
    const { allowed, state, resetsAtMs, cooldownUntilMs } = this.circuitBreaker.peekStatus(provider);
    const untilMs = resetsAtMs ?? cooldownUntilMs;
    return {
      allowed,
      state,
      ...(untilMs !== null ? { untilMs } : {}),
      ...(resetsAtMs !== null ? { resetsAtMs } : {}),
    };
  }

  async isUsable(
    provider: ProviderId,
    forceApiFallback = false,
  ): Promise<{ ok: boolean; code?: string; message?: string; resetsAtMs?: number }> {
    if (!isBuiltIn(provider)) {
      const problem = whyNotReady(await this.getHealth(provider, true));
      if (!problem) return { ok: true };
      return { ok: false, code: LINKED_CODES[problem.why], message: `${describeNotReady({ agent: provider, ...problem })}.` };
    }
    if (forceApiFallback) {
      if (this.hasApiFallback(provider)) {
        return { ok: true };
      }
      return {
        ok: false,
        code: ERROR_CODES.API_KEY_MISSING,
        message: `There is no API key for ${agentName(provider)}.`,
      };
    }

    const primary = this.getAdapter(provider);
    if (primary.transport === 'api' && !this.hasKey(provider)) {
      return {
        ok: false,
        code: ERROR_CODES.API_KEY_MISSING,
        message: `There is no API key for ${agentName(provider)}.`,
      };
    }

    const status = this.circuitBreaker.peekStatus(provider);
    if (!status.allowed) {
      if (
        this.config.autoApiFallback &&
        primary.transport === 'cli-oneshot' &&
        this.hasApiFallback(provider)
      ) {
        return { ok: true };
      }
      return {
        ok: false,
        code: status.code ?? ERROR_CODES.CIRCUIT_OPEN,
        message: status.message ?? `${agentName(provider)} is not ready right now.`,
        ...(status.resetsAtMs !== null ? { resetsAtMs: status.resetsAtMs } : {}),
      };
    }

    // ChatGPT is optional. Without this check a run would start with it and then fail.
    if (provider === 'codex' && !(await this.isSetUp(provider))) {
      return {
        ok: false,
        code: ERROR_CODES.CLI_NOT_FOUND,
        message: 'ChatGPT is not set up on your Mac.',
      };
    }

    return { ok: true };
  }

  /** A "no" is checked again, so that signing in works at once and not when the cache expires. */
  private async isSetUp(provider: ProviderId): Promise<boolean> {
    if ((await this.getHealth(provider)).authStatus !== 'missing') return true;
    return (await this.getHealth(provider, true)).authStatus !== 'missing';
  }

  async *streamTurn(opts: StreamWithControlOptions): AsyncGenerator<AdapterEvent, void, void> {
    const { request, messageId, forceApiFallback, neverPaid, userInitiated, onQueue } = opts;
    const provider = request.provider;
    if (!isBuiltIn(provider)) {
      yield* this.streamLinked(provider, opts);
      return;
    }
    const primary = this.getAdapter(provider);
    const apiFallback =
      neverPaid || request.planOnly ? null : this.getApiFallbackAdapter(provider);
    const autoApi = this.config.autoApiFallback && !opts.noAutoApi;
    // Whoever begins the answer anew does not know what the first try has already done for the owner.
    const mayBeginAnew = () => autoApi && request.gateway?.used() !== true;

    if (neverPaid && (forceApiFallback || primary.transport === 'api')) {
      yield {
        type: 'error',
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        message: `${agentName(provider)} can only answer over the paid API.`,
        retryable: false,
      };
      return;
    }

    const explicitApi = Boolean(forceApiFallback || request.transportOverride === 'api');
    let activeAdapter: ProviderAdapter = primary;
    let usingApiFallback = false;
    let probingLogin = false;

    if (explicitApi) {
      if (!apiFallback) {
        yield {
          type: 'error',
          code: ERROR_CODES.API_KEY_MISSING,
          message: `There is no API key for ${agentName(provider)}.`,
          retryable: false,
        };
        return;
      }
      activeAdapter = apiFallback;
      usingApiFallback = primary.transport !== 'api';
    } else {
      const check = this.circuitBreaker.canExecute(provider, primary.transport, { userInitiated });
      probingLogin = check.allowed && check.state === 'open_auth';
      if (!check.allowed) {
        if (
          autoApi &&
          primary.transport === 'cli-oneshot' &&
          apiFallback !== null
        ) {
          this.logger?.info('auto_api_fallback_on_open_circuit', {
            provider,
            circuitState: check.state,
            runId: request.runId,
          });
          activeAdapter = apiFallback;
          usingApiFallback = true;
        } else {
          yield {
            type: 'error',
            code: check.code ?? ERROR_CODES.CIRCUIT_OPEN,
            message: check.message ?? `${agentName(provider)} is not ready right now.`,
            retryable: false,
            ...(check.resetsAtMs !== null ? { resetsAtMs: check.resetsAtMs } : {}),
          };
          return;
        }
      }
    }

    if (request.attachments && request.attachments.length > 0 && !activeAdapter.capabilities.supportsImages) {
      if (!explicitApi && !usingApiFallback) {
        // The primary adapter will not run, so free any recovery probe it had claimed.
        this.circuitBreaker.recordFailure(provider, ERROR_CODES.RUN_ABORTED);
        probingLogin = false;
      }
      if (apiFallback?.capabilities.supportsImages) {
        this.logger?.info('api_fallback_for_image_attachments', {
          provider,
          runId: request.runId,
        });
        activeAdapter = apiFallback;
        usingApiFallback = primary.transport !== 'api';
      } else {
        yield {
          type: 'error',
          code: ERROR_CODES.PROVIDER_UNAVAILABLE,
          message: `${agentName(provider)} cannot look at pictures.`,
          retryable: false,
        };
        return;
      }
    }

    let release: (() => void) | null = null;
    let waited = false;
    try {
      release = await this.semaphore.acquire(provider, request.signal, () => {
        waited = true;
        onQueue?.(true);
      });
    } catch (err) {
      if (!usingApiFallback) {
        this.circuitBreaker.recordFailure(provider, ERROR_CODES.RUN_ABORTED);
      }
      yield {
        type: 'error',
        code: ERROR_CODES.RUN_ABORTED,
        message: err instanceof Error ? err.message : `Stopped while waiting for ${agentName(provider)}.`,
        retryable: false,
      };
      return;
    }

    // A login check began before anything it could find out, so its success always counts.
    const startedAt = probingLogin ? undefined : Date.now();
    let sawTerminal = false;
    let emittedText = false;

    const runtimeOpts: StreamTurnRuntimeOptions = {
      ...(this.lifecycle ? { lifecycle: this.lifecycle } : {}),
      ...(messageId ? { messageId } : {}),
    };

    try {
      if (waited) {
        onQueue?.(false);
        if (opts.stillFits?.() === false) return;
      }
      const stream = (activeAdapter as RuntimeAwareAdapter).streamTurn(
        activeAdapter === primary && primary.transport !== 'api' ? withProjectText(request) : withoutAccess(request),
        runtimeOpts,
      );
      for await (const ev of stream) {
        if (ev.type === 'text_delta' && ev.text.length > 0) {
          emittedText = true;
          yield ev;
          continue;
        }

        if (ev.type === 'done') {
          sawTerminal = true;
          if (!usingApiFallback) {
            this.circuitBreaker.recordSuccess(provider, activeAdapter.transport, { startedAt });
          }
          yield ev;
          continue;
        }

        if (ev.type === 'error') {
          sawTerminal = true;

          if (ev.code === ERROR_CODES.CLI_SUBSCRIPTION_CAP) {
            this.circuitBreaker.recordQuotaCap(provider, ev.resetsAtMs, {
              mode: activeAdapter.transport,
              errorCode: ev.code,
            });

            // Auto API fallback ONLY when explicitly opted in (`AUTO_API_FALLBACK=true`),
            // never surprising users with API charges by default.
            if (
              mayBeginAnew() &&
              !usingApiFallback &&
              !explicitApi &&
              activeAdapter.transport === 'cli-oneshot' &&
              !emittedText &&
              apiFallback !== null
            ) {
              this.logger?.info('auto_api_fallback_on_subscription_cap', {
                provider,
                runId: request.runId,
                resetsAtMs: ev.resetsAtMs,
              });
              for await (const fallbackEv of apiFallback.streamTurn(withoutAccess(request))) {
                yield fallbackEv;
              }
              return;
            }

            yield ev;
            return;
          }

          if (ev.code === ERROR_CODES.RUN_ABORTED) {
            if (!usingApiFallback) {
              this.circuitBreaker.recordFailure(provider, ERROR_CODES.RUN_ABORTED);
            }
            yield ev;
            return;
          }

          if (!usingApiFallback) {
            this.circuitBreaker.recordFailure(provider, ev.code, {
              mode: activeAdapter.transport,
              resetsAtMs: ev.resetsAtMs,
            });
          }

          // A paused provider normally goes straight to the API when that is switched on, so a
          // login check that fails must end up there too.
          if (
            probingLogin &&
            mayBeginAnew() &&
            activeAdapter.transport === 'cli-oneshot' &&
            !emittedText &&
            apiFallback !== null
          ) {
            this.logger?.info('auto_api_fallback_on_open_circuit', {
              provider,
              circuitState: this.circuitBreaker.getState(provider).state,
              runId: request.runId,
            });
            yield* apiFallback.streamTurn(withoutAccess(request));
            return;
          }

          yield ev;
          return;
        }

        if (ev.type === 'rate_limit' && activeAdapter.transport !== 'api') {
          this.onRateLimit?.(request, ev);
        }
        yield ev;
      }
    } finally {
      if (!sawTerminal && !usingApiFallback) {
        // Release any half-open probe lock if the consumer exited early without error/done.
        this.circuitBreaker.recordFailure(provider, ERROR_CODES.RUN_ABORTED);
      }
      release();
    }
  }

  /** There is no paid API behind a linked AI and nobody who answers instead. Only companies can come to rest. */
  private async *streamLinked(id: LinkedId, opts: StreamWithControlOptions): AsyncGenerator<AdapterEvent, void, void> {
    const { request, messageId, neverPaid, userInitiated, onQueue } = opts;
    const refusal = (code: string, message: string) => ({ type: 'error', code, message, retryable: false }) as const;
    const ai = this.linkedOf(id);
    if (!ai?.isOn) {
      yield refusal(ERROR_CODES.AI_NOT_LINKED, `${describeNotReady({ agent: id, why: ai ? 'off' : 'gone' })}.`);
      return;
    }
    const isCompany = ai.place === 'company';
    if (neverPaid && isCompany) {
      yield refusal(ERROR_CODES.PROVIDER_UNAVAILABLE, `${describeNotReady({ agent: id, why: whyNoCompany(ai) })}, so it does not answer here by itself.`);
      return;
    }
    if (request.attachments?.length && !ai.settings.seesPictures) {
      yield refusal(ERROR_CODES.PROVIDER_UNAVAILABLE, `${agentName(id)} cannot look at pictures.`);
      return;
    }
    const check = isCompany ? this.circuitBreaker.canExecute(id, 'linked', { userInitiated }) : null;
    // Without credit a question costs nothing, and the owner may just have topped it up.
    if (check && !check.allowed && !(userInitiated && check.state === 'open_quota')) {
      yield {
        ...refusal(check.code ?? ERROR_CODES.CIRCUIT_OPEN, check.message ?? `${agentName(id)} is not ready right now.`),
        ...(check.resetsAtMs === null ? {} : { resetsAtMs: check.resetsAtMs }),
      };
      return;
    }
    const failed = (code: string, resetsAtMs?: number): void => {
      if (!isCompany) return;
      this.circuitBreaker.recordFailure(id, NOT_ABOUT_THE_AI.has(code) ? ERROR_CODES.RUN_ABORTED : code, { mode: 'linked', resetsAtMs });
    };

    const server = serverOf(ai);
    let release: () => void;
    let waited = false;
    try {
      release = await this.semaphore.acquire(
        id,
        request.signal,
        () => {
          waited = true;
          onQueue?.(true);
        },
        { ...(server ? { key: server, most: 1 } : {}), goesFirst: opts.goesFirst === true },
      );
    } catch {
      failed(ERROR_CODES.RUN_ABORTED);
      yield refusal(ERROR_CODES.RUN_ABORTED, `Stopped while waiting for ${agentName(id)}.`);
      return;
    }

    // A check of the key began before anything it could find out, so its success always counts.
    const startedAt = check?.state === 'open_auth' ? undefined : Date.now();
    let hasEnded = false;
    try {
      if (waited) {
        onQueue?.(false);
        if (opts.stillFits?.() === false) return;
      }
      const { shorter } = request;
      const whole: AdapterTurnRequest = {
        ...withProjectText(request),
        ...(shorter
          ? {
              shorter: (room) => {
                const next = shorter(room);
                return next && withProjectText({ ...request, ...next });
              },
            }
          : {}),
      };
      for await (const event of (this.getAdapter(id) as RuntimeAwareAdapter).streamTurn(whole, messageId ? { messageId } : {})) {
        if (event.type === 'done') {
          hasEnded = true;
          if (isCompany) this.circuitBreaker.recordSuccess(id, 'linked', { startedAt });
        } else if (event.type === 'error') {
          hasEnded = true;
          failed(event.code, event.resetsAtMs);
        }
        yield event;
        if (event.type === 'error') return;
      }
    } finally {
      // Whoever stopped listening says nothing about the AI.
      if (!hasEnded) failed(ERROR_CODES.RUN_ABORTED);
      release();
    }
  }

  resetCircuit(provider: ProviderId): void {
    if (!isBuiltIn(provider)) this.linked?.forget(provider);
    this.circuitBreaker.reset(provider, this.getAdapter(provider).transport);
    this.healthCache.delete(provider);
  }

  async dispose(): Promise<void> {
    const seen = new Set<ProviderAdapter>();
    const toDispose: ProviderAdapter[] = [];

    for (const provider of PROVIDER_IDS) {
      const p = this.getAdapter(provider);
      if (!seen.has(p)) {
        seen.add(p);
        toDispose.push(p);
      }
      const fb = this.apiFallbackAdapters[provider];
      if (fb && !seen.has(fb)) {
        seen.add(fb);
        toDispose.push(fb);
      }
    }

    toDispose.push(...(this.linked?.allAdapters() ?? []));
    await Promise.allSettled(toDispose.map((adapter) => adapter.dispose?.() ?? Promise.resolve()));
    this.healthCache.clear();
  }
}
