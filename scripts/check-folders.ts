import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { projectPathProblem } from '../src/server/access.js';
import type { AppConfig } from '../src/server/config.js';

interface Folder {
  name: string;
  path: string;
  /** Missing before the database was upgraded. */
  changes?: number;
}

function readFolders(dbPath: string): Folder[] {
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM projects ORDER BY name COLLATE NOCASE, id').all() as unknown as Folder[];
  } finally {
    db.close();
  }
}

/** Says which project folders agents can read, and in which of them they may suggest changes. */
export function checkFolders(config: AppConfig, opts: { hideNames?: boolean } = {}) {
  const name = 'Project folders';
  let folders: Folder[];
  try {
    folders = readFolders(config.paths.dbPath);
  } catch {
    return { name, status: 'warn' as const, summary: 'could not be looked up in the database' };
  }
  if (folders.length === 0) return { name, status: 'pass' as const, summary: 'none, so agents cannot read any files' };

  const list = (some: Folder[]) =>
    opts.hideNames ? `${some.length} of ${folders.length}` : some.map((f) => `"${f.name}"`).join(', ');
  const open = folders.filter((f) => f.changes === 1);
  const closed = folders.filter((f) => f.changes !== 1);
  const missing = folders.filter((f) => projectPathProblem(f.path, config) !== null);
  return {
    name,
    status: missing.length > 0 ? ('warn' as const) : ('pass' as const),
    summary: [
      open.length > 0
        ? `agents may suggest changes in ${list(open)}, and you decide`
        : 'agents may not suggest changes in any folder',
      ...(closed.length > 0 ? [`they can only read ${list(closed)}`] : []),
    ].join('; '),
    ...(missing.length > 0 ? { detail: `Not available: ${list(missing)}. To see why: npm run projects` } : {}),
  };
}
