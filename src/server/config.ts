import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { SafeModelIdSchema, type BuiltInId, type ProviderId } from '../shared/types.js';
import { readCliEnv, type CliEnv } from './adapters/cli-env.js';

export type ConfiguredTransport = 'cli' | 'api' | 'mock';
export type SandboxMode = 'strict' | 'auto' | 'off';
export type SecretGuardMode = 'block' | 'redact' | 'warn' | 'off';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type CaffeinateMode = 'ac' | 'always' | 'off';

export interface ProviderConfig {
  id: ProviderId;
  transport: ConfiguredTransport;
  bin: string;
  models: {
    fast: string;
    deep: string;
    fallback?: string;
  };
  /** Model names for the paid API, where they are set apart from those of the CLI. */
  apiModels?: { fast?: string; deep?: string };
  apiKey: string | null;
}

export interface AppPaths {
  dataDir: string;
  sandboxDir: string;
  dbPath: string;
  tracesDir: string;
  logsDir: string;
  attachmentsDir: string;
  grokHomeDir: string;
  claudeHomeDir: string;
  antigravityHomeDir: string;
  codexHomeDir: string;
  vapidPath: string;
  cliTokenPath: string;
  pidLockPath: string;
  /** The workspaces of the agents, kept by the program that runs them. Its path has to be short, and it may never move. */
  machinesDir: string;
  /** Finished files that the app has copied out of workspaces. */
  madeDir: string;
  /** Texts of the projects that went into workspaces, to compare with. One folder for each conversation. */
  basesDir: string;
}

export interface AppConfig {
  host: string;
  port: number;
  allowNonLoopback: boolean;
  /** True only when bound to loopback AND ALLOW_NON_LOOPBACK is false. */
  trustTailscaleHeaders: boolean;
  dataDir: string;
  sandboxDir: string;
  publicUrl: string | null;

  allowedHosts: string[];
  tailscaleAllowedLogins: string[];
  devNoAuth: boolean;
  sandboxMode: SandboxMode;
  secretGuardMode: SecretGuardMode;

  defaultTransport: ConfiguredTransport;
  providers: Record<BuiltInId, ProviderConfig>;
  /** Proxy, certificate and sign-in settings that each CLI gets. */
  cliEnv: CliEnv;

  autoApiFallback: boolean;
  maxConcurrentChildren: number;
  maxConcurrentPerProvider: number;
  contextBudgetTokens: number;
  maxRunCostUsd: number;
  maxDailyCostUsd: number;
  maxOutputTokens: number;
  wallTimeoutMs: number;
  stallTimeoutMs: number;
  routerTimeoutMs: number;
  routerLlmEnabled: boolean;
  /** How long a Collaborate run waits for the user to check the plan before it goes on. */
  planApprovalTimeoutMs: number;
  /** How long a step in a connection waits for the owner's yes before the agent goes on without it. */
  toolYesTimeoutMs: number;
  /**
   * Folders on this computer take the place of workspaces, without a wall around them. Only for tests and for
   * `npm run dev:mock`, and refused as soon as one agent is not a made-up one.
   */
  pretendMachines: boolean;

  vapidSubject: string;

  logLevel: LogLevel;
  traceIncludeContent: boolean;
  caffeinateMode: CaffeinateMode;

  paths: AppPaths;
}

export interface LoadConfigOptions {
  /** Folder of `.env` and of relative paths in it (defaults to the current one). */
  baseDir?: string;
  /** Path to `.env` file. Set to `null` to skip reading any `.env` file. */
  envFilePath?: string | null;
  /** Base environment to read from (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function expandHomeDir(inputPath: string, baseDir = process.cwd()): string {
  const trimmed = inputPath.trim();
  if (trimmed === '~') {
    return os.homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(baseDir, trimmed);
}

/** A quoted value, up to its closing quote. Only a comment may follow it. */
const QUOTED_VALUE_RE = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/;
const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };

/**
 * Simple `.env` parser supporting comments, optional `export ` prefix, and
 * single/double/unquoted values. Never throws on malformed lines.
 */
export function parseEnvFile(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = normalized.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = normalized.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    const value = normalized.slice(eqIndex + 1);
    const quoted = QUOTED_VALUE_RE.exec(value.trim());
    if (quoted) {
      parsed[key] =
        quoted[2] ?? quoted[1]!.replace(/\\(.)/g, (whole, char: string) => ESCAPES[char] ?? whole);
      continue;
    }
    parsed[key] = value.replace(/\s#.*$/, '').trim();
  }
  return parsed;
}

function readEnvFileSafe(filePath: string): Record<string, string> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return {};
    const content = fs.readFileSync(filePath, 'utf8');
    return parseEnvFile(content);
  } catch {
    return {};
  }
}

const BooleanEnvSchema = z.preprocess((val) => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === '' || lower === 'false' || lower === '0' || lower === 'no') return false;
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  }
  return val;
}, z.boolean());

const OptionalTransportSchema = z.preprocess((val) => {
  if (typeof val === 'string' && val.trim() === '') return undefined;
  return val;
}, z.enum(['cli', 'api', 'mock']).optional());

const OptionalNonEmptyStringSchema = z.preprocess((val) => {
  if (typeof val === 'string' && val.trim() === '') return undefined;
  return typeof val === 'string' ? val.trim() : val;
}, z.string().min(1).optional());

const OptionalModelIdSchema = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
  SafeModelIdSchema.optional(),
);

const SafeBinarySchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((v) => !/[\0\r\n;|&$`<>]/.test(v), 'Invalid CLI binary path');

const PublicUrlSchema = z.preprocess(
  (val) => {
    if (typeof val !== 'string' || val.trim() === '') return undefined;
    return val.trim().replace(/\/+$/, '');
  },
  z
    .string()
    .url()
    .refine((u) => u.startsWith('https://') || u.startsWith('http://'), {
      message: 'AI_COLLAB_PUBLIC_URL must use http:// or https://',
    })
    .optional(),
);

const EnvSchema = z.object({
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  ALLOW_NON_LOOPBACK: BooleanEnvSchema.default(false),
  AI_COLLAB_DATA_DIR: z.string().trim().min(1).default('./data'),
  AI_COLLAB_SANDBOX_DIR: z.string().trim().min(1).default('~/.local/state/ai-collab/sandbox'),
  AI_COLLAB_GROK_HOME_DIR: OptionalNonEmptyStringSchema,
  AI_COLLAB_CODEX_HOME_DIR: OptionalNonEmptyStringSchema,
  AI_COLLAB_PUBLIC_URL: PublicUrlSchema,

  ALLOWED_HOSTS: z.string().default(''),
  TAILSCALE_ALLOWED_LOGINS: z.string().default(''),
  AI_COLLAB_DEV_NO_AUTH: BooleanEnvSchema.default(false),
  SANDBOX_MODE: z.enum(['strict', 'auto', 'off']).default('auto'),
  SECRET_GUARD_MODE: z.enum(['block', 'redact', 'warn', 'off']).default('block'),

  AI_COLLAB_DEFAULT_TRANSPORT: z.enum(['cli', 'api', 'mock']).default('cli'),

  CLAUDE_TRANSPORT: OptionalTransportSchema,
  CLAUDE_BIN: SafeBinarySchema.default('claude'),
  CLAUDE_MODEL_FAST: SafeModelIdSchema.default('sonnet'),
  CLAUDE_MODEL_DEEP: SafeModelIdSchema.default('opus'),
  CLAUDE_FALLBACK_MODEL: SafeModelIdSchema.default('haiku'),
  CLAUDE_API_MODEL_FAST: OptionalModelIdSchema,
  CLAUDE_API_MODEL_DEEP: OptionalModelIdSchema,
  ANTHROPIC_API_KEY: OptionalNonEmptyStringSchema,

  ANTIGRAVITY_TRANSPORT: OptionalTransportSchema,
  ANTIGRAVITY_BIN: SafeBinarySchema.default('agy'),
  ANTIGRAVITY_MODEL_FAST: SafeModelIdSchema.default('gemini-4-hydrogen-low'),
  ANTIGRAVITY_MODEL_DEEP: SafeModelIdSchema.default('gemini-4-hydrogen-high'),
  ANTIGRAVITY_API_MODEL_FAST: OptionalModelIdSchema,
  ANTIGRAVITY_API_MODEL_DEEP: OptionalModelIdSchema,
  GEMINI_API_KEY: OptionalNonEmptyStringSchema,

  GROK_TRANSPORT: OptionalTransportSchema,
  GROK_BIN: SafeBinarySchema.default('grok'),
  GROK_MODEL_FAST: SafeModelIdSchema.default('grok-4.5'),
  GROK_MODEL_DEEP: SafeModelIdSchema.default('grok-4.6'),
  GROK_API_MODEL_FAST: OptionalModelIdSchema,
  GROK_API_MODEL_DEEP: OptionalModelIdSchema,
  XAI_API_KEY: OptionalNonEmptyStringSchema,

  CODEX_TRANSPORT: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.enum(['cli', 'mock']).optional(),
  ),
  CODEX_BIN: SafeBinarySchema.default('codex'),
  CODEX_MODEL_FAST: SafeModelIdSchema.default('default'),
  CODEX_MODEL_DEEP: SafeModelIdSchema.default('default'),

  AUTO_API_FALLBACK: BooleanEnvSchema.default(false),
  MAX_CONCURRENT_CHILDREN: z.coerce.number().int().min(1).max(32).default(6),
  MAX_CONCURRENT_PER_PROVIDER: z.coerce.number().int().min(1).max(16).default(2),
  CONTEXT_BUDGET_TOKENS: z.coerce.number().int().min(1000).max(500000).default(24000),
  MAX_RUN_COST_USD: z.coerce.number().min(0).max(1000).default(2.0),
  MAX_DAILY_COST_USD: z.coerce.number().min(0).max(10000).default(10.0),
  // Current models think before they answer, and the APIs count that against this limit too.
  MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(131072).default(32_000),
  // Silence is what tells a stuck answer from a long one, so the total only has to end the rest.
  WALL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3600000).default(900_000),
  STALL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3600000).default(120_000),
  // A subscription CLI needs a few seconds to start before it can answer.
  ROUTER_TIMEOUT_MS: z.coerce.number().int().min(200).max(15000).default(8000),
  ROUTER_LLM_ENABLED: BooleanEnvSchema.default(true),
  // Bounded on both sides: a plan nobody answers must not hold a conversation for ever.
  PLAN_APPROVAL_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(300_000),
  TOOL_YES_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(1_800_000).default(600_000),
  AI_COLLAB_WORKSPACES_DIR: z.string().trim().min(1).default('~/.ai-collab-vm'),
  AI_COLLAB_PRETEND_WORKSPACES: BooleanEnvSchema.default(false),

  VAPID_SUBJECT: z.string().trim().min(1).default('mailto:owner@example.invalid'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  TRACE_INCLUDE_CONTENT: BooleanEnvSchema.default(false),
  CAFFEINATE_MODE: z.enum(['ac', 'always', 'off']).default('ac'),
});

function parseCsvList(raw: string, lowercase = false): string[] {
  return raw
    .split(',')
    .map((entry) => (lowercase ? entry.trim().toLowerCase() : entry.trim()))
    .filter((entry) => entry.length > 0);
}

export function loadConfig(
  overrides?: Partial<Record<string, string>>,
  options?: LoadConfigOptions,
): AppConfig {
  const baseEnv = options?.baseEnv ?? process.env;
  const baseDir = options?.baseDir ?? process.cwd();
  const envFilePath =
    options?.envFilePath === undefined ? path.resolve(baseDir, '.env') : options.envFilePath;

  const fileEnv = envFilePath ? readEnvFileSafe(envFilePath) : {};

  // Precedence: overrides > process.env (already-set) > .env file > Zod defaults
  const merged: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(fileEnv)) {
    merged[k] = v;
  }
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) {
      merged[k] = v;
    }
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined) {
        merged[k] = v;
      }
    }
  }

  // Strip empty strings for fields that have Zod defaults so empty env vars use defaults cleanly
  const defaultableKeys = [
    'HOST',
    'PORT',
    'ALLOW_NON_LOOPBACK',
    'AI_COLLAB_DATA_DIR',
    'AI_COLLAB_SANDBOX_DIR',
    'AI_COLLAB_DEV_NO_AUTH',
    'SANDBOX_MODE',
    'SECRET_GUARD_MODE',
    'AI_COLLAB_DEFAULT_TRANSPORT',
    'CLAUDE_BIN',
    'CLAUDE_MODEL_FAST',
    'CLAUDE_MODEL_DEEP',
    'CLAUDE_FALLBACK_MODEL',
    'ANTIGRAVITY_BIN',
    'ANTIGRAVITY_MODEL_FAST',
    'ANTIGRAVITY_MODEL_DEEP',
    'GROK_BIN',
    'GROK_MODEL_FAST',
    'GROK_MODEL_DEEP',
    'CODEX_BIN',
    'CODEX_MODEL_FAST',
    'CODEX_MODEL_DEEP',
    'AUTO_API_FALLBACK',
    'MAX_CONCURRENT_CHILDREN',
    'MAX_CONCURRENT_PER_PROVIDER',
    'CONTEXT_BUDGET_TOKENS',
    'MAX_RUN_COST_USD',
    'MAX_DAILY_COST_USD',
    'MAX_OUTPUT_TOKENS',
    'WALL_TIMEOUT_MS',
    'STALL_TIMEOUT_MS',
    'ROUTER_TIMEOUT_MS',
    'ROUTER_LLM_ENABLED',
    'PLAN_APPROVAL_TIMEOUT_MS',
    'TOOL_YES_TIMEOUT_MS',
    'AI_COLLAB_WORKSPACES_DIR',
    'AI_COLLAB_PRETEND_WORKSPACES',
    'VAPID_SUBJECT',
    'LOG_LEVEL',
    'TRACE_INCLUDE_CONTENT',
    'CAFFEINATE_MODE',
  ];
  for (const key of defaultableKeys) {
    if (merged[key] !== undefined && merged[key]?.trim() === '') {
      delete merged[key];
    }
  }

  const parsed = EnvSchema.safeParse(merged);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid AI-Collab configuration: ${details}`);
  }

  const env = parsed.data;

  // Security invariant: never bind non-loopback without explicit opt-in
  const loopback = isLoopbackHost(env.HOST);
  if (!loopback && !env.ALLOW_NON_LOOPBACK) {
    throw new Error(
      `Refusing to bind AI-Collab to non-loopback HOST="${env.HOST}". ` +
        `Bind to 127.0.0.1 (recommended with Tailscale Serve) or explicitly set ALLOW_NON_LOOPBACK=true ` +
        `(which disables Tailscale identity header trust).`,
    );
  }

  const trustTailscaleHeaders = loopback && !env.ALLOW_NON_LOOPBACK;

  const dataDir = expandHomeDir(env.AI_COLLAB_DATA_DIR, baseDir);
  const sandboxDir = expandHomeDir(env.AI_COLLAB_SANDBOX_DIR, baseDir);

  const paths: AppPaths = {
    dataDir,
    sandboxDir,
    dbPath: path.join(dataDir, 'ai-collab.db'),
    tracesDir: path.join(dataDir, 'traces'),
    logsDir: path.join(dataDir, 'logs'),
    attachmentsDir: path.join(dataDir, 'attachments'),
    grokHomeDir: env.AI_COLLAB_GROK_HOME_DIR
      ? expandHomeDir(env.AI_COLLAB_GROK_HOME_DIR, baseDir)
      : path.join(dataDir, 'grok-home'),
    claudeHomeDir: path.join(dataDir, 'claude-home'),
    antigravityHomeDir: path.join(dataDir, 'antigravity-home'),
    codexHomeDir: env.AI_COLLAB_CODEX_HOME_DIR
      ? expandHomeDir(env.AI_COLLAB_CODEX_HOME_DIR, baseDir)
      : path.join(dataDir, 'codex-home'),
    vapidPath: path.join(dataDir, 'vapid.json'),
    cliTokenPath: path.join(dataDir, 'cli-token'),
    pidLockPath: path.join(dataDir, 'server.pid'),
    machinesDir: env.AI_COLLAB_PRETEND_WORKSPACES
      ? path.join(dataDir, 'pretend-workspaces')
      : expandHomeDir(env.AI_COLLAB_WORKSPACES_DIR, baseDir),
    madeDir: path.join(dataDir, 'made'),
    basesDir: path.join(dataDir, 'bases'),
  };

  const defaultTransport = env.AI_COLLAB_DEFAULT_TRANSPORT;

  const providers: Record<BuiltInId, ProviderConfig> = {
    claude: {
      id: 'claude',
      transport: env.CLAUDE_TRANSPORT ?? defaultTransport,
      bin: env.CLAUDE_BIN,
      models: {
        fast: env.CLAUDE_MODEL_FAST,
        deep: env.CLAUDE_MODEL_DEEP,
        fallback: env.CLAUDE_FALLBACK_MODEL,
      },
      apiModels: { fast: env.CLAUDE_API_MODEL_FAST, deep: env.CLAUDE_API_MODEL_DEEP },
      apiKey: env.ANTHROPIC_API_KEY ?? null,
    },
    antigravity: {
      id: 'antigravity',
      transport: env.ANTIGRAVITY_TRANSPORT ?? defaultTransport,
      bin: env.ANTIGRAVITY_BIN,
      models: {
        fast: env.ANTIGRAVITY_MODEL_FAST,
        deep: env.ANTIGRAVITY_MODEL_DEEP,
      },
      apiModels: { fast: env.ANTIGRAVITY_API_MODEL_FAST, deep: env.ANTIGRAVITY_API_MODEL_DEEP },
      apiKey: env.GEMINI_API_KEY ?? null,
    },
    grok: {
      id: 'grok',
      transport: env.GROK_TRANSPORT ?? defaultTransport,
      bin: env.GROK_BIN,
      models: {
        fast: env.GROK_MODEL_FAST,
        deep: env.GROK_MODEL_DEEP,
      },
      apiModels: { fast: env.GROK_API_MODEL_FAST, deep: env.GROK_API_MODEL_DEEP },
      apiKey: env.XAI_API_KEY ?? null,
    },
    codex: {
      id: 'codex',
      // There is no paid-API adapter for ChatGPT, so it follows the default only when that is not `api`.
      transport: env.CODEX_TRANSPORT ?? (defaultTransport === 'mock' ? 'mock' : 'cli'),
      bin: env.CODEX_BIN,
      models: {
        fast: env.CODEX_MODEL_FAST,
        deep: env.CODEX_MODEL_DEEP,
      },
      apiKey: null,
    },
  };

  if (env.AI_COLLAB_PRETEND_WORKSPACES && Object.values(providers).some(({ transport }) => transport !== 'mock')) {
    throw new Error('AI_COLLAB_PRETEND_WORKSPACES is only for made-up answers: set AI_COLLAB_DEFAULT_TRANSPORT=mock as well.');
  }

  return {
    host: env.HOST,
    port: env.PORT,
    allowNonLoopback: env.ALLOW_NON_LOOPBACK,
    trustTailscaleHeaders,
    dataDir,
    sandboxDir,
    publicUrl: env.AI_COLLAB_PUBLIC_URL ?? null,

    allowedHosts: parseCsvList(env.ALLOWED_HOSTS, true),
    tailscaleAllowedLogins: parseCsvList(env.TAILSCALE_ALLOWED_LOGINS, true),
    devNoAuth: env.AI_COLLAB_DEV_NO_AUTH,
    sandboxMode: env.SANDBOX_MODE,
    secretGuardMode: env.SECRET_GUARD_MODE,

    defaultTransport,
    providers,
    cliEnv: readCliEnv(merged),

    autoApiFallback: env.AUTO_API_FALLBACK,
    maxConcurrentChildren: env.MAX_CONCURRENT_CHILDREN,
    maxConcurrentPerProvider: env.MAX_CONCURRENT_PER_PROVIDER,
    contextBudgetTokens: env.CONTEXT_BUDGET_TOKENS,
    maxRunCostUsd: env.MAX_RUN_COST_USD,
    maxDailyCostUsd: env.MAX_DAILY_COST_USD,
    maxOutputTokens: env.MAX_OUTPUT_TOKENS,
    wallTimeoutMs: env.WALL_TIMEOUT_MS,
    stallTimeoutMs: env.STALL_TIMEOUT_MS,
    routerTimeoutMs: env.ROUTER_TIMEOUT_MS,
    routerLlmEnabled: env.ROUTER_LLM_ENABLED,
    planApprovalTimeoutMs: env.PLAN_APPROVAL_TIMEOUT_MS,
    toolYesTimeoutMs: env.TOOL_YES_TIMEOUT_MS,
    pretendMachines: env.AI_COLLAB_PRETEND_WORKSPACES,

    vapidSubject: env.VAPID_SUBJECT,

    logLevel: env.LOG_LEVEL,
    traceIncludeContent: env.TRACE_INCLUDE_CONTENT,
    caffeinateMode: env.CAFFEINATE_MODE,

    paths,
  };
}
