import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { reapProcessGroup } from '../adapters/process-runner.js';
import type { DbClient } from '../db/client.js';
import { redactSecrets } from '../hooks/secret-guard.js';
import { startInBox } from '../sandbox/connection.js';
import { overStreams, startSession } from './json-rpc.js';
import { installedEntry, programDirs, programProblem, type ProgramConfig, type ProgramTarget } from './program-files.js';
import { ServiceError, type ConnectionKeys, type ConnectionRecord, type ServiceClient } from './types.js';

export interface ProgramDeps {
  config: ProgramConfig;
  db: DbClient;
  /** Of this start of the app, or of the command that opened the page on the Mac. */
  bootId: string;
  keys: { read(id: string): ConnectionKeys; scrub(id: string, text: string): string };
  /** How long a program goes on after its last call. */
  idleMs?: number;
}

const IDLE_MS = 5 * 60_000;
/** How long a program may take to end once its input is closed, and again after it was told to end. */
const END_GRACE_MS = 1_500;
const MAX_LAST_WORDS = 2_000;

/** Waits for `work`, but not longer than `limitMs`. */
async function within(work: Promise<void>, limitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, limitMs)))]);
  clearTimeout(timer);
}

export class RunningProgram {
  /** Fails when the program does not start or does not answer. */
  readonly session: Promise<ServiceClient>;
  private child: ChildProcess | null = null;
  private lastWords = '';
  private uses = 0;
  private idle: NodeJS.Timeout | null = null;
  private ending: Promise<void> | null = null;
  hasEnded = false;

  constructor(
    private readonly connection: ConnectionRecord,
    /** What it was started with. Another choice needs a new start. */
    readonly choice: string,
    private readonly deps: ProgramDeps,
  ) {
    this.session = this.start().catch(async (error: unknown) => {
      await this.end();
      throw error;
    });
    this.session.catch(() => {});
  }

  private async start(): Promise<ServiceClient> {
    const { connection, deps } = this;
    const target = connection.target as ProgramTarget;
    const problem = programProblem(target, deps.config);
    if (problem) throw new ServiceError('refused', problem);
    const variables = ownVariables(connection.name, target, deps.keys.read(connection.id));
    const { code, state } = programDirs(deps.config, connection.id);
    const entry = installedEntry(code, target.entry);
    if (!entry) throw new ServiceError('away', `${connection.name} is not installed on this Mac any more.`);
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    const child = await startInBox(
      { codeDir: code, stateDir: state, internet: target.internet, appDataDir: deps.config.dataDir, ...(target.folder ? { folder: target.folder } : {}) },
      [entry, ...target.args],
      variables,
    );
    const closed = this.watch(child, path.basename(target.entry));
    if (this.ending) {
      this.kill();
      throw new ServiceError('away', 'The program was ended.');
    }
    const way = overStreams({ toProgram: child.stdin!, fromProgram: child.stdout!, end: () => this.end() });
    try {
      const session = await startSession(way, new AbortController().signal);
      // What it reports from now on is for nobody here.
      child.stderr!.removeAllListeners('data').resume();
      return session;
    } catch (error) {
      await within(closed, END_GRACE_MS);
      const words = this.cleanWords();
      const isSilent = !(error instanceof ServiceError) || error.kind !== 'away' || !words;
      throw isSilent ? error : new ServiceError('away', `${connection.name} did not start: ${words}`);
    }
  }

  /** The promise is kept once the program has ended and everything it said was read. */
  private watch(child: ChildProcess, command: string): Promise<void> {
    this.child = child;
    if (child.pid !== undefined) noteStart(this.deps, this.connection.id, child.pid, command);
    child.stderr!.setEncoding('utf8').on('data', (text: string) => {
      this.lastWords = (this.lastWords + text).slice(-MAX_LAST_WORDS);
    });
    const over = (): void => {
      this.hasEnded = true;
      this.stopIdling();
      if (child.pid === undefined) return;
      killGroup(child.pid);
      noteEnd(this.deps, child.pid);
    };
    // An error of a program that did start is about a signal, not about its end.
    child.on('error', () => child.pid === undefined && over()).once('exit', over);
    // It cannot answer any more, also while it still runs.
    child.stdout!.once('close', () => void this.end());
    return new Promise((resolve) => child.once('close', () => resolve()));
  }

  /** Programs print what they like, their own keys included. */
  private cleanWords(): string {
    const words = redactSecrets(this.deps.keys.scrub(this.connection.id, this.lastWords)).redactedText;
    return words.replace(/[\p{C}\s]+/gu, ' ').trim().slice(-300);
  }

  /** Runs `work` with the program, which stays for a while afterwards: the next question often needs it again. */
  async use<T>(work: (session: ServiceClient) => Promise<T>): Promise<T> {
    this.uses += 1;
    this.stopIdling();
    try {
      return await work(await this.session);
    } finally {
      this.uses -= 1;
      if (this.uses === 0 && !this.hasEnded && !this.ending) {
        this.idle = setTimeout(() => void this.end(), this.deps.idleMs ?? IDLE_MS);
        this.idle.unref();
      }
    }
  }

  private stopIdling(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
  }

  get isEnding(): boolean {
    return this.ending !== null || this.hasEnded;
  }

  /** Closes its input, then asks it to end, then ends it, always with everything it started. */
  end(): Promise<void> {
    this.ending ??= this.endNow();
    return this.ending;
  }

  private async endNow(): Promise<void> {
    this.stopIdling();
    const { child } = this;
    if (!child?.pid || this.hasEnded) return;
    child.stdin!.end();
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    await within(gone, END_GRACE_MS);
    if (this.hasEnded) return;
    await reapProcessGroup(child.pid, child.pid, undefined, { killGraceMs: END_GRACE_MS });
    await gone;
  }

  /** When the app itself ends there is no time to ask. */
  kill(): void {
    if (this.child?.pid && !this.hasEnded) killGroup(this.child.pid);
  }
}

function ownVariables(name: string, target: ProgramTarget, keys: ConnectionKeys): Record<string, string> {
  return Object.fromEntries(
    target.variables.map((variable) => {
      const value = keys.variables?.[variable];
      if (!value) throw new ServiceError('sign_in', `${name} needs its key “${variable}” again on the Mac.`);
      return [variable, value];
    }),
  );
}

/** The group stays reserved as long as one of its members is alive, so this cannot hit another program. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Nothing of it is left.
  }
}

const runOf = (connectionId: string): string => `connection:${connectionId}`;

/** Programs stand in the same list as the agents' programs, so that the next start of the app ends what a crash left behind. */
function noteStart({ db, bootId }: ProgramDeps, connectionId: string, pid: number, command: string): void {
  try {
    db.run(
      `INSERT OR REPLACE INTO active_processes (pid, pgid, run_id, message_id, provider, cmd_basename, server_boot_id, started_at)
       VALUES (?, ?, ?, NULL, 'connection', ?, ?, ?)`,
      pid, pid, runOf(connectionId), command, bootId, Date.now(),
    );
  } catch {
    // The list is a help for after a crash. A program also ends by itself when its input closes.
  }
}

function noteEnd({ db }: ProgramDeps, pid: number): void {
  try {
    db.run('DELETE FROM active_processes WHERE pid = ?', pid);
  } catch {
    // The next start of the app looks at the row and finds nothing to end.
  }
}

const running = new Map<string, RunningProgram>();
let killsOnExit = false;

/** The program of a connection, started when it is not there or was started with another choice. */
export function programOf(connection: ConnectionRecord, deps: ProgramDeps): RunningProgram {
  const choice = JSON.stringify([connection.target, deps.keys.read(connection.id).variables ?? {}]);
  const known = running.get(connection.id);
  if (known && !known.isEnding && known.choice === choice) return known;
  void known?.end();
  if (!killsOnExit) {
    killsOnExit = true;
    process.once('exit', () => running.forEach((program) => program.kill()));
  }
  const fresh = new RunningProgram(connection, choice, deps);
  running.set(connection.id, fresh);
  return fresh;
}

/** Ends the program of one connection, also when another process of the app started it. */
export async function endProgram(id: string, db: DbClient): Promise<void> {
  const own = running.get(id);
  running.delete(id);
  await own?.end();
  const others = db.all<{ pid: number; pgid: number; cmd_basename: string }>(
    'SELECT pid, pgid, cmd_basename FROM active_processes WHERE run_id = ?',
    runOf(id),
  );
  for (const { pid, pgid, cmd_basename } of others) await reapProcessGroup(pid, pgid, cmd_basename, { killGraceMs: END_GRACE_MS });
}

/** For the end of the app. */
export async function stopPrograms(): Promise<void> {
  const all = [...running.values()];
  running.clear();
  await Promise.all(all.map((program) => program.end()));
}
