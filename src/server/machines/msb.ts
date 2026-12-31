import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalizePath } from '../sandbox/seatbelt.js';
import { programFile, type VmFolder } from './vm-folder.js';

/**
 * The program that runs the workspaces, microsandbox, from outside. The only place where the app starts it. It says little
 * about how something went, so whoever calls it looks afterwards at what is really there.
 */

export const MACHINE_PROFILE_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../sandbox/machine.sb');
const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** The machine that it starts may hold its output open. Nobody waits for that. */
const LAST_WORDS_MS = 500;

export interface Ran {
  /** Null when it did not end by itself. */
  code: number | null;
  out: string;
  err: string;
}

/** The program did not do what it was asked for. The message is for the log. The owner gets words of the app. */
export class MsbFailed extends Error {
  constructor(what: string, said: string) {
    super(`${what}: ${said.replace(/\p{C}+/gu, ' ').replace(/\s+/g, ' ').trim().slice(-600) || 'it said nothing'}`);
  }
}

export interface MsbOptions {
  folder: VmFolder;
  /** Closes everything else on this Mac to the program. */
  lock: { appDataDir: string; repoDir: string; homeDir?: string } | null;
  /** How it reaches the internet by itself behind a company proxy. No machine gets this. */
  network?: Readonly<Record<string, string>>;
}

/** The values for the parameters of `machine.sb`. */
export function lockParams(folder: VmFolder, lock: NonNullable<MsbOptions['lock']>): Record<string, string> {
  const params = {
    DIR: folder.dir,
    PROGRAM_DIR: folder.program,
    PROGRAM: programFile(folder),
    STATE_DIR: folder.state,
    TMP_DIR: folder.tmp,
    HOME_DIR: canonicalizePath(lock.homeDir ?? os.homedir()),
    REPO_DIR: canonicalizePath(lock.repoDir),
    APP_DATA_DIR: canonicalizePath(lock.appDataDir),
  };
  if (Object.values(params).some((value) => /[\0\r\n]/.test(value))) throw new Error('a path has a line break in it');
  return params;
}

export class Msb {
  constructor(private readonly options: MsbOptions) {}

  /** The command before its own words. `sh` only sets which rights new files get, and then becomes the program. */
  private command(): string[] {
    const { folder, lock } = this.options;
    const program = programFile(folder);
    const params = lock ? Object.entries(lockParams(folder, lock)).flatMap(([name, value]) => ['-D', `${name}=${value}`]) : [];
    const inLock = lock ? [SANDBOX_EXEC_PATH, '-f', fs.realpathSync.native(MACHINE_PROFILE_PATH), ...params, '--', program] : [program];
    return ['/bin/sh', '-c', 'umask 077; exec "$@"', 'sh', ...inLock];
  }

  /** Started apart from the app, so that a machine does not end with it. Its own clocks end it then. */
  start(args: readonly string[], stdio: 'ignore' | 'pipe', network = false): ChildProcess {
    const { folder } = this.options;
    const [command, ...before] = this.command() as [string, ...string[]];
    return spawn(command, [...before, ...args], {
      shell: false,
      detached: true,
      cwd: folder.state,
      stdio: [stdio, 'pipe', 'pipe'],
      env: {
        ...(network ? this.options.network : {}),
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        LANG: 'C.UTF-8',
        NO_COLOR: '1',
        HOME: folder.empty,
        TMPDIR: folder.tmp,
        MSB_HOME: folder.state,
        // Only what is on this computer, and no look into the keychain.
        MSB_BACKEND: 'local',
        MSB_SECRET_STORE: 'file',
      },
    });
  }

  /** Runs one command to its end. One that takes longer than `limitMs` is ended, together with what it started. */
  run(args: readonly string[], o: { limitMs: number; signal?: AbortSignal; network?: boolean }): Promise<Ran> {
    return new Promise((resolve) => {
      const child = this.start(args, 'ignore', o.network);
      const said = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      let bytes = 0;
      let isOver = false;
      let tooMuch = false;
      let ended: { code: number | null } | undefined;
      const stop = (): void => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      for (const name of ['stdout', 'stderr'] as const) {
        child[name]!.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= MAX_OUTPUT_BYTES) return void said[name].push(chunk);
          tooMuch = true;
          stop();
        });
      }
      const finish = (code: number | null, more = ''): void => {
        if (isOver) return;
        isOver = true;
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', stop);
        child.stdout!.destroy();
        child.stderr!.destroy();
        const err = Buffer.concat(said.stderr).toString();
        // Half of an answer must not look like a whole one.
        resolve({ code: tooMuch ? null : code, out: Buffer.concat(said.stdout).toString(), err: `${err}${more}` });
      };
      const timer = setTimeout(stop, o.limitMs);
      if (o.signal?.aborted) stop();
      o.signal?.addEventListener('abort', stop, { once: true });
      child.once('error', (error) => finish(null, error.message));
      child.once('exit', (code) => {
        ended = { code };
        setTimeout(() => finish(code), LAST_WORDS_MS).unref();
      });
      child.once('close', (code) => finish(ended ? ended.code : code));
    });
  }

  async must(args: readonly string[], o: { limitMs: number; signal?: AbortSignal; network?: boolean }): Promise<string> {
    const { code, out, err } = await this.run(args, o);
    o.signal?.throwIfAborted();
    if (code !== 0) throw new MsbFailed(`${args[0]} ended with ${code ?? 'no answer'}`, err || out);
    return out;
  }
}
