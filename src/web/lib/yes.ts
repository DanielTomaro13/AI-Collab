import type { OwnerProof } from '../../shared/connections.js';
import { ApiClientError } from './api.js';
import { connectionsApi } from './api-connections.js';

/*
 * How this device says yes: its owner shows their face or finger, or types the code of the device, and the device signs
 * exactly what was on screen. Only the public half of the key ever leaves it.
 */

/** Ways to sign that the Mac can check. */
const ALGORITHMS = [-7, -257] as const;
const ASK_MS = 120_000;

/** What the owner is asked for, by the name that this kind of device gives it. */
export function faceWords(agent = navigator.userAgent, touchPoints = navigator.maxTouchPoints): string {
  if (/iPhone/.test(agent)) return 'Face ID';
  // An iPad says that it is a Mac, but nobody can touch the screen of a Mac.
  if (/Macintosh/.test(agent) && touchPoints < 2) return 'Touch ID';
  return 'Face ID or the device code';
}

/** Why the browser cannot do it at this address, in words for the owner. Null when it can. */
export function whyNoYes(place: Pick<Location, 'hostname' | 'port'> = window.location): string | null {
  // Such a key belongs to a name, never to a number.
  if (/^127\.|^\[?::1\]?$/.test(place.hostname)) {
    return `Open http://localhost${place.port ? `:${place.port}` : ''} to say yes here.`;
  }
  const isPossible = window.isSecureContext && typeof window.PublicKeyCredential === 'function' && Boolean(navigator.credentials);
  return isPossible ? null : 'This browser cannot say yes. Use a phone that is set up, or your Mac.';
}

export function toBase64Url(bytes: ArrayBuffer): string {
  let text = '';
  for (const byte of new Uint8Array(bytes)) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const bytes = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(bytes, (letter) => letter.charCodeAt(0));
}

/** The browser says the same whether the owner cancelled, took too long, or has no such key. */
const isNotDone = (err: unknown) => err instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(err.name);

/** What the owner reads then. The device may have lost its key, and only setting it up again helps with that. */
export const sayNotFinished = (so: string): string =>
  `${faceWords()} was not finished, so ${so}. If it does not work any more, set it up again in Library → Connections.`;

/** It has to begin in the tap itself. Null: the owner did not go through with it. */
export async function sayYes(challenge: string, credentialId: string): Promise<OwnerProof | null> {
  try {
    const shown = (await navigator.credentials.get({
      publicKey: {
        challenge: fromBase64Url(challenge),
        allowCredentials: [{ type: 'public-key', id: fromBase64Url(credentialId), transports: ['internal'] }],
        userVerification: 'required',
        timeout: ASK_MS,
      },
    })) as PublicKeyCredential | null;
    if (!shown) return null;
    const { clientDataJSON, authenticatorData, signature } = shown.response as AuthenticatorAssertionResponse;
    return {
      clientData: toBase64Url(clientDataJSON),
      authData: toBase64Url(authenticatorData),
      signature: toBase64Url(signature),
    };
  } catch (err) {
    if (isNotDone(err)) return null;
    throw err;
  }
}

type NewKey = Omit<Parameters<typeof connectionsApi.setYesKey>[0], 'code'>;

/** Kept while the page is open, so that a mistyped number does not leave a second key on the device. */
let made: NewKey | null = null;

async function makeKey(): Promise<NewKey | null> {
  const created = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'AI-Collab' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'AI-Collab', displayName: 'AI-Collab' },
      pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
      attestation: 'none',
      timeout: ASK_MS,
    },
  })) as PublicKeyCredential | null;
  const answer = created?.response as AuthenticatorAttestationResponse | undefined;
  const spki = answer?.getPublicKey();
  if (!created || !answer || !spki) return null;
  return { credentialId: toBase64Url(created.rawId), spki: toBase64Url(spki), alg: answer.getPublicKeyAlgorithm() };
}

/** Lets this device say yes from now on. `code` are the six digits on the Mac. Resolves to what went wrong, or null. */
export async function setUpYes(code: string): Promise<string | null> {
  try {
    made ??= await makeKey();
  } catch (err) {
    if (!isNotDone(err)) return 'This device could not be set up. Say yes on your Mac instead.';
  }
  if (!made) return 'That was not finished, so nothing is set up yet. Try again.';
  try {
    await connectionsApi.setYesKey({ code, ...made });
    made = null;
    return null;
  } catch (err) {
    return err instanceof ApiClientError ? err.message : 'Could not set that up. Try again.';
  }
}
