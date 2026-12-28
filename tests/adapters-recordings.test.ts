import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { ProviderId } from '../src/shared/types.js';
import { answerOf, only, prints, removeTempDirs, setupCli, thoughtsOf } from './adapters-harness.js';

/**
 * What the real programs printed for the adapters' own command lines, while a small local server
 * stood in for the provider. The version is part of each file name.
 */
const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const recording = (provider: ProviderId, name: string) => path.join(FIXTURES, provider, `${name}.ndjson`);

/** The lines as the program printed them; `npm run fixtures:record` stores each with its delay. */
function linesOf(provider: ProviderId, name: string): string[] {
  return fs
    .readFileSync(recording(provider, name), 'utf8')
    .trim()
    .split('\n')
    .map((line) => (JSON.parse(line) as { rawLine?: string }).rawLine ?? line);
}

function replay(provider: ProviderId, name: string) {
  const lines = linesOf(provider, name);
  const failed = lines.some((line) => /"is_error":true|"type":"error"/.test(line));
  return setupCli(provider, `${prints(lines)} process.exitCode = ${failed ? 1 : 0};`);
}

const CLAUDE = '2.1.358';
const GROK = '1.0.116';

afterEach(removeTempDirs);

describe('What the real programs print for an answer', () => {
  it.each([
    ['claude', `${CLAUDE}-answer`, 'Hello from the stub.', 'claude-sonnet-5-6'],
    ['claude', `${CLAUDE}-other-model`, 'Hello.', 'claude-haiku-5-5'],
    ['grok', `${GROK}-answer`, 'WAL mode lets readers keep going while a writer appends.', undefined],
  ] as const)('%s %s', async (provider, name, answer, model) => {
    const { turn, rows } = replay(provider, name);
    const events = await turn();
    expect(only(events, 'error')).toEqual([]);
    expect(answerOf(events)).toBe(answer);
    expect(only(events, 'text_delta').map((e) => e.text).join('')).toBe(answer);
    if (model) expect(only(events, 'init').at(-1)?.model).toBe(model);
    expect(only(events, 'done')[0]?.usage?.outputTokens).toBeGreaterThan(0);
    expect(rows.get(provider)?.state ?? 'closed').toBe('closed');
  });

  it('claude with a format to keep to', async () => {
    const { turn } = replay('claude', `${CLAUDE}-structured-output`);
    expect(answerOf(await turn({ jsonSchema: { type: 'object' } }))).toBe('{"ok":true}');
  });

  it('grok with its thoughts apart from the answer', async () => {
    expect(thoughtsOf(await replay('grok', `${GROK}-answer`).turn())).toBe('Short question.');
  });
});

describe('What the real programs print when something goes wrong', () => {
  it.each([
    ['claude', 'login-refused', ERROR_CODES.CLI_AUTH_EXPIRED, false, 'open_auth', /login/],
    ['claude', 'unknown-model', ERROR_CODES.CLI_MODEL_UNAVAILABLE, false, 'closed', /selected model/],
    ['claude', 'prompt-too-long', ERROR_CODES.VALIDATION_ERROR, false, 'closed', /Prompt is too long/],
    ['claude', 'no-credit', ERROR_CODES.CLI_SUBSCRIPTION_CAP, false, 'open_quota', /Credit balance is too low/],
    ['claude', 'rate-limit', ERROR_CODES.CLI_SUBSCRIPTION_CAP, false, 'open_quota', /rate limit/],
    ['claude', 'refusal', ERROR_CODES.VALIDATION_ERROR, false, 'closed', /safeguards/],
    ['claude', 'cut-off', ERROR_CODES.MODEL_NO_ANSWER, true, 'closed', /output token maximum/],
    ['grok', 'login-refused', ERROR_CODES.CLI_AUTH_EXPIRED, false, 'open_auth', /^Unauthorized .* Incorrect API key provided\.$/],
    ['grok', 'unknown-model', ERROR_CODES.CLI_MODEL_UNAVAILABLE, false, 'closed', /GROK_MODEL_FAST.*unknown model id/],
    ['grok', 'model-refused', ERROR_CODES.CLI_MODEL_UNAVAILABLE, false, 'closed', /GROK_MODEL_FAST.*does not have access to it\.$/],
    ['grok', 'rate-limit', ERROR_CODES.CLI_SUBSCRIPTION_CAP, false, 'open_quota', /^rate_limit_error: You have used up your limit\.$/],
    ['grok', 'cut-off', ERROR_CODES.MODEL_NO_ANSWER, true, 'closed', /^Grok reached its output limit/],
    ['grok', 'refusal', ERROR_CODES.MODEL_NO_ANSWER, true, 'closed', /declined to go on/],
  ] as const)('%s: %s', async (provider, name, code, retryable, state, message) => {
    const { turn, rows } = replay(provider, `${provider === 'claude' ? CLAUDE : GROK}-${name}`);
    const events = await turn();
    expect(only(events, 'done')).toEqual([]);
    expect(only(events, 'error')).toMatchObject([{ code, retryable, message: expect.stringMatching(message) }]);
    expect(rows.get(provider)?.state ?? 'closed').toBe(state);
  });
});
