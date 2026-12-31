import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isBuiltIn, PROVIDER_IDS, type ProviderId } from '../../shared/types.js';
import type { MachinePlace, MachineSetup, MachineSize, WallCheck } from '../../shared/machines.js';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';

/**
 * What was set up once on this Mac. It is read from the database each time, because `npm run workspaces` writes it from a
 * process of its own. A file in the folder of the machines says that this very database set them up: a copy of it, here or on
 * another Mac, has no workspaces and touches none.
 */

export interface SetupRecord extends MachineSetup {
  /** In the name of every machine of this set-up. Whatever has no such name belongs to somebody else. */
  tag: string;
  home: string;
}

interface SetupRow {
  tag: string;
  place: MachinePlace;
  home: string;
  agents_json: string;
  is_on: number;
  size_json: string;
  wall_json: string | null;
  set_up_at: number;
}

type SetupConfig = Pick<AppConfig, 'paths' | 'pretendMachines'>;

const markOf = (home: string, tag: string): string => path.join(home, `ai-collab-${tag}.json`);

/** The database that the machines with this mark belong to. */
function ownerOf(home: string, tag: string): string | null {
  try {
    const { database } = JSON.parse(fs.readFileSync(markOf(home, tag), 'utf8')) as { database?: unknown };
    return typeof database === 'string' ? database : null;
  } catch {
    return null;
  }
}

const MARK = /^ai-collab-([\w-]+)\.json$/;
/** Everybody who has set workspaces up in this folder. */
function marksIn(home: string): { tag: string; database: string }[] {
  const names = fs.existsSync(home) ? fs.readdirSync(home) : [];
  return names.flatMap((name) => {
    const tag = MARK.exec(name)?.[1];
    const database = tag ? ownerOf(home, tag) : null;
    return tag && database ? [{ tag, database }] : [];
  });
}

/** Another AI-Collab on this Mac has workspaces in the same folder. */
export const isShared = ({ paths }: SetupConfig): boolean =>
  marksIn(paths.machinesDir).some(({ database }) => database !== paths.dbPath && fs.existsSync(database));

const rowOf = (db: DbClient): SetupRow | undefined => db.get<SetupRow>('SELECT * FROM machine_setup WHERE id = 1');

/** Null: nothing was set up, or not on this Mac. `isElsewhere` tells which. */
export function readSetup(db: DbClient, config: SetupConfig): SetupRecord | null {
  const row = rowOf(db);
  const { machinesDir, dbPath } = config.paths;
  if (!row || row.home !== machinesDir || (row.place === 'pretend') !== config.pretendMachines) return null;
  if (ownerOf(row.home, row.tag) !== dbPath) return null;
  return {
    tag: row.tag,
    place: row.place,
    home: row.home,
    agents: JSON.parse(row.agents_json) as ProviderId[],
    isOn: row.is_on === 1,
    size: JSON.parse(row.size_json) as MachineSize,
    wall: row.wall_json ? (JSON.parse(row.wall_json) as WallCheck) : null,
    setUpAt: row.set_up_at,
  };
}

export const isElsewhere = (db: DbClient, config: SetupConfig): boolean => rowOf(db) !== undefined && readSetup(db, config) === null;

/** Without what only the server needs. */
export const shownSetup = ({ tag: _tag, home: _home, ...setup }: SetupRecord): MachineSetup => setup;

export interface NewSetup {
  place: MachinePlace;
  agents: readonly ProviderId[];
  size: MachineSize;
  wall: WallCheck | null;
  isOn?: boolean;
}

/** For made-up answers, where nobody sets anything up. */
export const PRETEND_SETUP: NewSetup = { place: 'pretend', agents: PROVIDER_IDS, size: { processors: 2, memoryMb: 2_048, diskGb: 5 }, wall: null };

/**
 * Sets workspaces up in the folder of the config, or changes what was set up there. Only what the owner does on the Mac may
 * come here, because this is the one way to give more. The machines of the same folder stay known.
 */
export function writeSetup(db: DbClient, config: SetupConfig, o: NewSetup, now: number): SetupRecord {
  const home = config.paths.machinesDir;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const known = rowOf(db);
  const { dbPath } = config.paths;
  const owner = known?.home === home ? ownerOf(home, known.tag) : null;
  // One that was moved keeps its machines. A copy gets a mark of its own, because the machines belong to the other one.
  const isOurs = owner !== null && (owner === dbPath || !fs.existsSync(owner));
  // An older backup does not know it, but the folder does. With another mark nobody would ever delete those that are there.
  const left = marksIn(home).find(({ database }) => database === dbPath);
  const tag = isOurs ? known!.tag : (left?.tag ?? randomBytes(4).toString('hex'));
  fs.writeFileSync(markOf(home, tag), `${JSON.stringify({ database: dbPath })}\n`, { mode: 0o600 });
  db.durably(() => {
    db.run(
      `INSERT INTO machine_setup (id, tag, place, home, agents_json, is_on, size_json, wall_json, set_up_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET tag = excluded.tag, place = excluded.place, home = excluded.home, agents_json = excluded.agents_json,
         is_on = excluded.is_on, size_json = excluded.size_json, wall_json = excluded.wall_json, set_up_at = excluded.set_up_at`,
      tag, o.place, home, JSON.stringify([...new Set(o.agents)].filter(isBuiltIn)), o.isOn === false ? 0 : 1, JSON.stringify(o.size),
      o.wall ? JSON.stringify(o.wall) : null, isOurs ? known!.set_up_at : now,
    );
    // Those of the other one stay where they are. Here each conversation gets a new one.
    db.run(`DELETE FROM machines WHERE id NOT LIKE ? || '-%'`, tag);
  });
  return readSetup(db, config)!;
}

/** Takes away: from an agent, or from all. */
export function lowerSetup(db: DbClient, o: { isOn?: false; withoutAgents?: readonly ProviderId[] }): void {
  db.durably(() => {
    const row = rowOf(db);
    if (!row) return;
    const agents = (JSON.parse(row.agents_json) as ProviderId[]).filter((id) => !o.withoutAgents?.includes(id));
    db.run('UPDATE machine_setup SET is_on = ?, agents_json = ? WHERE id = 1', o.isOn === false ? 0 : row.is_on, JSON.stringify(agents));
  });
}

/** After everything was deleted: nothing is set up any more, and no conversation has one switched on. */
export function forgetSetup(db: DbClient, { tag, home }: Pick<SetupRecord, 'tag' | 'home'>): void {
  db.durably(() => {
    db.run('DELETE FROM machine_setup');
    db.run('DELETE FROM machines');
    db.run(`UPDATE threads SET machine_json = json_set(machine_json, '$.isOn', json('false')) WHERE json_extract(machine_json, '$.isOn') = 1`);
  });
  fs.rmSync(markOf(home, tag), { force: true });
}

/** What came out when somebody last tried the wall. */
export function writeWall(db: DbClient, wall: WallCheck): void {
  db.run('UPDATE machine_setup SET wall_json = ? WHERE id = 1', JSON.stringify(wall));
}
