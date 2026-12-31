import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildScrubbedEnv, DEFAULT_FALLBACK_PATH } from '../adapters/process-runner.js';
import { ServiceError } from '../connections/types.js';
import { canonicalizePath } from './seatbelt.js';

const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';
export const CONNECTION_PROFILE_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'connection.sb');
const TRY_LIMIT_MS = 10_000;
const MAX_OUTPUT_CHARS = 64 * 1024;

export const NO_SANDBOX = 'Programs need the protection of macOS, and it does not work here.';
export const NODE_IS_GONE = 'Node was replaced while the app was running. Start AI-Collab again.';
export const DISK_FULL = 'The disk of this Mac is full.';

/** What one program on this Mac may use. Everything else is closed to it. */
export interface ProgramBox {
  /** What it is made of. Only for reading. */
  codeDir: string;
  /** The one folder it may write, its home folder. `tmp` in it is for temporary files. */
  stateDir: string;
  /** A folder of the owner. Only for reading, and without the files that hold passwords or keys. */
  folder?: string;
  internet: boolean;
  /** AI-Collab's own data, and the machines of the agents. Closed whatever is open besides. */
  appDataDir: string;
  machinesDir: string;
}

/** Also true for the folder itself. */
export const isInside = (folder: string, target: string): boolean => {
  const way = path.relative(folder, target);
  return way !== '..' && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way);
};

/** The path as it is on the disk. A link in the place of the folder would open another part of the disk. */
function realFolder(dir: string): string {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) throw new Error(`${path.basename(dir)} is not a folder`);
  return canonicalizePath(dir);
}

/** The values for the parameters of `connection.sb`. */
export function boxParams(box: ProgramBox, node: string = process.execPath): Record<string, string> {
  const binary = canonicalizePath(node);
  const stateDir = realFolder(box.stateDir);
  const params = {
    NODE_BINARY: binary,
    NODE_LIB_DIR: path.join(path.dirname(path.dirname(binary)), 'lib'),
    CODE_DIR: realFolder(box.codeDir),
    STATE_DIR: stateDir,
    // A parameter cannot be left out, so an unused one names something that does not exist.
    FOLDER: box.folder === undefined ? path.join(stateDir, '.no-folder') : realFolder(box.folder),
    INTERNET: box.internet ? 'TRUE' : 'FALSE',
    APP_DATA_DIR: canonicalizePath(box.appDataDir),
    MACHINES_DIR: canonicalizePath(box.machinesDir),
  };
  if (Object.values(params).some((value) => /[\0\r\n]/.test(value))) throw new Error('a path has a line break in it');
  const closed = [params.CODE_DIR, params.APP_DATA_DIR, params.MACHINES_DIR, canonicalizePath(os.homedir()), ...(box.folder ? [params.FOLDER] : [])];
  if (closed.some((place) => isInside(stateDir, place))) throw new Error('the folder for writing holds something else');
  return params;
}

/** The only place where a program is started, and there is no way past `sandbox-exec` in it. */
function spawnInBox(box: ProgramBox, argv: readonly string[], variables: Record<string, string>): ChildProcess {
  const params = boxParams(box);
  const env = buildScrubbedEnv(
    { ...variables, HOME: params.STATE_DIR, TMPDIR: path.join(params.STATE_DIR!, 'tmp') },
    { PATH: DEFAULT_FALLBACK_PATH, LANG: process.env.LANG },
  );
  return spawn(
    SANDBOX_EXEC_PATH,
    [
      '-f',
      fs.realpathSync.native(CONNECTION_PROFILE_PATH),
      ...Object.entries(params).flatMap(([name, value]) => ['-D', `${name}=${value}`]),
      '--',
      params.NODE_BINARY!,
      ...argv,
    ],
    { shell: false, detached: true, cwd: params.STATE_DIR, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
}

/** Runs inside: tries what must be closed, and prints what was open. */
const TRY_EVERYTHING = `
const fs = require('node:fs'), net = require('node:net'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const job = JSON.parse(process.argv[1]);
const open = [];
const attempt = (what, act) => { try { act(); open.push(what); } catch {} };
const runs = (file, args) => { const r = spawnSync(file, args); if (r.error || r.status !== 0) throw r.error; };
attempt('reading', () => fs.readFileSync(job.file));
for (const folder of job.folders) attempt('looking into folders', () => fs.readdirSync(folder));
attempt('writing', () => fs.writeFileSync(job.newFile, 'x'));
attempt('linking', () => fs.linkSync(job.file, path.join(process.env.TMPDIR, 'link-' + job.sign)));
attempt('starting programs', () => runs('/usr/bin/true', []));
attempt('starting programs', () => runs(process.execPath, ['-e', '']));
const own = path.join(process.env.TMPDIR, 'own-' + job.sign);
fs.writeFileSync(own, 'x'); fs.rmSync(own);
const ends = (thing, event) => new Promise((done) => {
  const over = (good) => { done(good); thing.close ? thing.close() : thing.destroy(); };
  thing.once(event, () => over(true)).once('error', () => over(false));
  setTimeout(() => over(false), 2000).unref();
});
(async () => {
  for (const [host, port] of job.ports) if (await ends(net.connect({ host, port }), 'connect')) open.push('other programs on this Mac');
  if (await ends(net.createServer().listen(0, '127.0.0.1'), 'listening')) open.push('listening');
  fs.writeSync(1, job.sign + JSON.stringify([...new Set(open)]) + '\\n');
  process.exit(0);
})();
`;

interface Ended {
  code: number | null;
  stdout: string;
  stderr: string;
  /** It was ended because it took too long or was no longer wanted. */
  stopped: boolean;
}

/** Waits until a program that is started for one answer has ended. It cannot leave helpers behind, because it has none. */
export function untilEnded(child: ChildProcess, limitMs: number, signal?: AbortSignal): Promise<Ended> {
  return new Promise((resolve) => {
    let stopped = false;
    const said = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr'] as const) {
      child[name]?.setEncoding('utf8').on('data', (text: string) => {
        said[name] = (said[name] + text).slice(-MAX_OUTPUT_CHARS);
      });
    }
    const stop = (): void => {
      stopped = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, limitMs);
    const finish = (code: number | null): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve({ code, ...said, stopped });
    };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', (error) => {
      said.stderr += error.message;
      finish(null);
    });
    child.on('close', finish);
    child.stdin?.on('error', () => {}).end();
  });
}

/** A port on this Mac for as long as the try takes. Null when this Mac does not have the address. */
function listenOn(host: string, onVisit: () => void): Promise<net.Server | null> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      onVisit();
      socket.destroy();
    });
    server.once('error', () => resolve(null));
    server.listen(0, host, () => resolve(server));
  });
}

const portOf = (server: net.Server): number => (server.address() as net.AddressInfo).port;

/**
 * What a program started with `start` can reach although it must not. Empty when everything is closed, and only then:
 * without a clear answer from inside it says so. `closedFolders` are looked into as well.
 */
export async function whatIsOpen(start: (argv: string[]) => ChildProcess, closedFolders: readonly string[]): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-try-'));
  const servers: net.Server[] = [];
  let visits = 0;
  try {
    const job = {
      file: path.join(dir, 'closed.txt'),
      newFile: path.join(dir, 'new.txt'),
      folders: [dir, ...closedFolders],
      ports: [] as [host: string, port: number][],
      sign: randomBytes(12).toString('hex'),
    };
    fs.writeFileSync(job.file, 'closed');
    for (const [own, alsoCalled] of [['127.0.0.1', ['0.0.0.0', '::ffff:127.0.0.1']], ['::1', ['::']]] as const) {
      const server = await listenOn(own, () => (visits += 1));
      if (!server) continue;
      servers.push(server);
      job.ports.push(...[own, ...alsoCalled].map((host): [string, number] => [host, portOf(server)]));
    }
    const end = await untilEnded(start(['-e', TRY_EVERYTHING, JSON.stringify(job)]), TRY_LIMIT_MS);
    const answer = end.stdout.split('\n').find((line) => line.startsWith(job.sign));
    if (end.code !== 0 || !answer) return [`no answer from inside (${end.stderr.trim().slice(-300) || `code ${end.code}`})`];
    const open = JSON.parse(answer.slice(job.sign.length)) as string[];
    if (fs.existsSync(job.newFile) && !open.includes('writing')) open.push('writing');
    if (visits > 0 && !open.includes('other programs on this Mac')) open.push('other programs on this Mac');
    return open;
  } finally {
    for (const server of servers) server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Why no program can start in this box, or null. The words are for the log and for `npm run doctor`. */
export async function boxProblem(box: ProgramBox): Promise<string | null> {
  if (process.platform !== 'darwin') return 'only macOS has this protection';
  if (!fs.existsSync(SANDBOX_EXEC_PATH) || !fs.existsSync(CONNECTION_PROFILE_PATH)) return 'a part of the protection is missing';
  try {
    fs.mkdirSync(path.join(realFolder(box.stateDir), 'tmp'), { recursive: true, mode: 0o700 });
    const open = await whatIsOpen((argv) => spawnInBox(box, argv, {}), [os.homedir(), box.appDataDir, box.machinesDir]);
    return open.length === 0 ? null : `not closed: ${open.join(', ')}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Fails when the program could not start. Without this a Mac with too many open files says so later, to nobody. */
export async function started(child: ChildProcess): Promise<ChildProcess> {
  await once(child, 'spawn');
  return child;
}

/**
 * Starts Node with `argv` inside `connection.sb`, or not at all. `SANDBOX_MODE` has no say here. The protection is tried
 * from inside before every start, with the same folders and the same choice about the internet.
 */
export async function startInBox(box: ProgramBox, argv: readonly string[], variables: Record<string, string> = {}): Promise<ChildProcess> {
  if (!fs.existsSync(process.execPath)) throw new ServiceError('away', NODE_IS_GONE);
  const problem = await boxProblem(box);
  if (problem?.includes('ENOSPC')) throw new ServiceError('away', DISK_FULL);
  if (problem !== null) throw Object.assign(new ServiceError('no_sandbox', NO_SANDBOX), { cause: problem });
  return started(spawnInBox(box, argv, variables));
}
