import type { DbClient } from '../src/server/db/client.js';
import { MACHINES_COMMAND } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';

/** Whether workspaces are set up in a database, and who may use them there. */
export interface MachinesNow {
  agents: ProviderId[];
  machines: number;
  /** What the program that runs them calls each. Going back gives it another name. */
  refs: { id: string; ref: string }[];
  /** What the owner sent and is in there. After going back it can be less than an older backup says. */
  sent: { id: string; sourceId: string }[];
}

const hasTable = (db: DbClient, name: string): boolean => Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name));
const hasColumn = (db: DbClient, table: string, name: string): boolean => Boolean(db.get('SELECT 1 FROM pragma_table_info(?) WHERE name = ?', table, name));

/** Null: nothing was set up, or the database is older than that. */
export function readMachines(db: DbClient): MachinesNow | null {
  const row = hasTable(db, 'machine_setup') ? db.get<{ agents: string }>('SELECT agents_json AS agents FROM machine_setup') : undefined;
  if (!row) return null;
  const refs = db.all<{ id: string; ref: string }>('SELECT id, ref FROM machines WHERE ref IS NOT NULL');
  const sent = db.all<{ id: string; sourceId: string }>('SELECT machine_id AS id, source_id AS sourceId FROM machine_files');
  return { agents: JSON.parse(row.agents) as ProviderId[], machines: refs.length, refs, sent };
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
  backup.transaction(() => {
    backup.run('UPDATE machine_setup SET is_on = 0, agents_json = ?', JSON.stringify(agents));
    // By its older name nobody would find it, and it would be deleted as one that belongs to nobody.
    for (const { id, ref } of now?.refs ?? []) {
      backup.run('UPDATE machines SET ref = ? WHERE id = ? AND ref IS NOT NULL', ref, id);
      // What is not in there any more goes in once more with the next question.
      const sent = now!.sent.filter((one) => one.id === id).map(({ sourceId }) => sourceId);
      backup.run('DELETE FROM machine_files WHERE machine_id = ? AND source_id NOT IN (SELECT value FROM json_each(?))', id, JSON.stringify(sent));
    }
  });
  return [`Workspaces are switched off. Look at them on your Mac: ${MACHINES_COMMAND}\n`];
}

/** A project of which something can lie in the workspace of a conversation. */
export interface ProjectInMachine {
  threadId: string;
  projectId: string;
  folderPath: string;
  folderName: string;
  /** The name of its folder there. */
  inside: string | null;
  /** Folders there that the app still had to delete. */
  leaves: string[];
}

/** Something of it can be there: it went into the workspace that is there now, or it began to. */
const IS_IN_THERE = `(p.made_at = m.made_at AND m.ref IS NOT NULL) OR p.leaves_json <> '[]'`;

export function readProjects(db: DbClient): ProjectInMachine[] {
  if (!hasTable(db, 'machine_projects')) return [];
  return db.all<Omit<ProjectInMachine, 'leaves'> & { leaves: string }>(
    `SELECT p.thread_id AS threadId, p.project_id AS projectId, p.folder_path AS folderPath, p.folder_name AS folderName, p.inside, p.leaves_json AS leaves
     FROM machine_projects p JOIN machines m ON m.thread_id = p.thread_id WHERE ${IS_IN_THERE}`,
  ).map((row) => ({ ...row, leaves: JSON.parse(row.leaves) as string[] }));
}

/**
 * The workspaces are as they were left, and the older data knows less about them. So nothing in it counts for what is in there
 * now, and no yes to a project comes back. Where the data of now knows of a project, the older one has to know it too: an AI
 * that may not read files stays out of that workspace. `now` is null when what there is now cannot be told.
 */
export function keepProjectsOut(backup: DbClient, now: readonly ProjectInMachine[] | null): string[] {
  if (!hasTable(backup, 'machines')) return [];
  const known = now?.filter(({ threadId }) => backup.get('SELECT 1 FROM machines WHERE thread_id = ?', threadId)) ?? [];
  // The next start of the app would do this as well, but then nobody remembers them any more.
  if (known.length > 0 && !hasTable(backup, 'machine_projects')) backup.migrate();
  backup.transaction(() => {
    if (hasColumn(backup, 'machines', 'same_state')) backup.run('UPDATE machines SET same_state = NULL, undo_state = NULL, went_back_at = NULL');
    if (hasColumn(backup, 'changed_files', 'base_digest')) backup.run('UPDATE changed_files SET base_digest = NULL, inside_digest = NULL');
    if (hasTable(backup, 'machine_states')) {
      backup.run("UPDATE machine_states SET project_json = json_set(project_json, '$.nr', NULL) WHERE project_json IS NOT NULL");
    }
    if (!hasTable(backup, 'machine_projects')) return;
    backup.run(
      `UPDATE machine_projects SET state = 'out', yes_at = NULL, media = 0, suggests = 0, put_json = NULL, pack = NULL, wish_json = NULL,
         part_json = NULL, unseen_json = '[]', look_json = NULL`,
    );
    backup.run('DELETE FROM machine_project_files');
    backup.run('DELETE FROM machine_project_versions');
    for (const project of known) keepOut(backup, project);
  });
  const isThere = now === null
    ? backup.get('SELECT 1 FROM machines WHERE ref IS NOT NULL')
    : hasTable(backup, 'machine_projects') && backup.get(`SELECT 1 FROM machine_projects p JOIN machines m ON m.thread_id = p.thread_id WHERE ${IS_IN_THERE}`);
  return isThere ? ['A copy of a project can still be in them. Start fresh deletes it.\n'] : [];
}

/** By `made_at` the app knows that it is about the workspace that this conversation has in the older data. */
function keepOut(backup: DbClient, { threadId, projectId, folderPath, folderName, inside, leaves }: ProjectInMachine): void {
  const before = backup.get<{ inside: string | null; leaves: string }>('SELECT inside, leaves_json AS leaves FROM machine_projects WHERE thread_id = ?', threadId);
  const older = before ? [before.inside, ...(JSON.parse(before.leaves) as string[])] : [];
  const all = new Set([...leaves, ...older].filter((name): name is string => name !== null && name !== inside));
  backup.run(
    `INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state, inside, made_at, leaves_json)
     VALUES (?, ?, ?, ?, 'out', ?, (SELECT made_at FROM machines WHERE thread_id = ?), ?)
     ON CONFLICT (thread_id) DO UPDATE SET project_id = excluded.project_id, folder_path = excluded.folder_path, folder_name = excluded.folder_name,
       inside = excluded.inside, made_at = excluded.made_at, leaves_json = excluded.leaves_json`,
    threadId, projectId, folderPath, folderName, inside, threadId, JSON.stringify([...all]),
  );
}
