import type { OwnerAct, OwnerProof } from '../../shared/connections.js';
import type { AppConfig } from '../config.js';
import type { YesKey } from '../connections/types.js';

/*
 * The proof that the owner is at the device, with Face ID, Touch ID or the code of the device, and says yes to exactly
 * one thing. Not built yet: until then nobody can say yes from a device.
 */

/** What the device signs for this act. It counts for this session and for a few minutes. */
export function challengeFor(_act: OwnerAct, _sessionId: string, _now: number): string {
  return '';
}

/** `proof_old`: the page has to load again. Each proof counts once. */
export function checkProof(
  _key: YesKey,
  _act: OwnerAct,
  _proof: OwnerProof,
  _from: { sessionId: string; origins: string[]; now: number },
): 'ok' | 'proof_old' | 'proof_wrong' {
  return 'proof_wrong';
}

/** The addresses at which this app is open, and where a device may say yes: https, or `http://localhost:<port>`. */
export function originsOf(_config: AppConfig, _boundPort: number | undefined): string[] {
  return [];
}

/** Six digits for the page on the Mac. Whoever types them on a device lets that device say yes from then on. */
export function newDeviceCode(_dataDir: string): { code: string; until: number } {
  throw new Error('A device cannot be set up yet.');
}
