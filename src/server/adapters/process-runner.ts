import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ProviderId } from '../../shared/types.js';
import type { ProcessLifecycleCallbacks } from './types.js';

export const DEFAULT_MAX_STDOUT_BYTES = 2 * 1024 * 1024; // 2 MB
export const DEFAULT_MAX_STDERR_BYTES = 64 * 1024; // 64 KB
export const DEFAULT_KILL_GRACE_MS = 3_000;
/** How long output may still arrive once the program itself has ended. */
const DRAIN_AFTER_EXIT_MS = 1_500;
/** How long helpers get between being asked to stop and being killed. */
const HELPER_KILL_GRACE_MS = 1_000;
/** While a tool is at work the time that is left does not shrink, so the limits are looked at this seldom. */
const MIN_LOOK_MS = 100;
export const DEFAULT_FALLBACK_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';

const ALLOWLISTED_BASE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR'] as const;

export type ProcessTerminationReason =
  | 'completed'
  | 'aborted'
  | 'wall_timeout'
  | 'stall_timeout'
  | 'stdout_cap'
  | 'spawn_error';

export type ProcessStreamEvent =
  | { type: 'line'; line: string }
  | {
      type: 'exit';
      code: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
      durationMs: number;
      stdoutBytes: number;
      terminationReason: ProcessTerminationReason;
      spawnErrorCode?: string;
      spawnErrorMessage?: string;
    };

/** The waiting of a whole turn so far. It may have begun before the program that is running now. */
export interface TurnClocks {
  /** With at least one tool at work. The limit on silence does not count it. */
  heldMs(): number;
  /** The part of it that waited for the owner. The limit on the whole answer does not count that. */
  ownerMs(): number;
}

export interface RunNdjsonProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  prompt: string;
  /** For programs that exit when stdin closes. Leaving the loop over the events ends them. */
  keepStdinOpen?: boolean;
  runId: string;
  messageId?: string;
  provider: ProviderId;
  /** Basename stored in `active_processes` for PID-reuse verification (defaults to `path.basename(command)`). */
  cmdBasename?: string;
  extraEnv?: Record<string, string | undefined>;
  wallTimeoutMs: number;
  stallTimeoutMs: number;
  clocks?: TurnClocks;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  lifecycle?: ProcessLifecycleCallbacks;
}

export type InspectPidCommandResult =
  | { status: 'ok'; command: string }
  | { status: 'not_found' }
  | { status: 'inspection_failed'; error: string };

export interface ReapProcessResult {
  pid?: number;
  pgid?: number;
  action?: 'reaped' | 'skipped';
  reaped: boolean;
  reason:
    | 'not_running'
    | 'pid_reused'
    | 'inspection_failed'
    | 'terminated'
    | 'killed'
    | 'error';
  escalatedToSigkill: boolean;
  observedCommand?: string;
  error?: string;
}

export interface CliProbeResult {
  found: boolean;
  resolvedPath?: string;
  /** The first line the program printed. */
  version?: string;
  /** Everything it printed, up to a limit. */
  output?: string;
  /** Null when it was ended by a signal. */
  exitCode?: number | null;
  error?: string;
}

/**
 * Builds a minimal, scrubbed environment for child CLI processes.
 * Only picks `PATH`, `HOME`, `USER`, `LANG`, `TMPDIR` from `baseEnv` plus explicit
 * adapter-only `extraEnv` keys. NEVER spreads `process.env`.
 */
export function buildScrubbedEnv(
  extraEnv?: Record<string, string | undefined>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const key of ALLOWLISTED_BASE_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }

  if (!env.PATH) {
    env.PATH = DEFAULT_FALLBACK_PATH;
  }
  if (!env.HOME) {
    env.HOME = os.homedir();
  }
  if (!env.TMPDIR) {
    env.TMPDIR = os.tmpdir();
  }
  if (!env.LANG) {
    env.LANG = 'en_US.UTF-8';
  }

  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (typeof val === 'string' && val.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        env[key] = val;
      }
    }
  }

  return env;
}

/**
 * Resolves a binary name on `PATH` (or validates an explicit file path) without invoking a shell.
 */
export function resolveBinaryOnPath(
  binName: string,
  pathEnv: string = process.env.PATH ?? DEFAULT_FALLBACK_PATH,
): string | null {
  const trimmed = binName.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;

  const isExecutableFile = (candidate: string): boolean => {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) return false;
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (trimmed.includes(path.sep) || trimmed.includes('/')) {
    const abs = path.resolve(trimmed);
    return isExecutableFile(abs) ? abs : null;
  }

  const dirs = pathEnv.split(path.delimiter).filter((d) => d.length > 0);
  // Also include standard macOS Homebrew/local paths as fallback in launchd environments
  for (const fallback of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']) {
    if (!dirs.includes(fallback)) {
      dirs.push(fallback);
    }
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, trimmed);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Bounded UTF-8 stderr ring buffer retaining the most recent `maxBytes` bytes.
 */
class StderrRingBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(1024, maxBytes);
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;

    if (chunk.length >= this.maxBytes) {
      this.chunks = [chunk.subarray(chunk.length - this.maxBytes)];
      this.totalBytes = this.maxBytes;
      return;
    }

    this.chunks.push(chunk);
    this.totalBytes += chunk.length;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const excess = this.totalBytes - this.maxBytes;
      const head = this.chunks[0];
      if (!head) break;
      if (head.length <= excess) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.totalBytes -= excess;
      }
    }
  }

  toString(): string {
    if (this.chunks.length === 0) return '';
    return Buffer.concat(this.chunks, this.totalBytes).toString('utf8');
  }
}

/**
 * Sends a signal to an entire detached process group (`-pgid`), falling back
 * to the single child PID if process-group signaling fails.
 */
function signalProcessGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Signals a group whose first process has ended. Never the bare PID: that may already belong to
 * another program, while the group id stays reserved for as long as a member is alive.
 */
function signalGroupOnly(pgid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

const groupsBeingStopped = new Set<number>();
let killsGroupsOnExit = false;

/** Ends helpers a program left behind, which would otherwise keep running without anyone knowing. */
function stopHelpers(pgid: number | undefined): void {
  if (pgid === undefined || pgid <= 1 || groupsBeingStopped.has(pgid)) return;
  if (!signalGroupOnly(pgid, 'SIGTERM')) return;

  groupsBeingStopped.add(pgid);
  if (!killsGroupsOnExit) {
    killsGroupsOnExit = true;
    // The server may stop before the grace period is over.
    process.once('exit', () => {
      for (const group of groupsBeingStopped) signalGroupOnly(group, 'SIGKILL');
    });
  }
  const deadline = Date.now() + HELPER_KILL_GRACE_MS;
  const timer = setInterval(() => {
    const alive = signalGroupOnly(pgid, 0);
    if (alive && Date.now() < deadline) return;
    if (alive) signalGroupOnly(pgid, 'SIGKILL');
    clearInterval(timer);
    groupsBeingStopped.delete(pgid);
  }, 100);
  timer.unref();
}

/**
 * Spawns a detached CLI subprocess with `shell: false`, minimal allowlisted env,
 * stdin prompt delivery, UTF-8 `StringDecoder` NDJSON line framing, 2 MB stdout cap,
 * 64 KB stderr ring buffer, dual wall-clock & stall timeouts, lifecycle callbacks,
 * and PID-reuse-safe `-pgid` SIGTERM -> 3s SIGKILL escalation. The turn is over when the program
 * ends: helpers it started are stopped, and cannot hold up the answer by keeping its output open.
 */
export async function* runNdjsonProcess(
  opts: RunNdjsonProcessOptions,
): AsyncGenerator<ProcessStreamEvent, void, void> {
  const startedAt = Date.now();
  const maxStdoutBytes = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = opts.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  if (opts.signal?.aborted) {
    yield {
      type: 'exit',
      code: null,
      signal: null,
      stderr: '',
      durationMs: 0,
      stdoutBytes: 0,
      terminationReason: 'aborted',
    };
    return;
  }

  const scrubbedEnv = buildScrubbedEnv(opts.extraEnv);
  const child = spawn(opts.command, opts.args, {
    shell: false,
    detached: true,
    cwd: opts.cwd,
    env: scrubbedEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const spawnedPid = child.pid;
  let unregistered = false;
  const unregisterOnce = (): void => {
    if (unregistered || spawnedPid === undefined) return;
    unregistered = true;
    try {
      opts.lifecycle?.onExit?.(spawnedPid);
    } catch {
      // Never let lifecycle callback errors disrupt teardown.
    }
  };

  if (spawnedPid !== undefined) {
    try {
      opts.lifecycle?.onSpawn?.({
        pid: spawnedPid,
        pgid: spawnedPid,
        runId: opts.runId,
        ...(opts.messageId ? { messageId: opts.messageId } : {}),
        provider: opts.provider,
        cmdBasename: opts.cmdBasename ?? path.basename(opts.command),
      });
    } catch {
      // Best-effort registration; continue teardown-safely.
    }
  }

  const queue: ProcessStreamEvent[] = [];
  let notify: (() => void) | null = null;
  let streamEnded = false;

  const pushEvent = (ev: ProcessStreamEvent): void => {
    queue.push(ev);
    if (notify) {
      const wake = notify;
      notify = null;
      wake();
    }
  };

  const decoder = new StringDecoder('utf8');
  let lineBuffer = '';
  let stdoutBytes = 0;
  const stderrRing = new StderrRingBuffer(maxStderrBytes);

  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let terminating = false;
  let terminationReason: ProcessTerminationReason = 'completed';
  let spawnErrorCode: string | undefined;
  let spawnErrorMessage: string | undefined;

  let wallTimer: ReturnType<typeof setTimeout> | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let lookTimer: ReturnType<typeof setTimeout> | null = null;

  const clearAllTimers = (): void => {
    for (const timer of [wallTimer, stallTimer, sigkillTimer, drainTimer, lookTimer]) {
      if (timer !== null) clearTimeout(timer);
    }
    wallTimer = stallTimer = sigkillTimer = drainTimer = lookTimer = null;
  };

  const terminateGroup = (reason: ProcessTerminationReason): void => {
    if (terminating) return;
    terminating = true;
    if (terminationReason === 'completed') {
      terminationReason = reason;
    }
    if (exited) {
      finalize(exitCode, exitSignal);
      return;
    }

    signalProcessGroup(child, 'SIGTERM');

    // Escalate to SIGKILL after grace period, canceled immediately on `exit` (PID-reuse protection).
    sigkillTimer = setTimeout(() => {
      sigkillTimer = null;
      if (!exited) {
        signalProcessGroup(child, 'SIGKILL');
      }
    }, killGraceMs);
    sigkillTimer.unref();
  };

  const { clocks } = opts;
  const ownerAtStart = clocks?.ownerMs() ?? 0;
  /** Like a timer, it does not mind when the time of day is set. */
  const beganAt = performance.now();
  let lastOutput = { at: beganAt, heldMs: clocks?.heldMs() ?? 0 };

  /** Both limits in one, for a turn with tools: a timer that was set once would count the waiting too. */
  const lookAtLimits = (turn: TurnClocks): void => {
    const now = performance.now();
    const left = (limitMs: number, spentMs: number) => (limitMs > 0 ? limitMs - spentMs : Infinity);
    const wallLeft = left(opts.wallTimeoutMs, now - beganAt - (turn.ownerMs() - ownerAtStart));
    const stallLeft = left(opts.stallTimeoutMs, now - lastOutput.at - (turn.heldMs() - lastOutput.heldMs));
    if (wallLeft <= 0) return terminateGroup('wall_timeout');
    if (stallLeft <= 0) return terminateGroup('stall_timeout');
    const next = Math.min(wallLeft, stallLeft);
    if (next === Infinity) return;
    lookTimer = setTimeout(() => lookAtLimits(turn), Math.max(MIN_LOOK_MS, next));
    lookTimer.unref();
  };

  const armStallTimer = (): void => {
    if (clocks) {
      lastOutput = { at: performance.now(), heldMs: clocks.heldMs() };
      return;
    }
    if (exited || terminating || opts.stallTimeoutMs <= 0) return;
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
    }
    stallTimer = setTimeout(() => {
      stallTimer = null;
      terminateGroup('stall_timeout');
    }, opts.stallTimeoutMs);
    stallTimer.unref();
  };

  if (clocks) {
    lookAtLimits(clocks);
  } else if (opts.wallTimeoutMs > 0) {
    wallTimer = setTimeout(() => {
      wallTimer = null;
      terminateGroup('wall_timeout');
    }, opts.wallTimeoutMs);
    wallTimer.unref();
  }
  armStallTimer();

  const onAbort = (): void => {
    terminateGroup('aborted');
  };
  if (opts.signal) {
    opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  const flushLines = (flushRemaining: boolean): void => {
    let idx = lineBuffer.indexOf('\n');
    while (idx !== -1) {
      let line = lineBuffer.slice(0, idx);
      lineBuffer = lineBuffer.slice(idx + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        pushEvent({ type: 'line', line });
      }
      idx = lineBuffer.indexOf('\n');
    }

    if (flushRemaining) {
      const tail = decoder.end();
      if (tail.length > 0) {
        lineBuffer += tail;
      }
      const trimmedTail = lineBuffer.replace(/\r$/, '');
      lineBuffer = '';
      if (trimmedTail.length > 0) {
        pushEvent({ type: 'line', line: trimmedTail });
      }
    }
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    if (terminating) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxStdoutBytes) {
      terminateGroup('stdout_cap');
      return;
    }
    armStallTimer();
    lineBuffer += decoder.write(chunk);
    flushLines(false);
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrRing.push(chunk);
    armStallTimer();
  });

  // Deliver prompt strictly via stdin (never argv), guarding against early-exit EPIPE.
  if (child.stdin) {
    child.stdin.on('error', () => {
      // Ignore EPIPE / ERR_STREAM_DESTROYED when a child exits before reading stdin.
    });
    if (opts.keepStdinOpen) child.stdin.write(opts.prompt, 'utf8');
    else child.stdin.end(opts.prompt, 'utf8');
  }

  const finalize = (code: number | null, sig: NodeJS.Signals | null): void => {
    if (streamEnded) return;
    streamEnded = true;
    clearAllTimers();
    unregisterOnce();
    if (opts.signal) {
      opts.signal.removeEventListener('abort', onAbort);
    }
    if (terminationReason !== 'stdout_cap') {
      flushLines(true);
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    stopHelpers(spawnedPid);
    pushEvent({
      type: 'exit',
      code,
      signal: sig,
      stderr: stderrRing.toString(),
      durationMs: Date.now() - startedAt,
      stdoutBytes,
      terminationReason,
      ...(spawnErrorCode ? { spawnErrorCode } : {}),
      ...(spawnErrorMessage ? { spawnErrorMessage } : {}),
    });
  };

  child.on('exit', (code, sig) => {
    exited = true;
    exitCode = code;
    exitSignal = sig;
    // CRITICAL: Cancel SIGKILL timer immediately on exit to protect against PID reuse. The time
    // limits end here too: they must not turn a finished answer into a failed one.
    clearAllTimers();
    unregisterOnce();
    if (streamEnded) return;
    drainTimer = setTimeout(
      // One more turn of the event loop first, so that output which is already here is read.
      () => setImmediate(() => finalize(code, sig)),
      terminating ? 0 : DRAIN_AFTER_EXIT_MS,
    );
  });

  child.on('error', (err: NodeJS.ErrnoException) => {
    exited = true;
    clearAllTimers();
    terminationReason = 'spawn_error';
    spawnErrorCode = err.code ?? 'SPAWN_ERROR';
    spawnErrorMessage = err.message;
    finalize(null, null);
  });

  child.on('close', (code, sig) => {
    exited = true;
    finalize(code, sig);
  });

  try {
    while (true) {
      if (queue.length === 0) {
        if (streamEnded) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
        continue;
      }

      const event = queue.shift();
      if (!event) continue;
      yield event;
      if (event.type === 'exit') {
        break;
      }
    }
  } finally {
    if (opts.signal) {
      opts.signal.removeEventListener('abort', onAbort);
    }
    terminateGroup('aborted');
  }
}

/**
 * Checks whether a PID currently exists (returns false on ESRCH, true on success or EPERM).
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Reads the command line for `pid` via `ps -o command= -p <pid>` without invoking a shell.
 * Returns a discriminated result so `EPERM` or spawn failures in sandboxed environments
 * never throw synchronously or get misclassified as `'not_found'`.
 */
export async function inspectPidCommand(pid: number): Promise<InspectPidCommandResult> {
  // Prefer /proc on Linux so long sandbox-exec command lines are never truncated.
  const procCmdline = `/proc/${pid}/cmdline`;
  try {
    if (fs.existsSync(procCmdline)) {
      const raw = fs.readFileSync(procCmdline);
      if (raw.length > 0) {
        const command = raw.toString('utf8').replace(/\0/g, ' ').trim();
        if (command.length > 0) {
          return { status: 'ok', command };
        }
      }
    }
  } catch {
    // Fall through to `ps` (macOS has no /proc).
  }

  const psBin = fs.existsSync('/bin/ps') ? '/bin/ps' : 'ps';
  return new Promise<InspectPidCommandResult>((resolve) => {
    let settled = false;
    let out = '';
    let errOut = '';
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (val: InspectPidCommandResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(val);
    };

    let child: ChildProcess;
    try {
      // `-ww` disables `ps` column truncation so wrapped sandbox-exec argv stays intact.
      child = spawn(psBin, ['-ww', '-o', 'command=', '-p', String(pid)], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/bin:/usr/bin' },
      });
    } catch (err) {
      finish({
        status: 'inspection_failed',
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      finish({ status: 'inspection_failed', error: 'Timed out inspecting PID command' });
    }, 2000);
    timer.unref();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (out.length < 65_536) {
        out += chunk;
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (errOut.length < 2048) {
        errOut += chunk;
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({
        status: 'inspection_failed',
        error: err.message || err.code || 'ps spawn error',
      });
    });

    child.on('close', (code, signal) => {
      if (signal) {
        finish({
          status: 'inspection_failed',
          error: `ps terminated by signal ${signal}`,
        });
        return;
      }
      if (code === 0) {
        const trimmed = out.trim();
        finish(trimmed.length > 0 ? { status: 'ok', command: trimmed } : { status: 'not_found' });
        return;
      }
      const trimmedErr = errOut.trim();
      if (trimmedErr.length > 0 || code !== 1) {
        finish({
          status: 'inspection_failed',
          error: trimmedErr || `ps exited with code ${code ?? 'null'}`,
        });
        return;
      }
      finish({ status: 'not_found' });
    });
  });
}

function commandMatchesExpectedBasename(observedCommand: string, expectedBasename: string): boolean {
  const cleanExpected = path.basename(expectedBasename).toLowerCase();
  if (!cleanExpected) return true;

  const tokens = observedCommand.split(/\s+/).filter((t) => t.length > 0);
  for (const token of tokens) {
    const base = path.basename(token).toLowerCase();
    if (base === cleanExpected) {
      return true;
    }
  }

  // Seatbelt wraps the real CLI as `/usr/bin/sandbox-exec -f ... -- <cli> ...`.
  // Older `ps` implementations truncate long command lines before the inner binary,
  // so a registered CLI basename must still match a live sandbox-exec wrapper.
  const executable = tokens[0] ? path.basename(tokens[0]).toLowerCase() : '';
  if (executable === 'sandbox-exec' || observedCommand.toLowerCase().includes('sandbox-exec')) {
    if (cleanExpected === 'sandbox-exec') {
      return true;
    }
    const looksTruncated =
      observedCommand.length >= 4096 ||
      (!observedCommand.includes(' -- ') && !observedCommand.includes(`/${cleanExpected}`));
    if (looksTruncated) {
      return true;
    }
  }
  return false;
}

/**
 * Safely reaps an orphaned process group during crash recovery (`reconcileOnBoot()`).
 * Verifies the live process command via `ps -o command= -p <pid>` against `expectedBasename`
 * before signaling to prevent killing an unrelated process after PID reuse.
 */
export async function reapProcessGroup(
  pid: number,
  pgid: number,
  expectedBasename?: string,
  opts: { killGraceMs?: number } = {},
): Promise<ReapProcessResult> {
  if (!Number.isInteger(pid) || pid <= 1) {
    return {
      pid,
      pgid,
      action: 'skipped',
      reaped: false,
      reason: 'not_running',
      escalatedToSigkill: false,
    };
  }

  if (!isPidAlive(pid)) {
    return {
      pid,
      pgid,
      action: 'skipped',
      reaped: false,
      reason: 'not_running',
      escalatedToSigkill: false,
    };
  }

  let observedCommand: string | undefined;
  if (expectedBasename && expectedBasename.trim().length > 0) {
    const inspection = await inspectPidCommand(pid);
    if (inspection.status === 'not_found') {
      return {
        pid,
        pgid,
        action: 'skipped',
        reaped: false,
        reason: 'not_running',
        escalatedToSigkill: false,
      };
    }
    if (inspection.status === 'inspection_failed') {
      return {
        pid,
        pgid,
        action: 'skipped',
        reaped: false,
        reason: 'inspection_failed',
        escalatedToSigkill: false,
        error: inspection.error,
      };
    }
    observedCommand = inspection.command;
    if (!commandMatchesExpectedBasename(inspection.command, expectedBasename)) {
      return {
        pid,
        pgid,
        action: 'skipped',
        reaped: false,
        reason: 'pid_reused',
        escalatedToSigkill: false,
        observedCommand: inspection.command,
      };
    }
  }

  const targetPgid = Number.isInteger(pgid) && pgid > 1 ? pgid : pid;
  const sendSig = (sig: NodeJS.Signals): boolean => {
    try {
      process.kill(-targetPgid, sig);
      return true;
    } catch {
      try {
        process.kill(pid, sig);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code !== 'ESRCH';
      }
    }
  };

  const sentTerm = sendSig('SIGTERM');
  if (!sentTerm) {
    return {
      pid,
      pgid,
      action: 'skipped',
      reaped: false,
      reason: 'not_running',
      escalatedToSigkill: false,
      ...(observedCommand ? { observedCommand } : {}),
    };
  }

  const graceMs = Math.max(100, opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
  const deadline = Date.now() + graceMs;

  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      if (targetPgid === pid) stopHelpers(pid);
      return {
        pid,
        pgid,
        action: 'reaped',
        reaped: true,
        reason: 'terminated',
        escalatedToSigkill: false,
        ...(observedCommand ? { observedCommand } : {}),
      };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 75));
  }

  if (!isPidAlive(pid)) {
    return {
      pid,
      pgid,
      action: 'reaped',
      reaped: true,
      reason: 'terminated',
      escalatedToSigkill: false,
      ...(observedCommand ? { observedCommand } : {}),
    };
  }

  // Re-verify basename right before SIGKILL escalation if expectedBasename was specified.
  if (expectedBasename && expectedBasename.trim().length > 0) {
    const inspectionBeforeKill = await inspectPidCommand(pid);
    if (inspectionBeforeKill.status === 'not_found') {
      return {
        pid,
        pgid,
        action: 'reaped',
        reaped: true,
        reason: 'terminated',
        escalatedToSigkill: false,
        ...(observedCommand ? { observedCommand } : {}),
      };
    }
    if (inspectionBeforeKill.status === 'inspection_failed') {
      return {
        pid,
        pgid,
        action: 'skipped',
        reaped: false,
        reason: 'inspection_failed',
        escalatedToSigkill: false,
        ...(observedCommand ? { observedCommand } : {}),
        error: inspectionBeforeKill.error,
      };
    }
    if (!commandMatchesExpectedBasename(inspectionBeforeKill.command, expectedBasename)) {
      return {
        pid,
        pgid,
        action: 'skipped',
        reaped: false,
        reason: 'pid_reused',
        escalatedToSigkill: false,
        observedCommand: inspectionBeforeKill.command,
      };
    }
  }

  sendSig('SIGKILL');
  return {
    pid,
    pgid,
    action: 'reaped',
    reaped: true,
    reason: 'killed',
    escalatedToSigkill: true,
    ...(observedCommand ? { observedCommand } : {}),
  };
}

export interface ShortCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

/** Runs a quick question to a CLI, such as its version. Never waits longer than `timeoutMs`. */
export function runShortCommand(
  file: string,
  args: string[],
  opts: { env: Record<string, string>; timeoutMs: number; maxChars?: number },
): Promise<ShortCommandResult> {
  const maxChars = opts.maxChars ?? 8_192;
  return new Promise<ShortCommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn(file, args, {
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: opts.env,
    });

    const finish = (result: Partial<ShortCommandResult>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer !== null) clearTimeout(drainTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      stopHelpers(child.pid);
      resolve({ code: null, stdout, stderr, timedOut: false, ...result });
    };

    const timer = setTimeout(() => finish({ timedOut: true }), opts.timeoutMs);
    timer.unref();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < maxChars) stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < maxChars) stderr += chunk;
    });

    child.on('error', (err) => finish({ spawnError: err.message }));
    child.on('exit', (code) => {
      if (settled) return;
      drainTimer = setTimeout(() => setImmediate(() => finish({ code })), 250);
    });
    child.on('close', (code) => finish({ code }));
  });
}

/**
 * Non-destructive `--version` CLI binary probe using a minimal scrubbed environment.
 */
export async function probeCliBinary(
  binName: string,
  opts: {
    timeoutMs?: number;
    extraEnv?: Record<string, string>;
    args?: string[];
    maxChars?: number;
  } = {},
): Promise<CliProbeResult> {
  const env = buildScrubbedEnv(opts.extraEnv);
  const resolvedPath = resolveBinaryOnPath(binName, env.PATH);
  if (!resolvedPath) {
    return {
      found: false,
      error: `Binary "${binName}" not found on PATH`,
    };
  }

  const timeoutMs = opts.timeoutMs ?? 5_000;
  const result = await runShortCommand(resolvedPath, opts.args ?? ['--version'], {
    env,
    timeoutMs,
    ...(opts.maxChars ? { maxChars: opts.maxChars } : {}),
  });
  if (result.spawnError) return { found: false, resolvedPath, error: result.spawnError };
  if (result.timedOut) {
    return { found: true, resolvedPath, error: `Version probe timed out after ${timeoutMs}ms` };
  }

  const version = (result.stdout || result.stderr)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return {
    found: true,
    resolvedPath,
    output: `${result.stdout}\n${result.stderr}`,
    exitCode: result.code,
    ...(version ? { version } : {}),
    ...(result.code === 0 ? {} : { error: `Probe exited with code ${result.code ?? 'null'}` }),
  };
}
