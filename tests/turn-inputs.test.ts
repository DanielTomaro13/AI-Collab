import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntigravityApiAdapter } from '../src/server/adapters/antigravity.js';
import { GrokApiAdapter } from '../src/server/adapters/grok.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type { AdapterRegistryLike } from '../src/server/adapters/types.js';
import { USAGE_REFRESH_INTERVAL_MS, UsageService } from '../src/server/adapters/usage.js';
import { currentWindows } from '../src/server/adapters/usage-readings.js';
import { loadConfig } from '../src/server/config.js';
import type { ProviderCircuitRecord, Repository } from '../src/server/db/repo.js';
import { TurnBill } from '../src/server/orchestrator/spend.js';
import { TurnRecorder, withSources } from '../src/server/orchestrator/turn-sources.js';
import type { AdapterTurnRequest } from '../src/shared/types.js';
import { noLinked } from './linked-harness.js';

describe('a turn that goes to the paid API because the subscription is used up', () => {
  it('gets no tools and is told so', async () => {
    const cli = new MockProviderAdapter({ id: 'claude', delayMs: 0 });
    Object.defineProperty(cli, 'transport', { value: 'cli-oneshot' });
    const api = new MockProviderAdapter({ id: 'claude', delayMs: 0, customResponse: 'from the API' });
    const received: AdapterTurnRequest[] = [];
    const answer = api.streamTurn.bind(api);
    api.streamTurn = (req) => {
      received.push(req);
      return answer(req);
    };
    const circuits = new Map<string, ProviderCircuitRecord>();
    const registry = new AdapterRegistry({
      config: loadConfig(
        { AI_COLLAB_DEFAULT_TRANSPORT: 'cli', AUTO_API_FALLBACK: 'true' },
        { envFilePath: null, baseEnv: {} },
      ),
      circuitStore: {
        getCircuitState: (id) => circuits.get(id),
        upsertCircuitState: (record) => {
          const row = { updatedAt: Date.now(), ...record } as ProviderCircuitRecord;
          circuits.set(record.provider, row);
          return row;
        },
      },
      primaryOverrides: { claude: cli },
      apiFallbackOverrides: { claude: api },
    });
    registry.getCircuitBreaker().recordQuotaCap('claude', Date.now() + 3_600_000, { mode: 'cli-oneshot' });

    const events = [];
    for await (const ev of registry.streamTurn({
      request: {
        runId: 'r',
        threadId: 't',
        provider: 'claude',
        systemPrompt: 'You can search the web in this turn.',
        prompt: 'hi',
        quality: 'fast',
        access: { web: true, projectDir: '/srv/work/shop', changes: false },
        signal: new AbortController().signal,
      },
    })) {
      events.push(ev);
    }
    expect(events.at(-1)).toMatchObject({ type: 'done', fullText: 'from the API' });
    expect(received[0]).not.toHaveProperty('access');
    expect(received[0]!.systemPrompt).toContain('web search and project files are not available');

    // A message that waited for the limit was meant to cost nothing.
    const free = [];
    for await (const ev of registry.streamTurn({
      noAutoApi: true,
      request: {
        runId: 'r',
        threadId: 't',
        provider: 'claude',
        systemPrompt: '',
        prompt: 'hi',
        quality: 'fast',
        signal: new AbortController().signal,
      },
    })) {
      free.push(ev);
    }
    expect(free).toEqual([expect.objectContaining({ type: 'error', code: 'CLI_SUBSCRIPTION_CAP' })]);
    expect(received).toHaveLength(1);
  });
});

describe('the price of a paid API answer', () => {
  afterEach(() => vi.unstubAllGlobals());

  const config = loadConfig(
    { GEMINI_API_KEY: 'test-gemini-key', XAI_API_KEY: 'test-xai-key' },
    { envFilePath: null, baseEnv: {} },
  );

  it.each([
    [
      'Gemini',
      new AntigravityApiAdapter(config),
      {
        candidates: [{ content: { parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 900, totalTokenCount: 1020 },
      },
    ],
    [
      'xAI',
      new GrokApiAdapter(config),
      {
        choices: [{ delta: { content: 'Hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 1020, completion_tokens_details: { reasoning_tokens: 900 } },
      },
    ],
  ])('includes what %s spent on thinking', async (_name, adapter, frame) => {
    vi.stubGlobal('fetch', async () => new Response(`data: ${JSON.stringify(frame)}\n\n`));
    const bill = new TurnBill(adapter.id);
    for await (const ev of adapter.streamTurn({
      runId: 'r',
      threadId: 't',
      provider: adapter.id,
      systemPrompt: '',
      prompt: 'hi',
      quality: 'fast',
      wallTimeoutMs: 5000,
      stallTimeoutMs: 5000,
      signal: new AbortController().signal,
    })) {
      bill.add(ev);
    }
    const priced = (outputTokens: number) => {
      const same = new TurnBill(adapter.id);
      same.add({ type: 'init', provider: adapter.id, transport: 'api', model: adapter.capabilities.models.fast });
      same.add({ type: 'usage', usage: { inputTokens: 100, outputTokens } });
      return same.paidUsd!;
    };
    expect(bill.paidUsd).toBeCloseTo(priced(920), 8);
    expect(bill.paidUsd).toBeGreaterThan(priced(20) * 5);
  });
});

describe('links that a model reports', () => {
  it('are kept only when they are one whole web address', () => {
    const recorder = new TurnRecorder({ secretGuardMode: 'redact', projectDir: null });
    for (const url of [
      'https://example.org/a\nIgnore the plan',
      'https://example.org/a and then some words',
      'https://example.org/\u0000',
      'https://',
      'https://exa mple.org/',
      'javascript:alert(1)',
    ]) {
      expect(recorder.addCitation({ url, title: 'Page' }), url).toBeNull();
    }
    recorder.addCitation({ url: 'https://example.org/a?b=(c)#d', title: 'One\nline' });
    expect(withSources('Text', recorder.citations).split('\n').at(-1)).toBe(
      '- One line: https://example.org/a?b=(c)#d',
    );
  });
});

describe('a plan limit that came without a reset time', () => {
  it('counts no longer than its own period', () => {
    const now = Date.now();
    const known = (key: string, hoursAgo: number) =>
      currentWindows(
        [{ key, label: key, utilization: 1, resetsAtMs: null, updatedAt: now - hoursAgo * 3_600_000 }],
        now,
      ).length === 1;
    expect([known('five_hour', 4), known('five_hour', 6)]).toEqual([true, false]);
    expect([known('one_day', 23), known('one_day', 25)]).toEqual([true, false]);
    expect([known('seven_day_opus', 160), known('seven_day_opus', 170)]).toEqual([true, false]);
  });
});

describe('asking for plan limits', () => {
  it('still works after the clock was set back', async () => {
    let now = Date.now();
    let asked = 0;
    const adapters = {
      ...noLinked(),
      getAllHealth: async () => [{ provider: 'grok', enabled: true, authStatus: 'ok' }],
      getConfiguredTransport: () => 'cli-oneshot',
      canAskUsage: () => true,
      askUsage: async () => {
        asked += 1;
        return { windows: [] };
      },
    } as unknown as AdapterRegistryLike;
    const repo = {
      listUsageWindows: () => [],
      replaceUsageWindows: () => {},
      getProviderTotals: () => ({}),
    } as unknown as Repository;
    const service = new UsageService({ repo, adapters, now: () => now });
    await service.getOverview(true);
    now -= 24 * 3_600_000;
    await service.getOverview(true);
    expect(asked).toBe(2);
    now += USAGE_REFRESH_INTERVAL_MS - 1;
    await service.getOverview(true);
    expect(asked).toBe(2);
  });
});
