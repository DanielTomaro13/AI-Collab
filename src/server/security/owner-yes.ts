import { createHash, createHmac, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { OwnerAct, OwnerProof } from '../../shared/connections.js';
import type { AppConfig } from '../config.js';
import { canonicalJson } from '../connections/digest.js';
import { writePrivately } from '../connections/keys.js';
import type { YesKey } from '../connections/types.js';

/*
 * The proof that the owner is at the device, with Face ID, Touch ID or the code of the device, and says yes to exactly
 * one thing. The device signs a text that names this thing, with a key that never leaves it.
 */

/** What a device sends of its key and its signatures. */
export const Signed = z.string().regex(/^[A-Za-z0-9_-]{1,4000}$/);
export const ProofSchema = z.strictObject({ clientData: Signed, authData: Signed, signature: Signed });

/** A text to sign counts in the five minutes in which it was handed out, and in the next five. */
const SLOT_MS = 5 * 60_000;
const CODE_MS = 10 * 60_000;
const CODE_TRIES = 5;
const CODE_FILE = path.join('connections', 'device-code.json');
/** In the second part of what a device signs: somebody was there, and it was the owner of the device. */
const PRESENT_AND_VERIFIED = 0x05;

/** Of this start of the app, so that nothing that was signed before counts. */
const secret = randomBytes(32);
/** How often each act was accepted lately. The next text for it is another one, so no proof counts twice. */
const accepted = new Map<string, { times: number; at: number }>();

const sha = (data: string | Buffer): Buffer => createHash('sha256').update(data).digest();
const bytes = (text: string): Buffer => Buffer.from(text, 'base64url');
const slotOf = (now: number): number => Math.floor(now / SLOT_MS);
const nameOf = (act: OwnerAct, sessionId: string): string => `${sessionId}\n${canonicalJson(act)}`;

function challengeIn(slot: number, act: OwnerAct, sessionId: string): string {
  const { times } = accepted.get(nameOf(act, sessionId)) ?? { times: 0 };
  const nonce = createHmac('sha256', secret).update(`${sessionId}|${slot}|${times}`).digest('base64url');
  return sha(`ai-collab-yes\n${nonce}\n${canonicalJson(act)}`).toString('base64url');
}

/** What the device signs for this act. It counts for this session, for a few minutes and once. */
export const challengeFor = (act: OwnerAct, sessionId: string, now: number): string => challengeIn(slotOf(now), act, sessionId);

/** A public key of a kind that devices make for this, or null. */
function readKey({ spki, alg }: Pick<YesKey, 'spki' | 'alg'>): KeyObject | null {
  try {
    const key = createPublicKey({ key: bytes(spki), format: 'der', type: 'spki' });
    const { namedCurve, modulusLength = 0 } = key.asymmetricKeyDetails ?? {};
    const fits = alg === -7 ? key.asymmetricKeyType === 'ec' && namedCurve === 'prime256v1' : key.asymmetricKeyType === 'rsa' && modulusLength >= 2048;
    return fits ? key : null;
  } catch {
    return null;
  }
}

export const isUsableKey = (key: Pick<YesKey, 'spki' | 'alg'>): boolean => readKey(key) !== null;

/** The text that was signed, if the key's own device signed it here with its owner present. */
function signedText(key: YesKey, { clientData, authData, signature }: OwnerProof, origins: readonly string[]): string | null {
  const publicKey = readKey(key);
  const [client, about] = [bytes(clientData), bytes(authData)];
  if (!publicKey || about.length < 37) return null;
  let said: { type?: unknown; origin?: unknown; challenge?: unknown; crossOrigin?: unknown };
  try {
    said = Object(JSON.parse(client.toString('utf8'))) as typeof said;
  } catch {
    return null;
  }
  if (said.type !== 'webauthn.get' || typeof said.challenge !== 'string' || typeof said.origin !== 'string') return null;
  if (!origins.includes(said.origin) || (said.crossOrigin ?? false) !== false) return null;
  if (new URL(said.origin).hostname !== key.rpId || !about.subarray(0, 32).equals(sha(key.rpId))) return null;
  if ((about[32]! & PRESENT_AND_VERIFIED) !== PRESENT_AND_VERIFIED) return null;
  return verify('sha256', Buffer.concat([about, sha(client)]), publicKey, bytes(signature)) ? said.challenge : null;
}

/** `proof_old`: the page has to load again. Each proof counts once. */
export function checkProof(
  key: YesKey,
  act: OwnerAct,
  proof: OwnerProof,
  { sessionId, origins, now }: { sessionId: string; origins: string[]; now: number },
): 'ok' | 'proof_old' | 'proof_wrong' {
  const signed = signedText(key, proof, origins);
  if (signed === null) return 'proof_wrong';
  if (![slotOf(now), slotOf(now) - 1].some((slot) => challengeIn(slot, act, sessionId) === signed)) return 'proof_old';
  for (const [name, { at }] of accepted) if (slotOf(at) < slotOf(now) - 1) accepted.delete(name);
  const name = nameOf(act, sessionId);
  accepted.set(name, { times: (accepted.get(name)?.times ?? 0) + 1, at: now });
  return 'ok';
}

/** The addresses at which this app is open, and where a device may say yes: https, or `http://localhost:<port>`. */
export function originsOf(config: Pick<AppConfig, 'publicUrl' | 'allowedHosts' | 'port'>, boundPort: number | undefined): string[] {
  const hosts = config.allowedHosts.map((host) => `https://${host.trim()}`);
  const outside = [config.publicUrl ?? '', ...hosts].filter((address) => address.startsWith('https://') && URL.canParse(address));
  const ports = [boundPort, config.port].filter((port) => port !== undefined && port > 0);
  return [...new Set([...outside, ...ports.map((port) => `http://localhost:${port}`)].map((address) => new URL(address).origin))];
}

interface DeviceCode { salt: string; hash: string; until: number; tries: number }
const codeHash = (salt: string, code: string): string => sha(`${salt}\n${code}`).toString('base64url');

/** Six digits for the page on the Mac. Whoever types them on a device lets that device say yes from then on. */
export function newDeviceCode(dataDir: string, now = Date.now()): { code: string; until: number } {
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const salt = randomBytes(16).toString('base64url');
  const stored: DeviceCode = { salt, hash: codeHash(salt, code), until: now + CODE_MS, tries: CODE_TRIES };
  writePrivately(path.join(dataDir, CODE_FILE), JSON.stringify(stored));
  return { code, until: stored.until };
}

/** Uses the digits up. `over`: there are none now, their time is over, or there were too many wrong ones. */
export function takeDeviceCode(dataDir: string, code: string, now = Date.now()): 'ok' | 'wrong' | 'over' {
  const file = path.join(dataDir, CODE_FILE);
  let stored: DeviceCode;
  try {
    stored = JSON.parse(fs.readFileSync(file, 'utf8')) as DeviceCode;
  } catch {
    return 'over';
  }
  if (!(stored.tries > 0) || !(now < stored.until) || now < stored.until - CODE_MS) return 'over';
  // Counted before it is compared, so that a crash gives nobody another try.
  writePrivately(file, JSON.stringify({ ...stored, tries: stored.tries - 1 }));
  if (!timingSafeEqual(Buffer.from(codeHash(stored.salt, code)), Buffer.from(stored.hash))) return 'wrong';
  fs.rmSync(file, { force: true });
  return 'ok';
}
