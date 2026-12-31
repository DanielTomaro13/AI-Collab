import type { DbClient } from '../src/server/db/client.js';
import { DEFAULT_ACCESS_LIMITS, NO_ACCESS, type AgentAccess } from '../src/shared/access.js';
import { PROVIDER_IDS, isBuiltIn, type ProviderId } from '../src/shared/types.js';
import { agentName, joinNames } from '../src/shared/wording.js';

/** What the owner allows now: the limits of the agents, and which folder may be read and changed. */
export interface LimitsNow {
  /** When this data began. The copy of another app has another moment, and says nothing about what was forbidden here. */
  since: number | undefined;
  agents: Map<ProviderId, AgentAccess>;
  /** By the path, because a folder that was taken away and added again has another id. */
  folders: Map<string, { changes: boolean }>;
}

type Point = keyof AgentAccess;
const POINTS: Record<Point, string> = { web: 'web search', files: 'project files', changes: 'file changes' };

/** An older database has fewer of them. */
const columnsOf = (db: DbClient, table: string): Set<string> =>
  new Set(db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).map(({ name }) => name));

/** Null when the database is older than these limits. */
export function readLimits(db: DbClient): LimitsNow | null {
  const [limits, folders] = [columnsOf(db, 'provider_access'), columnsOf(db, 'projects')];
  if (limits.size === 0 || folders.size === 0) return null;
  const changes = (columns: Set<string>): string => (columns.has('changes') ? 'changes' : '0 AS changes');
  const agents = new Map<ProviderId, AgentAccess>(PROVIDER_IDS.map((id) => [id, DEFAULT_ACCESS_LIMITS[id]]));
  type Row = Record<Point, number> & { provider: ProviderId };
  for (const row of db.all<Row>(`SELECT provider, web, files, ${changes(limits)} FROM provider_access`)) {
    agents.set(row.provider, { web: row.web === 1, files: row.files === 1, changes: row.changes === 1 });
  }
  const paths = db.all<{ path: string; changes: number }>(`SELECT path, ${changes(folders)} FROM projects`);
  const since = db.get<{ at: number }>('SELECT MIN(applied_at) AS at FROM schema_migrations')?.at;
  return { since, agents, folders: new Map(paths.map((folder) => [folder.path, { changes: folder.changes === 1 }])) };
}

/**
 * What the owner has forbidden an agent since the backup was made stays so, and a folder that they took away stays
 * away. `live` is null when what there is now cannot be told. Returns what the owner has to know.
 */
export function keepLimitsLow(backup: DbClient, live: LimitsNow | null): string[] {
  const before = readLimits(backup);
  const now = before && live?.since !== before.since ? null : live;
  if (!before) return now ? ['This backup is from before agents had limits. Look at what each of them may use, under Your AIs.\n'] : [];
  if (!now) return isOpen(before) ? ['What your agents may use, and in which folders, is as it was when this backup was made. Look at it under Your AIs.\n'] : [];
  const lowered = [...lowerAgents(backup, before, now), ...lowerFolders(backup, before, now)];
  return lowered.length > 0 ? [`What you have forbidden since this backup was made stays forbidden: ${joinNames(lowered)}.\n`] : [];
}

/** More than what everybody has at first. */
const isOpen = ({ agents, folders }: LimitsNow): boolean =>
  folders.size > 0 || [...agents].some(([id, limit]) => (isBuiltIn(id) ? limit.changes || (limit.web && !DEFAULT_ACCESS_LIMITS[id].web) : Object.values(limit).includes(true)));

function lowerAgents(backup: DbClient, before: LimitsNow, now: LimitsNow): string[] {
  const canChange = columnsOf(backup, 'provider_access').has('changes');
  return [...before.agents].flatMap(([id, was]) => {
    const is = now.agents.get(id) ?? NO_ACCESS;
    const points = (Object.keys(POINTS) as Point[]).filter((point) => was[point] && !is[point]);
    if (points.length === 0) return [];
    const next = { ...was, ...Object.fromEntries(points.map((point) => [point, false])) };
    const [columns, values] = [['web', 'files', ...(canChange ? ['changes'] : [])], [next.web, next.files, ...(canChange ? [next.changes] : [])]];
    backup.run(
      `INSERT INTO provider_access (provider, ${columns.join(', ')}, updated_at) VALUES (?, ${columns.map(() => '?').join(', ')}, ?)
       ON CONFLICT(provider) DO UPDATE SET ${columns.map((name) => `${name} = excluded.${name}`).join(', ')}, updated_at = excluded.updated_at`,
      id, ...values.map(Number), Date.now(),
    );
    return [`${joinNames(points.map((point) => POINTS[point]))} for ${agentName(id)}`];
  });
}

function lowerFolders(backup: DbClient, before: LimitsNow, now: LimitsNow): string[] {
  return [...before.folders].flatMap(([path, { changes }]) => {
    const { id, name } = backup.get<{ id: string; name: string }>('SELECT id, name FROM projects WHERE path = ?', path)!;
    const is = now.folders.get(path);
    if (!is) {
      const forgets = columnsOf(backup, 'threads').has('change_files') ? ', change_files = 0' : '';
      backup.run(`UPDATE threads SET workspace_id = NULL${forgets} WHERE workspace_id = ?`, id);
      backup.run('DELETE FROM projects WHERE id = ?', id);
      return [`the folder “${name}”`];
    }
    if (!changes || is.changes) return [];
    backup.run('UPDATE projects SET changes = 0 WHERE id = ?', id);
    return [`file changes in the folder “${name}”`];
  });
}
