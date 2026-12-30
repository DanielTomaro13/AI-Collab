import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConnectionKeys } from './types.js';

/** A key that is shorter would also be found in ordinary words. */
const SHORTEST_KEY = 8;
/** Whoever holds a lock longer than this has crashed: renewing a sign-in has a shorter limit. */
const LOCK_OVER_AFTER_MS = 30_000;
const LOCK_LOOK_MS = 50;

export interface ConnectionKeyFiles {
  /** Empty when nothing is stored, for example after a backup was restored. */
  read(id: string): ConnectionKeys;
  /** With `ifRefreshToken` only while the file still holds that one. False: somebody else was faster. */
  write(id: string, keys: ConnectionKeys, ifRefreshToken?: string): boolean;
  remove(id: string): void;
  /** Takes the connection's own keys out of a text, in every form in which a service may send them back. */
  scrub(id: string, text: string): string;
  /** Runs `work` while no other process of the app reads, renews and writes the keys of this connection. */
  alone<T>(id: string, work: () => Promise<T>): Promise<T>;
}

/** The parts of an address behind the host, each of which can be a key. */
function partsOfAddress(address: string): string[] {
  if (!URL.canParse(address)) return [address];
  const { username, password, pathname, search, searchParams, hash } = new URL(address);
  return [username, password, ...pathname.split('/'), search.slice(1), ...searchParams.values(), hash.slice(1)];
}

function secretsIn(keys: ConnectionKeys): string[] {
  const { signIn } = keys;
  const headers = Object.values(keys.headers ?? {});
  return [
    ...(keys.url ? partsOfAddress(keys.url) : []),
    ...headers,
    ...headers.map((value) => value.replace(/^\S+\s+/, '')),                 // without "Bearer" in front
    ...Object.values(keys.variables ?? {}),
    ...(signIn ? [signIn.accessToken, signIn.refreshToken ?? '', signIn.clientSecret ?? ''] : []),
  ].filter((value) => value.length >= SHORTEST_KEY);
}

/** How a text looks inside something longer that was written in base64: it can begin at three places of a group. */
function base64Forms(secret: string): string[] {
  return [0, 1, 2].map((offset) => {
    const bytes = Buffer.concat([Buffer.alloc(offset), Buffer.from(secret)]);
    return bytes.toString('base64').slice(Math.ceil((offset * 8) / 6), Math.floor((bytes.length * 8) / 6));
  });
}

function formsOf(secret: string): string[] {
  const base64 = base64Forms(secret);
  return [
    secret,
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
    ...base64,
    ...base64.map((form) => form.replaceAll('+', '-').replaceAll('/', '_')),
  ];
}

const forRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

function fileOf(folder: string, id: string, ending: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('This is not the id of a connection.');
  return path.join(folder, `${id}.${ending}`);
}

function writePrivately(file: string, text: string): void {
  const folder = path.dirname(file);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.chmodSync(folder, 0o700);
  const fresh = `${file}.${randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(fresh, text, { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(fresh, file);
  } finally {
    fs.rmSync(fresh, { force: true });
  }
}

const isErrorWith = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException).code === code;

/** Takes the lock when it is free or left behind. */
function tryLock(file: string, mine: string): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, mine, { mode: 0o600, flag: 'wx' });
    return true;
  } catch (error) {
    if (!isErrorWith(error, 'EEXIST')) throw error;
  }
  const since = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  if (since !== undefined && Math.abs(Date.now() - since) > LOCK_OVER_AFTER_MS) fs.rmSync(file, { force: true });
  return false;
}

/** The keys and sign-ins of the connections: one file each, outside the database, because backups of that one travel. */
export function keysOf(dataDir: string): ConnectionKeyFiles {
  const folder = path.join(dataDir, 'connections');
  const read = (id: string): ConnectionKeys => {
    try {
      return JSON.parse(fs.readFileSync(fileOf(folder, id, 'json'), 'utf8')) as ConnectionKeys;
    } catch (error) {
      if (isErrorWith(error, 'ENOENT') || error instanceof SyntaxError) return {};
      throw error;
    }
  };
  return {
    read,
    write(id, keys, ifRefreshToken) {
      if (ifRefreshToken !== undefined && read(id).signIn?.refreshToken !== ifRefreshToken) return false;
      writePrivately(fileOf(folder, id, 'json'), `${JSON.stringify(keys, null, 2)}\n`);
      return true;
    },
    remove(id) {
      fs.rmSync(fileOf(folder, id, 'json'), { force: true });
    },
    scrub(id, text) {
      const forms = [...new Set(secretsIn(read(id)).flatMap(formsOf))].filter((form) => form.length >= SHORTEST_KEY);
      if (forms.length === 0) return text;
      forms.sort((a, b) => b.length - a.length);
      return text.replace(new RegExp(forms.map(forRegExp).join('|'), 'gi'), '[REDACTED]');
    },
    async alone(id, work) {
      const file = fileOf(folder, id, 'lock');
      const mine = randomBytes(16).toString('hex');
      while (!tryLock(file, mine)) await sleep(LOCK_LOOK_MS);
      try {
        return await work();
      } finally {
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file, { force: true });
      }
    },
  };
}
