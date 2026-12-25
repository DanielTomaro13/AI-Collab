import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderCircuitBreaker } from '../src/server/adapters/circuit-breaker.js';
import { reconcileOnBoot } from '../src/server/boot.js';
import {
  DbClient,
  backupDatabase,
  checkpointWal,
  normalizeRow,
  normalizeRows,
  runMigrations,
  withImmediateTransaction,
} from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { createLogger } from '../src/server/logger.js';
import { ThreadEventBus } from '../src/server/orchestrator/event-bus.js';
import { ERROR_CODES } from '../src/shared/errors.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
  return !isPidAlive(pid);
}

function killQuietly(child: ChildProcess | null | undefined): void {
  const pid = child?.pid;
  if (!pid || pid <= 1) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already dead
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// =============================================================================
// 1. Migration Idempotency & normalizeRow Plain-Object Verification
// =============================================================================

describe('SQLite migrations & row normalization', () => {
  it('applies migrations idempotently, configures WAL pragmas, and normalizes null-prototype rows', () => {
    const dir = makeTempDir('ai-collab-db-mig-');
    const dbPath = path.join(dir, 'ai-collab.db');

    const client = new DbClient(dbPath);
    try {
      // Second migration pass must be a no-op
      expect(client.migrate()).toEqual([]);
      expect(runMigrations(client.db)).toEqual([]);

      const migrations = client.all<{ version: string }>('SELECT version FROM schema_migrations');
      expect(migrations.map((m) => m.version)).toContain('001_init.sql');

      // Verify WAL & safety pragmas
      const journalMode = client.get<{ journal_mode: string }>('PRAGMA journal_mode');
      expect(journalMode?.journal_mode.toLowerCase()).toBe('wal');
      const fk = client.get<{ foreign_keys: number }>('PRAGMA foreign_keys');
      expect(fk?.foreign_keys).toBe(1);

      // Verify raw node:sqlite row is null-prototype while normalizeRow/client.get return Object.prototype
      const rawRow = client.db
        .prepare('SELECT version, applied_at FROM schema_migrations LIMIT 1')
        .get() as Record<string, unknown>;
      expect(Object.getPrototypeOf(rawRow)).toBeNull();

      const normalized = normalizeRow<{ version: string; applied_at: number }>(rawRow);
      expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
      expect(normalized.version).toBe('001_init.sql');

      const normalizedList = normalizeRows<{ version: string }>([rawRow]);
      expect(Object.getPrototypeOf(normalizedList[0])).toBe(Object.prototype);

      const viaClient = client.get<{ version: string }>(
        'SELECT version FROM schema_migrations LIMIT 1',
      );
      expect(viaClient).toBeDefined();
      expect(Object.getPrototypeOf(viaClient)).toBe(Object.prototype);

      expect(normalizeRow(undefined)).toBeUndefined();
      expect(normalizeRow(null)).toBeUndefined();
    } finally {
      client.close({ checkpointTruncate: true });
    }
  });
});

// =============================================================================
// 2. withImmediateTransaction Contention & Nested Savepoint Rollback
// =============================================================================

describe('withImmediateTransaction contention & nested savepoints', () => {
  it('handles parallel multi-process write contention with zero SQLITE_BUSY errors', async () => {
    const dir = makeTempDir('ai-collab-db-busy-');
    const dbPath = path.join(dir, 'contention.db');

    const client = new DbClient(dbPath, { timeoutMs: 5000 });
    const repo = new Repository(client);
    const thread = repo.createThread({ title: 'Contention Test' });

    // Spawn 4 concurrent Node processes hammering BEGIN IMMEDIATE writes on the same WAL DB
    const workerCount = 4;
    const writesPerWorker = 25;
    const workerScript = `
      const { DatabaseSync } = require('node:sqlite');
      const dbPath = process.argv[1];
      const threadId = process.argv[2];
      const workerId = process.argv[3];
      const count = Number(process.argv[4]);
      const db = new DatabaseSync(dbPath, { timeout: 5000 });
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      const stmt = db.prepare(
        'INSERT INTO run_events (thread_id, run_id, event_type, payload_json, created_at) VALUES (?, NULL, ?, ?, ?)'
      );
      for (let i = 0; i < count; i++) {
        db.exec('BEGIN IMMEDIATE');
        try {
          stmt.run(threadId, 'run.notice', JSON.stringify({ workerId, i }), Date.now());
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
      }
      db.close();
    `;

    try {
      const results = await Promise.all(
        Array.from({ length: workerCount }, (_, idx) => {
          return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                '--disable-warning=ExperimentalWarning',
                '-e',
                workerScript,
                dbPath,
                thread.id,
                `w${idx}`,
                String(writesPerWorker),
              ],
              { stdio: ['ignore', 'ignore', 'pipe'] },
            );
            let stderr = '';
            child.stderr?.setEncoding('utf8');
            child.stderr?.on('data', (chunk: string) => {
              stderr += chunk;
            });
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, stderr }));
          });
        }),
      );

      for (const res of results) {
        expect(res.stderr).toBe('');
        expect(res.code).toBe(0);
      }

      const events = repo.getEventsAfter(thread.id, 0, 500);
      expect(events).toHaveLength(workerCount * writesPerWorker);
    } finally {
      client.close({ checkpointTruncate: true });
    }
  });

  it('supports nested savepoint rollback without aborting the outer transaction', () => {
    const dir = makeTempDir('ai-collab-db-sp-');
    const dbPath = path.join(dir, 'savepoint.db');

    const client = new DbClient(dbPath);
    try {
      client.exec('CREATE TABLE sp_test (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');

      // Outer transaction commits row 1, inner nested transaction inserts row 2 then throws
      withImmediateTransaction(client.db, () => {
        client.run('INSERT INTO sp_test (id, label) VALUES (?, ?)', 1, 'outer-kept');

        expect(() => {
          withImmediateTransaction(client.db, () => {
            client.run('INSERT INTO sp_test (id, label) VALUES (?, ?)', 2, 'inner-rolled-back');
            throw new Error('inner failure');
          });
        }).toThrow('inner failure');

        client.run('INSERT INTO sp_test (id, label) VALUES (?, ?)', 3, 'outer-after-inner');
      });

      const rows = client.all<{ id: number; label: string }>(
        'SELECT id, label FROM sp_test ORDER BY id ASC',
      );
      expect(rows).toEqual([
        { id: 1, label: 'outer-kept' },
        { id: 3, label: 'outer-after-inner' },
      ]);

      // Full outer transaction rollback
      expect(() => {
        withImmediateTransaction(client.db, () => {
          client.run('INSERT INTO sp_test (id, label) VALUES (?, ?)', 4, 'outer-aborted');
          throw new Error('outer failure');
        });
      }).toThrow('outer failure');

      const afterOuterFail = client.all<{ id: number }>('SELECT id FROM sp_test ORDER BY id ASC');
      expect(afterOuterFail.map((r) => r.id)).toEqual([1, 3]);
    } finally {
      client.close({ checkpointTruncate: true });
    }
  });
});

// =============================================================================
// 3. WAL Checkpoint (PASSIVE & TRUNCATE) and Online Backup (0600 Permissions)
// =============================================================================

describe('WAL checkpointing & online backupDatabase()', () => {
  it('executes PASSIVE and TRUNCATE checkpoints and creates a valid 0600 backup DB', async () => {
    const dir = makeTempDir('ai-collab-db-bkp-');
    const dbPath = path.join(dir, 'live.db');
    const backupPath = path.join(dir, 'backups', 'snapshot.db');

    const client = new DbClient(dbPath);
    const repo = new Repository(client);
    try {
      const thread = repo.createThread({ title: 'Backed-up Thread', briefMd: '## Locked\nKeep WAL' });
      repo.createMessage({
        threadId: thread.id,
        role: 'user',
        kind: 'prompt',
        content: 'Verify backup integrity',
      });

      const passiveRes = checkpointWal(client.db, 'PASSIVE');
      expect(passiveRes.busy).toBe(0);
      expect(passiveRes.log).toBeGreaterThanOrEqual(0);
      expect(passiveRes.checkpointed).toBeGreaterThanOrEqual(0);

      const truncateRes = checkpointWal(client.db, 'TRUNCATE');
      expect(truncateRes.busy).toBe(0);

      const pagesTransferred = await backupDatabase(client.db, backupPath);
      expect(pagesTransferred).toBeGreaterThan(0);
      expect(fs.existsSync(backupPath)).toBe(true);

      // Verify strict 0600 file permission on backup file and 0700 on parent dir
      const fileMode = fs.statSync(backupPath).mode & 0o777;
      const dirMode = fs.statSync(path.dirname(backupPath)).mode & 0o777;
      expect(fileMode).toBe(0o600);
      expect(dirMode).toBe(0o700);

      // Open the backup independently and verify data survived intact
      const restored = new DbClient(backupPath, { autoMigrate: false });
      try {
        const restoredRepo = new Repository(restored);
        const restoredThread = restoredRepo.getThread(thread.id);
        expect(restoredThread?.title).toBe('Backed-up Thread');
        expect(restoredThread?.briefMd).toBe('## Locked\nKeep WAL');
        const restoredMsgs = restoredRepo.listMessages(thread.id);
        expect(restoredMsgs).toHaveLength(1);
        expect(restoredMsgs[0]?.content).toBe('Verify backup integrity');
      } finally {
        restored.close();
      }
    } finally {
      client.close({ checkpointTruncate: true });
    }
  });
});

// =============================================================================
// 4. provider_circuit_state Persistence Across DB Close + Reopen
// =============================================================================

describe('provider_circuit_state persistence across restart', () => {
  it('persists open_quota, open_auth, and open_infra states across DB close and reopen', () => {
    const dir = makeTempDir('ai-collab-db-cb-');
    const dbPath = path.join(dir, 'circuit.db');
    const fixedNow = 1_750_000_000_000;
    const quotaResetAt = fixedNow + 300_000;

    // Session 1: trip all 3 circuit types and close DB
    const db1 = new DbClient(dbPath);
    try {
      const repo1 = new Repository(db1);
      const cb1 = new ProviderCircuitBreaker(repo1, { now: () => fixedNow });

      cb1.recordFailure('claude', ERROR_CODES.CLI_SUBSCRIPTION_CAP, { resetsAtMs: quotaResetAt });
      cb1.recordFailure('grok', ERROR_CODES.CLI_AUTH_EXPIRED);
      cb1.recordFailure('antigravity', ERROR_CODES.CLI_TIMEOUT_STALL);
      cb1.recordFailure('antigravity', ERROR_CODES.CLI_TIMEOUT_STALL);
      cb1.recordFailure('antigravity', ERROR_CODES.CLI_TIMEOUT_STALL);
    } finally {
      db1.close({ checkpointTruncate: true });
    }

    // Session 2: reopen DB and verify all circuit states persisted accurately
    const db2 = new DbClient(dbPath);
    try {
      const repo2 = new Repository(db2);
      const cb2 = new ProviderCircuitBreaker(repo2, { now: () => fixedNow + 10_000 });

      const claudeState = cb2.getState('claude');
      expect(claudeState.state).toBe('open_quota');
      expect(claudeState.resetsAtMs).toBe(quotaResetAt);
      expect(cb2.canExecute('claude').allowed).toBe(false);

      const grokState = cb2.getState('grok');
      expect(grokState.state).toBe('open_auth');
      expect(grokState.lastErrorCode).toBe(ERROR_CODES.CLI_AUTH_EXPIRED);
      expect(cb2.canExecute('grok').allowed).toBe(false);

      const agyState = cb2.getState('antigravity');
      expect(agyState.state).toBe('open_infra');
      expect(agyState.consecutiveFailures).toBe(3);
      expect(agyState.cooldownUntilMs).toBe(fixedNow + 60_000);
      expect(cb2.canExecute('antigravity').allowed).toBe(false);
    } finally {
      db2.close({ checkpointTruncate: true });
    }
  });
});

// =============================================================================
// 5. Real Crash Simulation (`reconcileOnBoot()`)
// =============================================================================

describe('reconcileOnBoot() real crash recovery & PID-reuse guard', () => {
  it('reaps matching prior-boot orphan, spares mismatched PID, marks stale runs/messages interrupted, and emits run.interrupted', async () => {
    const dir = makeTempDir('ai-collab-db-crash-');
    const dbPath = path.join(dir, 'crash.db');
    const oldBootId = 'boot-crashed-001';
    const newBootId = 'boot-recovered-002';

    const db = new DbClient(dbPath);
    const repo = new Repository(db);
    const logger = createLogger('error', undefined, { stdoutWriter: () => {} });
    const eventBus = new ThreadEventBus(repo, { logger });

    // Spawn 2 real detached sleeping Node processes
    const orphanChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      detached: true,
      stdio: 'ignore',
    });
    const unrelatedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      detached: true,
      stdio: 'ignore',
    });

    try {
      const orphanPid = orphanChild.pid!;
      const unrelatedPid = unrelatedChild.pid!;
      expect(orphanPid).toBeGreaterThan(1);
      expect(unrelatedPid).toBeGreaterThan(1);
      expect(isPidAlive(orphanPid)).toBe(true);
      expect(isPidAlive(unrelatedPid)).toBe(true);

      // Seed crashed prior-boot state: thread, running run, running round, streaming message with partial text
      const thread = repo.createThread({ title: 'Interrupted Council Thread' });
      const { run } = repo.createRun({
        threadId: thread.id,
        mode: 'council',
        quality: 'fast',
        selectedAgents: ['claude', 'grok'],
        status: 'running',
        serverBootId: oldBootId,
      });
      const round = repo.createRound({
        runId: run.id,
        roundIndex: 1,
        roundKind: 'independent',
        status: 'running',
      });
      const streamingMsg = repo.createMessage({
        threadId: thread.id,
        runId: run.id,
        roundId: round.id,
        role: 'assistant',
        kind: 'reply',
        agentId: 'claude',
        content: 'Partial streamed answer preserved across crash.',
        status: 'streaming',
      });

      // Row 1: matching cmdBasename (`node`) -> MUST be reaped
      repo.registerProcess({
        pid: orphanPid,
        pgid: orphanPid,
        runId: run.id,
        messageId: streamingMsg.id,
        provider: 'claude',
        cmdBasename: path.basename(process.execPath),
        serverBootId: oldBootId,
        startedAt: Date.now() - 5000,
      });

      // Row 2: mismatched cmdBasename -> PID-reuse guard MUST spare this live PID!
      repo.registerProcess({
        pid: unrelatedPid,
        pgid: unrelatedPid,
        runId: run.id,
        messageId: null,
        provider: 'grok',
        cmdBasename: 'nonexistent-cli-xyz',
        serverBootId: oldBootId,
        startedAt: Date.now() - 4000,
      });

      // Execute boot crash reconciliation
      const report = await reconcileOnBoot(repo, eventBus, logger, newBootId);

      expect(report.bootId).toBe(newBootId);
      expect(report.inspectedProcesses).toBe(2);
      expect(report.clearedProcessRows).toBe(2);

      const orphanReport = report.reapedProcesses.find((r) => r.process.pid === orphanPid);
      const unrelatedReport = report.reapedProcesses.find((r) => r.process.pid === unrelatedPid);

      expect(orphanReport?.result.reaped).toBe(true);
      expect(unrelatedReport?.result.reaped).toBe(false);
      expect(unrelatedReport?.result.reason).toBe('pid_reused');

      // Verify OS process states directly
      expect(await waitForPidExit(orphanPid, 2500)).toBe(true);
      expect(isPidAlive(unrelatedPid)).toBe(true);

      // Verify active_processes table was cleared
      expect(repo.listProcesses()).toEqual([]);

      // Verify stale run, round, and streaming message became `interrupted` while preserving partial text
      const updatedRun = repo.getRun(run.id);
      expect(updatedRun?.status).toBe('interrupted');
      expect(updatedRun?.finishedAt).not.toBeNull();

      const updatedRound = repo.getRound(round.id);
      expect(updatedRound?.status).toBe('interrupted');

      const updatedMsg = repo.getMessage(streamingMsg.id);
      expect(updatedMsg?.status).toBe('interrupted');
      expect(updatedMsg?.content).toBe('Partial streamed answer preserved across crash.');

      // Verify `run.interrupted` event was appended to `run_events`
      const events = repo.getEventsAfter(thread.id, 0);
      const interruptedEvent = events.find((e) => e.type === 'run.interrupted');
      expect(interruptedEvent).toBeDefined();
      expect(interruptedEvent?.runId).toBe(run.id);
      expect(interruptedEvent?.payload).toMatchObject({
        runId: run.id,
        reason: 'server_restart',
        previousBootId: oldBootId,
        currentBootId: newBootId,
      });
    } finally {
      killQuietly(orphanChild);
      killQuietly(unrelatedChild);
      eventBus.dispose();
      db.close({ checkpointTruncate: true });
    }
  });
});
