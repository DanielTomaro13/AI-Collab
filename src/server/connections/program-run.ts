import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { reapProcessGroup } from '../adapters/process-runner.js';
import type { DbClient } from '../db/client.js';
import { redactSecrets } from '../hooks/secret-guard.js';
import { startInBox } from '../sandbox/connection.js';
import { overStreams, startSession, type ServiceLimits } from './json-rpc.js';
import {
  asOneLine, inPlainWords, installedEntry, programDirs, programProblem, type ProgramConfig, type ProgramTarget,
} from './program-files.js';
import { ServiceError, type ConnectionKeys, type ConnectionRecord, type ServiceClient } from './types.js';

export interface ProgramDeps {
  config: ProgramConfig;
  db: DbClient;
  /** Of this start of the app, or of the command that opened the page on the Mac. */
  bootId: string;
  keys: { read(id: string): ConnectionKeys; scrub(id: string, text: string): string };
  /** How long a program goes on after its last call. */
  idleMs?: number;
  limits?: ServiceLimits;
}

const IDLE_MS = 5 * 60_000;
/** How often a program that nobody uses looks whether its connection was switched off. The page on the Mac does that from a process of its own. */
const LOOK_MS = 1_000;
/** How long a program may take to end once its input is closed, and again after it was told to end. */
const END_GRACE_MS = 1_500;
/** Enough for the longest key. Of one that was cut in two the rest would not be found. */
const MAX_LAST_WORDS = 64 * 1024;

/** Waits for `work`, but not longer than `limitMs`. */
async function within(work: Promise<void>, limitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, limitMs)))]);
  clearTimeout(timer);
}

export class RunningProgram {
  /** Fails when the program does not start or does not answer. */
  readonly session: Promise<ServiceClient>;
  private readonly launched: Promise<ChildProcess>;
  private lastWords = '';
  private uses = 0;
  private isStuck = false;
  private idle: NodeJS.Timeout | null = null;
  private ending: Promise<void> | null = null;
  private hasEnded = false;

  constructor(
    readonly connection: ConnectionRecord,
    /** What it was started with. Another choice needs a new start. */
    readonly choice: string,
    private readonly deps: ProgramDeps,
    /** The end of the one before it. Both write in the same folder. */
    before?: Promise<void>,
  ) {
    this.launched = this.launch(before);
    this.session = this.launched
      .then((child) => this.greet(child))
      .catch(async (error: unknown) => {
        await this.end();
        throw inPlainWords(error, `${connection.name} could not be started.`);
      });
    this.session.catch(() => {});
  }

  private async launch(before?: Promise<void>): Promise<ChildProcess> {
    const { connection, deps } = this;
    await before;
    this.checkWanted();
    const target = connection.target as ProgramTarget;
    const problem = programProblem(target, deps.config);
    if (problem) throw new ServiceError('refused', problem);
    const variables = ownVariables(connection.name, target, deps.keys.read(connection.id));
    const { code, state } = programDirs(deps.config, connection.id);
    const entry = installedEntry(code, target.entry);
    if (!entry) throw new ServiceError('away', `${connection.name} is not installed on this Mac any more.`);
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    const child = await startInBox(
      { codeDir: code, stateDir: state, internet: target.internet, appDataDir: deps.config.dataDir, machinesDir: deps.config.paths.machinesDir, ...(target.folder ? { folder: target.folder } : {}) },
      [entry, ...target.args],
      variables,
    );
    this.watch(child, path.basename(target.entry));
    return child;
  }

  private checkWanted(): void {
    if (this.ending) throw new ServiceError('away', 'The program was ended.');
  }

  private async greet(child: ChildProcess): Promise<ServiceClient> {
    this.checkWanted();
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    const way = overStreams({ toProgram: child.stdin!, fromProgram: child.stdout!, end: () => this.end() });
    try {
      const session = await startSession(way, new AbortController().signal, this.deps.limits);
      // What it reports from now on is for nobody here.
      child.stderr!.removeAllListeners('data').resume();
      return session;
    } catch (error) {
      // Until everything it said was read.
      await within(closed, END_GRACE_MS);
      const words = this.cleanWords();
      const isSilent = !(error instanceof ServiceError) || error.kind !== 'away' || !words;
      throw isSilent ? error : new ServiceError('away', `${this.connection.name} did not start: ${words}`);
    }
  }

  private watch(child: ChildProcess, command: string): void {
    const pid = child.pid!;
    endWithApp(child);
    noteStart(this.deps, this.connection.id, pid, command);
    child.stderr!.setEncoding('utf8').on('data', (text: string) => {
      this.lastWords = (this.lastWords + text).slice(-MAX_LAST_WORDS);
    });
    child.once('exit', () => {
      this.hasEnded = true;
      this.stopIdling();
      killGroup(pid);
      noteEnd(this.deps, pid);
    });
    // It did start. These are about a signal or a line that did not arrive any more.
    child.on('error', () => {});
    child.stdin!.on('error', () => {});
    // It cannot answer any more, also while it still runs.
    child.stdout!.once('close', () => void this.end());
  }

  /** Programs print what they like, their own keys included. Where in the code of Node they failed helps nobody. */
  private cleanWords(): string {
    const words = this.lastWords.replace(/^(?:[ \t]+at .*|Node\.js v.*)$/gm, '');
    return asOneLine(redactSecrets(this.deps.keys.scrub(this.connection.id, words)).redactedText).slice(-300);
  }

  /** Runs `work` with the program, which stays for a while afterwards: the next question often needs it again. */
  async use<T>(work: (session: ServiceClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.uses += 1;
    this.stopIdling();
    try {
      return await work(await this.session);
    } catch (error) {
      const gaveNoAnswer = error instanceof ServiceError && (error.kind === 'slow' || error.kind === 'away') && !signal?.aborted;
      this.isStuck ||= gaveNoAnswer;
      throw error;
    } finally {
      this.uses -= 1;
      if (this.uses === 0 && !this.isEnding) this.idleOrEnd();
    }
  }

  private idleOrEnd(): void {
    if (this.isStuck) return void this.end();
    const { db, idleMs = IDLE_MS } = this.deps;
    const until = performance.now() + idleMs;
    this.idle = setInterval(() => {
      if (performance.now() >= until || isSwitchedOff(db, this.connection.id)) void this.end();
    }, Math.min(idleMs, LOOK_MS));
    this.idle.unref();
  }

  private stopIdling(): void {
    if (this.idle) clearInterval(this.idle);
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
    const child = await this.launched.catch(() => null);
    if (!child || this.hasEnded) return;
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.stdin!.end();
    await within(gone, END_GRACE_MS);
    if (this.hasEnded) return;
    await reapProcessGroup(child.pid!, child.pid!, undefined, { killGraceMs: END_GRACE_MS });
    await gone;
  }
}

const isSwitchedOff = (db: DbClient, id: string): boolean =>
  !db.isClosed && db.get<{ is_on: number }>('SELECT is_on FROM connections WHERE id = ?', id)?.is_on === 0;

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

/** What runs now, also what was told to end and still does. */
const alive = new Set<number>();
let isWatchingExit = false;

/** When the app itself ends there is no time to ask. */
export function endWithApp(child: ChildProcess): void {
  const pid = child.pid!;
  alive.add(pid);
  child.once('exit', () => alive.delete(pid));
  if (!isWatchingExit) process.once('exit', () => alive.forEach(killGroup));
  isWatchingExit = true;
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

/** The last program of each connection, also when it has ended. */
const latest = new Map<string, RunningProgram>();

/** A run that began earlier may hold the connection as it was then. What the owner chose since counts at once. */
const wasTakenBack = (connection: ConnectionRecord, newer: ConnectionRecord): boolean =>
  connection.updatedAt < newer.updatedAt && !isDeepStrictEqual(connection.target, newer.target);

/** The program of a connection, started when it is not there or was started with another choice. */
export function programOf(connection: ConnectionRecord, deps: ProgramDeps): RunningProgram {
  const known = latest.get(connection.id);
  if (known && wasTakenBack(connection, known.connection)) throw new ServiceError('away', `${connection.name} was changed meanwhile.`);
  const choice = JSON.stringify([connection.target, deps.keys.read(connection.id).variables ?? {}]);
  if (known && !known.isEnding && known.choice === choice) return known;
  const fresh = new RunningProgram(connection, choice, deps, known?.end());
  latest.set(connection.id, fresh);
  return fresh;
}

/** Ends the program of one connection, also when another process of the app started it. */
export async function endProgram(id: string, db: DbClient): Promise<void> {
  await latest.get(id)?.end();
  const others = db.all<{ pid: number; pgid: number; cmd_basename: string }>(
    'SELECT pid, pgid, cmd_basename FROM active_processes WHERE run_id = ?',
    runOf(id),
  );
  for (const { pid, pgid, cmd_basename } of others) await reapProcessGroup(pid, pgid, cmd_basename, { killGraceMs: END_GRACE_MS });
}

/** For the end of the app. */
export async function stopPrograms(): Promise<void> {
  const all = [...latest.values()];
  latest.clear();
  await Promise.all(all.map((program) => program.end()));
}
