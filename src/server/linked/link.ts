import type { ProviderId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';
import { permitsOf } from './permit.js';
import { isWhole } from './place.js';
import { LinkedStore } from './store.js';
import type { OpenLink } from './types.js';

export type NoLink = { why: 'gone' | 'off' | 'not_here' };

/** Whether the row in the database and the file with address and key say the same. Otherwise nothing is sent. */
export const agrees = ({ ai, permit }: OpenLink): boolean =>
  ai.address === permit.address && ai.place === permit.place && isWhole(permit);

/**
 * The only way to the address and the key of a linked AI. It reads the row and the file each time, because the page on
 * the Mac is another process, and both have to agree. So a restored or changed database leads nowhere new.
 */
export function openLink(deps: { db: DbClient; dataDir: string }, id: ProviderId): OpenLink | NoLink {
  const ai = new LinkedStore(deps.db).get(id);
  if (!ai || ai.removedAt !== null) return { why: 'gone' };
  if (!ai.isOn) return { why: 'off' };
  const permit = permitsOf(deps.dataDir).read(ai.id);
  return permit && agrees({ ai, permit }) ? { ai, permit } : { why: 'not_here' };
}
