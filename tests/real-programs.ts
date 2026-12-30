import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AntigravityCliAdapter } from '../src/server/adapters/antigravity.js';
import { ClaudeCliAdapter } from '../src/server/adapters/claude.js';
import { CodexCliAdapter, ensureIsolatedCodexHome } from '../src/server/adapters/codex.js';
import { GrokCliAdapter } from '../src/server/adapters/grok.js';
import { loadConfig } from '../src/server/config.js';
import type { ProviderAdapter, ProviderId } from '../src/shared/types.js';

/**
 * The real programs of the agents, for tests against stand-ins for their models. No account is needed. They keep
 * files in the home folder, so they only run on throwaway machines: name the programs in these variables there.
 */
const named = (variable: string) => (process.env.CI ? process.env[variable] : undefined);

export const programs: Record<ProviderId, string | undefined> = {
  claude: named('AI_COLLAB_REAL_CLAUDE'),
  grok: named('AI_COLLAB_REAL_GROK'),
  codex: named('AI_COLLAB_REAL_CODEX'),
  antigravity: named('AI_COLLAB_REAL_AGY'),
};

export const versionOf = (id: ProviderId): string =>
  `${id} ${spawnSync(programs[id]!, ['--version'], { encoding: 'utf8' }).stdout?.trim()}`;

/** A made-up ChatGPT sign-in that the program takes for a real one. */
function madeUpSignIn(): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    email: 'someone@example.invalid',
    exp: Math.floor(Date.now() / 1000) + 86_400,
    'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_user_id: 'user-x', chatgpt_account_id: 'acct-x' },
  };
  const token = `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.${Buffer.from('x').toString('base64url')}`;
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: { id_token: token, access_token: token, refresh_token: 'made-up', account_id: 'acct-x' },
    last_refresh: new Date().toISOString(),
  });
}

/**
 * The adapters of this app around the real programs. They pass on only a few variables, so a small script around
 * each program adds what leads it to the stand-in at `modelsUrl`. `first`: lines that run before the program.
 */
export function realAdapters(root: string, modelsUrl: string, settings: Record<string, string> = {}) {
  let count = 0;
  const wrapper = (id: ProviderId, lines: string[]): Record<string, string> => {
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    const file = path.join(root, 'bin', `${id}-${(count += 1)}`);
    fs.writeFileSync(file, ['#!/bin/bash', ...lines].join('\n'), { mode: 0o755 });
    return { [`${id.toUpperCase()}_BIN`]: file };
  };
  const config = (id: ProviderId, lines: string[]) =>
    loadConfig(
      {
        AI_COLLAB_DATA_DIR: path.join(root, 'app', 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        SANDBOX_MODE: process.platform === 'darwin' ? 'strict' : 'off',
        WALL_TIMEOUT_MS: '90000',
        STALL_TIMEOUT_MS: '60000',
        ...settings,
        ...wrapper(id, lines),
      },
      { envFilePath: null, baseEnv: {} },
    );

  return {
    claude: (first: string[] = []): ProviderAdapter =>
      new ClaudeCliAdapter(
        config('claude', [
          ...first,
          `export ANTHROPIC_API_KEY=stand-in ANTHROPIC_BASE_URL=${modelsUrl}`,
          `exec "${programs.claude}" "$@"`,
        ]),
      ),
    grok: (first: string[] = []): ProviderAdapter =>
      new GrokCliAdapter(
        config('grok', [
          ...first,
          `export XAI_API_KEY=stand-in GROK_XAI_API_BASE_URL=${modelsUrl}/v1 GROK_MODELS_BASE_URL=${modelsUrl}/v1 GROK_CLI_CHAT_PROXY_BASE_URL=${modelsUrl}/v1`,
          `exec "${programs.grok}" "$@"`,
        ]),
      ),
    codex: (first: string[] = []): ProviderAdapter => {
      const cfg = config('codex', [
        ...first,
        'if [ "$1" = exec ]; then shift',
        `  exec "${programs.codex}" exec -c 'openai_base_url="${modelsUrl}/v1"' -c 'chatgpt_base_url="${modelsUrl}/backend-api"' "$@"`,
        'fi',
        `exec "${programs.codex}" "$@"`,
      ]);
      fs.writeFileSync(path.join(ensureIsolatedCodexHome(cfg.paths.codexHomeDir), 'auth.json'), madeUpSignIn(), { mode: 0o600 });
      return new CodexCliAdapter(cfg);
    },
    antigravity: (first: string[] = []): ProviderAdapter =>
      new AntigravityCliAdapter(
        config('antigravity', [
          ...first,
          `export GEMINI_API_KEY=stand-in GOOGLE_GEMINI_BASE_URL=${modelsUrl}`,
          `exec "${programs.antigravity}" "$@"`,
        ]),
      ),
  };
}
