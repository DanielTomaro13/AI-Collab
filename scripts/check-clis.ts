import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAgyCliArgs } from '../src/server/adapters/antigravity.js';
import { buildClaudeCliArgs } from '../src/server/adapters/claude.js';
import { buildCodexCliArgs } from '../src/server/adapters/codex.js';
import { buildGrokCliArgs } from '../src/server/adapters/grok.js';
import { probeCliBinary } from '../src/server/adapters/process-runner.js';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import type { AppConfig } from '../src/server/config.js';
import type { BuiltInId, ProviderHealth } from '../src/shared/types.js';

/** Checks that `npm run doctor` makes for each CLI and each paid API. None of them asks a model anything. */
export interface CliCheck {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  summary: string;
  detail?: string;
}

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures');
const FULL_ACCESS = { web: true, projectDir: '/project', changes: false };

/** Every command line that the adapters use, with and without web search and project files. */
const COMMAND_LINES: Record<BuiltInId, () => string[][]> = {
  claude: () =>
    [undefined, FULL_ACCESS].map((access) =>
      buildClaudeCliArgs({
        access,
        sandboxDir: '/sandbox',
        systemPromptPath: '/prompt',
        model: 'm',
        fallbackModel: 'fallback',
        effort: 'low',
        jsonSchema: {},
      }),
    ),
  antigravity: () => [
    buildAgyCliArgs({ model: 'm', printTimeoutSec: 60, prompt: '', jsonSchema: {}, limits: { settingsPath: null } }),
  ],
  grok: () =>
    [undefined, FULL_ACCESS].map((access) => buildGrokCliArgs({ model: 'm', sandboxDir: '/sandbox', access })),
  codex: () => [buildCodexCliArgs({ model: 'm', quality: 'fast', web: true, images: ['/image.png'] })],
};

/** Claude Code 2.1.358 and Grok 1.0.116 accept these, but leave them out of their help. */
const UNLISTED_FLAGS = new Set(['--system-prompt-file', '--no-auto-update']);

export function flagsOf(provider: BuiltInId): string[] {
  const flags = COMMAND_LINES[provider]().flatMap((args) =>
    args.flatMap((arg) => /^(--[a-z][a-z-]*)(?:=|$)/.exec(arg)?.[1] ?? []),
  );
  return [...new Set(flags)].filter((flag) => !UNLISTED_FLAGS.has(flag));
}

/** Options that AI-Collab uses and the installed CLI does not list. Null when its help cannot be read. */
export async function missingFlags(config: AppConfig, provider: BuiltInId): Promise<string[] | null> {
  const probe = await probeCliBinary(config.providers[provider].bin, {
    args: provider === 'codex' ? ['exec', '--help'] : ['--help'],
    extraEnv: config.cliEnv[provider],
    timeoutMs: 10_000,
    maxChars: 200_000,
  });
  const help = probe.output ?? '';
  if (!/(^|\s)--[a-z]/.test(help)) return null;
  return flagsOf(provider).filter((flag) => !new RegExp(`(?<![\\w-])${flag}(?![\\w-])`).test(help));
}

/** The CLI version whose output the tests play back, if there is a recording. */
export function recordedVersion(provider: BuiltInId, fixturesDir = FIXTURES_DIR): string | undefined {
  const dir = path.join(fixturesDir, provider === 'antigravity' ? 'agy' : provider);
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  return names.flatMap((name) => /^(\d+\.\d+\.\d+)-/.exec(name)?.[1] ?? []).sort().at(-1);
}

function signIn(health: ProviderHealth): string {
  if (health.authStatus === 'ok') return 'signed in';
  return health.authStatus === 'expired' ? 'not signed in' : 'sign-in could not be checked';
}

export async function checkCli(
  config: AppConfig,
  registry: AdapterRegistry,
  provider: BuiltInId,
  /** Another AI that the owner linked can answer. */
  isSpare = false,
): Promise<CliCheck> {
  const { bin, transport } = config.providers[provider];
  const name = `CLI: ${provider} (${bin})`;
  if (transport !== 'cli') return { name, status: 'pass', summary: `not checked (transport=${transport})` };

  const health = await registry.getAdapter(provider).healthCheck();
  if (health.authStatus === 'missing') {
    if (isSpare) return { name, status: 'pass', summary: 'not found. You do not need it as long as an AI that you linked answers' };
    return {
      name,
      status: 'warn',
      summary: 'not found (transport=cli; install CLI or switch to api/mock)',
      detail: health.detail,
    };
  }
  const missing = await missingFlags(config, provider);
  const tested = recordedVersion(provider);
  const problems = [
    health.detail,
    missing === null ? 'Its --help could not be read.' : undefined,
    missing?.length
      ? `It does not list ${missing.join(', ')}, which AI-Collab uses. Its answers may fail; update AI-Collab or the CLI.`
      : undefined,
  ].filter(Boolean);
  const notes = [
    tested && !health.cliVersion?.includes(tested) ? `AI-Collab's tests use the output of version ${tested}.` : undefined,
  ].filter(Boolean);
  return {
    name,
    status: health.ready && problems.length === 0 ? 'pass' : 'warn',
    summary: `${health.cliVersion ?? 'found'} @ ${health.cliBinary}, ${signIn(health)}`,
    ...(problems.length + notes.length > 0 ? { detail: [...problems, ...notes].join(' ') } : {}),
  };
}

/** Where each provider describes one model, for free. */
const MODEL_LOOKUPS: Partial<
  Record<BuiltInId, (key: string, model: string) => { url: string; headers: Record<string, string> }>
> = {
  claude: (key, model) => ({
    url: `https://api.anthropic.com/v1/models/${model}`,
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
  }),
  antigravity: (key, model) => ({
    url: `https://generativelanguage.googleapis.com/v1beta/models/${model}`,
    headers: { 'x-goog-api-key': key },
  }),
  grok: (key, model) => ({
    url: `https://api.x.ai/v1/models/${model}`,
    headers: { authorization: `Bearer ${key}` },
  }),
};

/** Asks a paid API whether it still has the configured models. Null without a key. */
export async function checkApiModels(
  config: AppConfig,
  registry: AdapterRegistry,
  provider: BuiltInId,
): Promise<CliCheck | null> {
  const key = config.providers[provider].apiKey;
  const lookup = MODEL_LOOKUPS[provider];
  const models = registry.getApiFallbackAdapter(provider)?.capabilities.models;
  if (!key || !lookup || !models) return null;

  const problems = await Promise.all(
    (['fast', 'deep'] as const).map(async (quality) => {
      const { url, headers } = lookup(key, models[quality]);
      const status = await fetch(url, { headers, signal: AbortSignal.timeout(8_000) }).then(
        (response) => response.status,
        () => 0,
      );
      if (status === 200) return undefined;
      if (status === 401 || status === 403) return 'The API key was refused.';
      if (status === 404) {
        return `It has no model "${models[quality]}". Set ${provider.toUpperCase()}_API_MODEL_${quality.toUpperCase()} in .env.`;
      }
      return `"${models[quality]}" could not be checked (${status ? `HTTP ${status}` : 'no connection'}).`;
    }),
  );
  const found = [...new Set(problems.filter((p) => p !== undefined))];
  return {
    name: `API: ${provider}`,
    status: found.length > 0 ? 'warn' : 'pass',
    summary: `fast=${models.fast}, deep=${models.deep}`,
    ...(found.length > 0 ? { detail: found.join(' ') } : {}),
  };
}

/** Limits that older versions wrote into .env. They cut off long answers. */
export function checkLimits(config: AppConfig): CliCheck {
  const old = [
    config.maxOutputTokens <= 4_096 ? 'MAX_OUTPUT_TOKENS=32000' : undefined,
    config.wallTimeoutMs <= 180_000 ? 'WALL_TIMEOUT_MS=900000' : undefined,
    config.stallTimeoutMs <= 60_000 ? 'STALL_TIMEOUT_MS=120000' : undefined,
  ].filter(Boolean);
  return {
    name: 'Answer limits',
    status: old.length > 0 ? 'warn' : 'pass',
    summary: `${config.maxOutputTokens} tokens (paid API), ${Math.round(config.wallTimeoutMs / 1000)} s in all, ${Math.round(config.stallTimeoutMs / 1000)} s without output`,
    ...(old.length > 0
      ? { detail: `Long answers may be cut off. The defaults are now ${old.join(', ')}: change these lines in .env or remove them.` }
      : {}),
  };
}
