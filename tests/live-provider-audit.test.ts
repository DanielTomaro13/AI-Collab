import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../src/shared/errors.js';
import type {
  BuiltInId,
  MessageRecord,
  ProviderId,
  RouteDecision,
  RunRecord,
  RunRoundRecord,
  ThreadRecord,
} from '../src/shared/types.js';
import { ClaudeCliAdapter } from '../src/server/adapters/claude.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { startServer, type RunningServer } from '../src/server/index.js';

const tempDirs: string[] = [];
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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

async function boot(opts?: { delayMs?: number }): Promise<{
  server: RunningServer;
  adapters: Record<ProviderId, MockProviderAdapter>;
}> {
  const tmpRoot = makeTempDir('ai-collab-live-audit-');
  const delayMs = opts?.delayMs ?? 3;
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
      ROUTER_LLM_ENABLED: 'true',
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
    mockOptions: {
      antigravity: { delayMs, chunkSize: 24 },
      claude: { delayMs, chunkSize: 24 },
      grok: { delayMs, chunkSize: 24 },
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

async function api<T>(
  server: RunningServer,
  reqPath: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(`${server.baseUrl}${reqPath}`, { ...init, headers });
  return { status: res.status, body: (await res.json()) as T };
}

async function createThread(server: RunningServer, body: Record<string, unknown> = {}): Promise<ThreadRecord> {
  const res = await api<{ thread: ThreadRecord }>(server, '/api/threads', {
    method: 'POST',
    body: JSON.stringify({ title: 'Live Audit Thread', ...body }),
  });
  expect(res.status).toBe(201);
  return res.body.thread;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition');
}

function disableProviders(
  adapters: Record<ProviderId, MockProviderAdapter>,
  ids: BuiltInId[],
): void {
  for (const id of ids) {
    adapters[id].setFaultOptions({ ready: false, authStatus: 'missing' });
  }
}

describe('live provider routing and collaborate edge cases', () => {
  it('parses fenced and multi-fence Fast-LLM router JSON instead of silently falling back', async () => {
    const { server } = await boot();
    try {
      const thread = await createThread(server);
      const fenced = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content:
            'ROUTER_FENCED_JSON Consider several competing constraints in this proposal carefully before choosing a path.',
          routing: 'auto',
        }),
      });
      expect(fenced.status).toBe(202);
      expect(fenced.body.run.mode).toBe('collaborate');
      expect((fenced.body.run.configSnapshot.routing as RouteDecision).source).toBe('llm');
      await server.engine.waitForRun(fenced.body.run.id);

      const thread2 = await createThread(server);
      const multi = await api<{ run: RunRecord }>(server, `/api/threads/${thread2.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content:
            'ROUTER_MULTI_FENCE Consider several competing constraints in this proposal carefully before choosing a path.',
          routing: 'auto',
        }),
      });
      expect(multi.status).toBe(202);
      const routing = multi.body.run.configSnapshot.routing as RouteDecision;
      expect(routing.source).toBe('llm');
      expect(routing.agents.sort()).toEqual(['antigravity', 'claude']);
      await server.engine.waitForRun(multi.body.run.id);
    } finally {
      await server.shutdown();
    }
  });

  it('accepts a collaborate plan wrapped in a generic json fence', async () => {
    const { server } = await boot();
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'COLLAB_JSON_FENCE_PLAN Design and implement a bounded collaborative workflow.',
          mode: 'collaborate',
          selectedAgents: ['claude', 'grok'],
        }),
      });
      expect(started.status).toBe(202);
      await server.engine.waitForRun(started.body.run.id);
      const run = server.repo.getRun(started.body.run.id)!;
      const planEvent = server.repo.getEventsAfter(thread.id, 0).find((e) => e.type === 'team.plan');
      expect(planEvent?.payload.fallback).toBe(false);
      expect(server.repo.listWorkItemsByRun(run.id)).toHaveLength(2);
      expect(run.status === 'completed' || run.status === 'completed_degraded').toBe(true);
    } finally {
      await server.shutdown();
    }
  });

  it('routes auto to the only healthy provider without a classifier call', async () => {
    const { server, adapters } = await boot();
    disableProviders(adapters, ['antigravity', 'grok']);
    let classifierCalls = 0;
    const original = adapters.claude.streamTurn.bind(adapters.claude);
    adapters.claude.streamTurn = async function* (req) {
      if (req.jsonSchema || /routing classifier/i.test(req.systemPrompt)) classifierCalls += 1;
      yield* original(req);
    };
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Consider several competing constraints in this proposal carefully before choosing a path.',
          routing: 'auto',
        }),
      });
      expect(started.status).toBe(202);
      expect(started.body.run.selectedAgents).toEqual(['claude']);
      expect(started.body.run.mode).toBe('parallel');
      expect((started.body.run.configSnapshot.routing as RouteDecision).source).toBe('single_healthy');
      expect(classifierCalls).toBe(0);
      await server.engine.waitForRun(started.body.run.id);
    } finally {
      await server.shutdown();
    }
  });

  it('keeps forced collaborate on one provider and degrades to a solo plan', async () => {
    const { server, adapters } = await boot();
    disableProviders(adapters, ['antigravity', 'grok']);
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Design and implement a bounded collaborative workflow.',
          mode: 'collaborate',
        }),
      });
      expect(started.status).toBe(202);
      expect(started.body.run.mode).toBe('collaborate');
      expect(started.body.run.selectedAgents).toEqual(['claude']);
      await server.engine.waitForRun(started.body.run.id);
      const snap = await api<{ runs: RunRecord[]; rounds: RunRoundRecord[] }>(
        server,
        `/api/threads/${thread.id}`,
      );
      const run = snap.body.runs.find((r) => r.id === started.body.run.id)!;
      expect(run.mode).toBe('collaborate');
      expect(snap.body.rounds.some((r) => r.roundKind === 'team_plan')).toBe(true);
      expect(run.status === 'completed' || run.status === 'completed_degraded').toBe(true);
      // The page says who is missing: "… so only Claude takes part."
      const { routing } = run.configSnapshot as { routing: RouteDecision };
      expect(routing.leftOut?.map((a) => a.agent)).toEqual(expect.arrayContaining(['antigravity', 'grok']));
    } finally {
      await server.shutdown();
    }
  });

  it('rejects escalate when only one provider is healthy', async () => {
    const { server, adapters } = await boot();
    try {
      const thread = await createThread(server);
      const first = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Give me a short architecture note.',
          mode: 'parallel',
          selectedAgents: ['claude'],
        }),
      });
      await server.engine.waitForRun(first.body.run.id);
      disableProviders(adapters, ['antigravity', 'grok']);
      const escalated = await api<{ error: { code: string; message: string } }>(
        server,
        `/api/runs/${first.body.run.id}/escalate`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      expect(escalated.status).toBe(422);
      expect(escalated.body.error.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(escalated.body.error.message).toMatch(/at least two agents that are ready/i);
    } finally {
      await server.shutdown();
    }
  });

  it('filters image attachments to vision-capable providers and forwards them', async () => {
    const { server, adapters } = await boot();
    adapters.claude.capabilities.supportsImages = false;
    adapters.grok.capabilities.supportsImages = false;
    adapters.antigravity.capabilities.supportsImages = true;
    const seen: Array<{ provider: ProviderId; attachments: number }> = [];
    for (const adapter of Object.values(adapters)) {
      const original = adapter.streamTurn.bind(adapter);
      adapter.streamTurn = async function* (req) {
        seen.push({ provider: adapter.id, attachments: req.attachments?.length ?? 0 });
        yield* original(req);
      };
    }
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'What is in this screenshot?',
          routing: 'auto',
          attachments: [
            {
              filename: 'shot.png',
              mimeType: 'image/png',
              dataBase64: PNG_1X1,
              sizeBytes: Buffer.from(PNG_1X1, 'base64').length,
            },
          ],
        }),
      });
      expect(started.status).toBe(202);
      expect(started.body.run.selectedAgents).toEqual(['antigravity']);
      await server.engine.waitForRun(started.body.run.id);
      expect(seen.some((entry) => entry.provider === 'antigravity' && entry.attachments === 1)).toBe(
        true,
      );
      expect(seen.some((entry) => entry.provider !== 'antigravity' && entry.attachments > 0)).toBe(
        false,
      );
    } finally {
      await server.shutdown();
    }
  });

  it('forwards image attachments through collaborate specialists and converger', async () => {
    const { server, adapters } = await boot();
    const seen: Array<{ kindHint: string; attachments: number }> = [];
    for (const adapter of Object.values(adapters)) {
      const original = adapter.streamTurn.bind(adapter);
      adapter.streamTurn = async function* (req) {
        const kindHint = /lead synthesizing a collaborative team run/i.test(req.systemPrompt)
          ? 'converge'
          : /specialist on a collaborative team/i.test(req.systemPrompt)
            ? 'specialist'
            : 'other';
        seen.push({ kindHint, attachments: req.attachments?.length ?? 0 });
        yield* original(req);
      };
    }
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Design and implement a bounded collaborative workflow from this screenshot.',
          mode: 'collaborate',
          selectedAgents: ['antigravity', 'claude', 'grok'],
          attachments: [
            {
              filename: 'shot.png',
              mimeType: 'image/png',
              dataBase64: PNG_1X1,
              sizeBytes: Buffer.from(PNG_1X1, 'base64').length,
            },
          ],
        }),
      });
      expect(started.status).toBe(202);
      await server.engine.waitForRun(started.body.run.id);
      expect(seen.some((entry) => entry.kindHint === 'specialist' && entry.attachments === 1)).toBe(
        true,
      );
      expect(seen.some((entry) => entry.kindHint === 'converge' && entry.attachments === 1)).toBe(true);
    } finally {
      await server.shutdown();
    }
  });

  it('rejects image attachments when no provider can receive images', async () => {
    const { server, adapters } = await boot();
    adapters.claude.capabilities.supportsImages = false;
    adapters.grok.capabilities.supportsImages = false;
    adapters.antigravity.capabilities.supportsImages = false;
    try {
      const thread = await createThread(server);
      const started = await api<{ error: { code: string; message: string } }>(
        server,
        `/api/threads/${thread.id}/runs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: 'What is in this screenshot?',
            routing: 'auto',
            attachments: [
              {
                filename: 'shot.png',
                mimeType: 'image/png',
                dataBase64: PNG_1X1,
                sizeBytes: Buffer.from(PNG_1X1, 'base64').length,
              },
            ],
          }),
        },
      );
      expect(started.status).toBe(422);
      expect(started.body.error.code).toBe(ERROR_CODES.PROVIDER_UNAVAILABLE);
      expect(started.body.error.message).toMatch(/can look at pictures/);
    } finally {
      await server.shutdown();
    }
  });
});

describe('collaborate abort and resource cleanup', () => {
  it('aborts a collaborate run during converge instead of marking it completed_degraded', async () => {
    const { server } = await boot({ delayMs: 35 });
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Design and implement a bounded collaborative workflow.',
          mode: 'collaborate',
          selectedAgents: ['antigravity', 'claude', 'grok'],
        }),
      });
      await waitFor(() =>
        server.repo.listRounds(started.body.run.id).some((round) => round.roundKind === 'team_converge'),
      );
      const stopped = await api<{ run: RunRecord }>(server, `/api/runs/${started.body.run.id}/stop`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(stopped.status).toBe(200);
      await server.engine.waitForRun(started.body.run.id);
      const run = server.repo.getRun(started.body.run.id)!;
      expect(run.status).toBe('aborted');
      expect(server.repo.getActiveRun(thread.id)).toBeUndefined();
      const converge = server.repo
        .listRounds(run.id)
        .find((round) => round.roundKind === 'team_converge');
      expect(converge?.status).toBe('aborted');
    } finally {
      await server.shutdown();
    }
  });

  it('aborts a solo collaborate fallback instead of marking it failed', async () => {
    const { server } = await boot({ delayMs: 40 });
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'COLLAB_SOLO_PLAN Design and implement a bounded collaborative workflow.',
          mode: 'collaborate',
          selectedAgents: ['antigravity', 'claude', 'grok'],
        }),
      });
      await waitFor(() =>
        server.repo
          .listMessagesByRun(started.body.run.id)
          .some((message: MessageRecord) => message.kind === 'reply' && message.status === 'streaming'),
      );
      await api(server, `/api/runs/${started.body.run.id}/stop`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await server.engine.waitForRun(started.body.run.id);
      expect(server.repo.getRun(started.body.run.id)?.status).toBe('aborted');
      expect(server.repo.getActiveRun(thread.id)).toBeUndefined();
    } finally {
      await server.shutdown();
    }
  });
});


/** A thread as an older version stored it, before the newer columns existed. */
function insertLegacyThread(client: DbClient, title: string, defaultMode = 'parallel'): { id: string } {
  const id = `legacy-${title}`;
  client.run(
    'INSERT INTO threads (id, title, default_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    id, title, defaultMode, Date.now(), Date.now(),
  );
  return { id };
}

describe('secret guard, SSE sanitization, and sqlite upgrade', () => {
  it('blocks secrets in thread-create briefs, steers, and shortcuts prompts', async () => {
    const { server } = await boot();
    const fakeAnthropic = ['sk', 'ant', 'api03-TestToken1234567890'].join('-');
    try {
      const blockedCreate = await api<{ error: { code: string } }>(server, '/api/threads', {
        method: 'POST',
        body: JSON.stringify({ title: 'Secret Brief', briefMd: `Token ${fakeAnthropic}` }),
      });
      expect(blockedCreate.status).toBe(422);
      expect(blockedCreate.body.error.code).toBe(ERROR_CODES.SECRET_DETECTED);

      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Design and implement a bounded collaborative workflow.',
          mode: 'collaborate',
          selectedAgents: ['claude', 'grok'],
        }),
      });
      const steered = await api<{ error: { code: string } }>(
        server,
        `/api/runs/${started.body.run.id}/interject`,
        {
          method: 'POST',
          body: JSON.stringify({ content: `Use ${fakeAnthropic}`, mode: 'steer' }),
        },
      );
      expect(steered.status).toBe(422);
      expect(steered.body.error.code).toBe(ERROR_CODES.SECRET_DETECTED);
      await server.engine.waitForRun(started.body.run.id);

      const tokenRes = await api<{ token: string }>(server, '/api/tokens', {
        method: 'POST',
        body: JSON.stringify({ label: 'Shortcuts', scopes: ['shortcuts:ask'] }),
      });
      expect(tokenRes.status).toBe(201);
      const shortcut = await fetch(`${server.baseUrl}/api/shortcuts/ask`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenRes.body.token}`,
        },
        body: JSON.stringify({ prompt: `Summarize ${fakeAnthropic}` }),
      });
      expect(shortcut.status).toBe(422);
      const shortcutBody = (await shortcut.json()) as { error: { code: string } };
      expect(shortcutBody.error.code).toBe(ERROR_CODES.SECRET_DETECTED);
    } finally {
      await server.shutdown();
    }
  });

  it('redacts home paths and secrets from persisted provider error details', async () => {
    const { server } = await boot();
    const homePath = ['', 'Users', 'example', 'secret-project'].join('/');
    const fakeAnthropic = ['sk', 'ant', 'api03-TestToken1234567890'].join('-');
    server.hooks.onBeforeAdapterCall('inject-sensitive-error', () => ({
      action: 'veto',
      code: 'CLI_EXIT_NONZERO',
      message: `failed at ${homePath} with ${fakeAnthropic}`,
      retryable: false,
    }));
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Give me a short architecture note.',
          mode: 'parallel',
          selectedAgents: ['claude'],
        }),
      });
      await server.engine.waitForRun(started.body.run.id);
      const messages = server.repo.listMessagesByRun(started.body.run.id);
      const failed = messages.find((message) => message.role === 'assistant');
      expect(failed?.errorDetail ?? '').not.toContain(homePath);
      expect(failed?.errorDetail ?? '').not.toContain(fakeAnthropic);
      expect(failed?.errorDetail ?? '').toMatch(/redacted-home|REDACTED/);
    } finally {
      await server.shutdown();
    }
  });

  it('cascades work_items when a thread is deleted after a collaborate run', async () => {
    const { server } = await boot();
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Design and implement a bounded collaborative workflow.',
          mode: 'collaborate',
          selectedAgents: ['antigravity', 'claude', 'grok'],
        }),
      });
      await server.engine.waitForRun(started.body.run.id);
      const items = server.repo.listWorkItemsByRun(started.body.run.id);
      expect(items.length).toBeGreaterThan(0);
      const deleted = await api<{ ok: boolean }>(server, `/api/threads/${thread.id}`, {
        method: 'DELETE',
      });
      expect(deleted.status).toBe(200);
      expect(server.repo.getRun(started.body.run.id)).toBeUndefined();
      expect(server.repo.listWorkItemsByRun(started.body.run.id)).toHaveLength(0);
      expect(server.db.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      await server.shutdown();
    }
  });

  it('upgrades a populated 002 database and keeps NULL plan/artifact columns readable', () => {
    const dir = makeTempDir('ai-collab-live-mig-');
    const dbPath = path.join(dir, 'ai-collab.db');
    const migDir = path.join(dir, 'migrations');
    fs.mkdirSync(migDir, { recursive: true });
    const src = path.resolve('src/server/db/migrations');
    fs.copyFileSync(path.join(src, '001_init.sql'), path.join(migDir, '001_init.sql'));
    fs.copyFileSync(path.join(src, '002_active_run_paused.sql'), path.join(migDir, '002_active_run_paused.sql'));
    const client = new DbClient(dbPath, { migrationsDir: migDir });
    const repo = new Repository(client);
    const thread = insertLegacyThread(client, 'Legacy');
    const { run } = repo.createRun({
      threadId: thread.id,
      mode: 'parallel',
      quality: 'fast',
      selectedAgents: ['claude'],
      status: 'completed',
    });
    client.close();

    for (const file of fs.readdirSync(src)) fs.copyFileSync(path.join(src, file), path.join(migDir, file));
    const upgraded = new DbClient(dbPath, { migrationsDir: migDir });
    try {
      const upgradedRepo = new Repository(upgraded);
      const restored = upgradedRepo.getRun(run.id)!;
      expect(restored.planJson).toBeNull();
      expect(restored.artifactMd).toBeNull();
      const collab = upgradedRepo.createRun({
        threadId: thread.id,
        mode: 'collaborate',
        quality: 'fast',
        selectedAgents: ['claude', 'grok'],
        status: 'completed',
      });
      upgradedRepo.createWorkItem({
        runId: collab.run.id,
        subtaskId: 's1',
        title: 'Slice',
        owner: 'claude',
        role: 'Specialist',
        instructions: 'Do the slice',
      });
      expect(upgradedRepo.deleteThread(thread.id)).toBe(true);
      expect(upgradedRepo.listWorkItemsByRun(collab.run.id)).toHaveLength(0);
      expect(upgraded.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      upgraded.close({ checkpointTruncate: true });
    }
  });
});

describe('CLI image attachment fail-closed', () => {
  it('rejects image attachments on Claude CLI instead of dropping them', async () => {
    const tmp = makeTempDir('ai-collab-cli-image-');
    const config = loadConfig(
      {
        AI_COLLAB_DATA_DIR: path.join(tmp, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(tmp, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'cli',
      },
      { envFilePath: null, baseEnv: {} },
    );
    const adapter = new ClaudeCliAdapter(config);
    const events = [];
    for await (const ev of adapter.streamTurn({
      runId: 'cli-image',
      threadId: 'cli-thread',
      provider: 'claude',
      systemPrompt: 'Be concise.',
      prompt: 'Describe the image.',
      quality: 'fast',
      wallTimeoutMs: 1000,
      stallTimeoutMs: 1000,
      signal: new AbortController().signal,
      attachments: [
        {
          id: 'att-1',
          messageId: 'msg-1',
          filename: 'shot.png',
          mimeType: 'image/png',
          sizeBytes: 8,
          storagePath: path.join(tmp, 'missing.png'),
          createdAt: Date.now(),
        },
      ],
    })) {
      events.push(ev);
    }
    expect(events).toEqual([
      expect.objectContaining({
        type: 'error',
        code: ERROR_CODES.PROVIDER_UNAVAILABLE,
      }),
    ]);
  });
});
