import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AntigravityCliAdapter } from '../src/server/adapters/antigravity.js';
import { ClaudeCliAdapter } from '../src/server/adapters/claude.js';
import { CodexCliAdapter } from '../src/server/adapters/codex.js';
import { GrokCliAdapter } from '../src/server/adapters/grok.js';
import { loadConfig } from '../src/server/config.js';
import { buildSeatbeltParams, wrapWithSeatbelt } from '../src/server/sandbox/seatbelt.js';
import type { AdapterTurnRequest, ProviderId } from '../src/shared/types.js';

vi.mock('../src/server/sandbox/seatbelt.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/server/sandbox/seatbelt.js')>();
  return { ...original, wrapWithSeatbelt: vi.fn(original.wrapWithSeatbelt) };
});

const HOMES = [
  { id: 'grok', setting: 'AI_COLLAB_GROK_HOME_DIR', key: 'grokHomeDir', bin: 'GROK_BIN', variable: 'GROK_HOME' },
  { id: 'codex', setting: 'AI_COLLAB_CODEX_HOME_DIR', key: 'codexHomeDir', bin: 'CODEX_BIN', variable: 'CODEX_HOME' },
] as const;

describe.each(HOMES)('$setting', ({ id, setting, key, bin, variable }) => {
  let base: string;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-login-home-')));
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  function config(extra: Record<string, string> = {}) {
    return loadConfig(
      {
        AI_COLLAB_DATA_DIR: path.join(base, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(base, 'sandbox'),
        ...extra,
      },
      { envFilePath: null, baseEnv: { PATH: process.env.PATH } },
    );
  }

  it('defaults to a folder inside the data folder, also when the setting is blank', () => {
    const usual = path.join(base, 'data', `${id}-home`);
    expect(config().paths[key]).toBe(usual);
    expect(config({ [setting]: ' ' }).paths[key]).toBe(usual);
  });

  it('points only that home at the configured folder', () => {
    const { paths: before } = config();
    const { paths } = config({ [setting]: path.join(base, 'shared', id) });
    expect(paths).toEqual({ ...before, [key]: path.join(base, 'shared', id) });
  });

  it('starts the CLI with that folder and leaves login files in it unchanged', async () => {
    const home = path.join(base, `shared-${id}`);
    fs.mkdirSync(home, { mode: 0o700 });
    fs.writeFileSync(path.join(home, 'auth.json'), '{"login":"sample"}', { mode: 0o600 });
    const seen = path.join(base, 'seen.txt');
    const cli = path.join(base, id);
    fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s' "$${variable}" > "${seen}"\necho "${id} 1.0.0"\n`, { mode: 0o755 });

    const settings = config({ [setting]: home, [bin]: cli });
    const health = await (id === 'grok' ? new GrokCliAdapter(settings) : new CodexCliAdapter(settings)).healthCheck();

    expect(health.ready).toBe(true);
    expect(fs.readFileSync(seen, 'utf8')).toBe(home);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe('{"login":"sample"}');
    expect(fs.existsSync(path.join(base, 'data', `${id}-home`))).toBe(false);
  });

  it('keeps the configured folder closed to the other providers', () => {
    const home = path.join(base, 'shared', id);
    const { paths } = config({ [setting]: home });
    const params = (provider: ProviderId, providerWriteDir: string) =>
      buildSeatbeltParams({
        provider,
        providerWriteDir,
        sandboxDir: paths.sandboxDir,
        appDataDir: paths.dataDir,
        grokHomeDir: paths.grokHomeDir,
        codexHomeDir: paths.codexHomeDir,
        repoDir: path.join(base, 'repo'),
        homeDir: path.join(base, 'home'),
        ...(provider === 'codex' ? { providerAuthDir: providerWriteDir } : {}),
      });
    const homes: Record<ProviderId, string> = {
      claude: paths.claudeHomeDir, antigravity: paths.antigravityHomeDir, grok: paths.grokHomeDir, codex: paths.codexHomeDir,
    };
    for (const [provider, own] of Object.entries(homes) as Array<[ProviderId, string]>) {
      const { DENY_SIBLING_1, DENY_SIBLING_2, DENY_SIBLING_3, PROVIDER_AUTH_DIR } = params(provider, own);
      const closed = [DENY_SIBLING_1, DENY_SIBLING_2, DENY_SIBLING_3];
      expect(closed.sort(), provider).toEqual(Object.values(homes).filter((dir) => dir !== own).sort());
      if (provider === id) expect(PROVIDER_AUTH_DIR).toBe(home);
    }
  });

  it('hands the configured folder to the sandbox on every request of each CLI', async () => {
    const home = path.join(base, 'shared', id);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    // ChatGPT is only started when somebody is signed in.
    fs.writeFileSync(path.join(home, 'auth.json'), '{}', { mode: 0o600 });
    const cli = path.join(base, 'cli');
    fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const settings = config({
      [setting]: home, CLAUDE_BIN: cli, GROK_BIN: cli, ANTIGRAVITY_BIN: cli, CODEX_BIN: cli, SANDBOX_MODE: 'off',
    });
    const adapters = {
      claude: new ClaudeCliAdapter(settings),
      grok: new GrokCliAdapter(settings),
      antigravity: new AntigravityCliAdapter(settings),
      ...(id === 'codex' ? { codex: new CodexCliAdapter(settings) } : {}),
    };
    for (const [provider, adapter] of Object.entries(adapters)) {
      vi.mocked(wrapWithSeatbelt).mockClear();
      const request = {
        runId: 'run', threadId: 'thread', provider, systemPrompt: '', prompt: 'Hello', quality: 'fast', signal: new AbortController().signal,
      } as AdapterTurnRequest;
      for await (const event of adapter.streamTurn(request)) void event;
      // This program says nothing, and Antigravity is started once more then.
      const starts = provider === 'antigravity' ? 2 : 1;
      expect(vi.mocked(wrapWithSeatbelt).mock.calls.map(([options]) => options), provider).toEqual(
        Array.from({ length: starts }, () => expect.objectContaining({ provider, [key]: home })),
      );
    }
  });
});
