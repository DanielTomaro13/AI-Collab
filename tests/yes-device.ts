import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { YesKey } from '../src/server/connections/types.js';
import type { OwnerProof } from '../src/shared/connections.js';

const sha = (data: string | Buffer): Buffer => createHash('sha256').update(data).digest();

/** What a device puts into a proof. A test can lie about each part of it. */
export interface Signing {
  type?: string;
  origin?: string;
  crossOrigin?: unknown;
  /** The name that the key was made for, as the device hashes it. */
  name?: string;
  /** 1: somebody is there. 4: it was the owner. */
  flags?: number;
}

export interface Device {
  key: YesKey;
  says(challenge: string, o?: Signing): OwnerProof;
}

/** A phone or a Mac with a key of its own for one address, without Face ID. */
export function newDevice(origin: string, alg: YesKey['alg'] = -7): Device {
  const { hostname } = new URL(origin);
  const { privateKey, publicKey } = alg === -7 ? generateKeyPairSync('ec', { namedCurve: 'P-256' }) : generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    key: { credentialId: randomBytes(16).toString('base64url'), spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), alg, rpId: hostname, at: 1 },
    says(challenge, { type = 'webauthn.get', origin: from = origin, crossOrigin = false, name = hostname, flags = 5 } = {}) {
      const clientData = Buffer.from(JSON.stringify({ type, challenge, origin: from, crossOrigin }));
      const authData = Buffer.concat([sha(name), Buffer.from([flags, 0, 0, 0, 0])]);
      const signature = sign('sha256', Buffer.concat([authData, sha(clientData)]), privateKey);
      return { clientData: clientData.toString('base64url'), authData: authData.toString('base64url'), signature: signature.toString('base64url') };
    },
  };
}
