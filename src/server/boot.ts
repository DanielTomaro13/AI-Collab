import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { RunRecord, ThreadSSEEvent } from '../shared/types.js';
import {
  inspectPidCommand,
  reapProcessGroup,
  type ReapProcessResult,
} from './adapters/process-runner.js';
import type { CaffeinateMode } from './config.js';
import type { ActiveProcessRecord, Repository } from './db/repo.js';
import { completeSearch } from './db/search.js';
import type { Logger } from './logger.js';
import type { ThreadEventBus } from './orchestrator/event-bus.js';

export interface ReapedProcessReport {
  process: ActiveProcessRecord;
  result: ReapProcessResult;
}

export interface BootReconciliationResult {
  bootId: string;
  inspectedProcesses: number;
  reapedProcesses: ReapedProcessReport[];
  clearedProcessRows: number;
  interruptedRuns: RunRecord[];
  interruptedMessageIds: string[];
  appendedEvents: ThreadSSEEvent[];
}

export interface CaffeinateHandle {
  readonly child: ChildProcess;
  readonly mode: Exclude<CaffeinateMode, 'off'>;
  stop(): void;
}

/**
 * Crash & orphan recovery executed on boot BEFORE binding HTTP.
 *
 * 1. Inspects all `active_processes` from prior server boots and reaps each detached
 *    process group via `reapProcessGroup` (with `ps -o command=` PID-reuse verification).
 * 2. Clears prior-boot rows from `active_processes`.
 * 3. Atomically marks prior-boot non-terminal runs (`queued`, `running`, `waiting_steer`),
 *    their active rounds, and streaming messages as `interrupted` (preserving partial text)
 *    and appends a synthetic `run.interrupted` event to `run_events` for each run.
 */
export async function reconcileOnBoot(
  repo: Repository,
  eventBus: ThreadEventBus,
  logger: Logger,
  currentBootId: string,
): Promise<BootReconciliationResult> {
  const priorProcesses = repo.listPriorBootProcesses(currentBootId);
  const reapedProcesses: ReapedProcessReport[] = [];

  for (const proc of priorProcesses) {
    const result = await reapProcessGroup(proc.pid, proc.pgid, proc.cmdBasename);
    reapedProcesses.push({ process: proc, result });

    if (result.reaped) {
      logger.warn('boot_reaped_orphan_process', {
        pid: proc.pid,
        pgid: proc.pgid,
        provider: proc.provider,
        runId: proc.runId,
        cmdBasename: proc.cmdBasename,
        reason: result.reason,
        escalatedToSigkill: result.escalatedToSigkill,
      });
    } else if (result.reason === 'pid_reused') {
      logger.info('boot_skipped_reused_pid', {
        pid: proc.pid,
        expectedBasename: proc.cmdBasename,
        provider: proc.provider,
        runId: proc.runId,
      });
    }
  }

  const clearedProcessRows = repo.clearPriorBootProcesses(currentBootId);
  const reconciled = repo.reconcileStaleRunsOnBoot(currentBootId);
  completeSearch(repo.db);

  // Flush event bus to ensure no stale in-memory state remains
  eventBus.flush();

  if (priorProcesses.length > 0 || reconciled.interruptedRuns.length > 0) {
    logger.info('boot_reconciliation_complete', {
      bootId: currentBootId,
      inspectedProcesses: priorProcesses.length,
      reapedCount: reapedProcesses.filter((r) => r.result.reaped).length,
      clearedProcessRows,
      interruptedRuns: reconciled.interruptedRuns.length,
      interruptedMessages: reconciled.interruptedMessageIds.length,
      appendedEvents: reconciled.appendedEvents.length,
    });
  }

  return {
    bootId: currentBootId,
    inspectedProcesses: priorProcesses.length,
    reapedProcesses,
    clearedProcessRows,
    interruptedRuns: reconciled.interruptedRuns,
    interruptedMessageIds: reconciled.interruptedMessageIds,
    appendedEvents: reconciled.appendedEvents,
  };
}

// =============================================================================
// Single-Instance PID Lock
// =============================================================================

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/** The server, or a command that writes to its data or to project folders while no server runs. */
const SERVER_ENTRY_RE = /(?:^|[\s/])(?:src\/server\/index|scripts\/(?:projects|restore-db))\.(?:js|ts)(?:\s|$)/;

/**
 * The PID of the AI-Collab program that holds the lock file, or null when none is running. After a
 * power loss the lock stays behind and its PID can by now belong to any other program.
 */
export async function findRunningServer(lockPath: string): Promise<number | null> {
  let pid: number;
  try {
    pid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
  } catch {
    return null;
  }
  if (pid === process.pid || !isProcessAlive(pid)) return null;

  const inspection = await inspectPidCommand(pid);
  if (inspection.status === 'not_found') return null;
  const isServer = inspection.status !== 'ok' || SERVER_ENTRY_RE.test(inspection.command);
  return isServer ? pid : null;
}

/** Puts the finished file `from` where the lock belongs. False when there is a lock already. */
function placeLock(from: string, lock: string): boolean {
  const taken = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'EEXIST';
  try {
    fs.linkSync(from, lock);
    return true;
  } catch (err) {
    if (taken(err)) return false;
  }
  // A disk without hard links.
  try {
    fs.copyFileSync(from, lock, fs.constants.COPYFILE_EXCL);
    return true;
  } catch (err) {
    if (taken(err)) return false;
    throw err;
  }
}

/**
 * Acquires a single-instance PID lock file (`0600`) at `lockPath`.
 * Replaces a lock file whose server is gone, also when its PID now belongs to another program, and
 * refuses startup if another live server holds the lock. Of several programs that start at the same
 * moment only one gets it.
 */
export async function acquirePidLock(lockPath: string): Promise<void> {
  const resolved = path.resolve(lockPath);
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(parentDir, 0o700);
  } catch {
    // Best-effort
  }

  const own = `${resolved}.${process.pid}`;
  const leftover = `${own}.old`;
  try {
    // Written before it gets its name: a lock without a PID would look like one that nobody holds.
    fs.rmSync(own, { force: true });
    fs.writeFileSync(own, `${process.pid}\n`, { mode: 0o600 });
    if (placeLock(own, resolved)) return;

    const readLock = (file: string): string | null => {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return null;
      }
    };
    const found = readLock(resolved);
    const runningPid = await findRunningServer(resolved);
    if (runningPid !== null) {
      throw new Error(
        `Another AI-Collab server is already running for this data folder (PID ${runningPid}). Stop it first.`,
      );
    }

    // Nobody holds it any more. Another program may find that out at the same time and be faster, so
    // what is taken away here has to be the lock that was looked at.
    try {
      fs.renameSync(resolved, leftover);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const removed = readLock(leftover);
    if (removed !== null && removed !== found) placeLock(leftover, resolved);
    if (!placeLock(own, resolved)) {
      throw new Error('Another AI-Collab server has just started for this data folder. Stop it first.');
    }
  } finally {
    for (const file of [own, leftover]) fs.rmSync(file, { force: true });
  }
}

/**
 * Releases the PID lock file only if it is owned by the current process (`process.pid`).
 */
export function releasePidLock(lockPath: string): void {
  const resolved = path.resolve(lockPath);
  try {
    if (!fs.existsSync(resolved)) return;
    const raw = fs.readFileSync(resolved, 'utf8').trim();
    const ownerPid = Number.parseInt(raw, 10);
    if (ownerPid === process.pid) {
      fs.unlinkSync(resolved);
    }
  } catch {
    // Best-effort cleanup during shutdown
  }
}

// =============================================================================
// Signal-Safe macOS `caffeinate` Child
// =============================================================================

const CAFFEINATE_BIN = '/usr/bin/caffeinate';

/**
 * Spawns `/usr/bin/caffeinate` bound to `process.pid` (`-w <pid>`) on macOS so
 * `SIGTERM` is received directly by Node (never swallowed by a wrapper) and
 * `caffeinate` exits automatically if Node terminates unexpectedly.
 *
 * - `'ac'` -> `-s -w <pid>` (prevent system sleep while on AC power)
 * - `'always'` -> `-i -w <pid>` (prevent idle sleep)
 * - `'off'` -> disabled
 */
export function spawnCaffeinate(
  mode: CaffeinateMode,
  logger: Logger,
): CaffeinateHandle | null {
  if (mode === 'off' || process.platform !== 'darwin') {
    return null;
  }

  if (!fs.existsSync(CAFFEINATE_BIN)) {
    logger.debug('caffeinate_binary_missing', { path: CAFFEINATE_BIN });
    return null;
  }

  const flag = mode === 'always' ? '-i' : '-s';
  const args = [flag, '-w', String(process.pid)];

  try {
    const child = spawn(CAFFEINATE_BIN, args, {
      shell: false,
      detached: false,
      stdio: 'ignore',
      env: { PATH: '/usr/bin:/bin' },
    });

    child.unref();

    child.on('error', (err) => {
      logger.warn('caffeinate_spawn_error', {
        mode,
        error: err.message,
      });
    });

    logger.info('caffeinate_started', {
      mode,
      pid: child.pid ?? null,
      watchPid: process.pid,
    });

    let stopped = false;
    return {
      child,
      mode,
      stop(): void {
        if (stopped) return;
        stopped = true;
        try {
          if (child.pid && !child.killed) {
            child.kill('SIGTERM');
          }
        } catch {
          // Ignore if already exited
        }
      },
    };
  } catch (err) {
    logger.warn('caffeinate_failed', {
      mode,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
