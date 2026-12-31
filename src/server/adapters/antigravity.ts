import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ERROR_CODES } from '../../shared/errors.js';
import {
  SafeModelIdSchema,
  type AdapterEvent,
  type AdapterTurnRequest,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderHealth,
  type TokenUsage,
} from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { TurnAccess } from '../../shared/access.js';
import type { Logger } from '../logger.js';
import {
  ensureExternalSandboxDir,
  ensureIsolatedProviderDir,
  ensureStateDir,
  wrapWithSeatbelt,
} from '../sandbox/seatbelt.js';
import { escapeXmlDelimiter } from '../orchestrator/prompts.js';
import {
  blankApiReply,
  blankCliReply,
  mentionsHttp401,
  ranOutOfTime,
  thinkingTokensIn,
  UnreadEventTally,
} from './reply-checks.js';
import { cliReadiness, LoginCheck } from './login-check.js';
import {
  probeCliBinary,
  resolveBinaryOnPath,
  runNdjsonProcess,
} from './process-runner.js';
import {
  AGY_TOO_OLD_MESSAGE,
  agyLimitsRejected,
  agyModeProblem,
  agyTakesSettings,
  agyTellsLogin,
  AgyToolReader,
  isAgyToolStep,
  writeAgyAccessSettings,
} from './antigravity-access.js';
import { apiHttpError, apiModelId, howReplyEnded } from './api-replies.js';
import { ensureAgyWorkspace, makeAgyTurnFolder, withoutFileMentions } from './antigravity-guard.js';
import type { StreamTurnRuntimeOptions } from './claude.js';
import { describeFolderFiles } from './folder-list.js';
import { asRecord, TOOL_TURN_MAX_STDOUT_BYTES, ToolLog, withFolderNote } from './tool-use.js';
import { LONGEST_CALL_SECONDS, reachesThisMac, runsWithTools } from './turn-gateway.js';

const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

/** The Gemini API does not have the CLI's own models. ANTIGRAVITY_API_MODEL_* in .env replaces these. */
const ANTIGRAVITY_API_MODEL_FALLBACKS: Record<string, string> = {
  'gemini-4-hydrogen-low': 'gemini-2.5-flash',
  'gemini-4-hydrogen-high': 'gemini-2.5-pro',
};

export interface AgyParseOptions {
  hasStreamedText?: boolean;
  hasStreamedThinking?: boolean;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeResetTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0) {
      return num < 1_000_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function extractAgyUsage(raw: unknown, costUsd?: unknown): TokenUsage | null {
  const u = asRecord(raw);
  const inputTokens = u
    ? asFiniteNumber(u.input_tokens ?? u.inputTokens ?? u.promptTokenCount ?? u.prompt_tokens)
    : undefined;
  const outputTokens = u
    ? asFiniteNumber(
        u.output_tokens ?? u.outputTokens ?? u.candidatesTokenCount ?? u.completion_tokens,
      )
    : undefined;
  const thinkingTokens = thinkingTokensIn({
    input: asFiniteNumber(u?.promptTokenCount),
    output: outputTokens,
    total: asFiniteNumber(u?.totalTokenCount),
  });
  const cachedTokens = u
    ? asFiniteNumber(
        u.cached_tokens ??
          u.cachedTokens ??
          u.cachedContentTokenCount ??
          u.cache_read_input_tokens ??
          u.cache_read_tokens,
      )
    : undefined;
  const cost = asFiniteNumber(costUsd ?? (u ? (u.cost_usd ?? u.costUsd) : undefined));

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedTokens === undefined &&
    cost === undefined
  ) {
    return null;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

function classifyAgyCliError(
  text: string,
  resetsAtMs?: number,
): { code: string; message: string; retryable: boolean; resetsAtMs?: number } {
  const clean = text.trim() || 'Antigravity CLI returned an error.';
  if (
    mentionsHttp401(clean) ||
    /\b(UNAUTHENTICATED|not logged in|please sign in|agy login|authentication|invalid credentials|oauth|token expired|unauthorized|PERMISSION_DENIED)\b/i.test(
      clean,
    )
  ) {
    return {
      code: ERROR_CODES.CLI_AUTH_EXPIRED,
      message: clean,
      retryable: false,
    };
  }
  if (
    /\b(RESOURCE_EXHAUSTED|quota|rate[_\s-]?limit|usage limit|limit reached|too many requests|429)\b/i.test(
      clean,
    )
  ) {
    return {
      code: ERROR_CODES.CLI_SUBSCRIPTION_CAP,
      message: clean,
      retryable: false,
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    };
  }
  return {
    code: ERROR_CODES.CLI_EXIT_NONZERO,
    message: clean,
    retryable: true,
  };
}

function agyFrameKind(obj: Record<string, unknown>): string {
  if (typeof obj.event === 'string' && obj.event.trim().length > 0) {
    return obj.event.trim().toLowerCase();
  }
  if (typeof obj.type === 'string' && obj.type.trim().length > 0) {
    return obj.type.trim().toLowerCase();
  }
  return '';
}

function isAgySuccessStatus(status: string): boolean {
  return status === 'success' || status === 'ok' || status === 'completed';
}

function isAgyErrorStatus(status: string): boolean {
  return (
    status === 'error' ||
    status === 'failed' ||
    status === 'failure' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    status === 'timeout'
  );
}

/**
 * Builds `agy` 1.6.4 argv for a one-shot stream-json turn.
 * `--print-timeout` must be a Go duration (`180s`); the prompt is passed as
 * `--print=<prompt>` so a leading `-` is never consumed as a flag. Bare `-p`
 * plus stdin fails on 1.6.4 because `-p`/`--print` takes a string argument.
 * `limits.settingsPath` is null for versions that have no `--settings`.
 */
export function buildAgyCliArgs(opts: {
  model: string;
  printTimeoutSec: number;
  prompt: string;
  jsonSchema?: unknown;
  limits?: { settingsPath: string | null };
}): string[] {
  const timeoutSec = Math.max(10, Math.ceil(opts.printTimeoutSec));
  const cliArgs: string[] = [
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--print-timeout',
    `${timeoutSec}s`,
    '--model',
    opts.model,
  ];
  // This also chooses the mode: `--mode` has no value for the one that asks before it acts.
  if (opts.limits?.settingsPath) cliArgs.push('--settings', opts.limits.settingsPath);
  if (opts.jsonSchema !== undefined) {
    cliArgs.push('--json-schema', JSON.stringify(opts.jsonSchema));
  }
  cliArgs.push(`--print=${opts.prompt}`);
  return cliArgs;
}

/**
 * Builds the `--print=` payload, wrapping an optional system prompt the same
 * way the previous stdin transport did.
 */
export function buildAgyPrintPrompt(req: Pick<AdapterTurnRequest, 'prompt' | 'systemPrompt'>): string {
  const sys = req.systemPrompt.trim();
  const safePrompt = escapeXmlDelimiter(req.prompt, 'system_instructions');
  if (!sys) return safePrompt;
  const safeSys = escapeXmlDelimiter(sys, 'system_instructions');
  return `<system_instructions>\n${safeSys}\n</system_instructions>\n\n${safePrompt}`;
}

/**
 * Defensive NDJSON line parser for Antigravity (`agy --output-format stream-json --print=<prompt>`).
 * Supports both legacy `type`-keyed frames and `agy` 1.6.4 `event`-keyed frames:
 * `init`, `step_update` (`text_delta` / reasoning), `result` (`status` / `response` / `usage`),
 * `rate_limit`, and `RESOURCE_EXHAUSTED`/quota/auth error frames.
 * Exported directly for Layer 2 golden fixture tests.
 */
export function parseAgyNdjsonLine(
  line: string,
  opts: AgyParseOptions = {},
): AdapterEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const obj = asRecord(parsed);
  if (!obj) return [];

  const type = agyFrameKind(obj);
  const events: AdapterEvent[] = [];

  if (type === 'init' || type === 'session_init' || type === 'system') {
    const initObj = asRecord(obj.init);
    const model =
      (typeof obj.model === 'string' && obj.model) ||
      (typeof obj.model_id === 'string' && obj.model_id) ||
      (initObj && typeof initObj.model === 'string' && initObj.model) ||
      (initObj && typeof initObj.model_id === 'string' && initObj.model_id) ||
      'antigravity';
    events.push({
      type: 'init',
      provider: 'antigravity',
      transport: 'cli-oneshot',
      model,
    });
    return events;
  }

  if (type === 'rate_limit' || type === 'rate_limit_event') {
    const info = asRecord(obj.rate_limit_info) ?? obj;
    const rawStatus = typeof info.status === 'string' ? info.status.toLowerCase() : 'limited';
    const status: 'allowed' | 'limited' =
      rawStatus === 'allowed' || rawStatus === 'ok' ? 'allowed' : 'limited';
    const resetsAtMs = normalizeResetTimestampMs(
      info.resetsAt ?? info.resets_at ?? info.retry_after_ms,
    );
    const rateLimitType =
      typeof info.rateLimitType === 'string'
        ? info.rateLimitType
        : typeof info.rate_limit_type === 'string'
          ? info.rate_limit_type
          : undefined;
    const message = typeof info.message === 'string' ? info.message : undefined;
    events.push({
      type: 'rate_limit',
      status,
      ...(rateLimitType ? { rateLimitType } : {}),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
      ...(message ? { message } : {}),
    });
    return events;
  }

  if (
    type === 'step_update' ||
    type === 'delta' ||
    type === 'chunk' ||
    type === 'content' ||
    type === 'message_delta'
  ) {
    const step =
      asRecord(obj.step_update) ??
      asRecord(obj.step) ??
      asRecord(obj.delta) ??
      asRecord(obj.data) ??
      obj;
    const kind =
      typeof step.kind === 'string'
        ? step.kind.toLowerCase()
        : typeof obj.kind === 'string'
          ? obj.kind.toLowerCase()
          : '';
    const stepType = typeof step.step_type === 'string' ? step.step_type.toLowerCase() : '';

    if (stepType === 'user_input' || isAgyToolStep(step)) {
      const usage = extractAgyUsage(obj.usage ?? step.usage, obj.cost_usd);
      if (usage) {
        events.push({ type: 'usage', usage });
      }
      return events;
    }

    const isReasoningStep =
      kind === 'reasoning' ||
      kind === 'thinking' ||
      kind === 'thought' ||
      stepType === 'reasoning' ||
      stepType === 'thinking' ||
      stepType === 'thought' ||
      stepType === 'agent_thought';

    const reasoningText =
      (typeof step.reasoning === 'string' && step.reasoning) ||
      (typeof step.thinking === 'string' && step.thinking) ||
      (typeof step.thought === 'string' && step.thought) ||
      (typeof obj.reasoning === 'string' && obj.reasoning) ||
      (typeof obj.thinking === 'string' && obj.thinking) ||
      (isReasoningStep
        ? (typeof step.text_delta === 'string' && step.text_delta) ||
          (typeof step.text === 'string' && step.text) ||
          (typeof step.content === 'string' && step.content) ||
          (typeof obj.text === 'string' && obj.text) ||
          ''
        : '');

    if (reasoningText.length > 0) {
      events.push({ type: 'thinking_delta', text: reasoningText });
    }

    if (!isReasoningStep) {
      const textChunk =
        (typeof step.text_delta === 'string' && step.text_delta) ||
        (typeof obj.text_delta === 'string' && obj.text_delta) ||
        (typeof step.text === 'string' && step.text) ||
        (typeof obj.text === 'string' && obj.text) ||
        (typeof obj.delta === 'string' && obj.delta) ||
        (typeof step.content === 'string' && step.content) ||
        (typeof obj.content === 'string' && obj.content) ||
        '';
      if (textChunk.length > 0) {
        events.push({ type: 'text_delta', text: textChunk });
      }
    }

    const usage = extractAgyUsage(obj.usage ?? step.usage, obj.cost_usd);
    if (usage) {
      events.push({ type: 'usage', usage });
    }
    return events;
  }

  if (type === 'usage') {
    const usage = extractAgyUsage(obj.usage ?? obj, obj.cost_usd);
    if (usage) events.push({ type: 'usage', usage });
    return events;
  }

  if (type === 'result' || type === 'done' || type === 'final') {
    const resultObj = asRecord(obj.result);
    const payload = resultObj ?? obj;
    const usage = extractAgyUsage(
      payload.usage ?? obj.usage ?? obj.usageMetadata,
      payload.total_cost_usd ?? payload.cost_usd ?? obj.total_cost_usd ?? obj.cost_usd,
    );
    if (usage) events.push({ type: 'usage', usage });

    const statusRaw =
      (typeof payload.status === 'string' && payload.status) ||
      (typeof obj.status === 'string' && obj.status) ||
      '';
    const status = statusRaw.toLowerCase();
    const isError =
      payload.is_error === true ||
      obj.is_error === true ||
      isAgyErrorStatus(status) ||
      (status.length > 0 && !isAgySuccessStatus(status)) ||
      typeof payload.error === 'string' ||
      typeof obj.error === 'string' ||
      asRecord(payload.error) !== null ||
      asRecord(obj.error) !== null;

    if (isError) {
      const errObj = asRecord(payload.error) ?? asRecord(obj.error);
      const errText =
        (errObj && typeof errObj.message === 'string' ? errObj.message : undefined) ??
        (errObj && typeof errObj.status === 'string' ? errObj.status : undefined) ??
        (typeof payload.error === 'string' ? payload.error : undefined) ??
        (typeof obj.error === 'string' ? obj.error : undefined) ??
        (typeof payload.message === 'string' ? payload.message : undefined) ??
        (typeof obj.message === 'string' ? obj.message : undefined) ??
        (typeof payload.response === 'string' ? payload.response : undefined) ??
        (typeof obj.result === 'string' ? obj.result : undefined) ??
        (statusRaw ? `Antigravity CLI execution failed (${statusRaw}).` : undefined) ??
        'Antigravity CLI execution failed.';
      const resetsAtMs = normalizeResetTimestampMs(
        payload.resetsAt ??
          payload.resets_at ??
          obj.resetsAt ??
          obj.resets_at ??
          errObj?.resetsAt ??
          errObj?.resets_at,
      );
      events.push({ type: 'error', ...classifyAgyCliError(errText, resetsAtMs) });
      return events;
    }

    if (!opts.hasStreamedText) {
      const finalText =
        (typeof payload.response === 'string' && payload.response) ||
        (typeof payload.result === 'string' && payload.result) ||
        (typeof obj.result === 'string' && obj.result) ||
        (typeof payload.text === 'string' && payload.text) ||
        (typeof obj.text === 'string' && obj.text) ||
        (typeof payload.output === 'string' && payload.output) ||
        (typeof obj.output === 'string' && obj.output) ||
        (payload.structured_output !== undefined && payload.structured_output !== null
          ? JSON.stringify(payload.structured_output)
          : obj.structured_output !== undefined && obj.structured_output !== null
            ? JSON.stringify(obj.structured_output)
            : '');
      if (finalText.length > 0) {
        events.push({ type: 'text_delta', text: finalText });
      }
    }
    return events;
  }

  if (type === 'error' || asRecord(obj.error) !== null || typeof obj.error === 'string') {
    const errObj = asRecord(obj.error);
    const statusCode =
      (errObj && typeof errObj.status === 'string' ? errObj.status : undefined) ??
      (typeof obj.code === 'string' ? obj.code : undefined) ??
      '';
    const message =
      (errObj && typeof errObj.message === 'string' ? errObj.message : undefined) ??
      (typeof obj.message === 'string' ? obj.message : undefined) ??
      (typeof obj.error === 'string' ? obj.error : undefined) ??
      'Antigravity CLI error.';
    const combined = statusCode && !message.includes(statusCode) ? `${statusCode}: ${message}` : message;
    const resetsAtMs = normalizeResetTimestampMs(
      obj.resetsAt ?? obj.resets_at ?? errObj?.resetsAt ?? errObj?.resets_at,
    );
    events.push({ type: 'error', ...classifyAgyCliError(combined, resetsAtMs) });
    return events;
  }

  return events;
}

/** `agy` offers its model no tool that lists files unless it may run commands, which it may not here. */
function withFileList(systemPrompt: string, access: TurnAccess | undefined): string {
  return access?.projectDir ? `${systemPrompt}\n\n${describeFolderFiles(access.projectDir)}` : systemPrompt;
}

/** Versions before 1.6.2 take only the word `true`. An update could change what the limits do. */
/** While it thinks about a hard question the CLI prints nothing, so Antigravity may be silent this much longer. */
const QUIET_FACTOR = 3;

const AGY_UPDATE_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };

/**
 * File names `agy` writes after `agy login --no-browser` on a host without a keyring.
 * Existence is enough: the contents are never read.
 */
const AGY_FILE_TOKEN_NAMES = ['antigravity-oauth-token-unified', 'antigravity-oauth-token'] as const;

export interface AgyCliEnvOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
}

function agyHasFileToken(homeDir: string): boolean {
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli');
  return AGY_FILE_TOKEN_NAMES.some((name) => {
    try {
      return fs.statSync(path.join(dir, name)).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Environment for every `agy` start. On Linux, `agy` reads a saved file token when
 * `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is set. AI-Collab turns that official setting on
 * when the token file exists, because the scrubbed environment has no SSH variables.
 * On macOS the login stays in the keychain, so this extra setting is not added.
 */
export function agyCliEnv(opts: AgyCliEnvOptions = {}): Record<string, string> {
  const env: Record<string, string> = { ...AGY_UPDATE_ENV };
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return env;
  const homeDir = opts.homeDir ?? (process.env.HOME && process.env.HOME.length > 0 ? process.env.HOME : os.homedir());
  if (agyHasFileToken(homeDir)) env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  return env;
}

/** What is left of a run that ended well without a word: the turn goes on where it was. */
interface Silence {
  spentMs: number;
  emittedInit: boolean;
  /** Spaces and line breaks that were already passed on. */
  blank: string;
}

export class AntigravityCliAdapter implements ProviderAdapter {
  readonly id = 'antigravity' as const;
  readonly transport = 'cli-oneshot' as const;
  readonly capabilities: ProviderCapabilities;

  private readonly config: AppConfig;
  private readonly logger?: Logger;
  /** Whether the installed agy takes a settings file, by path and time of its binary. */
  private readonly takesSettings = new Map<string, boolean>();
  private readonly login: LoginCheck;

  constructor(config: AppConfig, logger?: Logger) {
    this.config = config;
    this.logger = logger;
    this.login = new LoginCheck('antigravity', config.providers.antigravity.bin);
    this.capabilities = {
      supportsImages: false,
      supportsJsonSchema: true,
      access: { web: true, files: true, changes: true },
      models: {
        fast: config.providers.antigravity.models.fast,
        deep: config.providers.antigravity.models.deep,
      },
    };
  }

  async healthCheck(): Promise<ProviderHealth> {
    const bin = this.config.providers.antigravity.bin;
    const extraEnv = { ...this.config.cliEnv.antigravity, ...agyCliEnv() };
    const probe = await probeCliBinary(bin, { extraEnv });
    const login = !probe.error && agyTellsLogin(probe.version) ? await this.login.ask(extraEnv) : 'unknown';
    return {
      provider: 'antigravity',
      enabled: true,
      transport: 'cli-oneshot',
      cliBinary: probe.resolvedPath ?? bin,
      ...(probe.version ? { cliVersion: probe.version } : {}),
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: Boolean(this.config.providers.antigravity.apiKey),
      capabilities: this.capabilities,
      lastCheckedAt: Date.now(),
      ...cliReadiness('antigravity', probe, login),
      ...(!probe.error && agyTakesSettings(probe.version) === false
        ? { detail: `Chat only. ${AGY_TOO_OLD_MESSAGE}` }
        : {}),
    };
  }

  private async supportsSettings(binary: string): Promise<boolean> {
    const key = `${binary}:${fs.statSync(binary, { throwIfNoEntry: false })?.mtimeMs ?? 0}`;
    const known = this.takesSettings.get(key);
    if (known !== undefined) return known;
    const probe = await probeCliBinary(binary, {
      extraEnv: { ...this.config.cliEnv.antigravity, ...agyCliEnv() },
    });
    const answer = agyTakesSettings(probe.version);
    if (answer !== null) this.takesSettings.set(key, answer);
    return answer ?? true;
  }

  /** Now and then agy ends as if all were well and has not said a word. Asked once more, it answers. */
  async *streamTurn(
    req: AdapterTurnRequest,
    runtimeOpts?: StreamTurnRuntimeOptions,
  ): AsyncGenerator<AdapterEvent, void, void> {
    const silence = yield* this.runOnce(req, runtimeOpts);
    if (silence) yield* this.runOnce(req, runtimeOpts, silence);
  }

  /**
   * Runs the CLI once. `before` is what the first run left behind, when this is the second one. Returns that when it is
   * worth a second one: nothing is reported then.
   */
  private async *runOnce(
    req: AdapterTurnRequest,
    runtimeOpts: StreamTurnRuntimeOptions | undefined,
    before?: Silence,
  ): AsyncGenerator<AdapterEvent, Silence | void, void> {
    if (req.attachments && req.attachments.length > 0) {
      yield {
        type: 'error',
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        message: 'Antigravity cannot look at pictures.',
        retryable: false,
      };
      return;
    }

    const startedAt = Date.now();
    const providerCfg = this.config.providers.antigravity;
    const rawModel =
      req.modelOverride ??
      (req.quality === 'deep' ? providerCfg.models.deep : providerCfg.models.fast);
    const model = SafeModelIdSchema.parse(rawModel);

    const resolvedBinary = resolveBinaryOnPath(providerCfg.bin);
    if (!resolvedBinary) {
      yield {
        type: 'error',
        code: ERROR_CODES.CLI_NOT_FOUND,
        message: `Antigravity CLI binary "${providerCfg.bin}" was not found on PATH.`,
        retryable: false,
      };
      return;
    }

    let sandboxDir: string;
    try {
      sandboxDir = ensureExternalSandboxDir(this.config.paths.sandboxDir);
    } catch (err) {
      yield {
        type: 'error',
        code: ERROR_CODES.SANDBOX_ERROR,
        message: err instanceof Error ? err.message : 'Failed to prepare CLI sandbox directory.',
        retryable: false,
      };
      return;
    }

    const wallTimeoutMs = req.wallTimeoutMs ?? this.config.wallTimeoutMs;
    const spentMs = before?.spentMs ?? 0;
    const quietLimitMs = QUIET_FACTOR * (req.stallTimeoutMs ?? this.config.stallTimeoutMs);
    // agy counts the time in which it waits for a tool as well. The app's own limit ends the turn earlier.
    const printTimeoutSec =
      Math.max(10, Math.ceil(wallTimeoutMs / 1000)) + (req.gateway ? LONGEST_CALL_SECONDS : 0);

    const usesTools = Boolean(req.access?.web || req.access?.projectDir || req.gateway);
    const withSettings = await this.supportsSettings(resolvedBinary);
    if (usesTools && !withSettings) {
      yield {
        type: 'error',
        code: ERROR_CODES.SANDBOX_ERROR,
        message: AGY_TOO_OLD_MESSAGE,
        retryable: false,
      };
      return;
    }

    let wrapped;
    let workspace = '';
    const removeTurnFolder = (): void => {
      if (req.gateway && workspace) fs.rmSync(workspace, { recursive: true, force: true });
    };
    try {
      const agyHomeDir = ensureIsolatedProviderDir(
        this.config.paths.antigravityHomeDir,
        'antigravity',
      );
      workspace = req.gateway
        ? makeAgyTurnFolder(agyHomeDir, sandboxDir, req.access, req.gateway)
        : ensureAgyWorkspace(agyHomeDir, sandboxDir, req.access);
      // Strictly uses `agy --print=<prompt>` one-shot CLI — NEVER calls Antigravity.app ConversationService.
      const cliArgs = buildAgyCliArgs({
        model,
        printTimeoutSec,
        prompt: withoutFileMentions(
          buildAgyPrintPrompt({
            prompt: req.prompt,
            systemPrompt: withFileList(withFolderNote(req.systemPrompt, req.access), req.access),
          }),
          workspace,
        ),
        ...(req.jsonSchema ? { jsonSchema: req.jsonSchema } : {}),
        limits: {
          settingsPath: withSettings
            ? writeAgyAccessSettings(agyHomeDir, req.access, sandboxDir, req.gateway !== undefined)
            : null,
        },
      });
      wrapped = await wrapWithSeatbelt({
        mode: this.config.sandboxMode,
        binary: resolvedBinary,
        argv: cliArgs,
        provider: 'antigravity',
        sandboxDir,
        appDataDir: this.config.paths.dataDir,
        machinesDir: this.config.paths.machinesDir,
        grokHomeDir: this.config.paths.grokHomeDir,
        codexHomeDir: this.config.paths.codexHomeDir,
        repoDir: process.cwd(),
        providerWriteDir: agyHomeDir,
        projectDir: req.access?.projectDir,
      });
      if (wrapped.sandboxed) ensureStateDir('antigravity');
    } catch (err) {
      removeTurnFolder();
      yield {
        type: 'error',
        code: ERROR_CODES.SANDBOX_ERROR,
        message: err instanceof Error ? err.message : 'Failed to configure Seatbelt sandbox.',
        retryable: false,
      };
      return;
    }

    let emittedInit = before?.emittedInit ?? false;
    let fullText = before?.blank ?? '';
    let thinking = '';
    let ttftMs: number | undefined;
    let usage: TokenUsage = {};
    let hadError = false;
    const unread = new UnreadEventTally();
    let sawRateLimited = false;
    let limitedResetsAtMs: number | undefined;
    const reader = new AgyToolReader(req.gateway !== undefined);
    const tools = new ToolLog('Antigravity', req.access, {
      structured: Boolean((req.access || req.gateway) && req.jsonSchema),
      needsPaths: true,
      connected: req.gateway !== undefined,
    });
    const extraEnv = { ...this.config.cliEnv.antigravity, ...agyCliEnv() };
    const answer = (text: string): AdapterEvent[] => {
      if (!text) return [];
      if (ttftMs === undefined) ttftMs = spentMs + Date.now() - startedAt;
      fullText += text;
      return [{ type: 'text_delta', text }];
    };
    const stop = (message: string): AdapterEvent => ({
      type: 'error',
      code: ERROR_CODES.SANDBOX_ERROR,
      message,
      retryable: false,
    });

    try {
    for await (const ev of runNdjsonProcess({
      command: wrapped.command,
      args: wrapped.args,
      cwd: workspace,
      prompt: '',
      runId: req.runId,
      messageId: runtimeOpts?.messageId,
      provider: 'antigravity',
      cmdBasename: wrapped.sandboxed ? 'sandbox-exec' : path.basename(resolvedBinary),
      // Without the key: agy hands its environment to the owner's own tool servers.
      extraEnv: { ...extraEnv, ...(req.gateway ? reachesThisMac(extraEnv) : {}) },
      wallTimeoutMs: wallTimeoutMs > 0 ? Math.max(1, wallTimeoutMs - spentMs) : wallTimeoutMs,
      stallTimeoutMs: quietLimitMs,
      signal: req.signal,
      lifecycle: runtimeOpts?.lifecycle,
      ...(usesTools ? { maxStdoutBytes: TOOL_TURN_MAX_STDOUT_BYTES } : {}),
      ...runsWithTools(req.gateway),
    })) {
      if (ev.type === 'line') {
        const modeProblem = agyModeProblem(ev.line, req.access, req.gateway !== undefined);
        if (modeProblem) {
          yield stop(modeProblem);
          return;
        }
        const steps = reader.read(ev.line);
        const parsedEvents = parseAgyNdjsonLine(ev.line, {
          hasStreamedText: (fullText + tools.pending).trim().length > 0,
          hasStreamedThinking: thinking.length > 0,
        });
        if (parsedEvents.length === 0 && steps.length === 0) unread.add(ev.line);
        for (const pe of parsedEvents) {
          if (pe.type === 'init') {
            if (!emittedInit) {
              emittedInit = true;
              yield pe;
            }
          } else if (pe.type === 'text_delta') {
            if (!emittedInit) {
              emittedInit = true;
              yield { type: 'init', provider: 'antigravity', transport: 'cli-oneshot', model };
            }
            yield* answer(tools.text(pe.text));
          } else if (pe.type === 'thinking_delta') {
            if (!emittedInit) {
              emittedInit = true;
              yield { type: 'init', provider: 'antigravity', transport: 'cli-oneshot', model };
            }
            thinking += pe.text;
            yield pe;
          } else if (pe.type === 'usage') {
            usage = { ...usage, ...pe.usage };
            yield pe;
          } else if (pe.type === 'rate_limit') {
            if (pe.status === 'limited') {
              sawRateLimited = true;
              if (pe.resetsAtMs !== undefined) limitedResetsAtMs = pe.resetsAtMs;
            }
            yield pe;
          } else if (pe.type === 'error') {
            hadError = true;
            yield pe;
          }
        }
        for (const event of steps.flatMap((step) => tools.apply(step))) {
          if (event.type === 'thinking_delta') thinking += event.text;
          yield event;
          if (event.type === 'error') return;
        }
        continue;
      }
      yield* answer(tools.flush());

      if (ev.terminationReason === 'aborted') {
        if (!hadError) {
          yield {
            type: 'error',
            code: ERROR_CODES.RUN_ABORTED,
            message: 'Antigravity run aborted.',
            retryable: false,
          };
        }
        return;
      }

      if (ev.terminationReason === 'wall_timeout') {
        yield ranOutOfTime('Antigravity', 'wall', wallTimeoutMs);
        return;
      }

      if (ev.terminationReason === 'stall_timeout') {
        yield ranOutOfTime('Antigravity', 'stall', quietLimitMs);
        return;
      }

      if (ev.terminationReason === 'stdout_cap') {
        yield {
          type: 'error',
          code: ERROR_CODES.CLI_PARSE_ERROR,
          message: 'Antigravity CLI exceeded maximum stdout size cap.',
          retryable: false,
        };
        return;
      }

      if (ev.terminationReason === 'spawn_error') {
        yield {
          type: 'error',
          code:
            ev.spawnErrorCode === 'ENOENT' ? ERROR_CODES.CLI_NOT_FOUND : ERROR_CODES.CLI_EXIT_NONZERO,
          message: ev.spawnErrorMessage ?? 'Failed to spawn Antigravity CLI.',
          retryable: ev.spawnErrorCode !== 'ENOENT',
        };
        return;
      }

      if (hadError) {
        return;
      }

      const rejected = agyLimitsRejected(ev.stderr);
      if (rejected) {
        this.logger?.warn('antigravity_limits_rejected', { exitCode: ev.code });
        yield stop(rejected);
        return;
      }

      if (ev.code !== 0) {
        if (sawRateLimited) {
          yield {
            type: 'error',
            code: ERROR_CODES.CLI_SUBSCRIPTION_CAP,
            message: ev.stderr.trim() || 'Antigravity subscription quota reached.',
            retryable: false,
            ...(limitedResetsAtMs !== undefined ? { resetsAtMs: limitedResetsAtMs } : {}),
          };
          return;
        }
        const classified = classifyAgyCliError(
          ev.stderr.trim() || `Antigravity CLI exited with code ${ev.code ?? 'null'}.`,
          limitedResetsAtMs,
        );
        this.logger?.warn('antigravity_cli_nonzero_exit', {
          exitCode: ev.code,
          errorCode: classified.code,
          durationMs: ev.durationMs,
        });
        yield { type: 'error', ...classified };
        return;
      }

      if (sawRateLimited && fullText.trim().length === 0) {
        yield {
          type: 'error',
          code: ERROR_CODES.CLI_SUBSCRIPTION_CAP,
          message: 'Antigravity subscription quota reached.',
          retryable: false,
          ...(limitedResetsAtMs !== undefined ? { resetsAtMs: limitedResetsAtMs } : {}),
        };
        return;
      }

      if (fullText.trim().length === 0) {
        // Whatever the owner has seen, or a service has got, is not done a second time.
        if (!before && !thinking.trim() && !reader.sawTool && !req.gateway?.used()) {
          this.logger?.warn('antigravity_silent', { durationMs: ev.durationMs, unreadEvents: unread.counts });
          return { spentMs: Date.now() - startedAt, emittedInit, blank: fullText };
        }
        yield blankCliReply('antigravity', 'Antigravity', unread, this.logger);
        return;
      }

      if (!emittedInit) {
        yield { type: 'init', provider: 'antigravity', transport: 'cli-oneshot', model };
      }

      yield* tools.citations(fullText);
      yield {
        type: 'done',
        fullText,
        thinking,
        durationMs: spentMs + ev.durationMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(Object.keys(usage).length > 0 ? { usage } : {}),
      };
    }
    } finally {
      removeTurnFolder();
    }
  }
}

export class AntigravityApiAdapter implements ProviderAdapter {
  readonly id = 'antigravity' as const;
  readonly transport = 'api' as const;
  readonly capabilities: ProviderCapabilities;

  private readonly config: AppConfig;
  private readonly logger?: Logger;

  constructor(config: AppConfig, logger?: Logger) {
    this.config = config;
    this.logger = logger;
    this.capabilities = {
      supportsImages: true,
      supportsJsonSchema: true,
      models: {
        fast: apiModelId(config.providers.antigravity, { quality: 'fast' }, ANTIGRAVITY_API_MODEL_FALLBACKS),
        deep: apiModelId(config.providers.antigravity, { quality: 'deep' }, ANTIGRAVITY_API_MODEL_FALLBACKS),
      },
    };
  }

  async healthCheck(): Promise<ProviderHealth> {
    const hasKey = Boolean(this.config.providers.antigravity.apiKey);
    return {
      provider: 'antigravity',
      enabled: true,
      transport: 'api',
      ready: hasKey,
      authStatus: hasKey ? 'ok' : 'missing',
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: hasKey,
      capabilities: this.capabilities,
      lastCheckedAt: Date.now(),
      ...(hasKey ? {} : { detail: 'GEMINI_API_KEY is not configured.' }),
    };
  }

  async *streamTurn(req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void> {
    const apiKey = this.config.providers.antigravity.apiKey;
    if (!apiKey) {
      yield {
        type: 'error',
        code: ERROR_CODES.API_KEY_MISSING,
        message: 'GEMINI_API_KEY is not configured.',
        retryable: false,
      };
      return;
    }

    const startedAt = Date.now();
    const model = apiModelId(this.config.providers.antigravity, req, ANTIGRAVITY_API_MODEL_FALLBACKS);

    const parts: Array<Record<string, unknown>> = [];
    if (req.attachments && req.attachments.length > 0) {
      for (const att of req.attachments) {
        try {
          const bytes = fs.readFileSync(att.storagePath);
          parts.push({
            inlineData: {
              mimeType: att.mimeType,
              data: bytes.toString('base64'),
            },
          });
        } catch (err) {
          this.logger?.warn('antigravity_api_attachment_read_failed', {
            attachmentId: att.id,
            error: err instanceof Error ? err.message : String(err),
          });
          yield {
            type: 'error',
            code: ERROR_CODES.VALIDATION_ERROR,
            message: `Failed to read image attachment "${att.filename}".`,
            retryable: false,
          };
          return;
        }
      }
    }
    parts.push({ text: req.prompt });

    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: req.maxOutputTokens ?? this.config.maxOutputTokens,
    };
    if (req.jsonSchema) {
      generationConfig.responseMimeType = 'application/json';
      generationConfig.responseSchema = req.jsonSchema;
    }

    const requestBody: Record<string, unknown> = {
      contents: [{ role: 'user', parts }],
      generationConfig,
    };
    if (req.systemPrompt.trim().length > 0) {
      requestBody.systemInstruction = {
        parts: [{ text: req.systemPrompt }],
      };
    }

    const endpoint = `${GEMINI_API_BASE_URL}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;

    const controller = new AbortController();
    let timeoutReason: 'wall' | 'stall' | null = null;
    const wallTimeoutMs = req.wallTimeoutMs ?? this.config.wallTimeoutMs;
    const stallTimeoutMs = req.stallTimeoutMs ?? this.config.stallTimeoutMs;

    if (req.signal.aborted) {
      yield {
        type: 'error',
        code: ERROR_CODES.RUN_ABORTED,
        message: 'Gemini API request aborted.',
        retryable: false,
      };
      return;
    }
    const onParentAbort = (): void => {
      controller.abort();
    };
    req.signal.addEventListener('abort', onParentAbort, { once: true });

    const wallTimer = setTimeout(() => {
      timeoutReason = 'wall';
      controller.abort();
    }, wallTimeoutMs);
    wallTimer.unref();

    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const resetStallTimer = (): void => {
      if (stallTimer !== null) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        timeoutReason = 'stall';
        controller.abort();
      }, stallTimeoutMs);
      stallTimer.unref();
    };
    resetStallTimer();

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        yield apiHttpError('Gemini', response, bodyText, /RESOURCE_EXHAUSTED|quota|billing/i);
        return;
      }

      if (!response.body) {
        yield {
          type: 'error',
          code: ERROR_CODES.API_UPSTREAM_ERROR,
          message: 'Gemini API returned an empty stream body.',
          retryable: true,
        };
        return;
      }

      yield { type: 'init', provider: 'antigravity', transport: 'api', model };

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let fullText = '';
      let thinking = '';
      let stopReason = '';
      let ttftMs: number | undefined;
      let usage: TokenUsage = {};

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetStallTimer();
        buffer += decoder.decode(value, { stream: true });

        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const rawLine = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf('\n');

          if (!rawLine.startsWith('data:')) continue;
          const payload = rawLine.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          let parsed: unknown;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }

          const obj = asRecord(parsed);
          if (!obj) continue;

          if (obj.error) {
            const errObj = asRecord(obj.error);
            const msg =
              (errObj && typeof errObj.message === 'string' ? errObj.message : undefined) ??
              'Gemini stream error.';
            const status = errObj && typeof errObj.status === 'string' ? errObj.status : '';
            const isQuota = status === 'RESOURCE_EXHAUSTED' || /quota|RESOURCE_EXHAUSTED/i.test(msg);
            yield {
              type: 'error',
              code: isQuota ? ERROR_CODES.API_QUOTA_EXCEEDED : ERROR_CODES.API_UPSTREAM_ERROR,
              message: msg,
              retryable: !isQuota,
            };
            return;
          }

          // Any block reason, OTHER included, means the prompt itself was turned down.
          if (asRecord(obj.promptFeedback)?.blockReason) stopReason = 'SAFETY';

          const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
          for (const cand of candidates) {
            const c = asRecord(cand);
            if (typeof c?.finishReason === 'string') stopReason = c.finishReason;
            const content = c ? asRecord(c.content) : null;
            const cParts = content && Array.isArray(content.parts) ? content.parts : [];
            for (const part of cParts) {
              const p = asRecord(part);
              if (!p || typeof p.text !== 'string' || p.text.length === 0) continue;
              if (p.thought === true) {
                thinking += p.text;
                yield { type: 'thinking_delta', text: p.text };
              } else {
                if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
                fullText += p.text;
                yield { type: 'text_delta', text: p.text };
              }
            }
          }

          const parsedUsage = extractAgyUsage(obj.usageMetadata);
          if (parsedUsage) {
            usage = { ...usage, ...parsedUsage };
            yield { type: 'usage', usage: { ...usage } };
          }
        }
      }

      if (fullText.trim().length === 0) {
        yield blankApiReply('Gemini', stopReason);
        return;
      }
      const ending = howReplyEnded('Gemini', { text: fullText, stopReason, closed: false }, req, this.config);
      if (ending.error) {
        yield ending.error;
        return;
      }
      if (ending.note) {
        fullText += ending.note;
        yield { type: 'text_delta', text: ending.note };
      }

      yield {
        type: 'done',
        fullText,
        thinking,
        durationMs: Date.now() - startedAt,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(Object.keys(usage).length > 0 ? { usage } : {}),
      };
    } catch (err) {
      if (req.signal.aborted) {
        yield {
          type: 'error',
          code: ERROR_CODES.RUN_ABORTED,
          message: 'Gemini API request aborted.',
          retryable: false,
        };
        return;
      }
      if (timeoutReason === 'wall') {
        yield ranOutOfTime('Gemini', 'wall', wallTimeoutMs);
        return;
      }
      if (timeoutReason === 'stall') {
        yield ranOutOfTime('Gemini', 'stall', stallTimeoutMs);
        return;
      }
      yield {
        type: 'error',
        code: ERROR_CODES.API_UPSTREAM_ERROR,
        message: err instanceof Error ? err.message : 'Gemini API network error.',
        retryable: true,
      };
    } finally {
      clearTimeout(wallTimer);
      if (stallTimer !== null) clearTimeout(stallTimer);
      req.signal.removeEventListener('abort', onParentAbort);
    }
  }
}
