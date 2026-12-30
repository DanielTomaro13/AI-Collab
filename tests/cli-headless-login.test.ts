import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agyCliEnv } from '../src/server/adapters/antigravity.js';
import { buildClaudeCliArgs } from '../src/server/adapters/claude.js';
import { buildScrubbedEnv } from '../src/server/adapters/process-runner.js';
import { loadConfig } from '../src/server/config.js';
import { answerLines, answerOf, makeTempDir, prints, removeTempDirs, setupCli } from './adapters-harness.js';

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDirs();
});

function writeTokenFile(homeDir: string, name = 'antigravity-oauth-token-unified'): string {
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'token-contents-must-never-be-read', { mode: 0o600 });
  return file;
}

describe('Antigravity file login on headless Linux', () => {
  it('sets the official file-storage flag on Linux when the saved token file exists', () => {
    const homeDir = makeTempDir();
    writeTokenFile(homeDir);
    expect(agyCliEnv({ platform: 'linux', homeDir })).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    });
  });

  it('also recognises the older token file name', () => {
    const homeDir = makeTempDir();
    writeTokenFile(homeDir, 'antigravity-oauth-token');
    expect(agyCliEnv({ platform: 'linux', homeDir }).AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
  });

  it('leaves Linux without a file token on the keyring path', () => {
    const homeDir = makeTempDir();
    expect(agyCliEnv({ platform: 'linux', homeDir })).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    });
  });

  it('does not change the environment on macOS even when a token file exists', () => {
    const homeDir = makeTempDir();
    writeTokenFile(homeDir);
    expect(agyCliEnv({ platform: 'darwin', homeDir })).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    });
  });

  it('never reads the token file', () => {
    const homeDir = makeTempDir();
    const file = writeTokenFile(homeDir);
    fs.chmodSync(file, 0o000);
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      expect(agyCliEnv({ platform: 'linux', homeDir }).AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
      expect(read.mock.calls.some(([target]) => String(target) === file)).toBe(false);
    } finally {
      read.mockRestore();
      fs.chmodSync(file, 0o600);
    }
  });

  it('lets the health check, login check and a run see a file login without SSH variables', async () => {
    const homeDir = makeTempDir();
    writeTokenFile(homeDir);
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('SSH_CONNECTION', '1 2 3 4');
    vi.stubEnv('SSH_CLIENT', '1 2 3');
    vi.stubEnv('SSH_TTY', '/dev/pts/0');

    // Linux needs the official file-storage flag. macOS keeps the keychain path, so the
    // stand-in CLI signs in without that flag.
    const onLinux = process.platform === 'linux';
    const side = onLinux
      ? `
if (argv[0] === 'login') {
  const signedIn = Boolean(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE);
  console.log(signedIn ? 'Signed in' : 'Not signed in');
  process.exit(signedIn ? 0 : 1);
}`
      : `
if (argv[0] === 'login') {
  console.log('Signed in');
  process.exit(0);
}`;
    const body = onLinux
      ? `
if (!process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE) {
  process.stderr.write('Please sign in');
  process.exit(1);
}
${prints(answerLines('antigravity', 'Fine.'))}
`
      : prints(answerLines('antigravity', 'Fine.'));
    const { registry, turn, runs } = setupCli('antigravity', body, { side, version: '1.6.4' });

    expect(await registry.getHealth('antigravity', true)).toMatchObject({ ready: true, authStatus: 'ok' });
    expect(answerOf(await turn())).toBe('Fine.');

    const env = runs()[0]!.env;
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe(onLinux ? '1' : undefined);
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(env.SSH_CONNECTION).toBeUndefined();
    expect(env.SSH_CLIENT).toBeUndefined();
    expect(env.SSH_TTY).toBeUndefined();
    expect(env.HOME).toBe(homeDir);
  });

  it('keeps SSH variables out of the scrubbed environment', () => {
    const env = buildScrubbedEnv(agyCliEnv({ platform: 'linux', homeDir: makeTempDir() }), {
      PATH: '/usr/bin',
      HOME: '/tmp/owner',
      SSH_CONNECTION: '1 2 3 4',
      SSH_CLIENT: '1 2 3',
      SSH_TTY: '/dev/pts/0',
    });
    expect(env.SSH_CONNECTION).toBeUndefined();
    expect(env.SSH_CLIENT).toBeUndefined();
    expect(env.SSH_TTY).toBeUndefined();
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
  });
});

describe('Claude fallback model', () => {
  it('defaults to a fallback that differs from the fast and deep models', () => {
    const config = loadConfig({}, { envFilePath: null, baseEnv: {} });
    expect(config.providers.claude.models.fast).toBe('sonnet');
    expect(config.providers.claude.models.deep).toBe('opus');
    expect(config.providers.claude.models.fallback).toBe('haiku');
  });

  it('never puts a fallback identical to the model in use on the command line', () => {
    const args = buildClaudeCliArgs({
      sandboxDir: '/sandbox',
      systemPromptPath: '/prompt',
      model: 'sonnet',
      fallbackModel: 'sonnet',
      effort: 'low',
    });
    expect(args).not.toContain('--fallback-model');
    expect(args).toContain('--model');
    expect(args[args.indexOf('--model') + 1]).toBe('sonnet');
  });

  it('keeps a distinct fallback', () => {
    const args = buildClaudeCliArgs({
      sandboxDir: '/sandbox',
      systemPromptPath: '/prompt',
      model: 'sonnet',
      fallbackModel: 'haiku',
      effort: 'low',
    });
    expect(args.slice(args.indexOf('--fallback-model'), args.indexOf('--fallback-model') + 2)).toEqual([
      '--fallback-model',
      'haiku',
    ]);
  });

  it('omits the fallback on a fast turn when .env still sets it to sonnet', async () => {
    const { turn, runs } = setupCli('claude', prints(answerLines('claude', 'Fine.')), {
      env: { CLAUDE_FALLBACK_MODEL: 'sonnet' },
    });
    expect(answerOf(await turn())).toBe('Fine.');
    expect(answerOf(await turn({ quality: 'deep' }))).toBe('Fine.');
    const [fast, deep] = runs();
    expect(fast!.argv).not.toContain('--fallback-model');
    expect(deep!.argv.slice(deep!.argv.indexOf('--fallback-model'), deep!.argv.indexOf('--fallback-model') + 2)).toEqual([
      '--fallback-model',
      'sonnet',
    ]);
  });
});
