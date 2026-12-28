import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkApiModels, checkCli, checkLimits, flagsOf, recordedVersion } from '../scripts/check-clis.js';
import { PROVIDER_IDS, type ProviderId } from '../src/shared/types.js';
import { makeTempDir, removeTempDirs, setupCli } from './adapters-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
  removeTempDirs();
});

/** A CLI that answers `--help` and the question whether somebody is signed in. */
const withHelp = (help: string, side = '') =>
  `if (argv.includes('--help')) { console.log(${JSON.stringify(help)}); process.exit(0); } ${side}`;
const helpFor = (provider: ProviderId, without?: string) =>
  flagsOf(provider)
    .filter((flag) => flag !== without)
    .map((flag) => `  ${flag} <value>  text`)
    .join('\n');
const SIGNED_IN = {
  claude: `console.log(JSON.stringify({ loggedIn: true })); process.exit(0);`,
  grok: `console.log('You are logged in with grok.com.'); process.exit(0);`,
};

describe('doctor: the CLIs', () => {
  it.each(['claude', 'grok'] as const)('passes for a signed-in %s that lists every option', async (provider) => {
    const { config, registry } = setupCli(provider, '', { side: withHelp(helpFor(provider), SIGNED_IN[provider]) });
    expect(await checkCli(config, registry, provider)).toMatchObject({ status: 'pass', summary: expect.stringMatching(/, signed in$/) });
  });

  it('warns about a CLI that nobody is signed in to', async () => {
    const { config, registry } = setupCli('claude', '', {
      side: withHelp(helpFor('claude'), `console.log(JSON.stringify({ loggedIn: false })); process.exit(1);`),
    });
    expect(await checkCli(config, registry, 'claude')).toMatchObject({
      status: 'warn',
      summary: expect.stringMatching(/, not signed in$/),
      detail: expect.stringContaining('claude auth login'),
    });
  });

  it('names an option that the CLI no longer has', async () => {
    const without = '--output-format';
    const { config, registry } = setupCli('antigravity', '', {
      side: withHelp(`${helpFor('antigravity', without)}\n  ${without}-file <path>`),
    });
    const check = await checkCli(config, registry, 'antigravity');
    expect(check).toMatchObject({ status: 'warn', detail: expect.stringContaining(`does not list ${without}, which`) });
    expect(check.summary).toMatch(/sign-in could not be checked$/);
  });

  it('warns when the CLI is missing, and does not look when it is not used', async () => {
    const env = (more: object) => ({ env: { GROK_BIN: '/nowhere/grok', ...more } });
    const missing = setupCli('grok', '', env({}));
    expect(await checkCli(missing.config, missing.registry, 'grok')).toMatchObject({ status: 'warn', summary: expect.stringMatching(/not found/) });
    const unused = setupCli('grok', '', env({ GROK_TRANSPORT: 'mock' }));
    expect(await checkCli(unused.config, unused.registry, 'grok')).toMatchObject({ status: 'pass', summary: 'not checked (transport=mock)' });
  });

  it('knows the options of every command line', () => {
    for (const provider of PROVIDER_IDS) expect(flagsOf(provider).length, provider).toBeGreaterThan(5);
    expect(flagsOf('claude')).toEqual(expect.arrayContaining(['--setting-sources', '--json-schema', '--tools', '--fallback-model']));
    expect(flagsOf('antigravity')).toContain('--print');
  });

  it('says which version the recordings come from when another one is installed', async () => {
    expect(recordedVersion('claude')).toMatch(/^\d+\.\d+\.\d+$/);
    expect(recordedVersion('claude', path.join(makeTempDir(), 'none'))).toBeUndefined();
    const { config, registry } = setupCli('claude', '', { side: withHelp(helpFor('claude'), SIGNED_IN.claude) });
    expect((await checkCli(config, registry, 'claude')).detail).toContain(recordedVersion('claude')!);
  });
});

describe('doctor: the paid APIs', () => {
  const check = async (status: number, env: Record<string, string> = { ANTHROPIC_API_KEY: 'placeholder' }) => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, ...(init.method ? { method: init.method } : {}) });
      if (status === 0) throw new TypeError('fetch failed');
      return new Response('{}', { status });
    });
    const { config, registry } = setupCli('claude', '', { env });
    return { result: await checkApiModels(config, registry, 'claude'), calls };
  };

  it('looks both models up without asking them anything', async () => {
    const { result, calls } = await check(200);
    expect(result).toMatchObject({ status: 'pass' });
    expect(calls).toEqual([
      { url: 'https://api.anthropic.com/v1/models/claude-sonnet-5-6' },
      { url: 'https://api.anthropic.com/v1/models/claude-opus-5-6' },
    ]);
  });

  it.each([
    [404, /no model "claude-opus-5-6"\. Set CLAUDE_API_MODEL_DEEP in \.env/],
    [401, /^The API key was refused\.$/],
    [500, /could not be checked \(HTTP 500\)/],
    [0, /could not be checked \(no connection\)/],
  ])('explains a %s', async (status, detail) => {
    expect((await check(status)).result).toMatchObject({ status: 'warn', detail: expect.stringMatching(detail) });
  });

  it('is silent without a key', async () => {
    expect(await check(200, {})).toEqual({ result: null, calls: [] });
  });
});

describe('doctor: the limits', () => {
  it('points out limits that an older version wrote into .env', () => {
    const defaults = { MAX_OUTPUT_TOKENS: '32000', WALL_TIMEOUT_MS: '900000', STALL_TIMEOUT_MS: '120000' };
    expect(checkLimits(setupCli('claude', '', { env: defaults }).config)).not.toHaveProperty('detail');
    const old = setupCli('claude', '', { env: { ...defaults, MAX_OUTPUT_TOKENS: '4096', WALL_TIMEOUT_MS: '180000' } });
    expect(checkLimits(old.config)).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(/MAX_OUTPUT_TOKENS=32000, WALL_TIMEOUT_MS=900000:/),
    });
  });
});

it('keeps recordings free of names and paths', () => {
  const dir = path.join(import.meta.dirname, 'fixtures');
  for (const file of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ndjson'))) {
    expect(fs.readFileSync(path.join(dir, file), 'utf8'), file).not.toMatch(/\/(?:Users|home|root|tmp|private)\//);
  }
});
