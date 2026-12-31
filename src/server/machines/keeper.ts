import fs from 'node:fs';
import path from 'node:path';
import { MACHINE_LIMITS } from '../../shared/machines.js';
import type { DbClient } from '../db/client.js';
import type { Logger } from '../logger.js';
import type { Place } from './places/types.js';
import type { SetupRecord } from './setup.js';
import { otherName } from './states.js';
import type { MachineRecord, MachineStore } from './store.js';

export interface KeeperDeps {
  place: Place;
  store: MachineStore;
  setup: SetupRecord;
  logger: Logger;
}

/**
 * At the start of the app. Whatever is on went on before the app ended, and nobody holds it. A machine of this set-up that no
 * row knows is deleted, and so is one whose conversation is gone. Those of others are left alone, also when they are in the
 * same folder. While workspaces are switched off nothing unknown is deleted, because an older backup may have been restored,
 * and that can be taken back. Belongs into the row of the holder, before anything is switched on.
 */
export async function tidyMachines({ place, store, setup, logger }: KeeperDeps): Promise<void> {
  const there = (await place.list()).filter(({ ref }) => ref.includes(setup.tag));
  const refs = new Set(there.map(({ ref }) => ref));
  // A backup may be older than the last going back, and that gave the workspace another name. It is still the one of its conversation.
  for (const record of place.states ? store.list() : []) {
    const other = otherName(record, [...refs]);
    if (other === null) continue;
    store.moved(record.id, other);
    logger.info('workspace_found', { ref: other });
  }
  const known = new Map(store.list().filter(({ ref }) => ref !== null).map((one) => [one.ref!, one]));
  for (const { ref, isOn } of there) {
    try {
      const record = known.get(ref);
      if (!record && !setup.isOn) {
        if (isOn) await place.off(ref);
        continue;
      }
      if (!record?.threadId) {
        await place.remove(ref);
        if (record) store.forget(record.id);
        logger.info('workspace_removed', { ref, why: record ? 'conversation' : 'unknown' });
        continue;
      }
      if (isOn) await place.off(ref);
      store.measured(record.id, await place.bytes(ref));
    } catch (error) {
      // The next start tries again. Until then the one that wakes first switches it off.
      logger.warn('workspace_not_tidy', { ref, error: String(error) });
    }
  }
  for (const record of store.list()) {
    // Nothing of these is on the disk any more.
    if (record.threadId === null && (record.ref === null || !refs.has(record.ref))) store.forget(record.id);
    else if (record.ref !== null && !refs.has(record.ref)) store.unmade(record.id);
  }
}

/** Unused for a long time. The owner decides. */
export const offersDelete = ({ ref, usedAt }: Pick<MachineRecord, 'ref' | 'usedAt'>, now: number): boolean =>
  ref !== null && now - usedAt >= MACHINE_LIMITS.offerDeleteMs;

/** One folder for each conversation, so that it can go with it. */
export const madeDirOf = (madeDir: string, threadId: string): string => {
  if (!/^[\w-]{1,80}$/.test(threadId)) throw new Error('This is no id of a conversation.');
  return path.join(madeDir, threadId);
};

/** Copies of finished files whose conversation is gone. */
export function tidyMade(db: DbClient, madeDir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(madeDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!db.get('SELECT 1 FROM threads WHERE id = ?', name)) fs.rmSync(path.join(madeDir, name), { recursive: true, force: true });
  }
}
