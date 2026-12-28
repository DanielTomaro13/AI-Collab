import { afterEach, describe, expect, it, vi } from 'vitest';
import { TurnBill } from '../src/server/orchestrator/spend.js';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { ProviderId } from '../src/shared/types.js';
import { answerOf, only, removeTempDirs, setupCli } from './adapters-harness.js';

type ApiProvider = Exclude<ProviderId, 'codex'>;
const API_PROVIDERS: ApiProvider[] = ['claude', 'antigravity', 'grok'];
const KEYS = { claude: 'ANTHROPIC_API_KEY', antigravity: 'GEMINI_API_KEY', grok: 'XAI_API_KEY' };

/** One answer of each API in its documented stream format. `end` is the reason it gives for ending. */
const REPLIES: Record<ApiProvider, (text: string, end: string | null) => unknown[]> = {
  claude: (text, end) => [
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text } },
    ...(end
      ? [
          {
            type: 'message_delta',
            delta: { stop_reason: end },
            usage: { output_tokens: 90, output_tokens_details: { thinking_tokens: 60 } },
          },
          { type: 'message_stop' },
        ]
      : []),
  ],
  antigravity: (text, end) => [
    { candidates: [{ content: { parts: [{ text }] }, ...(end ? { finishReason: end } : {}) }] },
  ],
  grok: (text, end) => [
    { choices: [{ delta: { content: text } }] },
    ...(end ? [{ choices: [{ delta: {}, finish_reason: end }] }, '[DONE]'] : []),
  ],
};
const FINISHED = { claude: 'end_turn', antigravity: 'STOP', grok: 'stop' };
const CUT_OFF = { claude: 'max_tokens', antigravity: 'MAX_TOKENS', grok: 'length' };
const DECLINED = { claude: 'refusal', antigravity: 'SAFETY', grok: 'content_filter' };

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''));

function setup(provider: ApiProvider, env: Record<string, string> = {}) {
  const made = setupCli(provider, '', {
    env: { AI_COLLAB_DEFAULT_TRANSPORT: 'api', [KEYS[provider]]: 'placeholder-key', ...env },
  });
  const requests: Array<{ url: string; body: Record<string, any> }> = [];
  const answerWith = (make: (signal: AbortSignal) => Response) =>
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, any> });
      return make(init.signal!);
    });
  answerWith(() => sse(REPLIES[provider]('Fine.', FINISHED[provider])));
  return { ...made, requests, answerWith };
}

afterEach(() => {
  vi.unstubAllGlobals();
  removeTempDirs();
});

describe('Requests to the paid APIs', () => {
  it('turn the short Claude names into current model names, with room to think', async () => {
    const { turn, requests } = setup('claude');
    expect(answerOf(await turn())).toBe('Fine.');
    await turn({ quality: 'deep' });
    await turn({ modelOverride: 'haiku', maxOutputTokens: 40 });
    expect(requests.map((r) => r.body)).toMatchObject([
      { model: 'claude-sonnet-5-6', max_tokens: 32_000, output_config: { effort: 'low' } },
      { model: 'claude-opus-5-6', max_tokens: 32_000, output_config: { effort: 'high' } },
      // Without the extra room, thinking alone could use up a small limit.
      { model: 'claude-haiku-5-5', max_tokens: 2_040, output_config: { effort: 'low' } },
    ]);
  });

  it('send no effort to models that would refuse it', async () => {
    const { turn, requests } = setup('claude', { CLAUDE_API_MODEL_FAST: 'claude-haiku-4-5' });
    await turn({ maxOutputTokens: 40 });
    expect(requests[0]!.body).toMatchObject({ model: 'claude-haiku-4-5', max_tokens: 40 });
    expect(requests[0]!.body).not.toHaveProperty('output_config');
  });

  it('use the API model names of .env, which leave the CLI alone', async () => {
    for (const provider of API_PROVIDERS) {
      const key = provider.toUpperCase();
      const { turn, requests, config } = setup(provider, {
        [`${key}_API_MODEL_FAST`]: 'my-fast-model',
        [`${key}_API_MODEL_DEEP`]: 'my-deep-model',
      });
      await turn();
      await turn({ quality: 'deep' });
      const names = requests.map((r) => (provider === 'antigravity' ? r.url : r.body.model));
      expect(names[0], provider).toContain('my-fast-model');
      expect(names[1], provider).toContain('my-deep-model');
      expect(config.providers[provider].models.fast, provider).not.toContain('my-');
    }
  });

  it('count thinking apart from the written answer', async () => {
    const { turn } = setup('claude');
    expect(only(await turn(), 'done')[0]?.usage).toMatchObject({ inputTokens: 10, outputTokens: 30, thinkingTokens: 60 });
  });
});

describe('Answers of the paid APIs that end early', () => {
  for (const provider of API_PROVIDERS) {
    it(`${provider}: a lost connection is an error, not a finished answer`, async () => {
      const { turn, answerWith } = setup(provider);
      answerWith(() => sse(REPLIES[provider]('Half an ans', null)));
      const events = await turn();
      expect(only(events, 'done')).toEqual([]);
      expect(only(events, 'error')).toMatchObject([{ code: ERROR_CODES.API_UPSTREAM_ERROR, retryable: true }]);
    });

    it(`${provider}: a long answer that reached the limit is kept, and says so`, async () => {
      const { turn, answerWith } = setup(provider);
      answerWith(() => sse(REPLIES[provider]('```js\nlet a', CUT_OFF[provider])));
      const events = await turn();
      const text = answerOf(events);
      expect(text).toMatch(/^```js\nlet a\n```\n\n_The answer stops here/);
      expect(only(events, 'text_delta').map((e) => e.text).join('')).toBe(text);
    });

    it(`${provider}: half a short text or half a structure is an error`, async () => {
      const { turn, answerWith } = setup(provider);
      answerWith(() => sse(REPLIES[provider]('{"a":', CUT_OFF[provider])));
      for (const req of [{ maxOutputTokens: 200 }, { jsonSchema: { type: 'object' } }]) {
        expect(only(await turn(req), 'error')).toMatchObject([{ code: ERROR_CODES.MODEL_NO_ANSWER }]);
      }
    });

    it(`${provider}: an answer the model declined to finish is an error`, async () => {
      const { turn, answerWith } = setup(provider);
      answerWith(() => sse(REPLIES[provider]('First', DECLINED[provider])));
      expect(only(await turn(), 'error')).toMatchObject([
        { code: ERROR_CODES.MODEL_NO_ANSWER, message: expect.stringContaining('declined to go on') },
      ]);
    });
  }
});

describe('Errors of the paid APIs', () => {
  const CASES: Array<[number, string, string, boolean, boolean]> = [
    // status, message of the provider, code, retryable, pauses the provider at once
    [400, 'prompt is too long', ERROR_CODES.VALIDATION_ERROR, false, false],
    [400, 'Your credit balance is too low to access the API', ERROR_CODES.API_QUOTA_EXCEEDED, false, true],
    [400, 'API key not valid. Please pass a valid API key.', ERROR_CODES.API_AUTH_INVALID, false, true],
    [401, 'invalid key', ERROR_CODES.API_AUTH_INVALID, false, true],
    [402, 'billing problem', ERROR_CODES.API_QUOTA_EXCEEDED, false, true],
    [404, 'model: old-model', ERROR_CODES.CLI_MODEL_UNAVAILABLE, false, false],
    [413, 'request too large', ERROR_CODES.VALIDATION_ERROR, false, false],
    [429, 'slow down', ERROR_CODES.API_RATE_LIMITED, true, false],
    [500, 'oops', ERROR_CODES.API_UPSTREAM_ERROR, true, false],
    [529, 'Overloaded', ERROR_CODES.API_RATE_LIMITED, true, false],
  ];

  for (const provider of API_PROVIDERS) {
    it(`${provider}: pass on what the provider says`, async () => {
      for (const [status, message, code, retryable, pauses] of CASES) {
        const { turn, answerWith, registry } = setup(provider);
        answerWith(() => new Response(JSON.stringify({ error: { message, type: 'x' } }), { status }));
        const [error] = only(await turn(), 'error');
        const label = `${status} ${message}`;
        expect(error, label).toMatchObject({ code, retryable });
        expect(error!.message, label).toContain(`(HTTP ${status}): ${message}`);
        expect(!registry.peekCircuit(provider).allowed, label).toBe(pauses);
      }
    });
  }

  it('leave out pages that a proxy sends, and shorten long messages', async () => {
    const { turn, answerWith } = setup('claude');
    answerWith(() => new Response('<html>Blocked by policy</html>', { status: 502 }));
    expect(only(await turn(), 'error')[0]!.message).toBe('Anthropic API error (HTTP 502).');
    answerWith(() => new Response(JSON.stringify({ error: { message: 'long '.repeat(500) } }), { status: 500 }));
    expect(only(await turn(), 'error')[0]!.message.length).toBeLessThan(400);
  });

  it('do not end an answer that is slow but never silent for long', async () => {
    const { turn, answerWith } = setup('claude');
    const slow = (gapMs: number, count: number) => (signal: AbortSignal) =>
      new Response(
        new ReadableStream({
          async start(controller) {
            signal.addEventListener('abort', () => controller.error(new Error('stopped')));
            const send = (e: unknown) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
            for (let i = 0; i < count; i++) {
              await new Promise((r) => setTimeout(r, gapMs));
              if (signal.aborted) return;
              send({ type: 'content_block_delta', delta: { type: 'text_delta', text: `${i} ` } });
            }
            send({ type: 'message_stop' });
            controller.close();
          },
        }),
      );
    answerWith(slow(60, 10));
    // Three times longer than the limit on silence in total, but never silent for that long.
    expect(answerOf(await turn({ stallTimeoutMs: 200, wallTimeoutMs: 5_000 }))).toContain('9 ');
    answerWith(slow(1_000, 1));
    expect(only(await turn({ stallTimeoutMs: 200, wallTimeoutMs: 5_000 }), 'error')).toMatchObject([
      { code: ERROR_CODES.CLI_TIMEOUT_STALL, retryable: true },
    ]);
  });
});

describe('What an answer of the Claude API costs', () => {
  it.each([
    ['claude-haiku-5-5', 3],
    ['claude-haiku-4-5', 6],
    ['claude-sonnet-5-6', 12],
    ['claude-sonnet-4-6', 18],
    ['claude-opus-5-6', 24],
    ['claude-opus-5', 30],
    ['claude-opus-4-8', 30],
    // Counted at a high price, so that a spending limit ends such turns early and not late.
    ['claude-unlisted', 90],
  ])('%s', (model, usd) => {
    const bill = new TurnBill('claude');
    bill.add({ type: 'init', provider: 'claude', transport: 'api', model });
    bill.add({ type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } });
    expect(bill.paidUsd).toBeCloseTo(usd);
  });
});
