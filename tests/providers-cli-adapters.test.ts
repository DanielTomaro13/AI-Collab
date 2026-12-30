import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureIsolatedGrokHome, parseGrokNdjsonLine } from '../src/server/adapters/grok.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type { CircuitStateStore } from '../src/server/adapters/circuit-breaker.js';
import { loadConfig, parseEnvFile } from '../src/server/config.js';
import type { ProviderCircuitRecord, Repository } from '../src/server/db/repo.js';
import type { Logger } from '../src/server/logger.js';
import { routePrompt } from '../src/server/orchestrator/router.js';
import { ERROR_CODES, getActionHint } from '../src/shared/errors.js';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  BuiltInId,
  ProviderId,
} from '../src/shared/types.js';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GROK_FIXTURE = path.join(REPO_DIR, 'tests', 'fixtures', 'grok', 'basic.ndjson');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-providers-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Writes an executable Node script that stands in for a provider CLI. */
function writeFakeCli(dir: string, name: string, body: string): string {
  const file = path.join(dir, `${name}.cjs`);
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  return file;
}

function printsLines(lines: unknown[], exitCode = 0): string {
  return (
    `process.stdin.resume();\n` +
    `process.stdout.write(${JSON.stringify(lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n')});\n` +
    `process.exitCode = ${exitCode}; process.stdin.destroy();`
  );
}

interface LogEntry {
  level: string;
  event: string;
  fields: Record<string, unknown>;
}

type OriginalProvider = Exclude<BuiltInId, 'codex'>;

function setup(provider: OriginalProvider, cliBody: string, env: Record<string, string> = {}) {
  const root = makeTempDir();
  const bin = writeFakeCli(root, provider, cliBody);
  const binKey = { claude: 'CLAUDE_BIN', antigravity: 'ANTIGRAVITY_BIN', grok: 'GROK_BIN' }[provider];
  const config = loadConfig(
    {
      AI_COLLAB_DATA_DIR: path.join(root, 'data'),
      AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'cli',
      SANDBOX_MODE: 'off',
      WALL_TIMEOUT_MS: '10000',
      STALL_TIMEOUT_MS: '10000',
      [binKey]: bin,
      ...env,
    },
    { envFilePath: null, baseEnv: {} },
  );
  const rows = new Map<ProviderId, ProviderCircuitRecord>();
  const store: CircuitStateStore = {
    getCircuitState: (id) => rows.get(id),
    upsertCircuitState: (record) => {
      const row = { updatedAt: Date.now(), ...record } as ProviderCircuitRecord;
      rows.set(record.provider, row);
      return row;
    },
  };
  const logs: LogEntry[] = [];
  const record =
    (level: string) =>
    (event: string, fields: Record<string, unknown> = {}) =>
      void logs.push({ level, event, fields });
  const logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  } as unknown as Logger;
  const registry = new AdapterRegistry({ config, circuitStore: store, logger });
  const turn = async (req: Partial<AdapterTurnRequest> = {}): Promise<AdapterEvent[]> => {
    const events: AdapterEvent[] = [];
    for await (const ev of registry.streamTurn({
      request: {
        runId: 'run',
        threadId: 'thread',
        provider,
        systemPrompt: 'Answer briefly.',
        prompt: 'hello',
        quality: 'fast',
        signal: new AbortController().signal,
        ...req,
      },
    })) {
      events.push(ev);
    }
    return events;
  };
  return { root, config, registry, store, logs, turn };
}

type ErrorEvent = Extract<AdapterEvent, { type: 'error' }>;
type DoneEvent = Extract<AdapterEvent, { type: 'done' }>;
const errorsOf = (events: AdapterEvent[]) => events.filter((e): e is ErrorEvent => e.type === 'error');
const doneOf = (events: AdapterEvent[]) => events.find((e): e is DoneEvent => e.type === 'done');

// =============================================================================
// Grok output format
// =============================================================================

describe('Grok streaming-json parsing', () => {
  it('reads text and thought chunks from the data field', () => {
    expect(parseGrokNdjsonLine('{"type":"text","data":"Hello "}')).toEqual([
      { type: 'text_delta', text: 'Hello ' },
    ]);
    expect(parseGrokNdjsonLine('{"type":"thought","data":"Checking…"}')).toEqual([
      { type: 'thinking_delta', text: 'Checking…' },
    ]);
  });

  it('still accepts the older field names', () => {
    for (const key of ['delta', 'text', 'content']) {
      expect(parseGrokNdjsonLine(JSON.stringify({ type: 'text', [key]: 'hi' }))).toEqual([
        { type: 'text_delta', text: 'hi' },
      ]);
      expect(parseGrokNdjsonLine(JSON.stringify({ type: 'thought', [key]: 'hm' }))).toEqual([
        { type: 'thinking_delta', text: 'hm' },
      ]);
    }
  });

  it('still parses a whole turn in the older format, including its rate-limit events', () => {
    let text = '';
    let thinking = '';
    const events = [
      '{"type":"init","session_id":"00000000-0000-4000-8000-000000000000","model":"grok-4-fast"}',
      '{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"window","status":"allowed","resetsAt":1770000200}}',
      '{"type":"thought","delta":"Comparing rollback journal vs WAL append semantics..."}',
      '{"type":"text","delta":"WAL decouples readers from writers "}',
      '{"type":"text","delta":"so read queries proceed concurrently."}',
      '{"type":"usage","usage":{"prompt_tokens":84,"completion_tokens":28,"prompt_tokens_details":{"cached_tokens":12}},"cost_usd":0.0009}',
      '{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"window","status":"limited","resetsAt":1770009000,"message":"Subscription rate limit hit"}}',
      '{"type":"end","text":"WAL decouples readers from writers so read queries proceed concurrently.","usage":{"input_tokens":84,"output_tokens":28,"cached_tokens":12},"cost_usd":0.0009}',
    ].flatMap((line) => {
      const parsed = parseGrokNdjsonLine(line, {
        hasStreamedText: text.length > 0,
        hasStreamedThinking: thinking.length > 0,
      });
      for (const ev of parsed) {
        if (ev.type === 'text_delta') text += ev.text;
        if (ev.type === 'thinking_delta') thinking += ev.text;
      }
      return parsed;
    });

    expect(events.filter((e) => e.type === 'init')).toEqual([
      { type: 'init', provider: 'grok', transport: 'cli-oneshot', model: 'grok-4-fast' },
    ]);
    expect(events.filter((e) => e.type === 'rate_limit')).toMatchObject([
      { status: 'allowed', resetsAtMs: 1770000200 * 1000 },
      { status: 'limited', resetsAtMs: 1770009000 * 1000 },
    ]);
    expect(thinking).toBe('Comparing rollback journal vs WAL append semantics...');
    expect(text).toBe('WAL decouples readers from writers so read queries proceed concurrently.');
    expect(events).toContainEqual({
      type: 'usage',
      usage: { inputTokens: 84, outputTokens: 28, cachedTokens: 12, costUsd: 0.0009 },
    });
    expect(
      parseGrokNdjsonLine('{"type":"end","text":"Only here.","cost_usd":0.0009}'),
    ).toEqual([
      { type: 'usage', usage: { costUsd: 0.0009 } },
      { type: 'text_delta', text: 'Only here.' },
    ]);
  });

  it('takes usage from a normal end event and reports an early stop as an error', () => {
    expect(
      parseGrokNdjsonLine(
        '{"type":"end","stopReason":"end_turn","usage":{"input_tokens":72,"cache_read_input_tokens":12,"output_tokens":28}}',
      ),
    ).toEqual([
      { type: 'usage', usage: { inputTokens: 72, outputTokens: 28, cachedTokens: 12 } },
    ]);

    const [cancelled] = parseGrokNdjsonLine('{"type":"end","stopReason":"cancelled","requestId":""}');
    expect(cancelled).toMatchObject({ type: 'error', code: ERROR_CODES.CLI_EXIT_NONZERO });
    expect((cancelled as ErrorEvent).message).toContain('cancelled');

    const [hook] = parseGrokNdjsonLine(
      '{"type":"end","stopReason":"hook_stopped","error":"Agent stopped by guard"}',
    );
    expect(hook).toMatchObject({ type: 'error', message: 'Agent stopped by guard' });

    for (const [stopReason, message] of [
      ['refusal', 'declined'],
      ['max_tokens', 'output limit'],
    ] as const) {
      const line = JSON.stringify({ type: 'end', stopReason });
      expect(parseGrokNdjsonLine(line)).toMatchObject([
        {
          type: 'error',
          code: ERROR_CODES.MODEL_NO_ANSWER,
          message: expect.stringContaining(message),
        },
      ]);
      expect(parseGrokNdjsonLine(line, { hasStreamedText: true })).toMatchObject([
        { type: 'error', code: ERROR_CODES.MODEL_NO_ANSWER, message: expect.stringContaining('complete') },
      ]);
    }
  });

  it('classifies the error events the CLI prints for sign-in and usage limits', () => {
    expect(
      parseGrokNdjsonLine(
        JSON.stringify({
          type: 'error',
          message: 'Not signed in. To authenticate without a browser, run:\n  grok login --device-code',
        }),
      ),
    ).toEqual([expect.objectContaining({ type: 'error', code: ERROR_CODES.CLI_AUTH_EXPIRED })]);
    expect(
      parseGrokNdjsonLine(
        JSON.stringify({ type: 'error', message: 'You have reached your usage limit' }),
      ),
    ).toEqual([expect.objectContaining({ type: 'error', code: ERROR_CODES.CLI_SUBSCRIPTION_CAP })]);
  });

  it('turns the recorded CLI output into a finished reply with text, reasoning, and usage', async () => {
    const recorded = fs.readFileSync(GROK_FIXTURE, 'utf8').trim().split('\n');
    const { turn } = setup('grok', printsLines(recorded));
    const events = await turn();

    expect(errorsOf(events)).toEqual([]);
    expect(doneOf(events)).toMatchObject({
      fullText: 'WAL decouples readers from writers so read queries proceed concurrently.',
      thinking: 'Comparing rollback journal with WAL append semantics.',
      usage: { inputTokens: 72, outputTokens: 28, cachedTokens: 12 },
    });
  });
});

// =============================================================================
// Clean exit without an answer
// =============================================================================

describe('CLI turn that exits cleanly without an answer', () => {
  const cases: Array<{
    provider: OriginalProvider;
    unrecognised: Record<string, unknown>;
    blank: Record<string, unknown>[];
    finalOnly: Record<string, unknown>[];
    structuredOnly?: Record<string, unknown>[];
  }> = [
    {
      provider: 'claude',
      unrecognised: { type: 'assistant_v2', payload: 'hi' },
      blank: [
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '\n\n' } },
        },
        { type: 'result', subtype: 'success', is_error: false, result: '' },
      ],
      finalOnly: [
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '\n' } },
        },
        { type: 'result', subtype: 'success', is_error: false, result: 'Final only.' },
      ],
      structuredOnly: [
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: '',
          structured_output: { outcome: 'single' },
        },
      ],
    },
    {
      provider: 'antigravity',
      unrecognised: { event: 'step_v2', payload: 'hi' },
      blank: [
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: ' ' } },
        { event: 'result', result: { status: 'success', response: '' } },
      ],
      finalOnly: [{ event: 'result', result: { status: 'success', response: 'Final only.' } }],
      structuredOnly: [
        {
          event: 'result',
          result: { status: 'success', response: '', structured_output: { outcome: 'single' } },
        },
      ],
    },
    {
      provider: 'grok',
      unrecognised: { type: 'text_v2', chunk: 'hi' },
      blank: [
        { type: 'thought', data: 'Thinking only.' },
        { type: 'end', stopReason: 'end_turn' },
      ],
      finalOnly: [{ type: 'end', stopReason: 'end_turn', text: 'Final only.' }],
    },
  ];

  for (const c of cases) {
    it(`${c.provider}: reports an unreadable reply instead of a completed blank one`, async () => {
      const { turn, logs } = setup(c.provider, printsLines([c.unrecognised, c.unrecognised]));
      const events = await turn();

      expect(doneOf(events)).toBeUndefined();
      const errors = errorsOf(events);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: ERROR_CODES.CLI_PARSE_ERROR, retryable: true });
      expect(errors[0]!.message).toMatch(/finished without .*(answer|text)/i);

      const warning = logs.find((l) => l.event === 'cli_reply_without_text');
      const kind = String(c.unrecognised.type ?? c.unrecognised.event);
      expect(warning).toMatchObject({
        level: 'warn',
        fields: { provider: c.provider, unreadEvents: { [kind]: 2 } },
      });
    });

    it(`${c.provider}: treats whitespace or reasoning alone as no answer`, async () => {
      const events = await setup(c.provider, printsLines(c.blank)).turn();
      expect(doneOf(events)).toBeUndefined();
      expect(errorsOf(events)).toMatchObject([{ code: ERROR_CODES.CLI_PARSE_ERROR }]);
    });

    it(`${c.provider}: completes when the text arrives only in the final event`, async () => {
      const events = await setup(c.provider, printsLines(c.finalOnly)).turn();
      expect(errorsOf(events)).toEqual([]);
      expect(doneOf(events)?.fullText.trim()).toBe('Final only.');
    });

    if (c.structuredOnly) {
      it(`${c.provider}: completes a structured-output turn that has no prose`, async () => {
        const events = await setup(c.provider, printsLines(c.structuredOnly!)).turn({
          jsonSchema: { type: 'object' },
        });
        expect(errorsOf(events)).toEqual([]);
        expect(JSON.parse(doneOf(events)!.fullText)).toEqual({ outcome: 'single' });
      });
    }
  }

  it('applies to the API transports too', async () => {
    const streams: Record<OriginalProvider, { key: string; empty: unknown[]; text: unknown[] }> = {
      claude: {
        key: 'ANTHROPIC_API_KEY',
        empty: [{ type: 'message_start', message: { usage: { input_tokens: 3 } } }],
        text: [{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }, { type: 'message_stop' }],
      },
      antigravity: {
        key: 'GEMINI_API_KEY',
        empty: [{ candidates: [{ finishReason: 'STOP' }] }],
        text: [{ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }],
      },
      grok: {
        key: 'XAI_API_KEY',
        empty: [{ choices: [{ delta: { reasoning_content: 'hm' } }] }],
        text: [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }],
      },
    };
    try {
      for (const provider of ['claude', 'antigravity', 'grok'] as const) {
        const { key, empty, text } = streams[provider];
        const { turn } = setup(provider, '', {
          AI_COLLAB_DEFAULT_TRANSPORT: 'api',
          [key]: 'placeholder-key',
        });
        let asked = 0;
        const reply = (chunks: unknown[]) =>
          vi.stubGlobal('fetch', async () => {
            asked += 1;
            return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(''), { status: 200 });
          });

        reply(empty);
        const blank = await turn();
        // Nothing that costs money is asked again by itself.
        expect(asked, provider).toBe(1);
        expect(doneOf(blank), provider).toBeUndefined();
        expect(errorsOf(blank), provider).toMatchObject([
          { code: ERROR_CODES.API_UPSTREAM_ERROR, retryable: true },
        ]);

        reply(text);
        expect(doneOf(await turn())?.fullText, provider).toBe('ok');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('gives the owner a specific next step', () => {
    const hint = getActionHint(ERROR_CODES.CLI_PARSE_ERROR, 'grok');
    expect(hint).toMatch(/Grok/);
    expect(hint).toMatch(/Retry/);
    expect(hint).toMatch(/update the CLI/i);
  });
});

// =============================================================================
// Reply that stopped before any answer, for a reason the provider gave
// =============================================================================

describe('model that ends its reply without an answer', () => {
  const API_KEYS = {
    AI_COLLAB_DEFAULT_TRANSPORT: 'api',
    ANTHROPIC_API_KEY: 'placeholder-key',
    GEMINI_API_KEY: 'placeholder-key',
    XAI_API_KEY: 'placeholder-key',
  };
  const OUT_OF_ROOM: Record<OriginalProvider, unknown> = {
    claude: { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 40 } },
    antigravity: { candidates: [{ finishReason: 'MAX_TOKENS' }] },
    grok: { choices: [{ finish_reason: 'length' }] },
  };
  const DECLINED: Record<OriginalProvider, unknown[]> = {
    claude: [{ type: 'message_delta', delta: { stop_reason: 'refusal' } }],
    antigravity: [
      { candidates: [{ finishReason: 'SAFETY' }] },
      { promptFeedback: { blockReason: 'OTHER' } },
    ],
    grok: [{ choices: [{ delta: {}, finish_reason: 'content_filter' }] }],
  };

  const reply = (...chunks: unknown[]) =>
    vi.stubGlobal('fetch', async () =>
      new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(''), { status: 200 }),
    );
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  for (const provider of ['claude', 'antigravity', 'grok'] as const) {
    it(`${provider} API: says why, and does not count against the provider`, async () => {
      const { turn, registry } = setup(provider, '', API_KEYS);
      for (const [chunk, message] of [
        [OUT_OF_ROOM[provider], /output limit/],
        ...DECLINED[provider].map((c) => [c, /declined/] as const),
        [OUT_OF_ROOM[provider], /output limit/],
        [OUT_OF_ROOM[provider], /output limit/],
      ] as const) {
        reply(chunk);
        const events = await turn({ maxOutputTokens: 40 });
        expect(doneOf(events)).toBeUndefined();
        expect(errorsOf(events)).toMatchObject([{ code: ERROR_CODES.MODEL_NO_ANSWER }]);
        expect(errorsOf(events)[0]!.message).toMatch(message);
      }
      expect(registry.getCircuitBreaker().getState(provider)).toMatchObject({
        state: 'closed',
        consecutiveFailures: 0,
      });
    });
  }

  it('keeps an API provider routable when the routing classifier runs out of room', async () => {
    const { config, registry } = setup('claude', '', API_KEYS);
    const deps = {
      config,
      adapters: registry,
      repo: {
        listRuns: () => [],
        listUsageWindows: () => [],
        getDailySpend: () => ({ costUsd: 0 }),
      } as unknown as Repository,
    };
    let classifierCalls = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      expect(url).toContain('anthropic');
      classifierCalls += 1;
      return new Response(`data: ${JSON.stringify(OUT_OF_ROOM.claude)}\n\n`, { status: 200 });
    });
    for (let i = 0; i < 4; i += 1) {
      const decision = await routePrompt(deps, {
        prompt: 'Tell me about the thing we discussed with the neighbours over dinner last week',
        threadId: 'thread',
        quality: 'fast',
        routing: 'auto',
      });
      expect(decision.source).toBe('heuristic_fallback');
    }
    expect(classifierCalls).toBe(4);
    expect(registry.getCircuitBreaker().getState('claude')).toMatchObject({
      state: 'closed',
      consecutiveFailures: 0,
    });
    expect((await registry.getHealth('claude')).ready).toBe(true);
  });

  it('frees the recovery slot, so the next turn can close the circuit', async () => {
    const { turn, registry, store } = setup('antigravity', '', API_KEYS);
    store.upsertCircuitState({
      provider: 'antigravity',
      mode: 'api',
      state: 'half_open',
      cooldownUntilMs: null,
      resetsAtMs: null,
      consecutiveFailures: 3,
      lastErrorCode: ERROR_CODES.API_UPSTREAM_ERROR,
    });
    reply(OUT_OF_ROOM.antigravity);
    expect(errorsOf(await turn())).toMatchObject([{ code: ERROR_CODES.MODEL_NO_ANSWER }]);
    expect(registry.peekCircuit('antigravity')).toEqual({ allowed: true, state: 'half_open' });

    reply({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    expect(doneOf(await turn())?.fullText).toBe('ok');
    expect(registry.peekCircuit('antigravity').state).toBe('closed');
  });

  it('keeps an answer that was cut short after some text, and says that it is incomplete', async () => {
    const { turn } = setup('antigravity', '', API_KEYS);
    reply({
      candidates: [{ content: { parts: [{ text: 'Half an ans' }] }, finishReason: 'MAX_TOKENS' }],
    });
    const events = await turn();
    expect(errorsOf(events)).toEqual([]);
    expect(doneOf(events)?.fullText).toMatch(/^Half an ans\n\n_The answer stops here because/);
  });

  it('does not pause Grok after declined or cut-off CLI turns', async () => {
    // The second message is what the CLI prints when the model API stops at its token limit.
    const cutOff =
      'Internal error: {\n  "message": "response truncated by max_tokens",\n  "error_kind": "max_tokens_truncation"\n}';
    for (const [line, exitCode, message] of [
      [{ type: 'end', stopReason: 'refusal' }, 0, /^Grok declined/],
      [{ type: 'error', message: cutOff }, 1, /^Grok reached its output limit/],
    ] as const) {
      const { turn, registry } = setup('grok', printsLines([line], exitCode));
      for (let i = 0; i < 3; i += 1) {
        const errors = errorsOf(await turn());
        expect(errors).toMatchObject([{ code: ERROR_CODES.MODEL_NO_ANSWER }]);
        expect(errors[0]!.message).toMatch(message);
      }
      expect(registry.getCircuitBreaker().getState('grok')).toMatchObject({
        state: 'closed',
        consecutiveFailures: 0,
      });
    }
  });

  it('gives the owner a next step', () => {
    expect(getActionHint(ERROR_CODES.MODEL_NO_ANSWER, 'antigravity')).toMatch(
      /Antigravity.*Retry.*MAX_OUTPUT_TOKENS/,
    );
  });
});

// =============================================================================
// Grok tool policy
// =============================================================================

const PREVIOUS_GENERATED_CONFIG = `# Auto-generated by AI-Collab for isolated chat-only execution.
# Blocks all filesystem, shell, and subagent tools so Grok runs purely in chat mode.
[permissions]
default_action = "deny"

[[permissions.rules]]
tool = "*"
action = "deny"
`;
const CLI_APPENDED = '\n[marketplace]\ndefault_skills_installs_purged = true\n';

describe('isolated Grok config policy', () => {
  function makeHome(config?: string): { home: string; read: () => string; backup: string } {
    const home = path.join(makeTempDir(), 'grok-home');
    fs.mkdirSync(home, { mode: 0o700 });
    const configPath = path.join(home, 'config.toml');
    if (config !== undefined) fs.writeFileSync(configPath, config, { mode: 0o400 });
    return {
      home,
      read: () => fs.readFileSync(configPath, 'utf8'),
      backup: path.join(home, 'config.toml.bak'),
    };
  }

  function expectDenyAll(content: string): void {
    expect(content).toMatch(/^\[permission\]$/m);
    expect(content).toMatch(/^rules = \[\{ action = "deny" \}\]$/m);
    expect(content).not.toContain('[permissions]');
  }

  it('writes a deny rule under the section the CLI reads', () => {
    const { home, read } = makeHome();
    ensureIsolatedGrokHome(home);
    expectDenyAll(read());
    expect(fs.statSync(path.join(home, 'config.toml')).mode & 0o777).toBe(0o400);
  });

  it('upgrades a previously generated config in place and leaves login data alone', () => {
    for (const old of [
      PREVIOUS_GENERATED_CONFIG,
      PREVIOUS_GENERATED_CONFIG + CLI_APPENDED,
      // What `grok login` leaves behind when it runs before AI-Collab has written a config.
      CLI_APPENDED.trimStart(),
    ]) {
      const { home, read, backup } = makeHome(old);
      const authPath = path.join(home, 'auth.json');
      const auth = '{"https://auth.example.invalid":{"key":"stored-login"}}';
      fs.writeFileSync(authPath, auth, { mode: 0o600 });
      const before = fs.statSync(authPath);

      ensureIsolatedGrokHome(home);

      expectDenyAll(read());
      expect(fs.existsSync(backup)).toBe(false);
      const after = fs.statSync(authPath);
      expect(fs.readFileSync(authPath, 'utf8')).toBe(auth);
      expect([after.ino, after.mtimeMs, after.mode]).toEqual([before.ino, before.mtimeMs, before.mode]);
      expect(fs.readdirSync(home).sort()).toEqual(['auth.json', 'config.toml']);
    }
  });

  it('keeps a customised config that still denies every tool', () => {
    const { home, read, backup } = makeHome();
    ensureIsolatedGrokHome(home);
    const custom = `${read()}\n[models]\ndefault = "grok-4.6"\n`;
    fs.chmodSync(path.join(home, 'config.toml'), 0o600);
    fs.writeFileSync(path.join(home, 'config.toml'), custom);

    ensureIsolatedGrokHome(home);

    expect(read()).toBe(custom);
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.statSync(path.join(home, 'config.toml')).mode & 0o777).toBe(0o400);
  });

  it('replaces a customised config that drops the deny rule, keeping a copy', () => {
    for (const custom of [
      '[permission]\nallow = ["Read"]\n',
      '# [permission]\n# rules = [{ action = "deny" }]\n[models]\ndefault = "grok-4.6"\n',
      '[permission]\nrules = [{ action = "deny", tool = "bash" }]\n',
      '[models]\nrules = [{ action = "deny" }]\n[permission]\nallow = ["*"]\n',
      `${PREVIOUS_GENERATED_CONFIG}\n[models]\ndefault = "grok-4.6"\n`,
    ]) {
      const { home, read, backup } = makeHome(custom);
      ensureIsolatedGrokHome(home);
      expectDenyAll(read());
      expect(fs.readFileSync(backup, 'utf8')).toBe(custom);
      expect(fs.statSync(backup).mode & 0o777).toBe(0o600);
    }
  });

  it('passes deny-all and an empty tool list on every turn', async () => {
    const root = makeTempDir();
    const argvLog = path.join(root, 'argv.json');
    const { turn } = setup(
      'grok',
      `require('node:fs').writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));\n` +
        printsLines([{ type: 'text', data: 'ok' }, { type: 'end', stopReason: 'end_turn' }]),
    );
    await turn();
    const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8')) as string[];
    expect(argv[argv.indexOf('--deny') + 1]).toBe('*');
    expect(argv[argv.indexOf('--tools') + 1]).toBe('todo_write');
    expect(argv[argv.indexOf('--disallowed-tools') + 1]!.split(',')).toContain('todo_write');
    expect(argv).toContain('--disable-web-search');
    expect(argv).not.toContain('--allow');
  });
});

// =============================================================================
// Grok model names
// =============================================================================

/** Mimics the CLI: refuses any --model outside `known`, and logs each argv. */
function grokWithModels(argvLog: string, known: string[], withoutModel: string): string {
  return `
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(argv) + '\\n');
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const i = argv.indexOf('--model');
const model = i === -1 ? null : argv[i + 1];
const fail = (message) => { say({ type: 'error', message }); process.stderr.write('Error: ' + message + '\\n'); process.exitCode = 1; };
const ok = () => { say({ type: 'text', data: 'answer' }); say({ type: 'end', stopReason: 'end_turn' }); };
process.stdin.resume();
if (model !== null && !${JSON.stringify(known)}.includes(model)) {
  fail("Couldn't set model '" + model + "': Invalid params: \\"unknown model id\\". Run 'grok models' to see available models.");
} else if (model === null) { ${withoutModel} } else ok();
process.stdin.destroy();
`;
}

describe('Grok model names', () => {
  it('defaults to names the current CLI lists, in config and .env.example alike', () => {
    const { models } = loadConfig({}, { envFilePath: null, baseEnv: {} }).providers.grok;
    expect(models).toEqual({ fast: 'grok-4.5', deep: 'grok-4.6' });
    const example = parseEnvFile(fs.readFileSync(path.join(REPO_DIR, '.env.example'), 'utf8'));
    expect(example.GROK_MODEL_FAST).toBe(models.fast);
    expect(example.GROK_MODEL_DEEP).toBe(models.deep);
  });

  it('retries once on the CLI default when the configured model is unknown', async () => {
    const argvLog = path.join(makeTempDir(), 'argv.log');
    const { turn, logs, registry } = setup('grok', grokWithModels(argvLog, ['grok-4.5'], 'ok();'), {
      GROK_MODEL_FAST: 'grok-3-mini',
      GROK_MODEL_DEEP: 'grok-4',
    });

    const fast = await turn();
    expect(errorsOf(fast)).toEqual([]);
    expect(doneOf(fast)?.fullText).toBe('answer');
    const calls = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    expect(calls.map((argv) => argv.includes('--model'))).toEqual([true, false]);
    expect(calls[1]).toContain('--deny');

    expect(logs.filter((l) => l.level === 'warn')).toMatchObject([
      { event: 'grok_unknown_model', fields: { model: 'grok-3-mini', setting: 'GROK_MODEL_FAST' } },
    ]);
    expect(registry.getCircuitBreaker().getState('grok')).toMatchObject({
      state: 'closed',
      consecutiveFailures: 0,
    });
    expect((await registry.getHealth('grok', true)).detail).toMatch(/GROK_MODEL_FAST.*grok-3-mini/);

    await turn({ quality: 'deep' });
    const detail = (await registry.getHealth('grok', true)).detail;
    expect(detail).toMatch(/GROK_MODEL_FAST/);
    expect(detail).toMatch(/GROK_MODEL_DEEP/);
  });

  it('drops the note once the configured model works again', async () => {
    const argvLog = path.join(makeTempDir(), 'argv.log');
    const { root, turn, registry } = setup('grok', grokWithModels(argvLog, [], 'ok();'), {
      GROK_MODEL_FAST: 'grok-new',
    });
    await turn();
    expect((await registry.getHealth('grok', true)).detail).toMatch(/GROK_MODEL_FAST/);

    writeFakeCli(root, 'grok', grokWithModels(argvLog, ['grok-new'], 'ok();'));
    expect(doneOf(await turn())?.fullText).toBe('answer');
    expect((await registry.getHealth('grok', true)).detail).not.toMatch(/GROK_MODEL/);
  });

  it('gives the second attempt only what is left of the time limit', async () => {
    const argvLog = path.join(makeTempDir(), 'argv.log');
    const { turn, logs } = setup('grok', grokWithModels(argvLog, [], 'setTimeout(ok, 2500);'), {
      GROK_MODEL_FAST: 'grok-3-mini',
      WALL_TIMEOUT_MS: '10000',
    });
    // Between the two attempts, move the clock to just before the 10 s limit.
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(
      () => realNow() + (logs.some((l) => l.event === 'grok_unknown_model') ? 9_900 : 0),
    );
    try {
      const events = await turn();
      expect(doneOf(events)).toBeUndefined();
      expect(errorsOf(events)).toMatchObject([{ code: ERROR_CODES.CLI_TIMEOUT_WALL }]);
    } finally {
      clock.mockRestore();
    }
  });

  it('returns one clear, non-retryable setup error when the CLI default fails too', async () => {
    const argvLog = path.join(makeTempDir(), 'argv.log');
    const { turn, registry } = setup(
      'grok',
      grokWithModels(argvLog, [], `fail("Couldn't set model 'x': unknown model id");`),
      { GROK_MODEL_FAST: 'grok-3-mini' },
    );
    for (let i = 0; i < 4; i += 1) {
      const events = await turn();
      expect(errorsOf(events)).toMatchObject([
        { code: ERROR_CODES.CLI_MODEL_UNAVAILABLE, retryable: false },
      ]);
      expect(errorsOf(events)[0]!.message).toMatch(/grok-3-mini.*GROK_MODEL_FAST/);
    }
    expect(fs.readFileSync(argvLog, 'utf8').trim().split('\n')).toHaveLength(8);
    expect(registry.getCircuitBreaker().getState('grok')).toMatchObject({
      state: 'closed',
      consecutiveFailures: 0,
    });
    expect(getActionHint(ERROR_CODES.CLI_MODEL_UNAVAILABLE, 'grok')).toMatch(
      /grok models.*GROK_MODEL_FAST.*GROK_MODEL_DEEP/,
    );
  });

  it('keeps sign-in and usage-limit errors from the second attempt as they are', async () => {
    for (const [message, code] of [
      ['Not signed in. Run `grok login`.', ERROR_CODES.CLI_AUTH_EXPIRED],
      ['You have reached your usage limit', ERROR_CODES.CLI_SUBSCRIPTION_CAP],
    ] as const) {
      const argvLog = path.join(makeTempDir(), 'argv.log');
      const { turn } = setup(
        'grok',
        grokWithModels(argvLog, [], `fail(${JSON.stringify(message)});`),
        { GROK_MODEL_FAST: 'grok-3-mini' },
      );
      expect(errorsOf(await turn())).toMatchObject([{ code }]);
    }
  });
});

// =============================================================================
// Sign-in error matching
// =============================================================================

describe('sign-in error matching', () => {
  it('does not read a line number in a CLI crash as an expired login', async () => {
    // The throw sits on line 401 of the script, so Node prints "<file>:401" on stderr.
    const crash = `${'\n'.repeat(399)}throw new TypeError("Cannot read properties of undefined (reading 'x')");`;
    for (const provider of ['claude', 'antigravity', 'grok'] as const) {
      const { turn, registry } = setup(provider, crash);
      const [error] = errorsOf(await turn());
      expect(error?.message).toMatch(/:401\b/);
      expect(error?.code).toBe(ERROR_CODES.CLI_EXIT_NONZERO);
      expect(registry.getCircuitBreaker().getState(provider).state).toBe('closed');
    }
  });

  it('still recognises HTTP 401 responses', async () => {
    for (const provider of ['claude', 'antigravity', 'grok'] as const) {
      for (const line of [
        'API Error: 401 {"type":"error"}',
        'Request failed with status code 401',
        'HTTP 401',
        'Unauthorized (401) from the model API',
        '{"http_status": 401}',
      ]) {
        const { turn } = setup(
          provider,
          `process.stdin.resume(); process.stderr.write(${JSON.stringify(line + '\n')}); process.exitCode = 1; process.stdin.destroy();`,
        );
        expect(errorsOf(await turn()), `${provider}: ${line}`).toMatchObject([
          { code: ERROR_CODES.CLI_AUTH_EXPIRED },
        ]);
      }
    }
  });
});
