import { spawn } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHomeDir } from '../config.js';
import { checkedLookup, isPrivateAddress } from '../security/private-address.js';
import { endWithApp } from './program-run.js';
import { checkAddress } from './safe-fetch.js';
import { ServiceError } from './types.js';

/*
 * The files of what somebody else made for agents. They come from a link or from a folder, and are only read: git gets
 * no folder in which it could lay them down, so nothing of them can start, and no link among them is followed.
 */

export type FileSource =
  | { folder: string }
  /** `commit`: exactly this one, and not the newest. */
  | { link: string; commit?: string };

export interface ParcelFile {
  path: string;
  /** `link` leads somewhere else, and `big` is larger than what is fetched at all. */
  kind: 'file' | 'program' | 'link' | 'big';
}

export interface ParcelFiles {
  /** Where they come from, without the place inside. For the owner, and to find the same source again. */
  link: string;
  /** What the owner asked for, a folder or one file: `skills/deploy`. Empty for everything. */
  place: string;
  commit?: string;
  /** When it was changed last, if that is known. */
  at?: number;
  files: ParcelFile[];
  /** The files that are text. What is not here is something else, or too much for one time. */
  read(paths: readonly string[]): Promise<Map<string, string>>;
}

export interface FetchOptions {
  signal?: AbortSignal;
  /** Stands in for the internet in tests: an address on this Mac. */
  home?: string;
  mostBytes?: number;
}

const MOST_FILES = 300;
const MOST_BYTES = 5_000_000;
const MOST_ENTRIES = 50_000;
const MOST_LEVELS = 12;
const MB = 1024 * 1024;
const FETCH_MS = 60_000;
const FETCH_BYTES = 50 * MB;
const LOOK_MS = 250;

const refuse = (why: string): never => {
  throw new ServiceError('refused', why);
};

/** Counts for everything that is read of one parcel. */
function limited(readSome: (paths: string[], fits: (bytes: number) => boolean) => Promise<Map<string, Buffer>>): ParcelFiles['read'] {
  let [files, bytes] = [0, 0];
  return async (paths) => {
    const wanted = [...new Set(paths)].slice(0, MOST_FILES - files);
    files += wanted.length;
    const found = await readSome(wanted, (size) => {
      if (size > MB || bytes + size > MOST_BYTES) return false;
      bytes += size;
      return true;
    });
    return new Map([...found].flatMap(([name, content]) => {
      const text = asText(content);
      return text === null ? [] : [[name, text]];
    }));
  };
}

function asText(content: Buffer): string | null {
  if (content.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

/** Opens a source, and leaves nothing of it behind. */
export function withFiles<T>(source: FileSource, use: (files: ParcelFiles) => Promise<T>, o: FetchOptions = {}): Promise<T> {
  return 'folder' in source ? use(openFolder(source.folder)) : withLink(source, use, o);
}

// --- A folder on this Mac ---

const inShort = (place: string): string => {
  const home = os.homedir();
  return place === home || place.startsWith(`${home}/`) ? `~${place.slice(home.length)}` : place;
};

function openFolder(typed: string): ParcelFiles {
  const wanted = expandHomeDir(typed);
  let root: string;
  let isFile: boolean;
  try {
    root = fs.realpathSync.native(wanted);
    isFile = fs.statSync(root).isFile();
  } catch {
    return refuse(`There is nothing at “${typed}”, or the app may not open it.`);
  }
  const folder = isFile ? path.dirname(root) : root;
  const files = isFile ? [{ path: path.basename(root), kind: 'file' as const }] : walk(folder);
  const isOpen = new Set(files.filter(({ kind }) => kind !== 'link').map((file) => file.path));
  return {
    link: inShort(folder),
    place: isFile ? path.basename(root) : '',
    files,
    read: limited(async (paths, fits) => {
      const found = new Map<string, Buffer>();
      for (const name of paths) {
        const place = path.join(folder, name);
        if (isOpen.has(name) && fits(fs.statSync(place, { throwIfNoEntry: false })?.size ?? Infinity)) found.set(name, fs.readFileSync(place));
      }
      return found;
    }),
  };
}

function walk(root: string): ParcelFile[] {
  const files: ParcelFile[] = [];
  const open: [folder: string, level: number][] = [['', 0]];
  for (let next = open.shift(); next; next = open.shift()) {
    const [folder, level] = next;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) files.push({ path: name, kind: 'link' });
      else if (entry.isFile()) files.push({ path: name, kind: isStarted(path.join(root, name)) ? 'program' : 'file' });
      else if (entry.isDirectory() && level < MOST_LEVELS && !['.git', 'node_modules'].includes(entry.name)) open.push([name, level + 1]);
      if (files.length + open.length > MOST_ENTRIES) return refuse('There is too much in this folder. Choose the one with the skills themselves.');
    }
  }
  return files;
}

const isStarted = (file: string): boolean => ((fs.statSync(file, { throwIfNoEntry: false })?.mode ?? 0) & 0o111) !== 0;

// --- A link ---

interface Address {
  /** Without the branch, the place, and `.git`. */
  link: string;
  branch?: string;
  place: string;
}

/**
 * The links that people have: the address of a project, of a folder or a file in it as GitHub and GitLab show them, and
 * the ones of the app itself, with the place behind a `#`.
 */
export function readLink(typed: string): Address {
  const address = /^[a-z][a-z\d+.-]*:/i.test(typed) ? typed : `https://${typed}`;
  if (!URL.canParse(address)) return refuse('This is not a complete link.');
  const url = new URL(address);
  const [, project = '', branch, inside = ''] = /^(.+?)(?:(?:\/-)?\/(?:tree|blob|raw)\/([^/]+)(\/.*)?)?\/*$/.exec(url.pathname) ?? [];
  const decode = (text: string): string => {
    try {
      return decodeURIComponent(text);
    } catch {
      return refuse('This is not a complete link.');
    }
  };
  const place = [decode(inside), decode(url.hash.slice(1))].flatMap((part) => part.split('/')).filter(Boolean);
  if (place.includes('..')) return refuse('This is not a complete link.');
  url.pathname = project.replace(/\.git$/, '');
  url.search = '';
  url.hash = '';
  return { link: url.href.replace(/\/$/, ''), ...(branch ? { branch: decode(branch) } : {}), place: place.join('/') };
}

const COMMIT = /^[0-9a-f]{40}$/;

async function withLink<T>({ link: typed, commit }: { link: string; commit?: string }, use: (files: ParcelFiles) => Promise<T>, o: FetchOptions): Promise<T> {
  const { link, branch, place } = readLink(typed);
  checkAddress(link, o.home);
  if (branch?.startsWith('-') || (commit !== undefined && !COMMIT.test(commit))) return refuse('This is not a complete link.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-parcel-'));
  try {
    const git = new Git(dir, o, await pinnedTo(link, o.home));
    await git.fetch(link, commit ?? branch ?? 'HEAD');
    const [hash = '', seconds = ''] = (await git.run(['log', '-1', '--format=%H %ct', 'FETCH_HEAD'])).toString().trim().split(' ');
    const { files, ids } = readTree(await git.run(['ls-tree', '-r', '-z', '--full-tree', 'FETCH_HEAD']));
    const sizes = await git.sizesOf([...new Set(ids.values())]);
    const isNamed = branch && !COMMIT.test(branch);
    return await use({
      link: isNamed ? `${link}/tree/${encodeURIComponent(branch)}` : link,
      place,
      commit: hash,
      at: Number(seconds) * 1000,
      files: files.map((file) => (file.kind !== 'link' && (sizes.get(ids.get(file.path)!) ?? Infinity) > MB ? { ...file, kind: 'big' } : file)),
      read: limited(async (paths, fits) => {
        const chosen = paths.filter((name) => ids.has(name) && fits(sizes.get(ids.get(name)!) ?? Infinity));
        const contents = await git.contentsOf(chosen.map((name) => ids.get(name)!));
        return new Map(chosen.flatMap((name) => (contents.has(ids.get(name)!) ? [[name, contents.get(ids.get(name)!)!]] : [])));
      }),
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** `<mode> <type> <id>\t<path>`, each ended by a zero. */
function readTree(out: Buffer): { files: ParcelFile[]; ids: Map<string, string> } {
  const files: ParcelFile[] = [];
  const ids = new Map<string, string>();
  const lines = out.toString().split('\0');
  if (lines.length > MOST_ENTRIES) return refuse('There is too much at this link. Download it, and choose the folder with the skills themselves.');
  for (const line of lines) {
    const [, mode, type, id, name] = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(line) ?? [];
    if (!name) continue;
    // Links, and whole projects that lie elsewhere.
    if (type !== 'blob' || mode === '120000') files.push({ path: name, kind: 'link' });
    else {
      files.push({ path: name, kind: mode === '100755' ? 'program' : 'file' });
      ids.set(name, id!);
    }
  }
  return { files, ids };
}

/** Git asks for the address itself, so it is told what was checked. Otherwise it could get another answer. */
async function pinnedTo(link: string, home?: string): Promise<string[]> {
  const { hostname, port, origin } = new URL(link);
  if (net.isIP(hostname.replace(/^\[|\]$/g, '')) || origin === home) return [];
  let found: dns.LookupAddress[];
  try {
    found = await promisify<string, dns.LookupAllOptions, dns.LookupAddress[]>(checkedLookup(isPrivateAddress) as never)(hostname, { all: true });
  } catch (error) {
    const isClosed = (error as NodeJS.ErrnoException).code === 'EACCES';
    return refuse(isClosed ? 'This address is not on the public internet.' : `There is no address “${hostname}”.`);
  }
  const addresses = found.map(({ address, family }) => (family === 6 ? `[${address}]` : address));
  return ['-c', `http.curloptResolve=${hostname}:${port || 443}:${addresses.join(',')}`];
}

const SETTINGS = {
  'core.hooksPath': '/dev/null',
  'core.symlinks': 'false',
  'credential.helper': '',
  'http.followRedirects': 'false',
  'gc.auto': '0',
  'maintenance.auto': 'false',
  'submodule.recurse': 'false',
  'protocol.version': '2',
};

/** Why git could not fetch it, in words for the owner. */
function whyFailed(said: string, wanted: string): string {
  if (/redirect|requested URL returned error: 3\d\d/i.test(said)) return 'This link leads on to another address. Open it in your browser, and copy the address that you see there.';
  if (/could not read Username|Authentication failed|not found|error: 40[134]|does not appear to be a git repo/i.test(said)) {
    return 'Nothing public was found at this link. If it is private, download it and choose the folder instead.';
  }
  if (/couldn't find remote ref|not our ref|unadvertised object/i.test(said)) return `There is no “${wanted.slice(0, 60)}” at this link.`;
  if (/Could not resolve|Failed to connect|timed out|Connection/i.test(said)) return 'This link could not be reached.';
  return 'Nothing could be read at this link.';
}

/** Git without the settings of this Mac, in an empty folder of its own that has no place for files. */
class Git {
  private readonly env: NodeJS.ProcessEnv;
  private isTooBig = false;

  constructor(
    private readonly dir: string,
    private readonly o: FetchOptions,
    private readonly pin: string[],
  ) {
    this.env = {
      PATH: process.env.PATH,
      HOME: dir,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: o.home?.startsWith('http:') ? 'http' : 'https',
    };
  }

  async fetch(link: string, wanted: string): Promise<void> {
    await this.run(['init', '-q', '--bare', '.']);
    const config = path.join(this.dir, 'config');
    const plain = fs.readFileSync(config);
    const end = AbortSignal.any([AbortSignal.timeout(FETCH_MS), ...(this.o.signal ? [this.o.signal] : [])]);
    try {
      // Most places know both forms, and some send the short one on to the long one.
      try {
        await this.fetchFrom(`${link}.git`, wanted, end);
      } catch (error) {
        if (end.aborted || this.isTooBig) throw error;
        await this.fetchFrom(link, wanted, end);
      }
    } catch (error) {
      if (this.o.signal?.aborted) return refuse('It was stopped.');
      if (this.isTooBig) return refuse('It is larger than 50 MB. Download it, and choose the folder with the skills.');
      if (end.aborted) return refuse('This took longer than a minute, so it was stopped.');
      return refuse(whyFailed(error instanceof Error ? error.message : '', wanted));
    }
    // Without its origin nothing that is missing can be fetched later on.
    fs.writeFileSync(config, plain);
  }

  private async fetchFrom(url: string, wanted: string, signal: AbortSignal): Promise<void> {
    await this.run(['config', 'remote.origin.url', url]);
    const tooBig = new AbortController();
    const check = (): void => {
      this.isTooBig ||= sizeOf(this.dir) > (this.o.mostBytes ?? FETCH_BYTES);
      if (this.isTooBig) tooBig.abort();
    };
    const look = setInterval(check, LOOK_MS);
    try {
      const what = ['--depth', '1', '--no-tags', '--no-recurse-submodules', '--no-write-commit-graph', '--filter=blob:limit=1m'];
      await this.run([...this.pin, 'fetch', '-q', ...what, 'origin', wanted], { signal: AbortSignal.any([signal, tooBig.signal]) });
      check();
      tooBig.signal.throwIfAborted();
    } finally {
      clearInterval(look);
    }
  }

  async sizesOf(ids: readonly string[]): Promise<Map<string, number>> {
    const out = await this.run(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { input: ids.join('\n') });
    return new Map(out.toString().split('\n').flatMap((line) => {
      const [id = '', size = ''] = line.split(' ');
      return /^\d+$/.test(size) ? [[id, Number(size)]] : [];
    }));
  }

  /** `<id> <type> <size>`, a line end, the content, and another line end. */
  async contentsOf(ids: readonly string[]): Promise<Map<string, Buffer>> {
    const found = new Map<string, Buffer>();
    if (ids.length === 0) return found;
    const out = await this.run(['cat-file', '--batch'], { input: ids.join('\n') });
    for (let at = 0; at < out.length; ) {
      const end = out.indexOf('\n', at);
      const [id = '', , size = ''] = out.subarray(at, end).toString().split(' ');
      if (!/^\d+$/.test(size)) break;
      found.set(id, out.subarray(end + 1, end + 1 + Number(size)));
      at = end + 1 + Number(size) + 1;
    }
    return found;
  }

  run(args: readonly string[], { input = '', signal = this.o.signal }: { input?: string; signal?: AbortSignal } = {}): Promise<Buffer> {
    const settings = Object.entries(SETTINGS).flatMap(([name, value]) => ['-c', `${name}=${value}`]);
    return new Promise((resolve, reject) => {
      const child = spawn('git', [...settings, ...args], { cwd: this.dir, env: this.env, detached: true });
      const stop = (): void => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // It has ended already.
        }
      };
      child.once('error', () => reject(new ServiceError('refused', 'The program “git” is missing on this Mac.')));
      if (child.pid === undefined) return;
      endWithApp(child);
      if (signal?.aborted) stop();
      signal?.addEventListener('abort', stop, { once: true });
      const out: Buffer[] = [];
      let said = '';
      child.stdout.on('data', (some: Buffer) => out.push(some));
      child.stderr.setEncoding('utf8').on('data', (text: string) => (said = (said + text).slice(-4_000)));
      child.stdin.on('error', () => {}).end(input);
      child.once('close', (code) => {
        signal?.removeEventListener('abort', stop);
        if (code === 0) resolve(Buffer.concat(out));
        else reject(new Error(said || 'It was ended.'));
      });
    });
  }
}

function sizeOf(folder: string): number {
  let bytes = 0;
  try {
    for (const name of fs.readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
      bytes += fs.statSync(path.join(folder, name), { throwIfNoEntry: false })?.size ?? 0;
    }
  } catch {
    // Git takes away its own folders while it works.
  }
  return bytes;
}
