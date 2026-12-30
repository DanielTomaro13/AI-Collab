import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keysOf } from '../src/server/connections/keys.js';

let dataDir: string;
beforeEach(() => void (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-keys-'))));
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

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

  it('does not wait for a lock that was left behind, and leaves the lock of somebody else alone', async () => {
    const lock = path.join(folder(), 'c1.lock');
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(lock, 'somebody');
    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(lock, old, old);
    await keysOf(dataDir).alone('c1', async () => fs.writeFileSync(lock, 'the next one'));
    expect(fs.readFileSync(lock, 'utf8')).toBe('the next one');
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

  it('leaves everything else as it is', () => {
    const keys = keysOf(dataDir);
    const text = 'The mode is on. See https://notes.example/s/ and abc.';
    expect(keys.scrub('c1', text)).toBe(text);
    keys.write('c1', stored);
    expect(keys.scrub('c1', text)).toBe(text);
  });
});
