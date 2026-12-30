import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { BuiltInId, ProviderHealth, ProviderId, RouteDecision, ThreadRecord } from '../src/shared/types.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import {
  classifyHeuristic,
  classifyTaskClass,
  listRoutableProviders,
  routePrompt,
} from '../src/server/orchestrator/router.js';
import type { ComposerIntent } from '../src/web/lib/format.js';
import { pictureNote } from '../src/web/lib/pictures.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function boot(opts?: {
  routerTimeoutMs?: string;
  routerLlmEnabled?: string;
}): Promise<{
  server: RunningServer;
  adapters: Record<ProviderId, MockProviderAdapter>;
}> {
  const tmpRoot = makeTempDir('ai-collab-router-');
  const server = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: path.join(tmpRoot, 'data'),
      AI_COLLAB_SANDBOX_DIR: path.join(tmpRoot, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      AI_COLLAB_DEV_NO_AUTH: 'true',
      LOG_LEVEL: 'error',
      CAFFEINATE_MODE: 'off',
      ROUTER_TIMEOUT_MS: opts?.routerTimeoutMs ?? '1800',
      ROUTER_LLM_ENABLED: opts?.routerLlmEnabled ?? 'true',
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
    mockOptions: {
      antigravity: { delayMs: 2, chunkSize: 48 },
      claude: { delayMs: 2, chunkSize: 48 },
      grok: { delayMs: 2, chunkSize: 48 },
      codex: { ready: false },
    },
  });
  return {
    server,
    adapters: {
      antigravity: server.adapters.getAdapter('antigravity') as MockProviderAdapter,
      claude: server.adapters.getAdapter('claude') as MockProviderAdapter,
      grok: server.adapters.getAdapter('grok') as MockProviderAdapter,
      codex: server.adapters.getAdapter('codex') as MockProviderAdapter,
    },
  };
}

async function createThread(server: RunningServer): Promise<ThreadRecord> {
  const res = await fetch(`${server.baseUrl}/api/threads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Router Thread' }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { thread: ThreadRecord };
  return body.thread;
}

async function startAuto(
  server: RunningServer,
  threadId: string,
  content: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${server.baseUrl}/api/threads/${threadId}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, routing: 'auto' }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('heuristic router', () => {
  const healthy: ProviderId[] = ['antigravity', 'claude', 'grok'];
  const healthById = new Map();

  it('classifies coding, greetings, and team escalation phrases', () => {
    expect(classifyTaskClass('Implement a TypeScript parser')).toBe('coding');
    const coding = classifyHeuristic({
      prompt: 'Implement a TypeScript parser for the config file',
      healthy,
      healthById,
      quality: 'fast',
    });
    expect(coding.confident).toBe(true);
    expect(coding.decision.outcome).toBe('single');
    expect(coding.decision.provider).toBe('claude');

    const greet = classifyHeuristic({
      prompt: 'Hello there',
      healthy,
      healthById,
      quality: 'fast',
    });
    expect(greet.decision.outcome).toBe('single');

    const team = classifyHeuristic({
      prompt: 'Please work together on this architecture and list the tradeoffs',
      healthy,
      healthById,
      quality: 'fast',
    });
    expect(team.decision.outcome).toBe('team');
    expect(team.decision.resolvedMode).toBe('collaborate');

    const council = classifyHeuristic({
      prompt: 'I want a second opinion and a council debate',
      healthy,
      healthById,
      quality: 'fast',
    });
    expect(council.decision.resolvedMode).toBe('council');
  });

  it('de-escalates quick-answer prompts and keeps short follow-ups sticky', () => {
    const quick = classifyHeuristic({
      prompt: 'tl;dr just answer: what is WAL?',
      healthy,
      healthById,
      quality: 'fast',
    });
    expect(quick.decision.outcome).toBe('single');

    const sticky = classifyHeuristic({
      prompt: 'Can you expand on that?',
      healthy,
      healthById,
      quality: 'fast',
      lastRun: {
        id: 'run-prev',
        threadId: 't1',
        triggerMsgId: 'm1',
        idempotencyKey: null,
        mode: 'parallel',
        quality: 'fast',
        selectedAgents: ['grok'],
        moderatorAgent: null,
        configSnapshot: {},
        promptBundleVersion: 'v1',
        status: 'completed',
        currentRound: 1,
        errorCode: null,
        errorMessage: null,
        serverBootId: null,
        parentTurnId: null,
        forkedFromRunId: null,
        startedAt: 1,
        finishedAt: 2,
        planJson: null,
        artifactMd: null,
      },
    });
    expect(sticky.decision.provider).toBe('grok');
    expect(sticky.decision.reason).toMatch(/Follow-up stays with Grok/);
  });
});

describe('auto router integration', () => {
  it('honors @mentions, single-healthy skip, and 3→2→1→0 health degradation', async () => {
    const { server, adapters } = await boot();
    try {
      const thread = await createThread(server);

      const mention = await startAuto(server, thread.id, '@claude hello');
      expect(mention.status).toBe(202);
      const mentionRun = mention.body.run as { selectedAgents: ProviderId[]; mode: string; configSnapshot: { routing: RouteDecision } };
      expect(mentionRun.selectedAgents).toEqual(['claude']);
      expect(mentionRun.mode).toBe('parallel');
      expect(mentionRun.configSnapshot.routing.source).toBe('mention');
      await server.engine.waitForIdle();

      const allThread = await createThread(server);
      const allMention = await startAuto(server, allThread.id, '@all compare notes on this plan');
      expect(allMention.status).toBe(202);
      const allRun = allMention.body.run as { selectedAgents: ProviderId[]; mode: string; configSnapshot: { routing: RouteDecision } };
      expect(allRun.selectedAgents.sort()).toEqual(['antigravity', 'claude', 'grok']);
      expect(allRun.mode).toBe('collaborate');
      expect(allRun.configSnapshot.routing.source).toBe('mention');
      await server.engine.waitForIdle();

      adapters.antigravity.setFaultOptions({ ready: false, authStatus: 'missing' });
      adapters.grok.setFaultOptions({ ready: false, authStatus: 'missing' });
      const thread2 = await createThread(server);
      const onlyClaude = await startAuto(
        server,
        thread2.id,
        'Consider several competing constraints in this proposal carefully before choosing a path.',
      );
      expect(onlyClaude.status).toBe(202);
      const onlyRun = onlyClaude.body.run as { selectedAgents: ProviderId[]; configSnapshot: { routing: RouteDecision } };
      expect(onlyRun.selectedAgents).toEqual(['claude']);
      expect(onlyRun.configSnapshot.routing.source).toBe('single_healthy');
      expect(onlyRun.configSnapshot.routing.reason).toBe('Only Claude is ready right now');
      await server.engine.waitForIdle();

      adapters.claude.setFaultOptions({ ready: false, authStatus: 'missing' });
      const thread3 = await createThread(server);
      const none = await startAuto(server, thread3.id, 'Hello');
      expect(none.status).toBe(422);
      expect((none.body.error as { code: string }).code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);

      adapters.antigravity.clearFaultOptions();
      adapters.claude.clearFaultOptions();
      adapters.grok.clearFaultOptions();
      adapters.antigravity.setFaultOptions({ delayMs: 2, chunkSize: 48 });
      adapters.claude.setFaultOptions({ delayMs: 2, chunkSize: 48 });
      adapters.grok.setFaultOptions({ delayMs: 2, chunkSize: 48 });

      const health = await listRoutableProviders(server.adapters);
      expect(health.map((h) => h.id).sort()).toEqual(['antigravity', 'claude', 'grok']);

      adapters.grok.setFaultOptions({ ready: false });
      const two = await listRoutableProviders(server.adapters);
      expect(two).toHaveLength(2);

      const twoThread = await createThread(server);
      const twoRoute = await startAuto(
        server,
        twoThread.id,
        'Please work together on this architecture and list the tradeoffs',
      );
      expect(twoRoute.status).toBe(202);
      const twoRun = twoRoute.body.run as { selectedAgents: ProviderId[]; mode: string };
      expect(twoRun.selectedAgents.sort()).toEqual(['antigravity', 'claude']);
      expect(twoRun.mode).toBe('collaborate');
      await server.engine.waitForIdle();

      const manualThread = await createThread(server);
      const manualDown = await fetch(`${server.baseUrl}/api/threads/${manualThread.id}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: 'Hello from a manual grok-only request',
          mode: 'parallel',
          selectedAgents: ['grok'],
        }),
      });
      expect(manualDown.status).toBe(422);
    } finally {
      await server.shutdown();
    }
  });

  it('uses Fast-LLM JSON classification and falls back on timeout or parse errors', async () => {
    const { server } = await boot({ routerTimeoutMs: '400' });
    try {
      const thread = await createThread(server);
      const llm = await startAuto(
        server,
        thread.id,
        'ROUTER_FORCE_TEAM Consider several competing constraints in this proposal carefully before choosing a path.',
      );
      expect(llm.status).toBe(202);
      const llmRun = llm.body.run as { mode: string; configSnapshot: { routing: RouteDecision } };
      expect(llmRun.configSnapshot.routing.source).toBe('llm');
      expect(llmRun.mode).toBe('collaborate');
      await server.engine.waitForIdle();

      const threadTimeout = await createThread(server);
      const timed = await startAuto(
        server,
        threadTimeout.id,
        'ROUTER_TIMEOUT Consider several competing constraints in this proposal carefully before choosing a path.',
      );
      expect(timed.status).toBe(202);
      const timedRun = timed.body.run as { configSnapshot: { routing: RouteDecision } };
      expect(timedRun.configSnapshot.routing.source).toBe('heuristic_fallback');
      await server.engine.waitForIdle();

      const threadBad = await createThread(server);
      const bad = await startAuto(
        server,
        threadBad.id,
        'ROUTER_INVALID_JSON Consider several competing constraints in this proposal carefully before choosing a path.',
      );
      expect(bad.status).toBe(202);
      const badRun = bad.body.run as { configSnapshot: { routing: RouteDecision } };
      expect(badRun.configSnapshot.routing.source).toBe('heuristic_fallback');
      await server.engine.waitForIdle();
    } finally {
      await server.shutdown();
    }
  });

  it('runs secret-guard before any router LLM call', async () => {
    const { server, adapters } = await boot();
    const fakeAnthropic = ['sk', 'ant', 'api03-TestToken1234567890'].join('-');
    let classifierCalls = 0;
    for (const adapter of Object.values(adapters)) {
      const original = adapter.streamTurn.bind(adapter);
      adapter.streamTurn = async function* (req) {
        if (req.jsonSchema || /routing classifier/i.test(req.systemPrompt)) {
          classifierCalls += 1;
        }
        yield* original(req);
      };
    }

    try {
      const thread = await createThread(server);
      const blocked = await startAuto(
        server,
        thread.id,
        `ROUTER_FORCE_TEAM Consider several competing constraints in this proposal carefully before choosing a path. Token ${fakeAnthropic}`,
      );
      expect(blocked.status).toBe(422);
      expect((blocked.body.error as { code: string }).code).toBe(ERROR_CODES.SECRET_DETECTED);
      expect(classifierCalls).toBe(0);
    } finally {
      await server.shutdown();
    }
  });

  it.each(['answers', 'fails', 'is too slow'])(
    'counts what the classifier costs on a paid API when it %s',
    async (outcome) => {
      const { server, adapters } = await boot({ routerTimeoutMs: '300' });
      const original = adapters.claude.streamTurn.bind(adapters.claude);
      adapters.claude.streamTurn = async function* (req) {
        if (!/routing classifier/i.test(req.systemPrompt)) return yield* original(req);
        yield { type: 'init', provider: 'claude', model: 'claude-haiku-5', transport: 'api' };
        yield { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 200_000 } };
        if (outcome === 'is too slow') {
          await new Promise((resolve) => req.signal.addEventListener('abort', resolve));
        } else if (outcome === 'fails') {
          yield { type: 'error', code: 'INTERNAL_ERROR', message: 'Overloaded', retryable: true };
          return;
        }
        const fullText = '{"outcome":"single","taskClass":"other","confidence":0.9,"reason":"x"}';
        yield { type: 'done', fullText, thinking: '', durationMs: 5 };
      };
      try {
        const thread = await createThread(server);
        const run = await startAuto(
          server,
          thread.id,
          'Consider several competing constraints in this proposal carefully before choosing a path.',
        );
        expect(run.status).toBe(202);
        await server.engine.waitForIdle();
        // Everything after the classifier ran on a transport that costs nothing.
        expect(server.repo.getDailySpend().costUsd).toBeCloseTo(1);
      } finally {
        await server.shutdown();
      }
    },
  );

  it.each([true, false])('asks the classifier over a paid API only below the daily limit (over it: %s)', async (over) => {
    const { server, adapters } = await boot();
    let asked = 0;
    const original = adapters.claude.streamTurn.bind(adapters.claude);
    adapters.claude.streamTurn = async function* (req) {
      if (/routing classifier/i.test(req.systemPrompt)) asked += 1;
      yield* original(req);
    };
    try {
      server.adapters.getConfiguredTransport = () => 'api';
      server.repo.addSpend(server.config.maxDailyCostUsd - (over ? 0 : 1));
      const route = await routePrompt(
        { config: server.config, repo: server.repo, adapters: server.adapters },
        {
          prompt: 'Consider several competing constraints in this proposal carefully before choosing a path.',
          threadId: (await createThread(server)).id,
          quality: 'fast',
          routing: 'auto',
        },
      );
      expect(route.agents.length).toBeGreaterThan(0);
      expect(asked).toBe(over ? 0 : 1);
    } finally {
      await server.shutdown();
    }
  });

  it('keeps short follow-ups with the previous healthy specialist', async () => {
    const { server } = await boot();
    try {
      const thread = await createThread(server);
      const first = await fetch(`${server.baseUrl}/api/threads/${thread.id}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: '@grok What is a circuit breaker?',
          routing: 'auto',
        }),
      });
      expect(first.status).toBe(202);
      await server.engine.waitForIdle();

      const follow = await startAuto(server, thread.id, 'Can you expand on that?');
      expect(follow.status).toBe(202);
      const followRun = follow.body.run as { selectedAgents: ProviderId[]; configSnapshot: { routing: RouteDecision } };
      expect(followRun.selectedAgents).toEqual(['grok']);
      expect(followRun.configSnapshot.routing.reason).toMatch(/Follow-up stays with Grok/);
      await server.engine.waitForIdle();
    } finally {
      await server.shutdown();
    }
  });
});

/** The app says before sending what the router is going to do with pictures. */
describe('pictures', () => {
  it('does not start a relay whose first agent cannot look at them', async () => {
    const { server, adapters } = await boot();
    adapters.grok.capabilities.supportsImages = false;
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const relay = async (...agents: ProviderId[]) => {
      const thread = await createThread(server);
      const res = await fetch(`${server.baseUrl}/api/threads/${thread.id}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: 'What is on this picture?',
          routing: 'manual',
          mode: 'relay',
          selectedAgents: agents,
          relayConfig: agents.map((agentId, i) => ({ agentId, role: `Step ${i + 1}` })),
          attachments: [
            { filename: 'dot.png', mimeType: 'image/png', dataBase64: png, sizeBytes: Buffer.from(png, 'base64').length },
          ],
        }),
      });
      return { status: res.status, body: (await res.json()) as { error?: { message: string } } };
    };
    try {
      const refused = await relay('grok', 'claude');
      expect(refused.status).toBe(422);
      expect(refused.body.error?.message).toBe('Grok starts but cannot look at pictures. Let another agent start.');
      expect((await relay('grok', 'claude', 'antigravity')).status).toBe(422);
      expect((await relay('claude', 'grok')).status).toBe(202);
      await server.engine.waitForIdle();
    } finally {
      await server.shutdown();
    }
  });

  const GROK_CLAUDE: ProviderId[] = ['grok', 'claude'];
  const EVERYONE: BuiltInId[] = ['grok', 'claude', 'antigravity'];

  it.each<{
    what: string;
    sees: ProviderId[];
    paid?: ProviderId[];
    intent: ComposerIntent;
    agents: ProviderId[];
    note: string | null;
    asked: ProviderId[] | 'nobody';
  }>([
    {
      what: 'everybody can look at them',
      sees: EVERYONE,
      intent: 'council',
      agents: GROK_CLAUDE,
      note: null,
      asked: GROK_CLAUDE,
    },
    {
      what: 'one of several cannot',
      sees: ['claude', 'antigravity'],
      intent: 'parallel',
      agents: EVERYONE,
      note: 'Grok cannot look at pictures and will not take part this time.',
      asked: ['claude', 'antigravity'],
    },
    {
      what: 'one agent is left',
      sees: ['antigravity'],
      intent: 'council',
      agents: EVERYONE,
      note: 'Grok and Claude cannot look at pictures, so only Antigravity will answer.',
      asked: ['antigravity'],
    },
    {
      what: 'none of the chosen ones can',
      sees: ['antigravity'],
      intent: 'parallel',
      agents: GROK_CLAUDE,
      note: 'Grok and Claude cannot look at pictures, so this message cannot be sent. Choose Antigravity, or take the pictures out.',
      asked: 'nobody',
    },
    {
      what: 'nobody can',
      sees: [],
      intent: 'auto',
      agents: EVERYONE,
      note: 'Grok, Claude and Antigravity cannot look at pictures, so this message cannot be sent. Take the pictures out first.',
      asked: 'nobody',
    },
    {
      what: 'one has a paid API for it',
      sees: ['antigravity'],
      paid: ['claude'],
      intent: 'parallel',
      agents: ['claude', 'antigravity'],
      note: 'Claude looks at pictures through a paid API, which costs money.',
      asked: ['claude', 'antigravity'],
    },
    {
      what: 'Auto picks somebody who can',
      sees: ['antigravity'],
      intent: 'auto',
      agents: EVERYONE,
      note: null,
      asked: ['antigravity'],
    },
  ])('the note tells what happens when $what', async ({ sees, paid = [], intent, agents, note, asked }) => {
    const { server, adapters } = await boot();
    try {
      const providers: ProviderHealth[] = [];
      server.adapters.hasApiFallback = (id) => paid.includes(id);
      for (const id of EVERYONE) {
        adapters[id].capabilities.supportsImages = sees.includes(id);
        providers.push({ ...(await server.adapters.getHealth(id)), hasApiFallback: paid.includes(id) });
      }
      expect(pictureNote(intent, agents, providers)).toBe(note);

      const thread = await createThread(server);
      const route = routePrompt(
        { config: server.config, repo: server.repo, adapters: server.adapters },
        {
          prompt: 'What is on these pictures?',
          threadId: thread.id,
          quality: 'fast',
          hasAttachments: true,
          ...(intent === 'auto'
            ? { routing: 'auto' as const }
            : { routing: 'manual' as const, mode: intent as 'parallel' | 'council', selectedAgents: agents }),
        },
      );
      if (asked === 'nobody') {
        await expect(route).rejects.toThrow(/can look at pictures/);
      } else {
        expect((await route).agents).toEqual(asked);
      }
    } finally {
      await server.shutdown();
    }
  });
});
