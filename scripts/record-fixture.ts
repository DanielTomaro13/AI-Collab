import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { agyCliEnv, buildAgyCliArgs } from '../src/server/adapters/antigravity.js';
import { writeAgyAccessSettings } from '../src/server/adapters/antigravity-access.js';
import { buildClaudeCliArgs, CLAUDE_ENV } from '../src/server/adapters/claude.js';
import {
  buildCodexCliArgs,
  codexProcessEnv,
  ensureIsolatedCodexHome,
} from '../src/server/adapters/codex.js';
import { buildGrokCliArgs, ensureIsolatedGrokHome, GROK_CLOSED_ENV } from '../src/server/adapters/grok.js';
import {
  probeCliBinary,
  resolveBinaryOnPath,
  runNdjsonProcess,
} from '../src/server/adapters/process-runner.js';
import { redactSecrets, scanForSecrets } from '../src/server/hooks/secret-guard.js';
import { redactString } from '../src/server/logger.js';
import {
  ensureExternalSandboxDir,
  ensureIsolatedProviderDir,
  wrapWithSeatbelt,
} from '../src/server/sandbox/seatbelt.js';
import { SafeModelIdSchema, type BuiltInId } from '../src/shared/types.js';

type FixtureProvider = 'claude' | 'agy' | 'grok' | 'codex';

interface RecordedFixtureEntry {
  deltaMs: number;
  rawLine: string;
}

interface RecordArgs {
  provider: FixtureProvider;
  name: string;
  prompt: string;
  model?: string;
  help: boolean;
}

const DEFAULT_CANNED_PROMPT =
  'Reply in one concise sentence explaining why SQLite WAL mode helps concurrent readers.';
const SAFE_FIXTURE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const TS_NET_RE = new RegExp('[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.ts\\.net', 'gi');
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const USAGE = `AI-Collab Golden Fixture Recorder

Usage:
  npm run fixtures:record -- --provider <claude|agy|grok|codex> --name <fixture-name> [--prompt "<text>"] [--model "<id>"]

Example:
  npm run fixtures:record -- --provider claude --name basic-stream
`;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeFixtureProvider(raw: string): FixtureProvider {
  const lower = raw.trim().toLowerCase();
  if (lower === 'claude') return 'claude';
  if (lower === 'agy' || lower === 'antigravity') return 'agy';
  if (lower === 'grok') return 'grok';
  if (lower === 'codex' || lower === 'chatgpt') return 'codex';
  throw new Error(`Unsupported provider "${raw}". Use claude, agy, grok, or codex.`);
}

function toInternalProviderId(fp: FixtureProvider): BuiltInId {
  return fp === 'agy' ? 'antigravity' : fp;
}

function parseArgs(argv: string[]): RecordArgs {
  let providerRaw = '';
  let name = '';
  let prompt = DEFAULT_CANNED_PROMPT;
  let model: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--provider' || arg === '-p') {
      providerRaw = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--name' || arg === '-n') {
      name = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--prompt') {
      prompt = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--model' || arg === '-m') {
      model = argv[i + 1] ?? '';
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (help) {
    return { provider: 'claude', name: 'help', prompt, help: true };
  }
  if (!providerRaw) {
    throw new Error('Missing required option: --provider <claude|agy|grok|codex>');
  }
  if (!name) {
    throw new Error('Missing required option: --name <fixture-name>');
  }
  if (!SAFE_FIXTURE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid fixture name "${name}". Use 1-64 alphanumeric characters, dots, dashes, or underscores.`,
    );
  }
  if (model !== undefined) {
    SafeModelIdSchema.parse(model);
  }

  return {
    provider: normalizeFixtureProvider(providerRaw),
    name,
    prompt: prompt.trim() || DEFAULT_CANNED_PROMPT,
    model,
    help: false,
  };
}

/**
 * Deterministic scrubber for recorded CLI NDJSON lines so committed fixtures
 * never contain personal paths, usernames, hostnames, Tailscale domains, UUIDs, or secrets.
 */
export function scrubFixtureLine(rawLine: string): string {
  const homeDir = os.homedir();
  let realHomeDir = homeDir;
  try {
    realHomeDir = fs.realpathSync(homeDir);
  } catch {
    // Keep os.homedir()
  }

  let username = '';
  try {
    username = os.userInfo().username;
  } catch {
    username = process.env.USER ?? '';
  }

  const fullHost = os.hostname();
  const shortHost = fullHost.split('.')[0] ?? '';

  // 1. Secret prefixes, PEM blocks, and Bearer/session tokens via shared guardrails
  let cleaned = redactSecrets(rawLine).redactedText;
  cleaned = redactString(cleaned);

  // 2. Tailscale domains, emails, and UUIDs
  cleaned = cleaned.replace(TS_NET_RE, 'example.ts.net');
  cleaned = cleaned.replace(EMAIL_RE, 'user@example.invalid');
  cleaned = cleaned.replace(UUID_RE, '00000000-0000-4000-8000-000000000000');

  // 3. Home directories (real & logical), hostnames, and local username
  if (realHomeDir && realHomeDir !== '/') {
    cleaned = cleaned.replace(new RegExp(escapeRegExp(realHomeDir), 'g'), '<HOME>');
  }
  if (homeDir && homeDir !== realHomeDir && homeDir !== '/') {
    cleaned = cleaned.replace(new RegExp(escapeRegExp(homeDir), 'g'), '<HOME>');
  }
  if (fullHost && fullHost.length >= 3 && fullHost.toLowerCase() !== 'localhost') {
    cleaned = cleaned.replace(new RegExp(escapeRegExp(fullHost), 'gi'), '<HOST>');
  }
  if (
    shortHost &&
    shortHost.length >= 3 &&
    shortHost !== fullHost &&
    shortHost.toLowerCase() !== 'localhost'
  ) {
    cleaned = cleaned.replace(new RegExp(`\\b${escapeRegExp(shortHost)}\\b`, 'gi'), '<HOST>');
  }
  if (username && username.length >= 3) {
    cleaned = cleaned.replace(new RegExp(`\\b${escapeRegExp(username)}\\b`, 'g'), '<USER>');
  }

  return cleaned;
}

function writeSystemPrompt(sandboxDir: string): string {
  const file = path.join(sandboxDir, `fixture-system-prompt-${process.pid}.txt`);
  fs.writeFileSync(file, 'You are a concise assistant. Reply briefly in plain text.', { mode: 0o600 });
  process.once('exit', () => fs.rmSync(file, { force: true }));
  return file;
}

function buildCliInvocation(
  config: AppConfig,
  fp: FixtureProvider,
  sandboxDir: string,
  prompt: string,
  modelOverride?: string,
): {
  binary: string;
  args: string[];
  extraEnv?: Record<string, string>;
  providerWriteDir: string;
  providerAuthDir?: string;
} {
  const internalId = toInternalProviderId(fp);
  const pCfg = config.providers[internalId];
  const model = SafeModelIdSchema.parse(modelOverride ?? pCfg.models.fast);
  const resolved = resolveBinaryOnPath(pCfg.bin);

  if (!resolved) {
    throw new Error(
      `CLI binary "${pCfg.bin}" for provider "${fp}" was not found on PATH.\n` +
        `Install the ${fp} CLI or configure ${internalId.toUpperCase()}_BIN in .env before recording fixtures.`,
    );
  }

  if (fp === 'claude') {
    return {
      binary: resolved,
      args: buildClaudeCliArgs({
        sandboxDir,
        systemPromptPath: writeSystemPrompt(sandboxDir),
        model,
        fallbackModel: model === 'haiku' ? 'sonnet' : 'haiku',
        effort: 'low',
      }),
      extraEnv: CLAUDE_ENV,
      providerWriteDir: path.join(os.homedir(), '.claude'),
    };
  }

  if (fp === 'agy') {
    const agyHomeDir = ensureIsolatedProviderDir(config.paths.antigravityHomeDir, 'antigravity');
    return {
      binary: resolved,
      args: buildAgyCliArgs({
        model,
        printTimeoutSec: 60,
        prompt,
        limits: { settingsPath: writeAgyAccessSettings(agyHomeDir, undefined, sandboxDir) },
      }),
      extraEnv: agyCliEnv(),
      providerWriteDir: agyHomeDir,
    };
  }

  if (fp === 'codex') {
    const codexHome = ensureIsolatedCodexHome(config.paths.codexHomeDir);
    return {
      binary: resolved,
      args: buildCodexCliArgs({ quality: 'fast', ...(model === 'default' ? {} : { model }) }),
      extraEnv: codexProcessEnv(codexHome),
      providerWriteDir: codexHome,
      providerAuthDir: codexHome,
    };
  }

  const grokHomeDir = ensureIsolatedGrokHome(config.paths.grokHomeDir);
  return {
    binary: resolved,
    args: buildGrokCliArgs({ model, sandboxDir }),
    extraEnv: {
      GROK_HOME: grokHomeDir,
      ...GROK_CLOSED_ENV,
    },
    providerWriteDir: grokHomeDir,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const config = loadConfig();
  const sandboxDir = ensureExternalSandboxDir(config.paths.sandboxDir);
  const internalProvider = toInternalProviderId(args.provider);
  const invocation = buildCliInvocation(config, args.provider, sandboxDir, args.prompt, args.model);

  const wrapped = await wrapWithSeatbelt({
    mode: config.sandboxMode,
    binary: invocation.binary,
    argv: invocation.args,
    provider: internalProvider,
    sandboxDir,
    appDataDir: config.paths.dataDir,
    machinesDir: config.paths.machinesDir,
    repoDir: process.cwd(),
    providerWriteDir: invocation.providerWriteDir,
    providerAuthDir: invocation.providerAuthDir,
  });

  process.stderr.write(
    `Recording fixture for ${args.provider} (${path.basename(invocation.binary)}, sandboxed=${wrapped.sandboxed})...\n`,
  );

  const extraEnv = { ...config.cliEnv[internalProvider], ...invocation.extraEnv };
  const probe = await probeCliBinary(invocation.binary, { extraEnv });
  const version = /\d+\.\d+\.\d+/.exec(probe.version ?? '')?.[0];
  if (!version) throw new Error(`${args.provider} did not say its version: ${probe.error ?? probe.version ?? ''}`);

  const entries: RecordedFixtureEntry[] = [];
  let prevTs = Date.now();
  let exitCode: number | null = null;
  let exitStderr = '';

  for await (const ev of runNdjsonProcess({
    command: wrapped.command,
    args: wrapped.args,
    cwd: sandboxDir,
    prompt: args.provider === 'agy' ? '' : args.prompt,
    runId: `fixture-${crypto.randomUUID()}`,
    provider: internalProvider,
    cmdBasename: path.basename(invocation.binary),
    extraEnv,
    wallTimeoutMs: Math.min(config.wallTimeoutMs, 90_000),
    stallTimeoutMs: Math.min(config.stallTimeoutMs, 45_000),
  })) {
    if (ev.type === 'line') {
      const now = Date.now();
      const deltaMs = Math.max(0, now - prevTs);
      prevTs = now;
      entries.push({
        deltaMs,
        rawLine: scrubFixtureLine(ev.line),
      });
    } else if (ev.type === 'exit') {
      exitCode = ev.code;
      exitStderr = ev.stderr.trim();
      if (ev.terminationReason !== 'completed') {
        throw new Error(
          `CLI process terminated abnormally (${ev.terminationReason}): ${ev.spawnErrorMessage ?? exitStderr}`,
        );
      }
    }
  }

  if (entries.length === 0) {
    throw new Error(
      `No NDJSON lines captured from ${args.provider} (exit=${exitCode ?? 'null'}).${exitStderr ? ` stderr: ${scrubFixtureLine(exitStderr)}` : ''}`,
    );
  }

  const serialized = `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;

  // Final verification pass: refuse to write if any secret or raw home path survived scrubbing
  const secretCheck = scanForSecrets(serialized);
  if (secretCheck.hasSecrets) {
    throw new Error(
      `Refusing to write fixture: detected unredacted secrets (${secretCheck.types.join(', ')}).`,
    );
  }
  const homeDir = os.homedir();
  if (homeDir && homeDir !== '/' && serialized.includes(homeDir)) {
    throw new Error('Refusing to write fixture: raw home directory path remained after scrubbing.');
  }

  const outDir = path.resolve(process.cwd(), 'tests', 'fixtures', args.provider);
  fs.mkdirSync(outDir, { recursive: true });
  // The tests and `npm run doctor` read the CLI's version from the name.
  const outPath = path.join(outDir, `${version}-${args.name}.ndjson`);
  fs.writeFileSync(outPath, serialized, { encoding: 'utf8', mode: 0o644 });

  process.stdout.write(
    `Wrote ${entries.length} scrubbed NDJSON entries to ${path.relative(process.cwd(), outPath)} (exit=${exitCode ?? 0})\n`,
  );
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  fs.realpathSync(path.resolve(process.argv[1])) ===
    fs.realpathSync(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`fixtures:record error: ${msg}\n`);
    process.exit(1);
  });
}
