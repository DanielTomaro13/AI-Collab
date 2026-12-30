import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { challengeFor, checkProof, isUsableKey, newDeviceCode, originsOf, takeDeviceCode } from '../src/server/security/owner-yes.js';
import type { OwnerAct, OwnerProof } from '../src/shared/connections.js';
import { newDevice, type Signing } from './yes-device.js';

const ORIGIN = 'https://example.ts.net';
const MINUTE = 60_000;
/** The beginning of one of the five minutes in which a text to sign counts. */
const NOW = 5 * MINUTE * 6_000_000;
const ACT: OwnerAct = { do: 'answer', call: 'call-1', digest: 'abc', answer: 'once' };
const device = newDevice(ORIGIN);
let session = '';
beforeEach(() => (session = `session-${Math.random()}`));

const check = (proof: OwnerProof, o: { act?: OwnerAct; now?: number; key?: typeof device.key; sessionId?: string; origins?: string[] } = {}) =>
  checkProof(o.key ?? device.key, o.act ?? ACT, proof, { sessionId: o.sessionId ?? session, origins: o.origins ?? ['http://localhost:8787', ORIGIN], now: o.now ?? NOW });
const says = (o?: Signing, act: OwnerAct = ACT, now = NOW) => device.says(challengeFor(act, session, now), o);

describe('a yes of the owner', () => {
  it.each([-7, -257] as const)('counts with a key of the kind %s', (alg) => {
    const other = newDevice(ORIGIN, alg);
    expect(isUsableKey(other.key)).toBe(true);
    expect(check(other.says(challengeFor(ACT, session, NOW)), { key: other.key })).toBe('ok');
  });

  it('counts once', () => {
    const proof = says();
    expect(check(proof)).toBe('ok');
    expect(check(proof)).toBe('proof_old');
    // Signed again it is another one.
    expect(check(says())).toBe('ok');
  });

  it('counts once also when it is written in another way', () => {
    const first = says();
    const second = says();
    expect(second.signature).not.toBe(first.signature);
    expect(check(first)).toBe('ok');
    expect(check(second)).toBe('proof_old');
  });

  it('counts for some minutes', () => {
    expect(check(says(), { now: NOW + 9 * MINUTE })).toBe('ok');
    expect(check(says(), { now: NOW + 10 * MINUTE })).toBe('proof_old');
    expect(check(says({}, ACT, NOW + 10 * MINUTE))).toBe('proof_old');
  });

  it.each<[string, OwnerAct]>([
    ['another step', { ...ACT, call: 'call-2' }],
    ['other values', { ...ACT, digest: 'abd' }],
    ['more than once', { ...ACT, answer: 'always' }],
    ['something else', { do: 'use', thread: 'abc', connection: 'call-1' }],
  ])('does not count for %s', (_what, act) => {
    expect(check(says(), { act })).toBe('proof_old');
  });

  it('does not count for a connection elsewhere', () => {
    const use: OwnerAct = { do: 'use', thread: 'work', connection: 'notes' };
    for (const act of [{ ...use, thread: 'private' }, { ...use, thread: null }, { ...use, connection: 'mail' }] as OwnerAct[]) {
      expect(check(says({}, use), { act })).toBe('proof_old');
    }
    expect(check(says({}, use), { act: use })).toBe('ok');
  });

  it('does not count for another session', () => {
    expect(check(says(), { sessionId: 'another' })).toBe('proof_old');
  });

  it.each<[string, Signing]>([
    ['the setting up of a key', { type: 'webauthn.create' }],
    ['another page', { origin: 'https://example.ts.net.example.com' }],
    ['the same name without https', { origin: 'http://example.ts.net' }],
    ['a page inside another one', { crossOrigin: true }],
    ['a page that says something strange about that', { crossOrigin: 'no' }],
    ['a key for another name', { name: 'test.ts.net' }],
    ['a device with nobody there', { flags: 4 }],
    ['a device that did not check who it is', { flags: 1 }],
  ])('does not count from %s', (_what, lie) => {
    expect(check(says(lie))).toBe('proof_wrong');
  });

  it('does not count when one letter of it is another one', () => {
    const proof = says();
    for (const part of ['clientData', 'authData', 'signature'] as const) {
      const bytes = Buffer.from(proof[part], 'base64url');
      for (const at of [0, 12, bytes.length - 1]) {
        const changed = Buffer.from(bytes);
        changed[at]! ^= 1;
        expect(check({ ...proof, [part]: changed.toString('base64url') })).toBe('proof_wrong');
      }
      expect(check({ ...proof, [part]: '' })).toBe('proof_wrong');
    }
    expect(check(proof)).toBe('ok');
  });

  it('does not count with the key of another device, or at an address for which the key was not made', () => {
    expect(check(says(), { key: newDevice(ORIGIN).key })).toBe('proof_wrong');
    expect(check(says({ origin: 'http://localhost:8787' }))).toBe('proof_wrong');
    expect(check(says(), { origins: ['http://localhost:8787'] })).toBe('proof_wrong');
    expect(check(says(), { key: { ...device.key, alg: -257 } })).toBe('proof_wrong');
  });

  it('is not possible with a key of an unknown kind', () => {
    for (const spki of ['', 'AAAA', randomSpki()]) expect(isUsableKey({ spki, alg: -7 })).toBe(false);
    expect(isUsableKey({ spki: device.key.spki, alg: -257 })).toBe(false);
  });
});

const randomSpki = (): string => Buffer.alloc(91, 7).toString('base64url');

describe('the addresses at which a device may say yes', () => {
  it('are https, and this Mac by its name', () => {
    const of = (publicUrl: string | null, allowedHosts: string[], bound: number | undefined = 8787) => originsOf({ publicUrl, allowedHosts, port: 8787 }, bound);
    expect(of(`${ORIGIN}/`, ['example.ts.net', 'test.ts.net:8443'])).toEqual([ORIGIN, 'https://test.ts.net:8443', 'http://localhost:8787']);
    expect(of('http://192.168.1.5:8787', [])).toEqual(['http://localhost:8787']);
    expect(of(null, ['', 'no host at all'], undefined)).toEqual(['http://localhost:8787']);
    expect(originsOf({ publicUrl: null, allowedHosts: [], port: 0 }, 4321)).toEqual(['http://localhost:4321']);
  });
});

describe('the number that the Mac shows', () => {
  let folder: string;
  beforeEach(() => (folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-code-'))));
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = () => path.join(folder, 'connections', 'device-code.json');
  const another = (code: string): string => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

  it('works once, and is not written down', () => {
    const { code, until } = newDeviceCode(folder, NOW);
    expect(code).toMatch(/^\d{6}$/);
    expect(until).toBe(NOW + 10 * MINUTE);
    expect(fs.readFileSync(file(), 'utf8')).not.toContain(code);
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect(takeDeviceCode(folder, another(code), NOW)).toBe('wrong');
    expect(takeDeviceCode(folder, code, NOW)).toBe('ok');
    expect(takeDeviceCode(folder, code, NOW)).toBe('over');
  });

  it('is over after ten minutes, after five wrong ones, and when there is a newer one', () => {
    const old = newDeviceCode(folder, NOW).code;
    expect(takeDeviceCode(folder, old, NOW + 10 * MINUTE)).toBe('over');
    expect(takeDeviceCode(folder, old, NOW - 1)).toBe('over');
    let { code } = newDeviceCode(folder, NOW);
    for (let i = 0; i < 5; i += 1) expect(takeDeviceCode(folder, another(code), NOW)).toBe('wrong');
    expect(takeDeviceCode(folder, code, NOW)).toBe('over');
    do ({ code } = newDeviceCode(folder, NOW)); while (code === old);
    expect(takeDeviceCode(folder, old, NOW)).toBe('wrong');
    expect(takeDeviceCode(folder, code, NOW)).toBe('ok');
  });

  it('is nothing without a file, or with one that cannot be read', () => {
    expect(takeDeviceCode(folder, '123456', NOW)).toBe('over');
    fs.mkdirSync(path.dirname(file()));
    fs.writeFileSync(file(), '{"tries":');
    expect(takeDeviceCode(folder, '123456', NOW)).toBe('over');
  });
});
