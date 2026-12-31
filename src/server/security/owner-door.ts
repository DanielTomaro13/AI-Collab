import type { AnswerResult, OwnerAct, OwnerProof } from '../../shared/connections.js';
import type { YesKey } from '../connections/types.js';
import type { AppConfig } from '../config.js';
import type { Repository } from '../db/repo.js';
import type { AuthContext } from './auth.js';
import { challengeFor, checkProof, originsOf } from './owner-yes.js';

/** How long a device may take from its yes to the first message of a new conversation. */
const PERMISSION_MS = 60 * 60_000;

/** With what a route answers that takes a proof. */
export const STATUS: Record<AnswerResult, 200 | 403 | 409> = { taken: 200, already: 409, over: 409, other: 409, proof_old: 409, proof_wrong: 403, no_key: 403 };

/** What devices may do in the next conversation that they begin. Kept in memory only. */
export class Permissions {
  private readonly until = new Map<string, number>();

  private static key = (sessionId: string, id: string): string => `${sessionId} ${id}`;

  add(sessionId: string, id: string): void {
    for (const [key, until] of this.until) if (until <= Date.now()) this.until.delete(key);
    this.until.set(Permissions.key(sessionId, id), Date.now() + PERMISSION_MS);
  }

  has = (sessionId: string | null, id: string): boolean => (this.until.get(Permissions.key(sessionId ?? '', id)) ?? 0) > Date.now();

  take(sessionId: string, id: string): void {
    this.until.delete(Permissions.key(sessionId, id));
  }
}

/** Where a device shows that its owner is there and says yes. */
export interface OwnerDoor {
  /** The key of the device that asks, as long as the app is still open at the address for which it was made. */
  keyOf(auth: AuthContext): { sessionId: string; key: YesKey; origins: string[] } | null;
  prove(auth: AuthContext, act: OwnerAct, proof: OwnerProof): 'ok' | 'proof_old' | 'proof_wrong' | 'no_key';
  /** What the device signs for this. Null: it cannot say yes. */
  challengeOf(auth: AuthContext, act: OwnerAct): string | null;
}

export function ownerDoor({ config, repo, getBoundPort }: {
  config: AppConfig;
  repo: Pick<Repository, 'yesKeyOf'>;
  /** Of the app itself, for the addresses at which a device may say yes. */
  getBoundPort(): number | undefined;
}): OwnerDoor {
  const keyOf: OwnerDoor['keyOf'] = (auth) => {
    const key = auth.kind === 'session' && auth.sessionId ? repo.yesKeyOf(auth.sessionId) : null;
    const origins = originsOf(config, getBoundPort());
    return key && origins.some((origin) => new URL(origin).hostname === key.rpId) ? { sessionId: auth.sessionId!, key, origins } : null;
  };
  return {
    keyOf,
    prove(auth, act, proof) {
      const device = keyOf(auth);
      if (!device) return 'no_key';
      return checkProof(device.key, act, proof, { ...device, now: Date.now() });
    },
    challengeOf(auth, act) {
      const device = keyOf(auth);
      return device && challengeFor(act, device.sessionId, Date.now());
    },
  };
}
