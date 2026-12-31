import fs from 'node:fs';
import path from 'node:path';
import type { TurnGateway } from '../../shared/connections.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import {
  SafeModelIdSchema,
  type AdapterEvent,
  type AdapterTurnRequest,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderHealth,
  type QualityTier,
  type TokenUsage,
} from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { escapeXmlDelimiter } from '../orchestrator/prompts.js';
import {
  ensureExternalSandboxDir,
  ensureIsolatedProviderDir,
  removeLeftovers,
  wrapWithSeatbelt,
} from '../sandbox/seatbelt.js';
import { DEFAULT_MAX_STDOUT_BYTES, probeCliBinary, resolveBinaryOnPath, runNdjsonProcess } from './process-runner.js';
import type { StreamTurnRuntimeOptions } from './claude.js';
import { blankCliReply, mentionsHttp401, ranOutOfTime, UnreadEventTally, withoutPaths } from './reply-checks.js';
import { TOOL_TURN_MAX_STDOUT_BYTES } from './tool-use.js';
import {
  GATEWAY_KEY_ENV,
  GATEWAY_NAME,
  gatewayUrl,
  LONGEST_CALL_SECONDS,
  reachesThisMac,
  runsWithTools,
} from './turn-gateway.js';

/** The model setting that leaves the choice to the CLI. */
const CLI_DEFAULT_MODEL = 'default';

/**
 * Settings for chat-only turns. "read-only" alone still lets the model run commands that read
 * files, so every tool is switched off here, and `environments.toml` below takes the computer
 * away from the ones that have no switch. The CLI runs with `--strict-config`: a version that
 * does not know one of these settings refuses to start instead of ignoring it.
 */
export const CODEX_CONFIG_TOML = `# Written by AI-Collab for chat-only use and checked before every run.
# Changes made here are saved as config.toml.bak and replaced.
forced_login_method = "chatgpt"
cli_auth_credentials_store = "file"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
project_doc_max_bytes = 0
include_environment_context = false
include_permissions_instructions = false
include_apps_instructions = false
include_collaboration_mode_instructions = false
check_for_update_on_startup = false
allow_login_shell = false
developer_instructions = """
You are answering in a chat app, not in a coding workspace. You cannot run commands or read, write or list files, \
so never say that you did or will. A JavaScript tool, if you have one, reaches no files, programs or network: \
use it only for calculations, and for web search when that is offered. \
Give the complete answer in your final message and send no other messages to the user."""

[history]
persistence = "none"

[analytics]
enabled = false

[feedback]
enabled = false

[agents]
enabled = false

[tools.update_plan]
enabled = false

[tools.experimental_request_user_input]
enabled = false

[skills]
include_instructions = false

[skills.bundled]
enabled = false

[orchestrator.mcp]
enabled = false

[features]
shell_tool = false
unified_exec = false
view_image = false
apps = false
plugins = false
remote_plugin = false
plugin_sharing = false
hooks = false
goals = false
multi_agent_v2 = false
image_generation = false
tool_suggest = false
memories = false
browser_use = false
browser_use_external = false
browser_use_full_cdp_access = false
in_app_browser = false
computer_use = false
sleep_tool = false
model_catalog_lookup = false
model_catalog_in_context = false
send_message_to_user_async = false
shell_snapshot = false
workspace_dependencies = false
skill_mcp_dependency_install = false
statsig_gates = false
# Without this the CLI waits for a lost connection until the turn's time limit.
unbounded_connection_retries = false
`;

/** Takes the place of the instructions above in a turn with tools, because those say that nothing can be reached. */
const TOOL_INSTRUCTIONS = [
  'You are answering in a chat app, not in a coding workspace. You cannot run commands or read, write or list files, so never say that you did or will.',
  `The tools in mcp__${GATEWAY_NAME} reach services that the user connected. Call them when they help with the question, and say that something was done only when the tool said so.`,
  'A JavaScript tool, if you have one, reaches no files, programs or network: use it only for calculations, and for web search when that is offered.',
  'Give the complete answer in your final message and send no other messages to the user.',
].join(' ');

/** The same for a turn with a workspace, where all of that can be done, only not on the user's computer. */
const WORKSPACE_INSTRUCTIONS = [
  "You are answering in a chat app. You cannot run commands or read, write or list files on the user's computer, so never say that you did or will.",
  `The tools in mcp__${GATEWAY_NAME} work on a computer of your own, which belongs to this conversation. There you run commands and read, write and change files. Say that something works only after you ran it there.`,
  'A JavaScript tool, if you have one, reaches no files, programs or network: use it only for calculations.',
  'Give the complete answer in your final message and send no other messages to the user.',
].join(' ');

/** No environment means no folder and no programs: patches and commands are refused by the CLI. */
export const CODEX_ENVIRONMENTS_TOML = `# Written by AI-Collab: ChatGPT gets no access to this computer.
include_local = false
`;

/** Items that only exist when something that is switched off above ran after all. */
const FORBIDDEN_ITEMS = new Map([
  ['command_execution', 'a command'],
  ['file_change', 'a file change'],
  ['mcp_tool_call', 'a connected app'],
  ['collab_tool_call', 'another agent'],
  ['sub_agent_activity', 'another agent'],
]);

/** Tools the CLI always offers and that do nothing worth reporting. */
const HARMLESS_TOOLS = new Set([
  'wait',
  'curr_time',
  'clock__curr_time',
  'send_message_to_user_async',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]);

const SILENT_EVENTS = new Set(['turn.started', 'item.started', 'item.updated']);

const MAX_DETAIL_CHARS = 300;
const MAX_URL_CHARS = 2000;
const MAX_MESSAGE_CHARS = 400;

const UNKNOWN_MODEL_RE =
  /\bmodel is not supported when using codex\b|\bmodel '[^']*' does not exist\b|\bmodel_not_found\b/i;
const SETTINGS_REFUSED_RE = /unknown configuration field|error loading config\.toml|unexpected argument/i;

type ErrorEvent = Extract<AdapterEvent, { type: 'error' }>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function webUrl(value: unknown): string | null {
  const url = asText(value);
  return /^https?:\/\/\S+$/i.test(url) && url.length <= MAX_URL_CHARS ? url : null;
}

/** Makes sure one settings file is ours, word for word, and read-only. */
function ensureOwnFile(filePath: string, content: string, logger?: Logger): void {
  const name = path.basename(filePath);
  const fail = (problem: string): never => {
    throw new AppError({
      code: ERROR_CODES.SANDBOX_ERROR,
      message: `ChatGPT's ${name} ${problem}.`,
      provider: 'codex',
      status: 500,
    });
  };

  let existing: string | null = null;
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile()) fail('must be a regular file, not a link');
    fs.chmodSync(filePath, 0o400);
    existing = fs.readFileSync(filePath, 'utf8');
  }
  if (existing === content) return;

  const replace = (target: string, text: string, mode: number): void => {
    const tmpPath = `${target}.${process.pid}.tmp`;
    fs.rmSync(tmpPath, { force: true });
    fs.writeFileSync(tmpPath, text, { encoding: 'utf8', mode, flag: 'wx' });
    fs.renameSync(tmpPath, target);
  };
  if (existing !== null) {
    replace(`${filePath}.bak`, existing, 0o600);
    logger?.warn('codex_settings_replaced', { file: name, backup: `${name}.bak` });
  }
  replace(filePath, content, 0o400);
  if (fs.readFileSync(filePath, 'utf8') !== content) fail('could not be checked after writing');
}

/**
 * Prepares ChatGPT's own `CODEX_HOME`: a private folder that is not a link, with the two
 * settings files above. Runs before every spawn. The sign-in in the folder is not touched, and
 * `~/.codex` is never read. Returns the canonical path.
 */
export function ensureIsolatedCodexHome(codexHomeDir: string, logger?: Logger): string {
  const realDir = ensureIsolatedProviderDir(codexHomeDir, 'codex');
  ensureOwnFile(path.join(realDir, 'config.toml'), CODEX_CONFIG_TOML, logger);
  ensureOwnFile(path.join(realDir, 'environments.toml'), CODEX_ENVIRONMENTS_TOML, logger);
  return realDir;
}

/**
 * Variables added to the scrubbed environment. API keys are never among them, so a turn can only
 * use the ChatGPT plan. `HOME` points at the isolated folder too, because the CLI would otherwise
 * load skills from the owner's home folder when a message contains `$name`.
 */
export function codexProcessEnv(codexHome: string): Record<string, string> {
  return {
    CODEX_HOME: codexHome,
    HOME: codexHome,
    CODEX_EXEC_SERVER_URL: 'none',
    // Reset times are printed in local time.
    ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
  };
}

/** Whether somebody signed in. Our settings make the CLI keep its sign-in in this file. */
function hasSignIn(codexHome: string): boolean {
  return fs.existsSync(path.join(codexHome, 'auth.json'));
}

/**
 * Arguments for one chat turn; the prompt goes to stdin. "cached" web search answers from
 * OpenAI's index, so no address chosen by the model is contacted. Without `model` the CLI picks,
 * and the effort is what separates Fast from Deep.
 */
export function buildCodexCliArgs(opts: {
  model?: string;
  quality: QualityTier;
  web?: boolean;
  images?: readonly string[];
  gateway?: Pick<TurnGateway, 'port'>;
  /** The tools of the gateway are those of a workspace, and not of connections. */
  hasWorkspace?: boolean;
}): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--strict-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--no-subagents',
    '--sandbox',
    'read-only',
    '--web-search',
    opts.web ? 'cached' : 'disabled',
    '--reasoning-summary',
    'auto',
    '--effort',
    opts.quality === 'deep' ? 'high' : 'low',
    ...(opts.model !== undefined ? ['--model', opts.model] : []),
    ...(opts.images ?? []).flatMap((file) => ['--image', file]),
    ...(opts.gateway ? gatewayArgs(opts.gateway, opts.hasWorkspace ? WORKSPACE_INSTRUCTIONS : TOOL_INSTRUCTIONS) : []),
  ];
}

/**
 * Connects the gateway for this one turn. Only the name of the variable with the key is an argument, because other
 * programs can see arguments. Without `direct_only_tool_namespaces` the tools could only be called from scripts.
 */
function gatewayArgs(gateway: Pick<TurnGateway, 'port'>, instructions: string): string[] {
  const server = [
    `url=${JSON.stringify(gatewayUrl(gateway))}`,
    `bearer_token_env_var="${GATEWAY_KEY_ENV}"`,
    'required=true',
    'startup_timeout_sec=15',
    `tool_timeout_sec=${LONGEST_CALL_SECONDS}`,
    // The app itself asks the owner before a tool changes something.
    'default_tools_approval_mode="approve"',
  ].join(',');
  return [
    `mcp_servers.${GATEWAY_NAME}={${server}}`,
    `features.code_mode.direct_only_tool_namespaces=["mcp__${GATEWAY_NAME}"]`,
    `developer_instructions=${JSON.stringify(instructions)}`,
  ].flatMap((setting) => ['-c', setting]);
}

function buildCodexStdinPayload(req: AdapterTurnRequest): string {
  const tags = ['system_instructions', 'json_schema_requirement'];
  const inert = (text: string): string => tags.reduce((out, tag) => escapeXmlDelimiter(out, tag), text);
  const system = inert(req.systemPrompt.trim());
  return [
    ...(system ? [`<system_instructions>\n${system}\n</system_instructions>`] : []),
    ...(req.jsonSchema
      ? [
          `<json_schema_requirement>\nRespond strictly with valid JSON conforming to this JSON Schema:\n${inert(JSON.stringify(req.jsonSchema))}\n</json_schema_requirement>`,
        ]
      : []),
    inert(req.prompt),
  ].join('\n\n');
}

/**
 * Reads "try again at 6:15 AM" or "try again at Jan 2nd, 2027 4:45 AM". The CLI prints local
 * time without seconds, so a minute is added to land after the reset.
 */
export function parseCodexResetMs(message: string, now = new Date()): number | undefined {
  const match =
    /try again at (?:([A-Z][a-z]{2} \d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}:\d{2} [AP]M)/.exec(message);
  if (!match) return undefined;
  const [, monthDay, year, time] = match;
  const day = monthDay ? `${monthDay}, ${year}` : now.toDateString();
  const parsed = Date.parse(`${day} ${time}`);
  return Number.isFinite(parsed) ? parsed + 60_000 : undefined;
}

/** The text of an upstream error, without the JSON wrapper, addresses and folder names. */
function cleanMessage(raw: string): string {
  let text = raw.trim();
  try {
    const parsed = asRecord(JSON.parse(text));
    const nested = asRecord(parsed?.error);
    text = asText(parsed?.detail) || asText(nested?.message) || text;
  } catch {
    // Plain text already.
  }
  return withoutPaths(text.replace(/,? url: \S+$/, '')).slice(0, MAX_MESSAGE_CHARS);
}

/** What the CLI wrote to stderr itself, without its log. */
function withoutLogLines(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .filter((line) => !/^(?:\d{4}-\d\d-\d\dT|Reading prompt from stdin|WARNING: )/.test(line.trim()))
    .join('\n')
    .trim();
}

/** Maps what the CLI says went wrong to the app's codes, in plain words. */
export function classifyCodexError(raw: string, { hasWorkspace = false } = {}): ErrorEvent {
  const error = (code: string, message: string, retryable: boolean, resetsAtMs?: number): ErrorEvent => ({
    type: 'error',
    code,
    message,
    retryable,
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
  });

  // Behind it stands why, in words that also fit a sign-in that ended or an internet connection that is gone.
  if (/required MCP servers failed to initialize/i.test(raw)) {
    return error(
      ERROR_CODES.CLI_EXIT_NONZERO,
      `ChatGPT could not reach ${hasWorkspace ? 'the workspace' : 'your connections'}, so it did not answer. Tap Retry.`,
      true,
    );
  }
  if (SETTINGS_REFUSED_RE.test(raw)) {
    return error(
      ERROR_CODES.SANDBOX_ERROR,
      "This version of the Codex CLI does not accept AI-Collab's safety settings, so ChatGPT was not started. Update the Codex CLI and AI-Collab.",
      false,
    );
  }
  if (/upgrade to plus: |usage_not_included/i.test(raw)) {
    return error(ERROR_CODES.CLI_SUBSCRIPTION_CAP, 'Your ChatGPT plan does not include Codex.', false);
  }
  if (/hit your usage limit|quota exceeded|out of credits|spend (?:cap|limit)/i.test(raw)) {
    const resetsAtMs = parseCodexResetMs(raw);
    const model = /usage limit for (.{1,60}?)\. Switch to another model/.exec(raw)?.[1];
    return error(
      ERROR_CODES.CLI_SUBSCRIPTION_CAP,
      model ? `Your ChatGPT plan's limit for ${model} is used up.` : "Your ChatGPT plan's limit is used up.",
      false,
      resetsAtMs,
    );
  }
  if (
    mentionsHttp401(raw) ||
    /sign in again|not logged in|chatgpt login is required|token could not be refreshed/i.test(raw)
  ) {
    return error(ERROR_CODES.CLI_AUTH_EXPIRED, 'The ChatGPT sign-in is no longer valid.', false);
  }
  if (/ran out of room in the model's context window/i.test(raw)) {
    return error(
      ERROR_CODES.MODEL_NO_ANSWER,
      'This conversation is too long for ChatGPT. Start a new conversation or send a shorter message.',
      false,
    );
  }
  const incomplete = /incomplete response returned, reason: (\w+)/i.exec(raw)?.[1];
  if (incomplete) {
    return error(
      ERROR_CODES.MODEL_NO_ANSWER,
      incomplete === 'max_output_tokens'
        ? 'ChatGPT reached its output limit before finishing its answer.'
        : 'ChatGPT stopped before finishing its answer.',
      true,
    );
  }
  if (/\b429\b|too many requests/i.test(raw)) {
    return error(
      ERROR_CODES.CLI_EXIT_NONZERO,
      'ChatGPT is getting too many requests. Wait a minute, then tap Retry.',
      true,
    );
  }
  if (/at capacity|high demand/i.test(raw)) {
    return error(
      ERROR_CODES.CLI_EXIT_NONZERO,
      'ChatGPT is overloaded right now. Wait a minute, then tap Retry.',
      true,
    );
  }
  if (/error sending request|connection failed|stream disconnected|waiting for network/i.test(raw)) {
    return error(
      ERROR_CODES.CLI_EXIT_NONZERO,
      "The Codex CLI could not reach ChatGPT. Check your Mac's internet connection, then tap Retry.",
      true,
    );
  }
  if (/unexpected status 403/i.test(raw)) {
    return error(ERROR_CODES.CLI_EXIT_NONZERO, 'OpenAI refused the request (403 Forbidden).', true);
  }
  return error(ERROR_CODES.CLI_EXIT_NONZERO, cleanMessage(raw) || 'The Codex CLI returned an error.', true);
}

/**
 * Reads the output of `codex exec --json`, one line at a time. Whole messages arrive at once;
 * the CLI prints no partial text. Exported for tests with recorded output.
 */
export class CodexEventReader {
  readonly unread = new UnreadEventTally();
  text = '';
  thinking = '';
  /** The last thing the CLI said went wrong, unless the turn was completed after it. */
  failure: string | null = null;
  /** What ran although the settings switch it off. */
  forbiddenTool: string | null = null;

  private lastComment = '';
  private readonly foundTitles = new Map<string, string>();
  private searched = false;

  constructor(
    private readonly model: string,
    private readonly connected = false,
  ) {}

  read(line: string): AdapterEvent[] {
    if (!line.trim()) return [];
    let event: Record<string, unknown> | null = null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      // Counted below.
    }
    const type = asText(event?.type);

    if (type === 'thread.started') {
      return [{ type: 'init', provider: 'codex', transport: 'cli-oneshot', model: this.model }];
    }
    if (type === 'error' || type === 'turn.failed') {
      const message = asText(event?.message) || asText(asRecord(event?.error)?.message);
      if (message) this.failure = message;
      return [];
    }

    const item = asRecord(event?.item);
    const forbidden = FORBIDDEN_ITEMS.get(asText(item?.type));
    if (item && forbidden) {
      if (item.type !== 'mcp_tool_call' || !this.mayCall(item)) this.forbiddenTool = forbidden;
      return [];
    }
    if (type === 'item.completed' && item) {
      const events = this.readItem(item);
      if (events) return events;
    } else if (type === 'turn.completed') {
      // Every reconnect is reported as an error too, and the turn may still work out.
      this.failure = null;
      const usage = readUsage(event?.usage);
      return [...this.readEnd(), ...(usage ? [{ type: 'usage' as const, usage }] : [])];
    } else if (SILENT_EVENTS.has(type)) {
      return [];
    }
    this.unread.add(line);
    return [];
  }

  /** The gateway itself notes what its tools do. */
  private mayCall(item: Record<string, unknown>): boolean {
    return HARMLESS_TOOLS.has(asText(item.tool)) || (this.connected && item.server === GATEWAY_NAME);
  }

  /** Null for an item type this version does not know. */
  private readItem(item: Record<string, unknown>): AdapterEvent[] | null {
    const text = asText(item.text);
    switch (item.type) {
      case 'agent_message':
        if (!text.trim()) return [];
        if (item.phase !== 'commentary') return [this.addText(text)];
        this.lastComment = text;
        return [this.addThinking(text)];
      case 'reasoning':
        return text.trim() ? [this.addThinking(text)] : [];
      case 'web_search':
        return this.readSearch(item);
      case 'tool_call':
        return this.readToolCall(asText(item.tool));
      case 'error':
        // Warnings and other notes; what ends a turn arrives as `turn.failed`.
        return [];
      case 'todo_list':
      case 'function_call_output':
        return [];
      default:
        return null;
    }
  }

  private addText(text: string): AdapterEvent {
    const delta = this.text ? `\n\n${text}` : text;
    this.text += delta;
    return { type: 'text_delta', text: delta };
  }

  private addThinking(text: string): AdapterEvent {
    const delta = this.thinking ? `\n\n${text}` : text;
    this.thinking += delta;
    return { type: 'thinking_delta', text: delta };
  }

  private readSearch(item: Record<string, unknown>): AdapterEvent[] {
    this.searched = true;
    for (const raw of Array.isArray(item.results) ? item.results : []) {
      const result = asRecord(raw);
      const url = webUrl(result?.url);
      const title = asText(result?.title).trim();
      if (url && title) this.foundTitles.set(url, title);
    }
    const detail = asText(item.query).trim().slice(0, MAX_DETAIL_CHARS);
    return [
      {
        type: 'activity',
        activity: { kind: 'web_search', ...(detail ? { detail } : {}), outcome: 'used' },
      },
    ];
  }

  private readToolCall(tool: string): AdapterEvent[] {
    if (!tool || HARMLESS_TOOLS.has(tool)) return [];
    if (tool === 'exec') {
      // The script that wraps a web search is not worth a second line.
      if (this.searched) return [];
      return [{ type: 'activity', activity: { kind: 'other', detail: 'calculation', outcome: 'used' } }];
    }
    // A tool of a service that this turn does not have. The model is told so, and the owner has nothing to decide.
    if (this.connected && tool.startsWith(`mcp__${GATEWAY_NAME}`)) return [];
    // Nothing else is offered, so the CLI turned the call down.
    return [
      {
        type: 'activity',
        activity: { kind: 'other', detail: tool.slice(0, MAX_DETAIL_CHARS), outcome: 'refused' },
      },
    ];
  }

  private readEnd(): AdapterEvent[] {
    const events: AdapterEvent[] = [];
    if (!this.text && this.lastComment) events.push(this.addText(this.lastComment));
    if (!this.searched) return events;
    // The CLI drops the structured sources, but its models cite pages as Markdown links.
    const cited = new Map<string, string>();
    for (const [, label, url] of this.text.matchAll(/\[([^[\]\n]{1,300})\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\)){1,2000})\)/gi)) {
      if (url && label && webUrl(url) && !cited.has(url)) cited.set(url, label);
    }
    for (const [url, label] of cited) {
      const title = (this.foundTitles.get(url) ?? label).slice(0, MAX_DETAIL_CHARS);
      events.push({ type: 'citation', citation: { url, title } });
    }
    return events;
  }
}

function readUsage(raw: unknown): TokenUsage | null {
  const usage = asRecord(raw);
  const inputTokens = asCount(usage?.input_tokens);
  const outputTokens = asCount(usage?.output_tokens);
  const cachedTokens = asCount(usage?.cached_input_tokens);
  if (inputTokens === undefined && outputTokens === undefined) return null;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const IMAGE_DIR_PREFIX = 'chatgpt-images-';

/** The CLI prints nothing until a message is complete, so ChatGPT may be silent this much longer. */
const QUIET_FACTOR = 3;

/** ChatGPT through the official Codex CLI, on the owner's ChatGPT plan. */
export class CodexCliAdapter implements ProviderAdapter {
  readonly id = 'codex' as const;
  readonly transport = 'cli-oneshot' as const;
  readonly capabilities: ProviderCapabilities;

  private readonly config: AppConfig;
  private readonly logger?: Logger;
  /** Model settings ChatGPT refused, by setting name, until that model works again. */
  private readonly unknownModels = new Map<string, string>();

  constructor(config: AppConfig, logger?: Logger) {
    this.config = config;
    this.logger = logger;
    const { fast, deep } = config.providers.codex.models;
    this.capabilities = {
      supportsImages: true,
      // `--output-schema` exists but accepts only OpenAI's strict subset of JSON Schema.
      supportsJsonSchema: false,
      // The CLI reads files only by running commands, which agents may not do here.
      access: { web: true, files: false, changes: true },
      models: { fast, deep },
    };
  }

  private processEnv(codexHome: string): Record<string, string> {
    return { ...this.config.cliEnv.codex, ...codexProcessEnv(codexHome) };
  }

  async healthCheck(): Promise<ProviderHealth> {
    const { bin } = this.config.providers.codex;
    const base: ProviderHealth = {
      provider: 'codex',
      enabled: true,
      transport: this.transport,
      ready: false,
      cliBinary: bin,
      authStatus: 'missing',
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: false,
      capabilities: this.capabilities,
      lastCheckedAt: Date.now(),
    };
    // Most people do not have the CLI. That is no error, and no folder is made for them.
    if (!resolveBinaryOnPath(bin)) return { ...base, lastErrorCode: ERROR_CODES.CLI_NOT_FOUND };

    let extraEnv: Record<string, string>;
    try {
      extraEnv = this.processEnv(ensureIsolatedCodexHome(this.config.paths.codexHomeDir, this.logger));
    } catch (err) {
      return {
        ...base,
        authStatus: 'unknown',
        lastErrorCode: ERROR_CODES.SANDBOX_ERROR,
        detail: err instanceof Error ? err.message : 'ChatGPT could not be prepared.',
      };
    }

    const [probe, login] = await Promise.all([
      probeCliBinary(bin, { extraEnv }),
      probeCliBinary(bin, { extraEnv, args: ['login', 'status'] }),
    ]);
    const installed = {
      ...base,
      cliBinary: probe.resolvedPath ?? bin,
      ...(probe.version ? { cliVersion: probe.version } : {}),
    };
    if (probe.error) {
      return {
        ...installed,
        authStatus: 'unknown',
        detail: 'The Codex CLI is installed but does not start. Run `codex --version` on your Mac to see why.',
      };
    }
    // `codex login status` ends with code 1 when nobody is signed in. Other errors say nothing about it.
    const signedIn = login.error?.includes('exited with code') ? false : hasSignIn(extraEnv.CODEX_HOME ?? '');
    if (!signedIn) {
      return {
        ...installed,
        detail: 'ChatGPT is not signed in. Run `npm run codex:login` on your Mac to use it.',
      };
    }
    const detail = [...this.unknownModels]
      .map(([setting, model]) => `${setting}: ChatGPT does not offer "${model}" on your plan.`)
      .join(' ');
    return { ...installed, ready: true, authStatus: 'ok', ...(detail ? { detail } : {}) };
  }

  async *streamTurn(
    req: AdapterTurnRequest,
    runtimeOpts?: StreamTurnRuntimeOptions,
  ): AsyncGenerator<AdapterEvent, void, void> {
    const { bin, models } = this.config.providers.codex;
    const model = SafeModelIdSchema.parse(req.modelOverride ?? models[req.quality]);

    const resolvedBinary = resolveBinaryOnPath(bin);
    if (!resolvedBinary) {
      yield {
        type: 'error',
        code: ERROR_CODES.CLI_NOT_FOUND,
        message: 'ChatGPT is not set up on this Mac.',
        retryable: false,
      };
      return;
    }

    let sandboxDir: string;
    let codexHome: string;
    let imageDir: string | null = null;
    const images: string[] = [];
    try {
      sandboxDir = ensureExternalSandboxDir(this.config.paths.sandboxDir);
      codexHome = ensureIsolatedCodexHome(this.config.paths.codexHomeDir, this.logger);
      if (hasSignIn(codexHome) && req.attachments && req.attachments.length > 0) {
        // The CLI sends the file name along, so it gets short relative names in a folder of
        // their own rather than the paths of the app's private data folder.
        removeLeftovers(sandboxDir, IMAGE_DIR_PREFIX);
        imageDir = fs.mkdtempSync(path.join(sandboxDir, IMAGE_DIR_PREFIX));
        for (const [i, attachment] of req.attachments.entries()) {
          const name = `image-${i + 1}.${IMAGE_EXTENSIONS[attachment.mimeType] ?? 'img'}`;
          fs.copyFileSync(attachment.storagePath, path.join(imageDir, name));
          images.push(name);
        }
      }
    } catch (err) {
      if (imageDir) fs.rmSync(imageDir, { recursive: true, force: true });
      this.logger?.warn('codex_prepare_failed', { error: err instanceof Error ? err.message : String(err) });
      yield {
        type: 'error',
        code: ERROR_CODES.SANDBOX_ERROR,
        message: err instanceof AppError ? err.message : 'ChatGPT could not be prepared for this message.',
        retryable: false,
      };
      return;
    }

    if (!hasSignIn(codexHome)) {
      yield {
        type: 'error',
        code: ERROR_CODES.CLI_AUTH_EXPIRED,
        message: 'ChatGPT is not signed in.',
        retryable: false,
      };
      return;
    }

    const attempt = {
      resolvedBinary,
      sandboxDir,
      cwd: imageDir ?? sandboxDir,
      codexHome,
      images,
      startedAt: Date.now(),
    };
    try {
      if (model === CLI_DEFAULT_MODEL) {
        yield* this.runOnce(req, runtimeOpts, attempt);
        return;
      }

      const setting =
        req.modelOverride !== undefined
          ? 'modelOverride'
          : req.quality === 'deep'
            ? 'CODEX_MODEL_DEEP'
            : 'CODEX_MODEL_FAST';
      const refused = yield* this.runOnce(req, runtimeOpts, { ...attempt, model });
      if (!refused) return;

      this.unknownModels.set(setting, model);
      this.logger?.warn('codex_unknown_model', { model, setting, retryingWith: 'the CLI default' });
      if (yield* this.runOnce(req, runtimeOpts, attempt)) {
        yield {
          type: 'error',
          code: ERROR_CODES.CLI_MODEL_UNAVAILABLE,
          message: `ChatGPT does not offer the model "${model}" (set by ${setting}), and its default model was refused too.`,
          retryable: false,
        };
      }
    } finally {
      if (imageDir) fs.rmSync(imageDir, { recursive: true, force: true });
    }
  }

  /** Runs the CLI once. True when ChatGPT refused the model, for which nothing is reported. */
  private async *runOnce(
    req: AdapterTurnRequest,
    runtimeOpts: StreamTurnRuntimeOptions | undefined,
    attempt: {
      resolvedBinary: string;
      sandboxDir: string;
      cwd: string;
      codexHome: string;
      images: string[];
      startedAt: number;
      model?: string;
    },
  ): AsyncGenerator<AdapterEvent, boolean, void> {
    const { resolvedBinary, sandboxDir, codexHome, model, startedAt } = attempt;
    const hasWorkspace = req.access?.machine === true;
    let wrapped;
    try {
      wrapped = await wrapWithSeatbelt({
        mode: this.config.sandboxMode,
        binary: resolvedBinary,
        argv: buildCodexCliArgs({
          model,
          quality: req.quality,
          web: req.access?.web,
          images: attempt.images,
          gateway: req.gateway,
          hasWorkspace,
        }),
        provider: 'codex',
        sandboxDir,
        appDataDir: this.config.paths.dataDir,
        machinesDir: this.config.paths.machinesDir,
        grokHomeDir: this.config.paths.grokHomeDir,
        codexHomeDir: this.config.paths.codexHomeDir,
        repoDir: process.cwd(),
        providerWriteDir: codexHome,
        providerAuthDir: codexHome,
      });
    } catch (err) {
      yield {
        type: 'error',
        code: ERROR_CODES.SANDBOX_ERROR,
        message: err instanceof Error ? err.message : 'Failed to configure Seatbelt sandbox.',
        retryable: false,
      };
      return false;
    }

    // Measured from the start of the turn, so a second attempt does not extend the limit.
    const wallTimeoutMs = req.wallTimeoutMs ?? this.config.wallTimeoutMs;
    const quietLimitMs = QUIET_FACTOR * (req.stallTimeoutMs ?? this.config.stallTimeoutMs);
    const reader = new CodexEventReader(model ?? CLI_DEFAULT_MODEL, req.gateway !== undefined);
    const extraEnv = this.processEnv(codexHome);
    // Held back until something follows, because a refused model means a second attempt.
    let init: AdapterEvent | null = null;
    let ttftMs: number | undefined;
    let usage: TokenUsage | undefined;

    for await (const ev of runNdjsonProcess({
      command: wrapped.command,
      args: wrapped.args,
      cwd: attempt.cwd,
      prompt: buildCodexStdinPayload(req),
      runId: req.runId,
      messageId: runtimeOpts?.messageId,
      provider: 'codex',
      cmdBasename: wrapped.sandboxed ? 'sandbox-exec' : path.basename(resolvedBinary),
      extraEnv: {
        ...extraEnv,
        ...(req.gateway ? { ...reachesThisMac(extraEnv), [GATEWAY_KEY_ENV]: req.gateway.key } : {}),
      },
      wallTimeoutMs:
        wallTimeoutMs > 0 ? Math.max(1, wallTimeoutMs - (Date.now() - startedAt)) : wallTimeoutMs,
      stallTimeoutMs: quietLimitMs,
      signal: req.signal,
      lifecycle: runtimeOpts?.lifecycle,
      ...runsWithTools(req.gateway),
    })) {
      if (ev.type === 'line') {
        for (const parsed of reader.read(ev.line)) {
          if (parsed.type === 'init') {
            init = parsed;
            continue;
          }
          if (init) yield init;
          init = null;
          if (parsed.type === 'text_delta') ttftMs ??= Date.now() - startedAt;
          if (parsed.type === 'usage') usage = parsed.usage;
          yield parsed;
        }
        if (reader.forbiddenTool) {
          this.logger?.error('codex_forbidden_tool', { tool: reader.forbiddenTool });
          yield { type: 'activity', activity: { kind: 'other', detail: reader.forbiddenTool, outcome: 'used' } };
          yield {
            type: 'error',
            code: ERROR_CODES.SANDBOX_ERROR,
            message:
              `ChatGPT was stopped because it used ${reader.forbiddenTool}, which AI-Collab switches off. Update the Codex CLI and AI-Collab.`,
            retryable: false,
          };
          // Leaving the loop ends the process.
          return false;
        }
        continue;
      }

      if (ev.terminationReason !== 'completed') {
        const stop: Record<typeof ev.terminationReason, Omit<ErrorEvent, 'type'>> = {
          aborted: { code: ERROR_CODES.RUN_ABORTED, message: 'ChatGPT run aborted.', retryable: false },
          wall_timeout: ranOutOfTime('ChatGPT', 'wall', wallTimeoutMs),
          stall_timeout: ranOutOfTime('ChatGPT', 'stall', quietLimitMs),
          stdout_cap: {
            code: ERROR_CODES.CLI_PARSE_ERROR,
            message: `ChatGPT's reply was larger than AI-Collab accepts (${
              (req.gateway ? TOOL_TURN_MAX_STDOUT_BYTES : DEFAULT_MAX_STDOUT_BYTES) / 1024 ** 2
            } MB).`,
            retryable: false,
          },
          spawn_error: {
            code:
              ev.spawnErrorCode === 'ENOENT' ? ERROR_CODES.CLI_NOT_FOUND : ERROR_CODES.CLI_EXIT_NONZERO,
            message: 'The Codex CLI could not be started.',
            retryable: ev.spawnErrorCode !== 'ENOENT',
          },
        };
        yield { ...stop[ev.terminationReason], type: 'error' };
        return false;
      }

      if (reader.failure !== null || ev.code !== 0) {
        const raw = reader.failure ?? withoutLogLines(ev.stderr);
        // After a call to a service the answer is not begun anew.
        if (!reader.text && !req.gateway?.used() && UNKNOWN_MODEL_RE.test(raw)) return true;
        const failure = classifyCodexError(raw, { hasWorkspace });
        this.logger?.warn('codex_cli_failed', {
          exitCode: ev.code,
          errorCode: failure.code,
          durationMs: ev.durationMs,
        });
        yield failure;
        return false;
      }

      if (!reader.text.trim()) {
        yield blankCliReply('codex', 'ChatGPT', reader.unread, this.logger);
        return false;
      }

      for (const [setting, refused] of this.unknownModels) {
        if (refused === model) this.unknownModels.delete(setting);
      }
      yield {
        type: 'done',
        fullText: reader.text,
        thinking: reader.thinking,
        durationMs: ev.durationMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(usage ? { usage } : {}),
      };
    }
    return false;
  }
}
