import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ActivityKind, TurnAccess } from '../../shared/access.js';
import type { TurnGateway } from '../../shared/connections.js';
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
import type { Logger } from '../logger.js';
import {
  ensureExternalSandboxDir,
  ensureIsolatedProviderDir,
  removeLeftovers,
  wrapWithSeatbelt,
} from '../sandbox/seatbelt.js';
import { SECRET_GLOBS } from '../sandbox/secret-files.js';
import { apiHttpError, apiModelId, howReplyEnded } from './api-replies.js';
import {
  blankApiReply,
  blankCliReply,
  mentionsHttp401,
  ranOutOfTime,
  UnreadEventTally,
} from './reply-checks.js';
import { cliReadiness, LoginCheck } from './login-check.js';
import {
  probeCliBinary,
  resolveBinaryOnPath,
  runNdjsonProcess,
} from './process-runner.js';
import {
  asRecord,
  asText,
  parseJsonRecord,
  TOOL_TURN_MAX_STDOUT_BYTES,
  ToolLog,
  withFolderNote,
  type ToolCall,
  type ToolStep,
} from './tool-use.js';
import {
  GATEWAY_KEY_ENV,
  GATEWAY_NAME,
  gatewayUrl,
  LONGEST_CALL_SECONDS,
  reachesThisMac,
  runsWithTools,
} from './turn-gateway.js';
import type { ProcessLifecycleCallbacks } from './types.js';
import { claudeRateLimitWindows } from './usage-readings.js';

const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

const PROMPT_FILE_PREFIX = 'claude-system-prompt-';

/** The CLI takes these short names, the API does not. */
const CLAUDE_API_MODEL_ALIASES: Record<string, string> = {
  sonnet: 'claude-sonnet-5-6',
  opus: 'claude-opus-5-6',
  haiku: 'claude-haiku-5-5',
};

function claudeEffort(req: Pick<AdapterTurnRequest, 'quality'>): 'high' | 'low' {
  return req.quality === 'deep' ? 'high' : 'low';
}

export interface ClaudeParseOptions {
  hasStreamedText?: boolean;
  hasStreamedThinking?: boolean;
}

export interface StreamTurnRuntimeOptions {
  lifecycle?: ProcessLifecycleCallbacks;
  messageId?: string;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeResetTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Unix seconds vs milliseconds
    return raw < 1_000_000_000_000 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0) {
      return num < 1_000_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsedDate = Date.parse(raw);
    if (Number.isFinite(parsedDate) && parsedDate > 0) {
      return parsedDate;
    }
  }
  return undefined;
}

function extractUsageFromObject(rawUsage: unknown, costUsd?: unknown): TokenUsage | null {
  const u = asRecord(rawUsage);
  const uncachedTokens = u ? asFiniteNumber(u.input_tokens) : undefined;
  const outputTokens = u ? asFiniteNumber(u.output_tokens) : undefined;
  const cachedTokens = u
    ? asFiniteNumber(u.cache_read_input_tokens ?? u.cached_tokens)
    : undefined;
  // Claude counts what went through its cache apart, which is nearly the whole prompt. The other CLIs include it.
  const inputTokens =
    uncachedTokens === undefined
      ? undefined
      : uncachedTokens + (cachedTokens ?? 0) + (asFiniteNumber(u?.cache_creation_input_tokens) ?? 0);
  const thinkingTokens = asFiniteNumber(asRecord(u?.output_tokens_details)?.thinking_tokens);
  const cost = asFiniteNumber(costUsd);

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
    ...(outputTokens !== undefined ? { outputTokens: Math.max(0, outputTokens - (thinkingTokens ?? 0)) } : {}),
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

interface ClaudeCliError {
  code: string;
  message: string;
  retryable: boolean;
  resetsAtMs?: number;
}

/** The kinds of error the CLI names itself. The others are told apart by their text. */
const CLAUDE_ERROR_KINDS: Record<string, { code: string; retryable: boolean }> = {
  authentication_failed: { code: ERROR_CODES.CLI_AUTH_EXPIRED, retryable: false },
  oauth_org_not_allowed: { code: ERROR_CODES.CLI_AUTH_EXPIRED, retryable: false },
  billing_error: { code: ERROR_CODES.CLI_SUBSCRIPTION_CAP, retryable: false },
  invalid_request: { code: ERROR_CODES.VALIDATION_ERROR, retryable: false },
  model_not_found: { code: ERROR_CODES.CLI_MODEL_UNAVAILABLE, retryable: false },
  max_output_tokens: { code: ERROR_CODES.MODEL_NO_ANSWER, retryable: true },
};

function classifyClaudeCliError(text: string, resetsAtMs?: number, kind = ''): ClaudeCliError {
  const clean = text.trim() || 'Claude CLI returned an error.';
  const named = CLAUDE_ERROR_KINDS[kind];
  if (named) return { ...named, message: clean };
  const hints = `${kind} ${clean}`;
  if (
    mentionsHttp401(clean) ||
    /\b(not logged in|please log in|claude (?:auth )?login|authentication_failed|authentication failed|invalid_api_key|oauth|token expired|unauthorized)\b/i.test(
      clean,
    )
  ) {
    return {
      code: ERROR_CODES.CLI_AUTH_EXPIRED,
      message: clean,
      retryable: false,
    };
  }
  // Too much traffic at Anthropic passes in a minute and has nothing to do with the owner's plan.
  if (/overloaded|\b529\b/i.test(hints)) {
    return {
      code: ERROR_CODES.CLI_EXIT_NONZERO,
      message: 'Claude is overloaded right now. Wait a minute, then tap Retry.',
      retryable: true,
    };
  }
  if (
    /\b(rate[_\s-]?limit|usage limit|five_hour|hit your limit|quota exceeded|limit reached|resets at|429)\b/i.test(
      hints,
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

/**
 * Pure NDJSON line parser for Claude Code CLI (`--output-format stream-json`).
 * Exported directly so Layer 2 golden fixture tests can verify line-by-line parsing.
 */
export function parseClaudeNdjsonLine(
  line: string,
  opts: ClaudeParseOptions = {},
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
  if (!obj || typeof obj.type !== 'string') return [];

  const events: AdapterEvent[] = [];

  switch (obj.type) {
    case 'system': {
      const attempt = asFiniteNumber(obj.attempt);
      if (obj.subtype === 'api_retry') {
        if (attempt !== undefined && attempt > 2 && obj.error === 'authentication_failed') {
          // The CLI would go on for minutes, but only a new login helps.
          events.push({ type: 'error', ...classifyClaudeCliError('Claude did not accept the login.', undefined, obj.error) });
        } else if (attempt !== undefined && attempt > 1) {
          // The first retry is usually over before anyone has read about it.
          const of = asFiniteNumber(obj.max_retries);
          events.push({
            type: 'thinking_delta',
            text: `\n(Claude is not answering yet. Trying again: ${attempt}${of ? ` of ${of}` : ''}.)\n`,
          });
        }
      } else if (obj.subtype === 'model_fallback') {
        const model = asText(obj.fallback_model);
        const wanted = asText(obj.original_model);
        if (model) {
          events.push(
            { type: 'init', provider: 'claude', transport: 'cli-oneshot', model },
            {
              type: 'thinking_delta',
              text: `\n(${wanted ?? 'The chosen model'} is not available right now, so ${model} answers instead.)\n`,
            },
          );
        }
      } else if (obj.subtype === 'init' || typeof obj.model === 'string') {
        events.push({
          type: 'init',
          provider: 'claude',
          transport: 'cli-oneshot',
          model: typeof obj.model === 'string' && obj.model ? obj.model : 'claude',
        });
      }
      break;
    }

    case 'rate_limit_event': {
      const info = asRecord(obj.rate_limit_info) ?? obj;
      const rawStatus = typeof info.status === 'string' ? info.status.toLowerCase() : 'allowed';
      const status: 'allowed' | 'limited' =
        rawStatus === 'allowed' || rawStatus === 'allowed_warning' || rawStatus === 'ok'
          ? 'allowed'
          : 'limited';
      const rateLimitType =
        typeof info.rateLimitType === 'string'
          ? info.rateLimitType
          : typeof info.rate_limit_type === 'string'
            ? info.rate_limit_type
            : undefined;
      const resetsAtMs = normalizeResetTimestampMs(info.resetsAt ?? info.resets_at);
      const message = typeof info.message === 'string' ? info.message : undefined;
      const windows = claudeRateLimitWindows(info);
      const utilization =
        asFiniteNumber(info.utilization) ??
        windows.find((w) => w.rateLimitType === rateLimitType)?.utilization;

      events.push({
        type: 'rate_limit',
        status,
        ...(rateLimitType ? { rateLimitType } : {}),
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
        ...(message ? { message } : {}),
        ...(utilization !== undefined ? { utilization } : {}),
      });
      // The plan's other limits. They did not decide on this reply, so they are never 'limited'.
      for (const w of windows) {
        if (w.rateLimitType !== rateLimitType) events.push({ type: 'rate_limit', status: 'allowed', ...w });
      }
      break;
    }

    case 'stream_event': {
      const inner = asRecord(obj.event);
      if (!inner || typeof inner.type !== 'string') break;

      if (inner.type === 'content_block_delta') {
        const delta = asRecord(inner.delta);
        if (!delta) break;
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          events.push({ type: 'text_delta', text: delta.text });
        } else if (delta.type === 'thinking_delta') {
          const thinkingText =
            typeof delta.thinking === 'string'
              ? delta.thinking
              : typeof delta.text === 'string'
                ? delta.text
                : '';
          if (thinkingText.length > 0) {
            events.push({ type: 'thinking_delta', text: thinkingText });
          }
        }
      } else if (inner.type === 'message_start') {
        const msg = asRecord(inner.message);
        if (msg) {
          const usage = extractUsageFromObject(msg.usage);
          if (usage) events.push({ type: 'usage', usage });
        }
      } else if (inner.type === 'message_delta') {
        const usage = extractUsageFromObject(inner.usage);
        if (usage) events.push({ type: 'usage', usage });
      }
      break;
    }

    case 'assistant': {
      const msg = asRecord(obj.message);
      if (typeof obj.error === 'string' && obj.error.length > 0) {
        // `error` is a short code. What went wrong is in the text of the message.
        const said = (Array.isArray(msg?.content) ? msg.content : [])
          .map((block) => asText(asRecord(block)?.text) ?? '')
          .join('\n')
          .trim();
        const classified = classifyClaudeCliError(said || obj.error, undefined, obj.error);
        events.push({ type: 'error', ...classified });
        break;
      }

      if (msg) {
        const content = msg.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            const b = asRecord(block);
            if (!b) continue;
            if (b.type === 'thinking' && !opts.hasStreamedThinking) {
              const thinkingText =
                typeof b.thinking === 'string'
                  ? b.thinking
                  : typeof b.text === 'string'
                    ? b.text
                    : '';
              if (thinkingText.length > 0) {
                events.push({ type: 'thinking_delta', text: thinkingText });
              }
            } else if (b.type === 'text' && !opts.hasStreamedText) {
              if (typeof b.text === 'string' && b.text.length > 0) {
                events.push({ type: 'text_delta', text: b.text });
              }
            }
          }
        }
        const usage = extractUsageFromObject(msg.usage);
        if (usage) {
          events.push({ type: 'usage', usage });
        }
      }
      break;
    }

    case 'result': {
      const usage = extractUsageFromObject(obj.usage, obj.total_cost_usd ?? obj.cost_usd);
      if (usage) {
        events.push({ type: 'usage', usage });
      }

      const isError =
        obj.is_error === true ||
        (typeof obj.subtype === 'string' && obj.subtype.startsWith('error'));

      if (isError) {
        const errText =
          typeof obj.result === 'string' && obj.result.trim().length > 0
            ? obj.result
            : Array.isArray(obj.errors) && obj.errors.length > 0
              ? obj.errors.map(String).join('; ')
              : typeof obj.error === 'string'
                ? obj.error
                : 'Claude CLI execution failed.';
        const classified = classifyClaudeCliError(errText);
        events.push({ type: 'error', ...classified });
        break;
      }

      if (!opts.hasStreamedText) {
        if (typeof obj.result === 'string' && obj.result.length > 0) {
          events.push({ type: 'text_delta', text: obj.result });
        } else if (obj.structured_output !== undefined && obj.structured_output !== null) {
          events.push({ type: 'text_delta', text: JSON.stringify(obj.structured_output) });
        }
      }
      break;
    }

    case 'error': {
      const errObj = asRecord(obj.error);
      const msg =
        (errObj && typeof errObj.message === 'string' ? errObj.message : undefined) ??
        (typeof obj.message === 'string' ? obj.message : undefined) ??
        (typeof obj.error === 'string' ? obj.error : undefined) ??
        'Claude CLI error';
      const classified = classifyClaudeCliError(msg);
      events.push({ type: 'error', ...classified });
      break;
    }

    default:
      break;
  }

  return events;
}

const FILE_TOOLS = ['Read', 'Grep', 'Glob'];
/** Named as well as left out of `--tools`, so a CLI that adds tools of its own still refuses them. */
const NEVER_ALLOWED = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'Task', 'Agent', 'Skill'];

/** All tools of the gateway. The gateway offers only those of this turn. */
const GATEWAY_RULE = `mcp__${GATEWAY_NAME}`;

/**
 * The arguments that decide what Claude may use. Without access it gets no tools at all.
 * With a folder it runs in `dontAsk` mode, which refuses every path outside that folder.
 * `connected`: it may also use the tools that `gatewayArgs` below connects.
 */
export function buildClaudeAccessArgs(
  access: TurnAccess | undefined,
  sandboxDir: string,
  connected = false,
): string[] {
  const folder = access?.projectDir ?? null;
  const tools = [...(folder ? FILE_TOOLS : []), ...(access?.web ? ['WebSearch'] : [])];
  // Without a folder no file is open to it, also not one that the text names with an `@`.
  const noFiles = 'Read(//**)';
  if (tools.length === 0) {
    const permissions = { deny: [noFiles], ...(connected ? { allow: [GATEWAY_RULE] } : {}) };
    return [
      '--tools',
      '',
      ...(connected ? ['--permission-mode', 'dontAsk'] : []),
      '--settings',
      JSON.stringify({ permissions }),
    ];
  }
  // `//` starts an absolute path in Claude's rules. The working folder is closed too, because other
  // turns keep their prompt files there. Secret files are closed everywhere, so the name of the
  // project folder never becomes part of a pattern.
  const deny = [
    ...NEVER_ALLOWED,
    ...(access?.web ? [] : ['WebSearch']),
    ...(folder ? [] : [noFiles]),
    `Read(/${sandboxDir}/**)`,
    ...SECRET_GLOBS.map((glob) => `Read(//${glob})`),
  ];
  return [
    '--tools',
    tools.join(','),
    '--permission-mode',
    'dontAsk',
    '--settings',
    JSON.stringify({
      permissions: { allow: [...(access?.web ? ['WebSearch'] : []), ...(connected ? [GATEWAY_RULE] : [])], deny },
    }),
    ...(folder ? ['--add-dir', folder] : []),
  ];
}

/**
 * Claude puts a file into the prompt itself when the text names it with an `@`, whoever wrote that
 * text. No tool is called and `dontAsk` does not apply, so this is switched off for every turn.
 */
export const CLAUDE_ENV = {
  CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
  // Its own choice on a Mac is /tmp, where the sandbox lets no program write.
  CLAUDE_CODE_TMPDIR: os.tmpdir(),
};

/** Connects the gateway. Claude fills in the key from its environment, because other programs can see arguments. */
function gatewayArgs(gateway: Pick<TurnGateway, 'port'>): string[] {
  const server = {
    type: 'http',
    url: gatewayUrl(gateway),
    headers: { Authorization: `Bearer \${${GATEWAY_KEY_ENV}}` },
    timeout: LONGEST_CALL_SECONDS * 1000,
    // Otherwise Claude would first have to search for its tools.
    alwaysLoad: true,
  };
  return ['--mcp-config', JSON.stringify({ mcpServers: { [GATEWAY_NAME]: server } })];
}

function gatewayEnv(gateway: TurnGateway, env: Readonly<Record<string, string>>): Record<string, string> {
  return {
    ...reachesThisMac(env),
    [GATEWAY_KEY_ENV]: gateway.key,
    // A call that takes long would go on in the background, and the answer would be written without its result.
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0',
    CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0',
  };
}

const TOOL_KINDS: Record<string, ActivityKind> = {
  Read: 'read_file',
  Grep: 'search_files',
  Glob: 'list_files',
  WebSearch: 'web_search',
};
/** How Claude Code words a refusal by its own permission rules. */
const REFUSED_RE = /denied by your permission settings|has been denied|haven't granted/i;
const SEARCH_LINKS_RE = /^Links: (\[.*\])$/m;

/** Reads tool calls and their results from Claude's event stream. */
export class ClaudeToolReader {
  private readonly open = new Map<string, Pick<ToolCall, 'kind' | 'name' | 'path' | 'query' | 'harmless'>>();

  constructor(private readonly connected = false) {}

  read(line: string): ToolStep[] {
    const obj = parseJsonRecord(line);
    if (!obj) return [];
    if (obj.type === 'stream_event') {
      const event = asRecord(obj.event);
      const starts =
        event?.type === 'content_block_start' &&
        String(asRecord(event.content_block)?.type).endsWith('tool_use');
      return starts ? [{ type: 'started' }] : [];
    }
    const content = asRecord(obj.message)?.content;
    if (!Array.isArray(content)) return [];
    const blocks = content.map(asRecord).filter((b) => b !== null);
    if (obj.type === 'assistant') return blocks.flatMap((b) => this.call(b));
    if (obj.type === 'user') return blocks.flatMap((b) => this.result(b));
    return [];
  }

  private call(block: Record<string, unknown>): ToolStep[] {
    if (block.type !== 'tool_use' || typeof block.id !== 'string') return [];
    const name = asText(block.name) ?? 'unknown';
    const input = asRecord(block.input) ?? {};
    this.open.set(block.id, {
      name,
      kind: TOOL_KINDS[name] ?? 'other',
      path: asText(input.file_path) ?? asText(input.path),
      query: asText(input.query) ?? asText(input.pattern),
      // The first is how the CLI hands back an answer that has to match a JSON schema.
      harmless: name === 'StructuredOutput' || (this.connected && name.startsWith(`${GATEWAY_RULE}__`)),
    });
    return [{ type: 'started' }];
  }

  private result(block: Record<string, unknown>): ToolStep[] {
    const id = block.type === 'tool_result' ? asText(block.tool_use_id) : undefined;
    const call = id ? this.open.get(id) : undefined;
    if (!id || !call) return [];
    this.open.delete(id);
    if (call.harmless) return [];
    const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
    const outcome =
      block.is_error !== true ? 'used' : REFUSED_RE.test(text) ? 'refused' : 'failed';
    const steps: ToolStep[] = [{ type: 'call', call: { ...call, outcome } }];
    if (call.kind === 'web_search' && outcome === 'used') steps.push(...this.sources(text));
    return steps;
  }

  private sources(text: string): ToolStep[] {
    let links: unknown;
    try {
      links = JSON.parse(SEARCH_LINKS_RE.exec(text)?.[1] ?? '[]');
    } catch {
      return [];
    }
    if (!Array.isArray(links)) return [];
    return links.flatMap((raw): ToolStep[] => {
      const link = asRecord(raw);
      const url = asText(link?.url);
      const title = asText(link?.title);
      return url ? [{ type: 'source', url, ...(title ? { title } : {}) }] : [];
    });
  }
}

export interface ClaudeCliArgsOptions {
  access?: TurnAccess;
  sandboxDir: string;
  systemPromptPath: string;
  model: string;
  fallbackModel: string;
  effort: 'high' | 'low';
  jsonSchema?: Record<string, unknown>;
  gateway?: Pick<TurnGateway, 'port'>;
}

/** Never contains `--bare`, which would switch from the subscription to an API key. */
export function buildClaudeCliArgs(opts: ClaudeCliArgsOptions): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--no-session-persistence',
    '--no-chrome',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    ...buildClaudeAccessArgs(opts.access, opts.sandboxDir, opts.gateway !== undefined),
    '--system-prompt-file',
    opts.systemPromptPath,
    '--model',
    opts.model,
    '--effort',
    opts.effort,
    // Claude CLI rejects a fallback that is the same as the model in use.
    ...(opts.fallbackModel !== opts.model ? ['--fallback-model', opts.fallbackModel] : []),
    ...(opts.jsonSchema ? ['--json-schema', JSON.stringify(opts.jsonSchema)] : []),
    // Last, because it takes every argument after it for a further file with settings.
    ...(opts.gateway ? gatewayArgs(opts.gateway) : []),
  ];
}

export class ClaudeCliAdapter implements ProviderAdapter {
  readonly id = 'claude' as const;
  readonly transport = 'cli-oneshot' as const;
  readonly capabilities: ProviderCapabilities;

  private readonly config: AppConfig;
  private readonly logger?: Logger;
  private readonly login: LoginCheck;

  constructor(config: AppConfig, logger?: Logger) {
    this.config = config;
    this.logger = logger;
    this.login = new LoginCheck('claude', config.providers.claude.bin);
    this.capabilities = {
      supportsImages: false,
      supportsJsonSchema: true,
      access: { web: true, files: true, changes: true },
      models: {
        fast: config.providers.claude.models.fast,
        deep: config.providers.claude.models.deep,
      },
    };
  }

  async healthCheck(): Promise<ProviderHealth> {
    const bin = this.config.providers.claude.bin;
    const extraEnv = { ...this.config.cliEnv.claude, ...CLAUDE_ENV };
    const [probe, login] = await Promise.all([probeCliBinary(bin, { extraEnv }), this.login.ask(extraEnv)]);
    return {
      provider: 'claude',
      enabled: true,
      transport: 'cli-oneshot',
      cliBinary: probe.resolvedPath ?? bin,
      ...(probe.version ? { cliVersion: probe.version } : {}),
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: Boolean(this.config.providers.claude.apiKey),
      capabilities: this.capabilities,
      lastCheckedAt: Date.now(),
      ...cliReadiness('claude', probe, login),
    };
  }

  async *streamTurn(
    req: AdapterTurnRequest,
    runtimeOpts?: StreamTurnRuntimeOptions,
  ): AsyncGenerator<AdapterEvent, void, void> {
    if (req.attachments && req.attachments.length > 0) {
      yield {
        type: 'error',
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
        message: 'Claude cannot look at pictures.',
        retryable: false,
      };
      return;
    }

    const startedAt = Date.now();
    const providerCfg = this.config.providers.claude;
    const rawModel =
      req.modelOverride ??
      (req.quality === 'deep' ? providerCfg.models.deep : providerCfg.models.fast);
    const model = SafeModelIdSchema.parse(rawModel);
    const fallbackModel = SafeModelIdSchema.parse(
      providerCfg.models.fallback ?? providerCfg.models.fast,
    );

    const resolvedBinary = resolveBinaryOnPath(providerCfg.bin);
    if (!resolvedBinary) {
      yield {
        type: 'error',
        code: ERROR_CODES.CLI_NOT_FOUND,
        message: `Claude CLI binary "${providerCfg.bin}" was not found on PATH.`,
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

    let claudeHomeDir: string;
    try {
      claudeHomeDir = ensureIsolatedProviderDir(this.config.paths.claudeHomeDir, 'claude');
    } catch (err) {
      yield {
        type: 'error',
        code: ERROR_CODES.SANDBOX_ERROR,
        message: err instanceof Error ? err.message : 'Failed to prepare isolated Claude write directory.',
        retryable: false,
      };
      return;
    }

    // Keep the system prompt out of argv/`ps` by writing a 0600 file in the sandbox cwd.
    removeLeftovers(sandboxDir, PROMPT_FILE_PREFIX);
    const systemPromptPath = path.join(sandboxDir, `${PROMPT_FILE_PREFIX}${crypto.randomUUID()}.txt`);
    fs.writeFileSync(systemPromptPath, withFolderNote(req.systemPrompt ?? '', req.access), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(systemPromptPath, 0o600);
    } catch {
      // Best-effort on restricted filesystems
    }

    const cliArgs = buildClaudeCliArgs({
      access: req.access,
      sandboxDir,
      systemPromptPath,
      model,
      fallbackModel,
      effort: claudeEffort(req),
      jsonSchema: req.jsonSchema,
      gateway: req.gateway,
    });

    let wrapped;
    try {
      wrapped = await wrapWithSeatbelt({
        mode: this.config.sandboxMode,
        binary: resolvedBinary,
        argv: cliArgs,
        provider: 'claude',
        sandboxDir,
        appDataDir: this.config.paths.dataDir,
        machinesDir: this.config.paths.machinesDir,
        grokHomeDir: this.config.paths.grokHomeDir,
        codexHomeDir: this.config.paths.codexHomeDir,
        repoDir: process.cwd(),
        providerWriteDir: claudeHomeDir,
        projectDir: req.access?.projectDir,
      });
    } catch (err) {
      try {
        fs.unlinkSync(systemPromptPath);
      } catch {
        // Best-effort cleanup
      }
      yield {
        type: 'error',
        code: ERROR_CODES.SANDBOX_ERROR,
        message: err instanceof Error ? err.message : 'Failed to configure Seatbelt sandbox.',
        retryable: false,
      };
      return;
    }

    let emittedInit = false;
    let announcedModel = '';
    let fullText = '';
    let thinking = '';
    let ttftMs: number | undefined;
    let usage: TokenUsage = {};
    let hadError = false;
    /** The answer that fits the requested schema. It can come with other text, which does not. */
    let structured: string | undefined;
    let limitedResetsAtMs: number | undefined;
    const unread = new UnreadEventTally();
    let sawRateLimited = false;
    const reader = new ClaudeToolReader(req.gateway !== undefined);
    const tools = new ToolLog('Claude', req.access, {
      structured: Boolean(req.jsonSchema),
      connected: req.gateway !== undefined,
    });
    const answer = (text: string): AdapterEvent[] => {
      if (!text) return [];
      if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
      fullText += text;
      return [{ type: 'text_delta', text }];
    };

    const wallTimeoutMs = req.wallTimeoutMs ?? this.config.wallTimeoutMs;
    const stallTimeoutMs = req.stallTimeoutMs ?? this.config.stallTimeoutMs;
    const extraEnv = { ...this.config.cliEnv.claude, ...CLAUDE_ENV };

    try {
    for await (const ev of runNdjsonProcess({
      command: wrapped.command,
      args: wrapped.args,
      cwd: sandboxDir,
      prompt: req.prompt,
      runId: req.runId,
      messageId: runtimeOpts?.messageId,
      provider: 'claude',
      cmdBasename: wrapped.sandboxed ? 'sandbox-exec' : path.basename(resolvedBinary),
      extraEnv: { ...extraEnv, ...(req.gateway ? gatewayEnv(req.gateway, extraEnv) : {}) },
      wallTimeoutMs,
      stallTimeoutMs,
      signal: req.signal,
      lifecycle: runtimeOpts?.lifecycle,
      ...(req.access ? { maxStdoutBytes: TOOL_TURN_MAX_STDOUT_BYTES } : {}),
      ...runsWithTools(req.gateway),
    })) {
      if (ev.type === 'line') {
        const steps = reader.read(ev.line);
        if (req.jsonSchema && ev.line.includes('"structured_output"')) {
          const output = parseJsonRecord(ev.line)?.structured_output;
          if (output !== undefined && output !== null) structured = JSON.stringify(output);
        }
        const parsedEvents = parseClaudeNdjsonLine(ev.line, {
          hasStreamedText: (fullText + tools.pending).trim().length > 0,
          hasStreamedThinking: thinking.length > 0,
        });
        if (parsedEvents.length === 0 && steps.length === 0) unread.add(ev.line);
        for (const pe of parsedEvents) {
          if (pe.type === 'init') {
            // Announced again only when another model takes over.
            if (pe.model === announcedModel || (emittedInit && !ev.line.includes('"model_fallback"'))) continue;
            announcedModel = pe.model;
            emittedInit = true;
            yield pe;
          } else if (pe.type === 'text_delta') {
            if (!emittedInit) {
              emittedInit = true;
              yield { type: 'init', provider: 'claude', transport: 'cli-oneshot', model };
            }
            yield* answer(tools.text(pe.text));
          } else if (pe.type === 'thinking_delta') {
            if (!emittedInit) {
              emittedInit = true;
              yield { type: 'init', provider: 'claude', transport: 'cli-oneshot', model };
            }
            thinking += pe.text;
            yield pe;
          } else if (pe.type === 'usage') {
            usage = { ...usage, ...pe.usage };
            yield pe;
          } else if (pe.type === 'rate_limit') {
            if (pe.status === 'limited') {
              sawRateLimited = true;
              if (pe.resetsAtMs !== undefined) {
                limitedResetsAtMs = pe.resetsAtMs;
              }
            }
            yield pe;
          } else if (pe.type === 'error') {
            // The CLI repeats an error in its last line, with less detail.
            if (hadError) continue;
            hadError = true;
            const withReset =
              pe.code === ERROR_CODES.CLI_SUBSCRIPTION_CAP &&
              pe.resetsAtMs === undefined &&
              limitedResetsAtMs !== undefined
                ? { ...pe, resetsAtMs: limitedResetsAtMs }
                : pe;
            yield withReset;
            if (ev.line.includes('"api_retry"')) return;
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

      // Exit event
      if (ev.terminationReason === 'aborted') {
        if (!hadError) {
          yield {
            type: 'error',
            code: ERROR_CODES.RUN_ABORTED,
            message: 'Claude run aborted.',
            retryable: false,
          };
        }
        return;
      }

      if (ev.terminationReason === 'wall_timeout') {
        yield ranOutOfTime('Claude', 'wall', wallTimeoutMs);
        return;
      }

      if (ev.terminationReason === 'stall_timeout') {
        yield ranOutOfTime('Claude', 'stall', stallTimeoutMs);
        return;
      }

      if (ev.terminationReason === 'stdout_cap') {
        yield {
          type: 'error',
          code: ERROR_CODES.CLI_PARSE_ERROR,
          message: 'Claude CLI exceeded maximum stdout size cap.',
          retryable: false,
        };
        return;
      }

      if (ev.terminationReason === 'spawn_error') {
        yield {
          type: 'error',
          code:
            ev.spawnErrorCode === 'ENOENT' ? ERROR_CODES.CLI_NOT_FOUND : ERROR_CODES.CLI_EXIT_NONZERO,
          message: ev.spawnErrorMessage ?? 'Failed to spawn Claude CLI.',
          retryable: ev.spawnErrorCode !== 'ENOENT',
        };
        return;
      }

      if (hadError) {
        return;
      }

      if (ev.code !== 0) {
        if (sawRateLimited) {
          yield {
            type: 'error',
            code: ERROR_CODES.CLI_SUBSCRIPTION_CAP,
            message: ev.stderr.trim() || 'Claude subscription rate limit reached.',
            retryable: false,
            ...(limitedResetsAtMs !== undefined ? { resetsAtMs: limitedResetsAtMs } : {}),
          };
          return;
        }
        const classified = classifyClaudeCliError(
          ev.stderr.trim() || `Claude CLI exited with code ${ev.code ?? 'null'}.`,
          limitedResetsAtMs,
        );
        this.logger?.warn('claude_cli_nonzero_exit', {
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
          message: 'Claude subscription rate limit reached.',
          retryable: false,
          ...(limitedResetsAtMs !== undefined ? { resetsAtMs: limitedResetsAtMs } : {}),
        };
        return;
      }

      if (fullText.trim().length === 0) {
        yield blankCliReply('claude', 'Claude', unread, this.logger);
        return;
      }

      if (!emittedInit) {
        yield { type: 'init', provider: 'claude', transport: 'cli-oneshot', model };
      }

      yield* tools.citations(fullText);
      yield {
        type: 'done',
        fullText: structured ?? fullText,
        thinking,
        durationMs: ev.durationMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(Object.keys(usage).length > 0 ? { usage } : {}),
      };
    }
    } finally {
      try {
        fs.unlinkSync(systemPromptPath);
      } catch {
        // Best-effort cleanup of the 0600 system-prompt file
      }
    }
  }
}

/** These think before every answer unless they find it easy, and older ones refuse the setting. */
const THINKING_MODEL_RE = /^claude-(?:haiku|sonnet|opus|fable)-(?:[5-9]|\d\d)/;
/** Added for them to small limits, which are meant for the text alone. */
const THINKING_ROOM_TOKENS = 2_000;

export class ClaudeApiAdapter implements ProviderAdapter {
  readonly id = 'claude' as const;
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
        fast: apiModelId(config.providers.claude, { quality: 'fast' }, CLAUDE_API_MODEL_ALIASES),
        deep: apiModelId(config.providers.claude, { quality: 'deep' }, CLAUDE_API_MODEL_ALIASES),
      },
    };
  }

  async healthCheck(): Promise<ProviderHealth> {
    const hasKey = Boolean(this.config.providers.claude.apiKey);
    return {
      provider: 'claude',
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
      ...(hasKey ? {} : { detail: 'ANTHROPIC_API_KEY is not configured.' }),
    };
  }

  async *streamTurn(req: AdapterTurnRequest): AsyncGenerator<AdapterEvent, void, void> {
    const apiKey = this.config.providers.claude.apiKey;
    if (!apiKey) {
      yield {
        type: 'error',
        code: ERROR_CODES.API_KEY_MISSING,
        message: 'ANTHROPIC_API_KEY is not configured.',
        retryable: false,
      };
      return;
    }

    const startedAt = Date.now();
    const model = apiModelId(this.config.providers.claude, req, CLAUDE_API_MODEL_ALIASES);
    const thinks = THINKING_MODEL_RE.test(model);
    const textLimit = req.maxOutputTokens ?? this.config.maxOutputTokens;

    const contentBlocks: Array<Record<string, unknown>> = [];
    if (req.attachments && req.attachments.length > 0) {
      for (const att of req.attachments) {
        try {
          const bytes = fs.readFileSync(att.storagePath);
          contentBlocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: att.mimeType,
              data: bytes.toString('base64'),
            },
          });
        } catch (err) {
          this.logger?.warn('claude_api_attachment_read_failed', {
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
    contentBlocks.push({ type: 'text', text: req.prompt });

    let systemPrompt = req.systemPrompt;
    if (req.jsonSchema) {
      systemPrompt = `${systemPrompt}\n\nRespond strictly with valid JSON conforming to this schema:\n${JSON.stringify(req.jsonSchema)}`.trim();
    }

    const controller = new AbortController();
    let timeoutReason: 'wall' | 'stall' | null = null;
    const wallTimeoutMs = req.wallTimeoutMs ?? this.config.wallTimeoutMs;
    const stallTimeoutMs = req.stallTimeoutMs ?? this.config.stallTimeoutMs;

    const onParentAbort = (): void => {
      controller.abort();
    };
    if (req.signal.aborted) {
      yield {
        type: 'error',
        code: ERROR_CODES.RUN_ABORTED,
        message: 'Claude API request aborted.',
        retryable: false,
      };
      return;
    }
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
      const response = await fetch(ANTHROPIC_MESSAGES_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model,
          max_tokens: textLimit + (thinks && textLimit < 4_000 ? THINKING_ROOM_TOKENS : 0),
          stream: true,
          ...(thinks ? { output_config: { effort: claudeEffort(req) } } : {}),
          ...(systemPrompt ? { system: systemPrompt } : {}),
          messages: [{ role: 'user', content: contentBlocks }],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        yield apiHttpError('Anthropic', response, bodyText, /credit balance|quota|billing/i);
        return;
      }

      if (!response.body) {
        yield {
          type: 'error',
          code: ERROR_CODES.API_UPSTREAM_ERROR,
          message: 'Anthropic API returned an empty stream body.',
          retryable: true,
        };
        return;
      }

      yield { type: 'init', provider: 'claude', transport: 'api', model };

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let fullText = '';
      let thinking = '';
      let stopReason = '';
      let closed = false;
      let ttftMs: number | undefined;
      const usage: TokenUsage = {};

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
          const ev = asRecord(parsed);
          if (!ev || typeof ev.type !== 'string') continue;

          if (ev.type === 'content_block_delta') {
            const delta = asRecord(ev.delta);
            if (!delta) continue;
            if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
              if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
              fullText += delta.text;
              yield { type: 'text_delta', text: delta.text };
            } else if (delta.type === 'thinking_delta') {
              const t =
                typeof delta.thinking === 'string'
                  ? delta.thinking
                  : typeof delta.text === 'string'
                    ? delta.text
                    : '';
              if (t.length > 0) {
                thinking += t;
                yield { type: 'thinking_delta', text: t };
              }
            }
          } else if (ev.type === 'message_start') {
            const msg = asRecord(ev.message);
            const u = msg ? extractUsageFromObject(msg.usage) : null;
            if (u) {
              Object.assign(usage, u);
              yield { type: 'usage', usage: { ...usage } };
            }
          } else if (ev.type === 'message_delta') {
            const reason = asRecord(ev.delta)?.stop_reason;
            if (typeof reason === 'string') stopReason = reason;
            const u = extractUsageFromObject(ev.usage);
            if (u) {
              Object.assign(usage, u);
              yield { type: 'usage', usage: { ...usage } };
            }
          } else if (ev.type === 'message_stop') {
            closed = true;
          } else if (ev.type === 'error') {
            const errObj = asRecord(ev.error);
            const errType = errObj && typeof errObj.type === 'string' ? errObj.type : '';
            const errMsg =
              (errObj && typeof errObj.message === 'string' ? errObj.message : undefined) ??
              'Anthropic stream error.';
            const isOverloaded = errType === 'overloaded_error' || errType === 'rate_limit_error';
            yield {
              type: 'error',
              code: isOverloaded ? ERROR_CODES.API_RATE_LIMITED : ERROR_CODES.API_UPSTREAM_ERROR,
              message: errMsg,
              retryable: isOverloaded,
            };
            return;
          }
        }
      }

      if (fullText.trim().length === 0) {
        yield blankApiReply('Claude', stopReason);
        return;
      }
      const ending = howReplyEnded('Claude', { text: fullText, stopReason, closed }, req, this.config);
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
          message: 'Claude API request aborted.',
          retryable: false,
        };
        return;
      }
      if (timeoutReason === 'wall') {
        yield ranOutOfTime('Claude', 'wall', wallTimeoutMs);
        return;
      }
      if (timeoutReason === 'stall') {
        yield ranOutOfTime('Claude', 'stall', stallTimeoutMs);
        return;
      }
      yield {
        type: 'error',
        code: ERROR_CODES.API_UPSTREAM_ERROR,
        message: err instanceof Error ? err.message : 'Anthropic API network error.',
        retryable: true,
      };
    } finally {
      clearTimeout(wallTimer);
      if (stallTimer !== null) clearTimeout(stallTimer);
      req.signal.removeEventListener('abort', onParentAbort);
    }
  }
}
