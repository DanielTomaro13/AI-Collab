import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '../src/shared/errors.js';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderHealth,
  ProviderId,
} from '../src/shared/types.js';
import { AntigravityApiAdapter } from '../src/server/adapters/antigravity.js';
import { ClaudeApiAdapter } from '../src/server/adapters/claude.js';
import { GrokApiAdapter } from '../src/server/adapters/grok.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { validatePushEndpoint } from '../src/server/push/web-push.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sseResponse(frames: string[]): Response {
  return new Response(`${frames.join('\n')}\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collectText(stream: AsyncGenerator<AdapterEvent, void, void>): Promise<string> {
  let text = '';
  for await (const ev of stream) {
    if (ev.type === 'text_delta') text += ev.text;
    if (ev.type === 'error') {
      throw new Error(`Unexpected adapter error: ${ev.code} ${ev.message}`);
    }
  }
  return text;
}

function turnRequest(provider: ProviderId): AdapterTurnRequest {
  return {
    runId: 'audit-run',
    threadId: 'audit-thread',
    provider,
    systemPrompt: 'Be concise.',
    prompt: 'Say hello.',
    quality: 'fast',
    wallTimeoutMs: 5_000,
    stallTimeoutMs: 5_000,
    signal: new AbortController().signal,
  };
}

class CapCliAdapter implements ProviderAdapter {
  readonly id: ProviderId;
  readonly transport = 'cli-oneshot' as const;
  readonly capabilities: ProviderCapabilities = {
    supportsImages: false,
    supportsJsonSchema: false,
    models: { fast: 'cli-fast', deep: 'cli-deep' },
  };

  constructor(id: ProviderId) {
    this.id = id;
  }

  async healthCheck(): Promise<ProviderHealth> {
    return {
      provider: this.id,
      enabled: true,
      transport: 'cli-oneshot',
      ready: true,
      authStatus: 'ok',
      circuitState: 'closed',
      resetsAtMs: null,
      cooldownUntilMs: null,
      hasApiFallback: true,
      capabilities: this.capabilities,
      lastCheckedAt: Date.now(),
    };
  }

  async *streamTurn(): AsyncGenerator<AdapterEvent, void, void> {
    yield {
      type: 'error',
      code: ERROR_CODES.CLI_SUBSCRIPTION_CAP,
      message: 'Simulated subscription cap',
      retryable: false,
    };
  }
}

describe('Backend audit regressions', () => {
  it('rejects IPv6 transition and translated addresses that embed private IPv4', () => {
    const blocked = [
      'https://[::ffff:0:127.0.0.1]/push',
      'https://[2002:7f00:1::]/push',
      'https://[2002:a9fe:a9fe::]/latest/meta-data/',
      'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/push',
    ];
    for (const url of blocked) {
      expect(validatePushEndpoint(url).ok, url).toBe(false);
    }
  });

  it('streams mocked Claude, Grok, and Antigravity HTTP API adapters', async () => {
    const tmp = makeTempDir('ai-collab-api-');
    const config = loadConfig(
      {
        AI_COLLAB_DATA_DIR: path.join(tmp, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(tmp, 'sandbox'),
        ANTHROPIC_API_KEY: 'test-anthropic-key',
        XAI_API_KEY: 'test-xai-key',
        GEMINI_API_KEY: 'test-gemini-key',
      },
      { envFilePath: null, baseEnv: {} },
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('anthropic.com')) {
          return sseResponse([
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude API hello"}}',
            'data: {"type":"message_stop"}',
          ]);
        }
        if (url.includes('x.ai') || url.includes('api.x.ai')) {
          return sseResponse([
            'data: {"choices":[{"delta":{"content":"Grok API hello"}}]}',
            'data: [DONE]',
          ]);
        }
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Gemini API hello"}]},"finishReason":"STOP"}]}',
        ]);
      }),
    );

    const claudeText = await collectText(new ClaudeApiAdapter(config).streamTurn(turnRequest('claude')));
    const grokText = await collectText(new GrokApiAdapter(config).streamTurn(turnRequest('grok')));
    const agyText = await collectText(
      new AntigravityApiAdapter(config).streamTurn(turnRequest('antigravity')),
    );

    expect(claudeText).toContain('Claude API hello');
    expect(grokText).toContain('Grok API hello');
    expect(agyText).toContain('Gemini API hello');
  });

  it('falls back to a mocked HTTP API adapter when AUTO_API_FALLBACK is enabled', async () => {
    const tmp = makeTempDir('ai-collab-fallback-');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const config = loadConfig(
      {
        AI_COLLAB_DATA_DIR: dataDir,
        AI_COLLAB_SANDBOX_DIR: path.join(tmp, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'cli',
        CLAUDE_TRANSPORT: 'cli',
        ANTHROPIC_API_KEY: 'test-anthropic-key',
        AUTO_API_FALLBACK: 'true',
      },
      { envFilePath: null, baseEnv: {} },
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Fallback API reply"}}',
          'data: {"type":"message_stop"}',
        ]),
      ),
    );

    const db = new DbClient(path.join(dataDir, 'ai-collab.db'));
    const repo = new Repository(db);
    const registry = new AdapterRegistry({
      config,
      circuitStore: repo,
      primaryOverrides: { claude: new CapCliAdapter('claude') },
    });

    const events: AdapterEvent[] = [];
    for await (const ev of registry.streamTurn({ request: turnRequest('claude') })) {
      events.push(ev);
    }
    db.close();

    const text = events
      .filter((ev): ev is Extract<AdapterEvent, { type: 'text_delta' }> => ev.type === 'text_delta')
      .map((ev) => ev.text)
      .join('');
    expect(text).toContain('Fallback API reply');
    expect(events.some((ev) => ev.type === 'error')).toBe(false);
  });

  it('hands the paid API a turn without the tools the subscription had', async () => {
    const config = loadConfig(
      { AI_COLLAB_DEFAULT_TRANSPORT: 'cli', AUTO_API_FALLBACK: 'true' },
      { envFilePath: null, baseEnv: {} },
    );
    const seen: AdapterTurnRequest[] = [];
    const api = new MockProviderAdapter({ id: 'claude', delayMs: 0, customResponse: 'from the API' });
    const stream = api.streamTurn.bind(api);
    api.streamTurn = (req) => {
      seen.push(req);
      return stream(req);
    };
    const circuits = new Map<string, unknown>();
    const registry = new AdapterRegistry({
      config,
      circuitStore: {
        getCircuitState: (id: string) => circuits.get(id),
        upsertCircuitState: (record: { provider: string }) => {
          circuits.set(record.provider, { updatedAt: Date.now(), ...record });
          return circuits.get(record.provider);
        },
      } as never,
      primaryOverrides: { claude: new CapCliAdapter('claude') },
      apiFallbackOverrides: { claude: api },
    });

    const request = { ...turnRequest('claude'), access: { web: true, projectDir: '/srv/shop', changes: false } };
    // The first turn moves to the API when the subscription is used up, the second starts there.
    for (const turns of [1, 2]) {
      for await (const _ of registry.streamTurn({ request })) void _;
      expect(seen).toHaveLength(turns);
      expect(seen.at(-1)!.access).toBeUndefined();
      expect(seen.at(-1)!.systemPrompt).toContain('web search and project files are not available');
    }
  });
});
