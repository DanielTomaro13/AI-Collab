import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  MessageRecord,
  ProviderId,
  RunRecord,
  RunRoundRecord,
  ThreadRecord,
  ThreadSSEEvent,
  WorkItemRecord,
} from '../src/shared/types.js';
import { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { DbClient, runMigrations } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { startServer, type RunningServer } from '../src/server/index.js';
import { formatRunForCarryover } from '../src/server/orchestrator/context-budget.js';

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

async function boot(): Promise<{
  server: RunningServer;
  adapters: Record<ProviderId, MockProviderAdapter>;
}> {
  const tmpRoot = makeTempDir('ai-collab-collab-');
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
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
    mockOptions: {
      antigravity: { delayMs: 3, chunkSize: 40 },
      claude: { delayMs: 3, chunkSize: 40 },
      grok: { delayMs: 3, chunkSize: 40 },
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

async function api<T>(server: RunningServer, reqPath: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(`${server.baseUrl}${reqPath}`, { ...init, headers });
  return { status: res.status, body: (await res.json()) as T };
}

async function createThread(server: RunningServer): Promise<ThreadRecord> {
  const res = await api<{ thread: ThreadRecord }>(server, '/api/threads', {
    method: 'POST',
    body: JSON.stringify({ title: 'Collaborate Thread' }),
  });
  expect(res.status).toBe(201);
  return res.body.thread;
}

describe('collaborate engine', () => {
  it('runs the full 4-phase lifecycle and persists plan, work items, and artifact', async () => {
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
      expect(started.status).toBe(202);
      await server.engine.waitForRun(started.body.run.id);
      await server.engine.waitForIdle();

      const snap = await api<{
        runs: RunRecord[];
        rounds: RunRoundRecord[];
        messages: MessageRecord[];
        workItems: WorkItemRecord[];
      }>(server, `/api/threads/${thread.id}`);
      const run = snap.body.runs.find((r) => r.id === started.body.run.id)!;
      expect(run.status === 'completed' || run.status === 'completed_degraded').toBe(true);
      expect(run.planJson).toBeTruthy();
      expect(run.artifactMd).toBeTruthy();
      expect(snap.body.workItems.length).toBeGreaterThanOrEqual(3);
      expect(snap.body.rounds.some((r) => r.roundKind === 'team_plan')).toBe(true);
      expect(snap.body.rounds.some((r) => r.roundKind === 'subtask')).toBe(true);
      expect(snap.body.rounds.some((r) => r.roundKind === 'team_review')).toBe(true);
      expect(snap.body.rounds.some((r) => r.roundKind === 'team_converge')).toBe(true);
      expect(snap.body.messages.some((m) => m.kind === 'team_converge')).toBe(true);
      expect(run.artifactMd).toMatch(/Converged Deliverable|What each agent contributed/i);
      const reviewMessages = snap.body.messages.filter((m) => m.kind === 'team_review');
      expect(reviewMessages).toHaveLength(3);
      expect(new Set(reviewMessages.map((m) => m.agentId))).toEqual(
        new Set(['antigravity', 'claude', 'grok']),
      );

      const stored = server.repo.getEventsAfter(thread.id, 0);
      const types = stored.map((e: ThreadSSEEvent) => e.type);
      expect(types).toContain('run.routed');
      expect(types).toContain('team.plan');
      expect(types).toContain('team.subtask.started');
      expect(types).toContain('team.subtask.done');
      expect(types).toContain('team.review');
      expect(types).toContain('team.converged');
      const reviewEvent = stored.find((e: ThreadSSEEvent) => e.type === 'team.review');
      expect(String(reviewEvent?.payload.artifactMd ?? '')).toMatch(/## Review patches/);
      expect(String(reviewEvent?.payload.artifactMd ?? '')).toMatch(/Architecture \(Claude\)/);

      const carry = formatRunForCarryover(run, snap.body.messages.filter((m) => m.runId === run.id));
      expect(carry).toContain('User:');
      expect(carry).toContain('Collaborate Final');
      expect(carry).not.toContain('Cross-review');
    } finally {
      await server.shutdown();
    }
  });

  it('gives each agent of any made-up team a part of its own, also when ChatGPT is one of three', async () => {
    const { server, adapters } = await boot();
    try {
      adapters.codex.setFaultOptions({ ready: true });
      for (const selectedAgents of [
        ['claude', 'grok', 'codex'],
        ['antigravity', 'claude', 'grok', 'codex'],
      ] satisfies ProviderId[][]) {
        const thread = await createThread(server);
        const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
          method: 'POST',
          body: JSON.stringify({ content: 'Plan a street party.', mode: 'collaborate', selectedAgents }),
        });
        await server.engine.waitForRun(started.body.run.id);
        const owners = server.repo.listWorkItemsByRun(started.body.run.id).map((item) => item.owner);
        expect(owners.sort()).toEqual([...selectedAgents].sort());
        expect(server.repo.getRun(started.body.run.id)!.status).toBe('completed');
      }
    } finally {
      await server.shutdown();
    }
  });

  it('runs a solo answer when the plan trailer requests execution solo', async () => {
    const { server } = await boot();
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
      expect(started.status).toBe(202);
      await server.engine.waitForRun(started.body.run.id);
      const run = server.repo.getRun(started.body.run.id)!;
      expect(run.planJson).toBeTruthy();
      const plan = JSON.parse(run.planJson!) as { execution: string };
      expect(plan.execution).toBe('solo');
      expect(server.repo.listWorkItemsByRun(run.id)).toHaveLength(0);
      const rounds = server.repo.listRounds(run.id);
      expect(rounds.some((r) => r.roundKind === 'team_review')).toBe(false);
      expect(rounds.some((r) => r.roundKind === 'team_converge')).toBe(false);
      expect(run.status === 'completed' || run.status === 'completed_degraded').toBe(true);
    } finally {
      await server.shutdown();
    }
  });

  it('falls back to an equal specialist split when the plan trailer is missing', async () => {
    const { server } = await boot();
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'COLLAB_INVALID_PLAN Design and implement a bounded collaborative workflow.',
          mode: 'collaborate',
          selectedAgents: ['antigravity', 'claude', 'grok'],
        }),
      });
      expect(started.status).toBe(202);
      await server.engine.waitForRun(started.body.run.id);
      const run = server.repo.getRun(started.body.run.id)!;
      expect(run.planJson).toBeTruthy();
      const plan = JSON.parse(run.planJson!) as { subtasks: Array<{ owner: string }> };
      expect(plan.subtasks.map((s) => s.owner)).toEqual(['antigravity', 'claude', 'grok']);
      const planEvent = server.repo.getEventsAfter(thread.id, 0).find((e) => e.type === 'team.plan');
      expect(planEvent?.payload.fallback).toBe(true);
      expect(run.status).toBe('completed_degraded');
    } finally {
      await server.shutdown();
    }
  });

  it('caps criticalGap revision at one round', async () => {
    const { server } = await boot();
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'COLLAB_CRITICAL_GAP Design and implement a bounded collaborative workflow.',
          mode: 'collaborate',
          selectedAgents: ['antigravity', 'claude', 'grok'],
        }),
      });
      await server.engine.waitForRun(started.body.run.id);
      const rounds = server.repo.listRounds(started.body.run.id);
      const revisionRounds = rounds.filter((r) => r.roundKind === 'team_revision');
      expect(revisionRounds).toHaveLength(1);
      const messages = server.repo.listMessagesByRun(started.body.run.id);
      const revisionMessages = messages.filter((m) => m.kind === 'team_revision');
      expect(revisionMessages.length).toBeGreaterThan(0);
      expect(revisionMessages.every((m) => m.roundId === revisionRounds[0]!.id)).toBe(true);
    } finally {
      await server.shutdown();
    }
  });

  it('reassigns a failed specialist and finishes degraded', async () => {
    const { server } = await boot();
    server.hooks.onBeforeAdapterCall('fail-grok-subtask', (ctx) => {
      if (ctx.provider === 'grok' && ctx.roundKind === 'subtask') {
        return {
          action: 'veto',
          code: 'CLI_EXIT_NONZERO',
          message: 'Injected specialist failure',
          retryable: false,
        };
      }
      return { action: 'allow' };
    });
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
      const run = server.repo.getRun(started.body.run.id)!;
      expect(run.status).toBe('completed_degraded');
      const events = server.repo.getEventsAfter(thread.id, 0);
      expect(events.some((e) => e.type === 'team.subtask.reassigned')).toBe(true);
      const items = server.repo.listWorkItemsByRun(run.id);
      const reassigned = items.find((item) => item.subtaskId === 's3');
      expect(reassigned?.owner).not.toBe('grok');
      expect(reassigned?.status).toBe('completed');
    } finally {
      await server.shutdown();
    }
  });

  it('applies Steer Gate targets across collaborate phases', async () => {
    const { server, adapters } = await boot();
    for (const adapter of Object.values(adapters)) {
      adapter.setFaultOptions({ delayMs: 25, chunkSize: 24 });
    }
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
      const runId = started.body.run.id;

      const steerPlan = await api<{ appliedTo: string }>(server, `/api/runs/${runId}/interject`, {
        method: 'POST',
        body: JSON.stringify({ content: 'Focus on rollback first.', mode: 'steer' }),
      });
      expect(steerPlan.status).toBe(202);
      expect(['specialists', 'review', 'converge', 'next_round']).toContain(steerPlan.body.appliedTo);

      await server.engine.waitForRun(runId);
      const late = await api<{ appliedTo: string }>(server, `/api/runs/${runId}/interject`, {
        method: 'POST',
        body: JSON.stringify({ content: 'Keep the final answer short.', mode: 'steer' }),
      });
      expect(late.status).toBe(202);
      expect(late.body.appliedTo).toBe('next_round');
    } finally {
      await server.shutdown();
    }
  });

  it('escalates a completed single-model run into collaborate with prior answer context', async () => {
    const { server } = await boot();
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

      const escalated = await api<{ run: RunRecord }>(server, `/api/runs/${first.body.run.id}/escalate`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(escalated.status).toBe(202);
      expect(escalated.body.run.mode).toBe('collaborate');
      await server.engine.waitForRun(escalated.body.run.id);
      const run = server.repo.getRun(escalated.body.run.id)!;
      expect(run.configSnapshot.escalateFromRunId).toBe(first.body.run.id);
      expect(String(run.configSnapshot.priorAnswerContext ?? '')).toMatch(/previously answered/i);
      expect(run.status === 'completed' || run.status === 'completed_degraded').toBe(true);
    } finally {
      await server.shutdown();
    }
  });

  it('rejects escalate for a completed multi-agent parallel run', async () => {
    const { server } = await boot();
    try {
      const thread = await createThread(server);
      const first = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content: 'Give me a short architecture note.',
          mode: 'parallel',
          selectedAgents: ['claude', 'grok'],
        }),
      });
      await server.engine.waitForRun(first.body.run.id);
      const escalated = await api<{ error: { code: string } }>(
        server,
        `/api/runs/${first.body.run.id}/escalate`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      expect(escalated.status).toBe(400);
      expect(escalated.body.error.code).toBe('VALIDATION_ERROR');
    } finally {
      await server.shutdown();
    }
  });

  it('routes an uncertain auto prompt into a full collaborate run', async () => {
    const { server } = await boot();
    try {
      const thread = await createThread(server);
      const started = await api<{ run: RunRecord }>(server, `/api/threads/${thread.id}/runs`, {
        method: 'POST',
        body: JSON.stringify({
          content:
            'ROUTER_FORCE_TEAM Consider several competing constraints in this proposal carefully before choosing a path.',
          routing: 'auto',
        }),
      });
      expect(started.status).toBe(202);
      expect(started.body.run.mode).toBe('collaborate');
      await server.engine.waitForRun(started.body.run.id);
      const run = server.repo.getRun(started.body.run.id)!;
      expect(run.planJson).toBeTruthy();
      expect(server.repo.listWorkItemsByRun(run.id).length).toBeGreaterThanOrEqual(2);
      expect(run.status === 'completed' || run.status === 'completed_degraded').toBe(true);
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

describe('003_collaborate.sql migration', () => {
  it('upgrades an existing 001+002 database without losing rows', () => {
    const dir = makeTempDir('ai-collab-mig-collab-');
    const dbPath = path.join(dir, 'ai-collab.db');
    const migDir = path.join(dir, 'migrations');
    fs.mkdirSync(migDir, { recursive: true });
    const src = path.resolve('src/server/db/migrations');
    fs.copyFileSync(path.join(src, '001_init.sql'), path.join(migDir, '001_init.sql'));
    fs.copyFileSync(path.join(src, '002_active_run_paused.sql'), path.join(migDir, '002_active_run_paused.sql'));

    const client = new DbClient(dbPath, { migrationsDir: migDir });
    const repo = new Repository(client);
    const thread = insertLegacyThread(client, 'Legacy Thread', 'council');
    const { run } = repo.createRun({
      threadId: thread.id,
      mode: 'parallel',
      quality: 'fast',
      selectedAgents: ['claude'],
      status: 'completed',
    });
    repo.createMessage({
      threadId: thread.id,
      runId: run.id,
      role: 'user',
      kind: 'prompt',
      content: 'legacy prompt',
      status: 'completed',
    });
    client.close();

    for (const file of fs.readdirSync(src)) fs.copyFileSync(path.join(src, file), path.join(migDir, file));
    const upgraded = new DbClient(dbPath, { migrationsDir: migDir });
    try {
      const upgradedRepo = new Repository(upgraded);
      const restoredThread = upgradedRepo.getThread(thread.id)!;
      expect(restoredThread.title).toBe('Legacy Thread');
      expect(restoredThread.defaultMode).toBe('council');
      const restoredRun = upgradedRepo.getRun(run.id)!;
      expect(restoredRun.mode).toBe('parallel');
      expect(restoredRun.planJson).toBeNull();
      expect(restoredRun.artifactMd).toBeNull();

      const collab = upgradedRepo.createRun({
        threadId: thread.id,
        mode: 'collaborate',
        quality: 'fast',
        selectedAgents: ['claude', 'grok'],
        status: 'completed',
      });
      expect(collab.run.mode).toBe('collaborate');
      upgradedRepo.createWorkItem({
        runId: collab.run.id,
        subtaskId: 's1',
        title: 'Slice',
        owner: 'claude',
        role: 'Specialist',
        instructions: 'Do the slice',
      });
      expect(upgradedRepo.listWorkItemsByRun(collab.run.id)).toHaveLength(1);

      const applied = upgraded.all<{ version: string }>('SELECT version FROM schema_migrations');
      expect(applied.map((r) => r.version)).toContain('003_collaborate.sql');
      expect(runMigrations(upgraded.db, migDir)).toEqual([]);
    } finally {
      upgraded.close({ checkpointTruncate: true });
    }
  });
});
