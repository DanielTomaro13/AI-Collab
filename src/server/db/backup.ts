import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/** How many of the copies made before an upgrade are kept. */
const KEPT_UPGRADE_COPIES = 3;
const UPGRADE_COPY_RE = /^before-upgrade-\d+-\d{8}-\d{6}\.db$/;
/** A copy that is not finished, with the PID of the program that makes it. */
const UNFINISHED_COPY_RE = /\.db(?:\.restore-tmp)?(?:\.(\d+))?\.partial(?:-journal)?$/;
/**
 * The search index takes three to four times the size of the texts, and an upgrade writes it twice:
 * first in SQLite's log and then in the file.
 */
const INDEX_ROOM_PER_TEXT = 9;
const SQLITE_FULL = 13;

/** A copy that was made before the database was upgraded. */
export interface UpgradeCopy {
  path: string;
  /** Removes the copy again, for an upgrade that changed nothing. */
  discard: () => void;
}

export function safeChmod(targetPath: string, mode: number): void {
  try {
    if (fs.existsSync(targetPath)) {
      fs.chmodSync(targetPath, mode);
    }
  } catch {
    // Best-effort on filesystems that restrict chmod
  }
}

/** Local time as `YYYYMMDD-HHMMSS`, the way every backup file is named. */
export function backupTimestamp(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

/** The folder that AI-Collab's own backups go to. It holds conversations, so only the owner may open it. */
export function ensureBackupsDir(dataDir: string): string {
  const backupsDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupsDir, 0o700);
  for (const folder of [dataDir, backupsDir]) removeCutOffCopies(folder);
  return backupsDir;
}

/** Deletes unfinished copies whose program was ended, for example by a power cut. */
function removeCutOffCopies(folder: string): void {
  for (const name of fs.readdirSync(folder)) {
    const unfinished = UNFINISHED_COPY_RE.exec(name);
    if (unfinished && !isRunning(Number(unfinished[1] ?? 0))) fs.rmSync(path.join(folder, name), { force: true });
  }
}

function isRunning(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Writes a complete, consistent copy of an open database (mode `0600`) and returns its page count.
 * Writers in other processes neither block the copy nor restart it. The file gets its name only when
 * it is complete, so a copy that was cut short is never mistaken for a backup.
 *
 * Folders that have to be created are private (`0700`); a folder that exists keeps its permissions.
 */
export function backupDatabase(db: DatabaseSync, destPath: string): number {
  const dest = path.resolve(destPath);
  const partial = `${dest}.${process.pid}.partial`;
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.rmSync(partial, { force: true });

  try {
    // SQLite accepts an empty file as the target, which this way is private from the start.
    fs.closeSync(fs.openSync(partial, 'wx', 0o600));
    db.prepare('VACUUM INTO ?').run(partial);
    safeChmod(partial, 0o600);
    syncFile(partial);
    fs.renameSync(partial, dest);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
  return Math.round(fs.statSync(dest).size / pragmaNumber(db, 'page_size'));
}

/**
 * Copies a database that holds conversations before `pending` upgrades change it. Returns null when
 * there is nothing to lose yet, and throws an error for the owner to read when no copy can be made.
 */
export function copyBeforeUpgrade(
  db: DatabaseSync,
  dbPath: string,
  pending: ReadonlyArray<{ filename: string; rebuildsTables: boolean; indexesTexts: boolean }>,
): UpgradeCopy | null {
  if (pending.length === 0 || !holdsConversations(db)) return null;

  const dataDir = path.dirname(path.resolve(dbPath));
  const number = /^\d+/.exec(pending[0]!.filename)?.[0] ?? '0';
  try {
    const backupsDir = ensureBackupsDir(dataDir);
    assertRoomForUpgrade(db, backupsDir, {
      rebuildsTables: pending.some((m) => m.rebuildsTables),
      indexesTexts: pending.some((m) => m.indexesTexts),
    });
    const copyPath = path.join(backupsDir, `before-upgrade-${number}-${backupTimestamp()}.db`);
    backupDatabase(db, copyPath);
    pruneUpgradeCopies(backupsDir);
    return { path: copyPath, discard: () => fs.rmSync(copyPath, { force: true }) };
  } catch (err) {
    if (isDamaged(err)) throw err;
    throw new Error(
      `The database needs an upgrade, and the copy that is made first did not work: ${reason(err)}. ` +
        `Nothing was changed. Make sure that this Mac has free space and that ${path.join(dataDir, 'backups')} ` +
        'can be written to, then start AI-Collab again.',
      { cause: err },
    );
  }
}

/** Tells the owner how to go on when the database file itself is broken. */
export function explainDamage(err: unknown): unknown {
  if (!isDamaged(err)) return err;
  return new Error(
    `The database file is damaged (${reason(err)}). ` +
      'Go back to your newest backup with: npm run db:restore -- --from <backup file> --yes',
    { cause: err },
  );
}

export const isBusy = (err: unknown): boolean => /database is locked/i.test(reason(err));

/** Whether SQLite, or the system for any other file, found no room on the disk. */
export function isDiskFull(err: unknown): boolean {
  const { code, errcode } = (err ?? {}) as { code?: unknown; errcode?: unknown };
  return errcode === SQLITE_FULL || code === 'ENOSPC';
}

export function upgradedElsewhere(cause: unknown): Error {
  return new Error(
    'The database is in use, most likely because another program of AI-Collab is upgrading it. Wait a minute, then try again.',
    { cause },
  );
}

function holdsConversations(db: DatabaseSync): boolean {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get();
  return Boolean(hasTable && db.prepare('SELECT 1 FROM threads LIMIT 1').get());
}

/**
 * An upgrade that rebuilds tables writes them again and overwrites the old ones, first in SQLite's log
 * and then in the file: up to three times what the database holds, on top of the copy.
 */
function assertRoomForUpgrade(
  db: DatabaseSync,
  dir: string,
  { rebuildsTables, indexesTexts }: { rebuildsTables: boolean; indexesTexts: boolean },
): void {
  const usedPages = pragmaNumber(db, 'page_count') - pragmaNumber(db, 'freelist_count');
  const size = usedPages * pragmaNumber(db, 'page_size');
  const needed = size * (rebuildsTables ? 4 : 2) + (indexesTexts ? textBytes(db) * INDEX_ROOM_PER_TEXT : 0);
  let free: number;
  try {
    const stats = fs.statfsSync(dir);
    free = stats.bavail * stats.bsize;
  } catch {
    return;
  }
  if (free >= needed) return;
  throw new Error(`it needs about ${formatSize(needed)} of free space and there is ${formatSize(free)}`);
}

function textBytes(db: DatabaseSync): number {
  const row = db.prepare('SELECT SUM(OCTET_LENGTH(content)) AS bytes FROM messages').get() as { bytes: number | null };
  return row.bytes ?? 0;
}

function pruneUpgradeCopies(backupsDir: string): void {
  const copies = fs
    .readdirSync(backupsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && UPGRADE_COPY_RE.test(entry.name))
    .map((entry) => {
      const file = path.join(backupsDir, entry.name);
      return { file, madeAt: fs.statSync(file).mtimeMs };
    })
    .sort((a, b) => b.madeAt - a.madeAt);
  for (const { file } of copies.slice(KEPT_UPGRADE_COPIES)) {
    fs.rmSync(file, { force: true });
  }
}

function pragmaNumber(db: DatabaseSync, name: 'page_count' | 'freelist_count' | 'page_size'): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, number> | undefined;
  return Number(row?.[name] ?? 0);
}

function syncFile(filePath: string): void {
  const fd = fs.openSync(filePath, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function formatSize(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`;
}

function reason(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\.+$/, '');
}

export function isDamaged(err: unknown): boolean {
  return /malformed|not a database/i.test(reason(err));
}
