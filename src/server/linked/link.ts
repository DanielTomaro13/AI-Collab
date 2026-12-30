import type { ProviderId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';
import { LinkedStore } from './store.js';
import type { OpenLink } from './types.js';

export type NoLink = { why: 'gone' | 'off' | 'not_here' };

/**
 * The only way to the address and the key of a linked AI. It reads the row and the file each time, because the page on
 * the Mac is another process, and both have to agree. Until the files are built, nothing is open.
 */
export function openLink(deps: { db: DbClient; dataDir: string }, id: ProviderId): OpenLink | NoLink {
  const ai = new LinkedStore(deps.db).get(id);
  if (!ai || ai.removedAt !== null) return { why: 'gone' };
  return { why: ai.isOn ? 'not_here' : 'off' };
}
