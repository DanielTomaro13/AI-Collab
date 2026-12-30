import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keysOf } from '../src/server/connections/keys.js';

let dataDir: string;
beforeEach(() => void (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-keys-'))));
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const withCode = (code: string): Error => Object.assign(new Error(`${code}: ${dataDir}`), { code });
const folder = () => path.join(dataDir, 'connections');
const signIn = (n: number) => ({ issuer: 'https://a.example', clientId: 'app', accessToken: `access-${n}`, refreshToken: `renewal-${n}` });

describe('the key files', () => {
  it('belong to the owner alone, and are written whole', () => {
    const keys = keysOf(dataDir);
    keys.write('c1', { headers: { 'x-api-key': 'first-key' } });
    keys.write('c1', { headers: { 'x-api-key': 'second-key' } });
    expect(keys.read('c1')).toEqual({ headers: { 'x-api-key': 'second-key' } });
    expect(fs.readdirSync(folder())).toEqual(['c1.json']);
    expect(fs.statSync(path.join(folder(), 'c1.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(folder()).mode & 0o777).toBe(0o700);
    keys.remove('c1');
    keys.remove('c1');
    expect(keys.read('c1')).toEqual({});
  });

  it('are empty when they are missing or damaged, and lie nowhere else', () => {
    const keys = keysOf(dataDir);
    expect(keys.read('c1')).toEqual({});
    keys.write('c1', {});
    fs.writeFileSync(path.join(folder(), 'c1.json'), '{"headers":');
    expect(keys.read('c1')).toEqual({});
    for (const id of ['../ai-collab', 'a/b', '', '.', 'x'.repeat(65)]) expect(() => keys.read(id), id).toThrow('This is not the id');
  });

  it('leave nothing behind when they are removed, also not what a crash left there', () => {
    const keys = keysOf(dataDir);
    keys.write('c1', { headers: { 'x-api-key': 'first-key' } });
    keys.write('c11', {});
    fs.writeFileSync(path.join(folder(), 'c1.json.0a1b2c'), '{"headers":{"x-api-key":"first-key"}}');
    keys.remove('c1');
    expect(fs.readdirSync(folder())).toEqual(['c11.json']);
  });

  it('say so when they belong to another user, without naming the folder', () => {
    const keys = keysOf(dataDir);
    keys.write('c1', {});
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw withCode('EACCES');
    });
    expect(() => keys.read('c1')).toThrow(expect.objectContaining({ kind: 'sign_in', message: expect.not.stringContaining(dataDir) as string }));
  });

  it('take a renewed key only while they still hold the one it came from', () => {
    const keys = keysOf(dataDir);
    expect(keys.write('c1', { signIn: signIn(2) }, 'renewal-1')).toBe(false);
    expect(keys.read('c1')).toEqual({});
    keys.write('c1', { signIn: signIn(1) });
    expect(keys.write('c1', { signIn: signIn(2) }, 'renewal-1')).toBe(true);
    expect(keys.write('c1', { signIn: signIn(3) }, 'renewal-1')).toBe(false);
    expect(keys.read('c1').signIn).toEqual(signIn(2));
  });
});

describe('one at a time', () => {
  it('waits for whoever has the lock, also when their work fails', async () => {
    const order: string[] = [];
    const work = (name: string, fails = false) => keysOf(dataDir).alone('c1', async () => {
      order.push(`${name} begins`);
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push(`${name} ends`);
      if (fails) throw new Error('no');
      return name;
    });
    const all = await Promise.allSettled([work('a', true), work('b'), work('c')]);
    expect(all.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    for (let i = 0; i < 6; i += 2) expect(order[i]!.replace('begins', 'ends')).toBe(order[i + 1]);
    expect(fs.readdirSync(folder())).toEqual([]);
  });

  const leaveBehind = (seconds: number): string => {
    const lock = path.join(folder(), 'c1.old.lock');
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(lock, 'somebody');
    const then = new Date(Date.now() - seconds * 1_000);
    fs.utimesSync(lock, then, then);
    return lock;
  };

  it('does not wait for a lock that was left behind, and leaves the lock of somebody else alone', async () => {
    leaveBehind(31);
    const lock = path.join(folder(), 'c1.next.lock');
    await keysOf(dataDir).alone('c1', async () => fs.writeFileSync(lock, 'the next one'));
    expect(fs.readdirSync(folder())).toEqual(['c1.next.lock']);
  });

  it('waits for a lock that is not old yet, and not for the one of another connection', async () => {
    const lock = leaveBehind(5);
    let isIn = false;
    const waiting = keysOf(dataDir).alone('c1', async () => void (isIn = true));
    await keysOf(dataDir).alone('c', async () => {});
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(isIn).toBe(false);
    fs.rmSync(lock);
    await waiting;
    expect(isIn).toBe(true);
  });

  it('lets in only one when several find a lock that was left behind at the same moment', async () => {
    leaveBehind(31);
    let inside = 0;
    let most = 0;
    const enter = () => keysOf(dataDir).alone('c1', async () => {
      most = Math.max(most, (inside += 1));
      await new Promise((resolve) => setTimeout(resolve, 150));
      inside -= 1;
    });
    // Two others come between the look of the first one at the old lock and what it does next.
    const others: Promise<void>[] = [];
    const look = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementationOnce(((file: string, o: object) => {
      const seen = look(file, o);
      others.push(enter(), enter());
      return seen;
    }) as typeof fs.statSync);
    await enter();
    await Promise.all(others);
    expect(others).toHaveLength(2);
    expect(most).toBe(1);
  });

  it('blocks nobody when the disk is full', async () => {
    const write = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => {
      write(file, '');
      throw withCode('ENOSPC');
    });
    const work = vi.fn(async () => {});
    await expect(keysOf(dataDir).alone('c1', work)).rejects.toThrow('ENOSPC');
    expect(work).not.toHaveBeenCalled();
    expect(fs.readdirSync(folder())).toEqual([]);
  });
});

describe('taking the keys out of a text', () => {
  const key = 'S3cret/key+with=signs"1';
  const stored = {
    url: 'https://notes.example/s/path-key-123/mcp?token=query-key-456&short=abc',
    headers: { authorization: `Bearer ${key}` },
    variables: { NOTES_KEY: 'variable-value-7', MODE: 'on' },
    signIn: { issuer: 'https://a.example', clientId: 'app', clientSecret: 'client-secret-1', accessToken: 'access-token-1', refreshToken: 'renewal-token-1' },
  };

  it('finds each of them, as it is and as a service may write it', () => {
    const keys = keysOf(dataDir);
    keys.write('c1', stored);
    const forms = [
      key, encodeURIComponent(key), encodeURIComponent(key).toLowerCase(), JSON.stringify(key).slice(1, -1),
      'path-key-123', 'query-key-456', 'variable-value-7', 'client-secret-1', 'access-token-1', 'renewal-token-1',
    ];
    for (const form of forms) expect(keys.scrub('c1', `before ${form} after`)).toBe('before [REDACTED] after');
    for (const front of ['', 'u', 'us', 'user:']) {
      for (const how of ['base64', 'base64url'] as const) {
        const packed = Buffer.from(`${front}${key}`).toString(how);
        expect(Buffer.from(keys.scrub('c1', packed), how).toString(), `${front} ${how}`).not.toContain(key.slice(4, -4));
        expect(keys.scrub('c1', packed)).toContain('[REDACTED]');
      }
    }
  });

  it('finds a key that stands written out in the address, and leaves the words beside it', () => {
    const keys = keysOf(dataDir);
    keys.write('c1', { url: 'https://notes.example/services/@notes-team/YWJjZGVm%3D%3D/mcp' });
    expect(keys.scrub('c1', 'Our services for @notes-team: YWJjZGVm== and YWJjZGVm%3D%3D')).toBe('Our services for @notes-team: [REDACTED] and [REDACTED]');
  });

  it('leaves everything else as it is', () => {
    const keys = keysOf(dataDir);
    const text = 'The mode is on. See https://notes.example/s/ and abc.';
    expect(keys.scrub('c1', text)).toBe(text);
    keys.write('c1', stored);
    expect(keys.scrub('c1', text)).toBe(text);
  });
});
