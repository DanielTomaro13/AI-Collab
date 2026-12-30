import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { asRead, begunAtEnd } from './as-read.js';
import { ServiceError, type ConnectionKeys } from './types.js';

/** A key that is shorter would also be found in ordinary words. */
const SHORTEST_KEY = 8;
/** Stands in the place of a key. */
export const TAKEN = '[REDACTED]';
/** Whoever holds a lock longer than this has crashed: renewing a sign-in has a shorter limit. */
const LOCK_OVER_AFTER_MS = 30_000;
const LOCK_LOOK_MS = 50;

export interface ConnectionKeyFiles {
  /** Empty when nothing is stored, for example after a backup was restored. */
  read(id: string): ConnectionKeys;
  /** With `ifRefreshToken` only while the file still holds that one. False: somebody else was faster. */
  write(id: string, keys: ConnectionKeys, ifRefreshToken?: string): boolean;
  remove(id: string): void;
  /** Makes room for new keys where nobody here can read the old ones. */
  clearUnreadable(id: string): void;
  /** Takes the connection's own keys out of a text, in every form in which a service may send them back. */
  scrub(id: string, text: string): string;
  /** Runs `work` while no other process of the app reads, renews and writes the keys of this connection. */
  alone<T>(id: string, work: () => Promise<T>): Promise<T>;
}

const isWord = (part: string): boolean => /^[@a-z._-]{1,15}$/.test(part);

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The parts of an address behind the host that can be a key. Words such as `services` in a path are none. */
function partsOfAddress(address: string): string[] {
  if (!URL.canParse(address)) return [address];
  const { username, password, pathname, search, searchParams, hash } = new URL(address);
  const steps = pathname.split('/').filter((part) => !isWord(part));
  return [username, password, ...steps, ...steps.map(decoded), search.slice(1), ...searchParams.values(), hash.slice(1)];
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

/** A sign as in HTML that is not complete yet. */
const HALF_A_SIGN = /&[#\w]{0,24}$/;
/** So many signs can stand for one that is read. Nobody waits for more of them. */
const MOST_FOR_ONE = 16;

export interface KeyFinder {
  /** The text without these keys, in every form in which a service may send them back. */
  takeOut(text: string): string;
  /** Where the last word begins to be one of these keys, and so many signs of it are there. Without one: the end. */
  begunIn(text: string): { at: number; signs: number };
}

/** Null: none of them is long enough to be told apart from an ordinary word. */
export function finderOf(secrets: readonly string[]): KeyFinder | null {
  const whole = secrets.filter((secret) => secret.length >= SHORTEST_KEY);
  const forms = [...new Set(whole.flatMap(formsOf))].filter((form) => form.length >= SHORTEST_KEY);
  if (forms.length === 0) return null;
  forms.sort((a, b) => b.length - a.length);
  const any = new RegExp(forms.map(forRegExp).join('|'), 'gi');
  const beginnings = [...new Set(forms.map((form) => form.toLowerCase()))];
  const longest = forms[0]!.length;
  return {
    takeOut(text) {
      const seen = text.replace(any, TAKEN);
      // Once more as somebody reads it: other signs can stand between the letters or in their place.
      const { plain, from } = asRead(seen);
      let left = '';
      let behind = 0;
      for (const { 0: form, index } of plain === seen ? [] : plain.matchAll(any)) {
        left += seen.slice(behind, from(index)) + TAKEN;
        behind = from(index + form.length);
      }
      return left + seen.slice(behind);
    },
    begunIn(text) {
      const start = Math.max(0, text.length - longest * MOST_FOR_ONE);
      const end = text.slice(start);
      const half = HALF_A_SIGN.exec(end)?.index ?? end.length;
      // A sign without its end is read only when something else follows it.
      const { plain, from } = asRead(half < end.length ? `${end.slice(0, half)}&` : end);
      const words = (half < end.length ? plain.slice(0, -1) : plain).toLowerCase();
      const signs = Math.max(...beginnings.map((form) => begunAtEnd(words, form)));
      return { at: start + (signs > 0 ? from(words.length - signs) : half), signs };
    },
  };
}

/** Takes keys out of a text. Shorter ones than `SHORTEST_KEY` stay. */
export const takeOut = (secrets: readonly string[], text: string): string => finderOf(secrets)?.takeOut(text) ?? text;

function fileOf(folder: string, id: string, ending: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('This is not the id of a connection.');
  return path.join(folder, `${id}.${ending}`);
}

/** Readable by the owner only, and never half written. */
export function writePrivately(file: string, text: string): void {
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

/** True when nobody holds this lock any more. Also clears away what a crash left behind. */
function isOver(lock: string): boolean {
  const since = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
  if (since === undefined) return true;
  // The clock may have been set back meanwhile.
  if (Math.abs(Date.now() - since) <= LOCK_OVER_AFTER_MS) return false;
  fs.rmSync(lock, { force: true });
  return true;
}

/**
 * Takes the lock when nobody else has it. Everybody writes a file of their own and then looks for others: of two at the
 * same moment at least one sees the other, and nobody deletes the file of somebody who is still at work.
 */
function tryLock(folder: string, id: string, mine: string): boolean {
  let isFree = false;
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  try {
    // Not empty, so that a full disk shows here, and not only when a new key has to be stored.
    fs.writeFileSync(path.join(folder, mine), 'busy\n', { mode: 0o600, flag: 'wx' });
    const others = fs.readdirSync(folder).filter((name) => name !== mine && name.startsWith(`${id}.`) && name.endsWith('.lock'));
    isFree = others.every((name) => isOver(path.join(folder, name)));
    return isFree;
  } finally {
    if (!isFree) fs.rmSync(path.join(folder, mine), { force: true });
  }
}

/** The keys and sign-ins of the connections: one file each, outside the database, because backups of that one travel. */
export function keysOf(dataDir: string): ConnectionKeyFiles {
  const folder = path.join(dataDir, 'connections');
  const read = (id: string): ConnectionKeys => {
    try {
      return JSON.parse(fs.readFileSync(fileOf(folder, id, 'json'), 'utf8')) as ConnectionKeys;
    } catch (error) {
      if (isErrorWith(error, 'ENOENT') || error instanceof SyntaxError) return {};
      if (!isErrorWith(error, 'EACCES') && !isErrorWith(error, 'EPERM')) throw error;
      // As after a command was started with sudo.
      throw new ServiceError('sign_in', 'The keys of this connection belong to another user of this Mac, so the app cannot read them.');
    }
  };
  const remove = (id: string): void => {
    const file = path.basename(fileOf(folder, id, 'json'));
    const names = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
    // Also what a crash left behind while the file was written.
    for (const name of names.filter((n) => n.startsWith(file))) fs.rmSync(path.join(folder, name), { force: true });
  };
  return {
    read,
    write(id, keys, ifRefreshToken) {
      if (ifRefreshToken !== undefined && read(id).signIn?.refreshToken !== ifRefreshToken) return false;
      writePrivately(fileOf(folder, id, 'json'), `${JSON.stringify(keys, null, 2)}\n`);
      return true;
    },
    remove,
    clearUnreadable(id) {
      try {
        read(id);
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        remove(id);
      }
    },
    scrub: (id, text) => takeOut(secretsIn(read(id)), text),
    async alone(id, work) {
      const mine = path.basename(fileOf(folder, id, `${randomBytes(8).toString('hex')}.lock`));
      while (!tryLock(folder, id, mine)) await sleep(LOCK_LOOK_MS * (1 + Math.random()));
      try {
        return await work();
      } finally {
        fs.rmSync(path.join(folder, mine), { force: true });
      }
    },
  };
}
