import type { OwnerProof } from '../../shared/connections.js';

/*
 * How this device says yes: with Face ID, Touch ID or its code. Not built yet, so it cannot.
 */

/** Whether the browser of this device, at this address, could do it at all. */
export function canSayYes(): boolean {
  return false;
}

/** Asks for the face of the owner. It has to begin in the tap itself. Null: they did not go through with it. */
export async function sayYes(_challenge: string, _credentialId: string): Promise<OwnerProof | null> {
  return null;
}

/** Lets this device say yes from now on. Resolves to what went wrong, or null. */
export async function setUpYes(_code: string): Promise<string | null> {
  return 'This device cannot be set up yet.';
}
