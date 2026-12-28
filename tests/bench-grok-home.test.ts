import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GrokCliAdapter } from '../src/server/adapters/grok.js';
import { loadConfig } from '../src/server/config.js';
import { buildSeatbeltParams } from '../src/server/sandbox/seatbelt.js';

describe('AI_COLLAB_GROK_HOME_DIR', () => {
  let base: string;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-grok-home-')));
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

  it('defaults to grok-home inside the data folder, also when the setting is blank', () => {
    expect(config().paths.grokHomeDir).toBe(path.join(base, 'data', 'grok-home'));
    expect(config({ AI_COLLAB_GROK_HOME_DIR: ' ' }).paths.grokHomeDir).toBe(
      path.join(base, 'data', 'grok-home'),
    );
  });

  it('points only the Grok home at the configured folder', () => {
    const paths = config({ AI_COLLAB_GROK_HOME_DIR: path.join(base, 'shared', 'grok') }).paths;
    expect(paths.grokHomeDir).toBe(path.join(base, 'shared', 'grok'));
    expect(paths.claudeHomeDir).toBe(path.join(base, 'data', 'claude-home'));
    expect(paths.dbPath).toBe(path.join(base, 'data', 'ai-collab.db'));
  });

  it('starts the CLI with that folder and leaves login files in it unchanged', async () => {
    const home = path.join(base, 'shared-grok');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.writeFileSync(path.join(home, 'auth.json'), '{"login":"sample"}', { mode: 0o600 });
    const seen = path.join(base, 'seen.txt');
    const bin = path.join(base, 'grok');
    fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s' "$GROK_HOME" > "${seen}"\necho "grok 1.0.0"\n`, { mode: 0o755 });

    const health = await new GrokCliAdapter(
      config({ AI_COLLAB_GROK_HOME_DIR: home, GROK_BIN: bin }),
    ).healthCheck();

    expect(health.ready).toBe(true);
    expect(fs.readFileSync(seen, 'utf8')).toBe(home);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe('{"login":"sample"}');
    expect(fs.existsSync(path.join(base, 'data', 'grok-home'))).toBe(false);
  });

  it('keeps the configured folder closed to the other providers', () => {
    const grokHome = path.join(base, 'shared', 'grok');
    const { paths } = config({ AI_COLLAB_GROK_HOME_DIR: grokHome });
    const params = (provider: 'claude' | 'antigravity' | 'grok', providerWriteDir: string) =>
      buildSeatbeltParams({
        provider,
        providerWriteDir,
        sandboxDir: paths.sandboxDir,
        appDataDir: paths.dataDir,
        grokHomeDir: paths.grokHomeDir,
        repoDir: path.join(base, 'repo'),
        homeDir: path.join(base, 'home'),
      });

    const claude = params('claude', paths.claudeHomeDir);
    const agy = params('antigravity', paths.antigravityHomeDir);
    expect([claude.DENY_SIBLING_1, claude.DENY_SIBLING_2]).toContain(grokHome);
    expect([agy.DENY_SIBLING_1, agy.DENY_SIBLING_2]).toContain(grokHome);
    expect(params('grok', grokHome).PROVIDER_AUTH_DIR).toBe(grokHome);
  });
});
