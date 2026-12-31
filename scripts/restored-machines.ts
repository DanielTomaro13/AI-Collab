import type { DbClient } from '../src/server/db/client.js';
import { MACHINES_COMMAND } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';

/** Whether workspaces are set up in a database, and who may use them there. */
export interface MachinesNow {
  agents: ProviderId[];
  machines: number;
}

const hasTable = (db: DbClient): boolean => Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'machine_setup'"));

/** Null: nothing was set up, or the database is older than that. */
export function readMachines(db: DbClient): MachinesNow | null {
  const row = hasTable(db) ? db.get<{ agents: string }>('SELECT agents_json AS agents FROM machine_setup') : undefined;
  if (!row) return null;
  const { machines } = db.get<{ machines: number }>('SELECT COUNT(*) AS machines FROM machines WHERE ref IS NOT NULL')!;
  return { agents: JSON.parse(row.agents) as ProviderId[], machines };
}

/**
 * After a restore workspaces are switched off, and whoever may not use them now does not get them back. While they are off,
 * the app also deletes none that it does not know: they belong to conversations that are not in the older data, and come
 * back with them when the restore is taken back. `now` is null when what there is now cannot be told.
 */
export function keepMachinesOff(backup: DbClient, now: MachinesNow | null): string[] {
  const before = readMachines(backup);
  if (!before) return now ? [`Workspaces were not set up yet when this backup was made. Set them up again: ${MACHINES_COMMAND}\n`] : [];
  const agents = now ? before.agents.filter((agent) => now.agents.includes(agent)) : before.agents;
  backup.run('UPDATE machine_setup SET is_on = 0, agents_json = ?', JSON.stringify(agents));
  return [`Workspaces are switched off. Look at them on your Mac: ${MACHINES_COMMAND}\n`];
}
