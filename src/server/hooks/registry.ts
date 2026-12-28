import { AppError, ERROR_CODES, type ErrorCode } from '../../shared/errors.js';
import type {
  AdapterTurnRequest,
  AttachmentRecord,
  ProviderId,
  QualityTier,
  RoundKind,
  RunMode,
  RunStatus,
} from '../../shared/types.js';

export type InterceptHookName =
  | 'before_turn'
  | 'before_adapter_call'
  | 'after_round'
  | 'before_synthesis';

export type ObserverHookName = 'on_error' | 'on_run_complete';

export type HookName = InterceptHookName | ObserverHookName;

export interface BeforeTurnContext {
  threadId: string;
  runId?: string;
  prompt: string;
  mode: RunMode;
  quality: QualityTier;
  selectedAgents: ProviderId[];
  attachments?: AttachmentRecord[];
  metadata?: Record<string, unknown>;
}

export interface BeforeTurnMutation {
  prompt?: string;
  metadata?: Record<string, unknown>;
}

export interface BeforeAdapterCallContext {
  runId: string;
  threadId: string;
  roundIndex?: number;
  roundKind?: RoundKind;
  provider: ProviderId;
  request: AdapterTurnRequest;
  estimatedCostUsd?: number;
}

export interface BeforeAdapterCallMutation {
  request?: Partial<AdapterTurnRequest>;
}

export interface AfterRoundContext {
  runId: string;
  threadId: string;
  roundIndex: number;
  roundKind: RoundKind;
  succeededProviders: ProviderId[];
  failedProviders: ProviderId[];
  outputs: Partial<Record<ProviderId, string>>;
  metadata?: Record<string, unknown>;
}

export interface AfterRoundMutation {
  metadata?: Record<string, unknown>;
}

export interface BeforeSynthesisContext {
  runId: string;
  threadId: string;
  moderator: ProviderId;
  participatingAgents: ProviderId[];
  systemPrompt?: string;
  prompt?: string;
}

export interface BeforeSynthesisMutation {
  moderator?: ProviderId;
  systemPrompt?: string;
  prompt?: string;
}

export interface OnErrorContext {
  runId?: string;
  threadId?: string;
  provider?: ProviderId;
  code: ErrorCode | string;
  message: string;
  retryable?: boolean;
  cause?: unknown;
  timestamp: number;
}

export interface OnRunCompleteContext {
  runId: string;
  threadId: string;
  mode: RunMode;
  status: RunStatus;
  selectedAgents: ProviderId[];
  durationMs: number;
  hasPendingDecision?: boolean;
  consensus?: 'unanimous' | 'majority' | 'split';
  errorCode?: string | null;
  /** Who could not do its work, when that is one agent. */
  failedAgent?: ProviderId;
  /** The plan that waits has questions for the owner. */
  asksQuestions?: boolean;
  /** Until when the failed agent rests, or the plan waits. */
  untilMs?: number;
  timestamp: number;
}

export interface InterceptHookContextMap {
  before_turn: BeforeTurnContext;
  before_adapter_call: BeforeAdapterCallContext;
  after_round: AfterRoundContext;
  before_synthesis: BeforeSynthesisContext;
}

export interface InterceptHookMutationMap {
  before_turn: BeforeTurnMutation;
  before_adapter_call: BeforeAdapterCallMutation;
  after_round: AfterRoundMutation;
  before_synthesis: BeforeSynthesisMutation;
}

export interface ObserverHookContextMap {
  on_error: OnErrorContext;
  on_run_complete: OnRunCompleteContext;
}

export type HookAllowResult<TMutation extends object = Record<string, never>> = {
  action: 'allow';
  notice?: string;
  notices?: string[];
} & Partial<TMutation>;

export interface HookVetoResult {
  action: 'veto';
  code: ErrorCode | string;
  message: string;
  status?: number;
  retryable?: boolean;
  actionHint?: string;
}

export type InterceptHookResult<TMutation extends object = Record<string, never>> =
  | HookAllowResult<TMutation>
  | HookVetoResult;

export type InterceptHookHandler<K extends InterceptHookName> = (
  ctx: InterceptHookContextMap[K],
) => InterceptHookResult<InterceptHookMutationMap[K]> | Promise<InterceptHookResult<InterceptHookMutationMap[K]>>;

export type ObserverHookHandler<K extends ObserverHookName> = (
  ctx: ObserverHookContextMap[K],
) => void | Promise<void>;

export interface HookRegistrationOptions {
  timeoutMs?: number;
}

export interface HookExecutionRecord {
  hook: HookName;
  name: string;
  kind: 'intercept' | 'observer';
  action: 'allow' | 'veto' | 'ok' | 'error' | 'timeout';
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
}

export type InterceptChainResult<K extends InterceptHookName> =
  | {
      action: 'allow';
      context: InterceptHookContextMap[K];
      notices: string[];
      executions: HookExecutionRecord[];
    }
  | {
      action: 'veto';
      code: ErrorCode | string;
      message: string;
      status?: number;
      retryable?: boolean;
      actionHint?: string;
      vetoedBy: string;
      notices: string[];
      executions: HookExecutionRecord[];
    };

export interface ObserverEmitResult {
  executions: HookExecutionRecord[];
  failedCount: number;
}

export interface HookRegistryOptions {
  defaultInterceptTimeoutMs?: number;
  defaultObserverTimeoutMs?: number;
  onHookExecuted?: (record: HookExecutionRecord) => void;
}

interface RegisteredInterceptHook<K extends InterceptHookName> {
  name: string;
  handler: InterceptHookHandler<K>;
  timeoutMs: number;
}

interface RegisteredObserverHook<K extends ObserverHookName> {
  name: string;
  handler: ObserverHookHandler<K>;
  timeoutMs: number;
}

class HookTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(hook: HookName, name: string, timeoutMs: number) {
    super(`Hook "${name}" (${hook}) timed out after ${timeoutMs}ms`);
    this.name = 'HookTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

async function runWithTimeout<T>(
  hook: HookName,
  name: string,
  timeoutMs: number,
  fn: () => T | Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new HookTimeoutError(hook, name, timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([Promise.resolve().then(fn), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function applyMutation<K extends InterceptHookName>(
  hook: K,
  current: InterceptHookContextMap[K],
  result: HookAllowResult<InterceptHookMutationMap[K]>,
): InterceptHookContextMap[K] {
  switch (hook) {
    case 'before_turn': {
      const ctx = current as BeforeTurnContext;
      const mut = result as HookAllowResult<BeforeTurnMutation>;
      return {
        ...ctx,
        ...(mut.prompt !== undefined ? { prompt: mut.prompt } : {}),
        ...(mut.metadata ? { metadata: { ...ctx.metadata, ...mut.metadata } } : {}),
      } as InterceptHookContextMap[K];
    }
    case 'before_adapter_call': {
      const ctx = current as BeforeAdapterCallContext;
      const mut = result as HookAllowResult<BeforeAdapterCallMutation>;
      return {
        ...ctx,
        ...(mut.request ? { request: { ...ctx.request, ...mut.request } } : {}),
      } as InterceptHookContextMap[K];
    }
    case 'after_round': {
      const ctx = current as AfterRoundContext;
      const mut = result as HookAllowResult<AfterRoundMutation>;
      return {
        ...ctx,
        ...(mut.metadata ? { metadata: { ...ctx.metadata, ...mut.metadata } } : {}),
      } as InterceptHookContextMap[K];
    }
    case 'before_synthesis': {
      const ctx = current as BeforeSynthesisContext;
      const mut = result as HookAllowResult<BeforeSynthesisMutation>;
      return {
        ...ctx,
        ...(mut.moderator !== undefined ? { moderator: mut.moderator } : {}),
        ...(mut.systemPrompt !== undefined ? { systemPrompt: mut.systemPrompt } : {}),
        ...(mut.prompt !== undefined ? { prompt: mut.prompt } : {}),
      } as InterceptHookContextMap[K];
    }
  }
}

export class HookRegistry {
  private readonly defaultInterceptTimeoutMs: number;
  private readonly defaultObserverTimeoutMs: number;
  private readonly onHookExecuted?: (record: HookExecutionRecord) => void;

  private readonly interceptHooks: {
    [K in InterceptHookName]: RegisteredInterceptHook<K>[];
  } = {
    before_turn: [],
    before_adapter_call: [],
    after_round: [],
    before_synthesis: [],
  };

  private readonly observerHooks: {
    [K in ObserverHookName]: RegisteredObserverHook<K>[];
  } = {
    on_error: [],
    on_run_complete: [],
  };

  constructor(opts: HookRegistryOptions = {}) {
    this.defaultInterceptTimeoutMs = opts.defaultInterceptTimeoutMs ?? 5000;
    this.defaultObserverTimeoutMs = opts.defaultObserverTimeoutMs ?? 5000;
    this.onHookExecuted = opts.onHookExecuted;
  }

  registerIntercept<K extends InterceptHookName>(
    hook: K,
    name: string,
    handler: InterceptHookHandler<K>,
    opts?: HookRegistrationOptions,
  ): () => void {
    const entry: RegisteredInterceptHook<K> = {
      name,
      handler,
      timeoutMs: opts?.timeoutMs ?? this.defaultInterceptTimeoutMs,
    };
    const list = this.interceptHooks[hook];
    list.push(entry);
    return () => {
      const idx = list.indexOf(entry);
      if (idx !== -1) {
        list.splice(idx, 1);
      }
    };
  }

  registerObserver<K extends ObserverHookName>(
    hook: K,
    name: string,
    handler: ObserverHookHandler<K>,
    opts?: HookRegistrationOptions,
  ): () => void {
    const entry: RegisteredObserverHook<K> = {
      name,
      handler,
      timeoutMs: opts?.timeoutMs ?? this.defaultObserverTimeoutMs,
    };
    const list = this.observerHooks[hook];
    list.push(entry);
    return () => {
      const idx = list.indexOf(entry);
      if (idx !== -1) {
        list.splice(idx, 1);
      }
    };
  }

  onBeforeTurn(
    name: string,
    handler: InterceptHookHandler<'before_turn'>,
    opts?: HookRegistrationOptions,
  ): () => void {
    return this.registerIntercept('before_turn', name, handler, opts);
  }

  onBeforeAdapterCall(
    name: string,
    handler: InterceptHookHandler<'before_adapter_call'>,
    opts?: HookRegistrationOptions,
  ): () => void {
    return this.registerIntercept('before_adapter_call', name, handler, opts);
  }

  onAfterRound(
    name: string,
    handler: InterceptHookHandler<'after_round'>,
    opts?: HookRegistrationOptions,
  ): () => void {
    return this.registerIntercept('after_round', name, handler, opts);
  }

  onBeforeSynthesis(
    name: string,
    handler: InterceptHookHandler<'before_synthesis'>,
    opts?: HookRegistrationOptions,
  ): () => void {
    return this.registerIntercept('before_synthesis', name, handler, opts);
  }

  onError(
    name: string,
    handler: ObserverHookHandler<'on_error'>,
    opts?: HookRegistrationOptions,
  ): () => void {
    return this.registerObserver('on_error', name, handler, opts);
  }

  onRunComplete(
    name: string,
    handler: ObserverHookHandler<'on_run_complete'>,
    opts?: HookRegistrationOptions,
  ): () => void {
    return this.registerObserver('on_run_complete', name, handler, opts);
  }

  /**
   * Executes intercepting hooks sequentially with per-hook bounded timeouts.
   * Stops immediately if any hook returns `{ action: 'veto' }`, throws, or times out.
   */
  async runIntercept<K extends InterceptHookName>(
    hook: K,
    ctx: InterceptHookContextMap[K],
  ): Promise<InterceptChainResult<K>> {
    const list = [...this.interceptHooks[hook]];
    let currentCtx: InterceptHookContextMap[K] = { ...ctx };
    const notices: string[] = [];
    const executions: HookExecutionRecord[] = [];

    for (const entry of list) {
      const startMs = Date.now();
      try {
        const result = await runWithTimeout(hook, entry.name, entry.timeoutMs, () =>
          entry.handler(currentCtx),
        );
        const durationMs = Date.now() - startMs;

        if (result.action === 'veto') {
          const record: HookExecutionRecord = {
            hook,
            name: entry.name,
            kind: 'intercept',
            action: 'veto',
            durationMs,
            errorCode: result.code,
            errorMessage: result.message,
          };
          executions.push(record);
          this.notifyExecuted(record);

          return {
            action: 'veto',
            code: result.code,
            message: result.message,
            ...(result.status !== undefined ? { status: result.status } : {}),
            ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
            ...(result.actionHint !== undefined ? { actionHint: result.actionHint } : {}),
            vetoedBy: entry.name,
            notices,
            executions,
          };
        }

        if (result.notice) {
          notices.push(result.notice);
        }
        if (result.notices && result.notices.length > 0) {
          notices.push(...result.notices);
        }

        currentCtx = applyMutation(hook, currentCtx, result);

        const record: HookExecutionRecord = {
          hook,
          name: entry.name,
          kind: 'intercept',
          action: 'allow',
          durationMs,
        };
        executions.push(record);
        this.notifyExecuted(record);
      } catch (err) {
        const durationMs = Date.now() - startMs;
        const isTimeout = err instanceof HookTimeoutError;
        const code = err instanceof AppError ? err.code : ERROR_CODES.INTERNAL_ERROR;
        const message = err instanceof Error ? err.message : String(err);

        const record: HookExecutionRecord = {
          hook,
          name: entry.name,
          kind: 'intercept',
          action: isTimeout ? 'timeout' : 'error',
          durationMs,
          errorCode: code,
          errorMessage: message,
        };
        executions.push(record);
        this.notifyExecuted(record);

        return {
          action: 'veto',
          code,
          message,
          status: err instanceof AppError ? err.status : 500,
          retryable: err instanceof AppError ? err.retryable : false,
          ...(err instanceof AppError && err.actionHint ? { actionHint: err.actionHint } : {}),
          vetoedBy: entry.name,
          notices,
          executions,
        };
      }
    }

    return {
      action: 'allow',
      context: currentCtx,
      notices,
      executions,
    };
  }

  /**
   * Dispatches non-blocking observer hooks via `Promise.allSettled` with bounded timeouts.
   * Never throws: observer errors or timeouts are captured in the returned summary.
   */
  async emitObserver<K extends ObserverHookName>(
    hook: K,
    ctx: ObserverHookContextMap[K],
  ): Promise<ObserverEmitResult> {
    const list = [...this.observerHooks[hook]];
    if (list.length === 0) {
      return { executions: [], failedCount: 0 };
    }

    const settled = await Promise.allSettled(
      list.map(async (entry): Promise<HookExecutionRecord> => {
        const startMs = Date.now();
        try {
          await runWithTimeout(hook, entry.name, entry.timeoutMs, () => entry.handler(ctx));
          const record: HookExecutionRecord = {
            hook,
            name: entry.name,
            kind: 'observer',
            action: 'ok',
            durationMs: Date.now() - startMs,
          };
          this.notifyExecuted(record);
          return record;
        } catch (err) {
          const isTimeout = err instanceof HookTimeoutError;
          const record: HookExecutionRecord = {
            hook,
            name: entry.name,
            kind: 'observer',
            action: isTimeout ? 'timeout' : 'error',
            durationMs: Date.now() - startMs,
            errorCode: err instanceof AppError ? err.code : ERROR_CODES.INTERNAL_ERROR,
            errorMessage: err instanceof Error ? err.message : String(err),
          };
          this.notifyExecuted(record);
          return record;
        }
      }),
    );

    const executions: HookExecutionRecord[] = [];
    let failedCount = 0;

    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        executions.push(outcome.value);
        if (outcome.value.action === 'error' || outcome.value.action === 'timeout') {
          failedCount += 1;
        }
      } else {
        failedCount += 1;
      }
    }

    return { executions, failedCount };
  }

  runBeforeTurn(ctx: BeforeTurnContext): Promise<InterceptChainResult<'before_turn'>> {
    return this.runIntercept('before_turn', ctx);
  }

  runBeforeAdapterCall(
    ctx: BeforeAdapterCallContext,
  ): Promise<InterceptChainResult<'before_adapter_call'>> {
    return this.runIntercept('before_adapter_call', ctx);
  }

  runAfterRound(ctx: AfterRoundContext): Promise<InterceptChainResult<'after_round'>> {
    return this.runIntercept('after_round', ctx);
  }

  runBeforeSynthesis(
    ctx: BeforeSynthesisContext,
  ): Promise<InterceptChainResult<'before_synthesis'>> {
    return this.runIntercept('before_synthesis', ctx);
  }

  emitOnError(ctx: OnErrorContext): Promise<ObserverEmitResult> {
    return this.emitObserver('on_error', ctx);
  }

  emitOnRunComplete(ctx: OnRunCompleteContext): Promise<ObserverEmitResult> {
    return this.emitObserver('on_run_complete', ctx);
  }

  listHooks(): Record<HookName, string[]> {
    return {
      before_turn: this.interceptHooks.before_turn.map((h) => h.name),
      before_adapter_call: this.interceptHooks.before_adapter_call.map((h) => h.name),
      after_round: this.interceptHooks.after_round.map((h) => h.name),
      before_synthesis: this.interceptHooks.before_synthesis.map((h) => h.name),
      on_error: this.observerHooks.on_error.map((h) => h.name),
      on_run_complete: this.observerHooks.on_run_complete.map((h) => h.name),
    };
  }

  clear(): void {
    this.interceptHooks.before_turn.length = 0;
    this.interceptHooks.before_adapter_call.length = 0;
    this.interceptHooks.after_round.length = 0;
    this.interceptHooks.before_synthesis.length = 0;
    this.observerHooks.on_error.length = 0;
    this.observerHooks.on_run_complete.length = 0;
  }

  private notifyExecuted(record: HookExecutionRecord): void {
    if (!this.onHookExecuted) return;
    try {
      this.onHookExecuted(record);
    } catch {
      // Never allow telemetry callback failures to disrupt hook execution.
    }
  }
}
