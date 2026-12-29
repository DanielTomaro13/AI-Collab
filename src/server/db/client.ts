import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { backupDatabase, copyBeforeUpgrade, explainDamage, isBusy, safeChmod, upgradedElsewhere } from './backup.js';

export { backupDatabase };

export type WalCheckpointMode = 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

export interface RunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface DbClientOptions {
  /** Busy timeout in milliseconds (default: 5000). */
  timeoutMs?: number;
  /** Custom migrations directory (defaults to adjacent `./migrations`). */
  migrationsDir?: string;
  /** Run SQL migrations automatically on construction (default: true). */
  autoMigrate?: boolean;
}

export const DEFAULT_MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'migrations',
);

const VALID_CHECKPOINT_MODES = new Set<WalCheckpointMode>([
  'PASSIVE',
  'FULL',
  'RESTART',
  'TRUNCATE',
]);

/** Tracks active transaction nesting depth per DatabaseSync connection for savepoint re-entrancy. */
const txDepthMap = new WeakMap<DatabaseSync, number>();

/** Tracks resolved filesystem dbPath per DatabaseSync connection for WAL/SHM permission hardening. */
const dbPathMap = new WeakMap<DatabaseSync, string>();

/**
 * Runs `fn` inside a `BEGIN IMMEDIATE` transaction (or a nested `SAVEPOINT` if already
 * inside a `withImmediateTransaction` call on the same connection).
 */
export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthMap.get(db) ?? 0;

  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    txDepthMap.set(db, 1);
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve original error
      }
      throw err;
    } finally {
      txDepthMap.set(db, 0);
    }
  }

  const nextDepth = depth + 1;
  const savepointName = `sp_tx_${nextDepth}`;
  db.exec(`SAVEPOINT ${savepointName}`);
  txDepthMap.set(db, nextDepth);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${savepointName}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      db.exec(`RELEASE SAVEPOINT ${savepointName}`);
    } catch {
      // Preserve original error
    }
    throw err;
  } finally {
    txDepthMap.set(db, depth);
  }
}

/**
 * Converts a null-prototype row object returned by `node:sqlite` into a normal
 * plain JavaScript object with `Object.prototype`.
 */
export function normalizeRow<T = Record<string, unknown>>(row: Record<string, unknown>): T;
export function normalizeRow<T = Record<string, unknown>>(
  row: Record<string, unknown> | undefined | null,
): T | undefined;
export function normalizeRow<T = Record<string, unknown>>(
  row: Record<string, unknown> | undefined | null,
): T | undefined {
  if (row === undefined || row === null) {
    return undefined;
  }
  return Object.assign({}, row) as T;
}

/**
 * Converts an array of null-prototype rows from `node:sqlite` into plain objects.
 */
export function normalizeRows<T = Record<string, unknown>>(
  rows: readonly Record<string, unknown>[],
): T[] {
  return rows.map((row) => Object.assign({}, row) as T);
}

export interface MigrationOptions {
  /** Called once with the copy that was made of a database that already holds conversations. */
  onCopy?: (copyPath: string) => void;
}

/**
 * Applies pending `.sql` migrations from `migrationsDir` in sorted lexicographical order.
 * Idempotent: tracks applied filenames in `schema_migrations`. A database that already holds
 * conversations is copied first, and without that copy nothing is applied.
 */
export function runMigrations(
  db: DatabaseSync,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
  options: MigrationOptions = {},
): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const appliedRows = normalizeRows<{ version: string }>(
    db.prepare('SELECT version FROM schema_migrations').all() as Record<string, unknown>[],
  );
  const applied = new Set(appliedRows.map((r) => r.version));

  const unapplied = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql') && !applied.has(file))
    .sort((a, b) => a.localeCompare(b))
    .map((filename) => {
      const sql = fs.readFileSync(path.join(migrationsDir, filename), 'utf8');
      return {
        filename,
        sql,
        rebuildsTables: /^\s*--\s*migrate:no-transaction\b/m.test(sql),
        indexesTexts: /\bUSING fts5\b/i.test(sql),
      };
    });

  const pending = unapplied.length > 0 ? waitForTurn(db, unapplied) : [];
  const dbPath = resolveDbFilePath(db);
  const copy = dbPath ? copyBeforeUpgrade(db, dbPath, pending) : null;
  if (copy) options.onCopy?.(copy.path);

  const newlyApplied: string[] = [];
  for (const migration of pending) {
    try {
      if (!applyMigration(db, migration)) continue;
    } catch (err) {
      if (isBusy(err)) throw upgradedElsewhere(err);
      // Each step is undone completely when it fails, so without a finished step the copy is a
      // second copy of the same database. Keeping it would push out older ones at every new start.
      if (newlyApplied.length === 0) copy?.discard();
      throw new Error(
        `The database could not be upgraded (${migration.filename}): ${err instanceof Error ? err.message : String(err)}` +
          (copy && newlyApplied.length > 0 ? `. The copy from before the upgrade is ${copy.path}` : ''),
        { cause: err },
      );
    }
    newlyApplied.push(migration.filename);
  }

  return newlyApplied;
}

const isApplied = (db: DatabaseSync, filename: string): boolean =>
  db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(filename) !== undefined;

/** What is left to do when no other program writes: the app and `npm run projects` may find the same upgrade. */
function waitForTurn<T extends { filename: string }>(db: DatabaseSync, unapplied: T[]): T[] {
  try {
    return withImmediateTransaction(db, () => unapplied.filter((m) => !isApplied(db, m.filename)));
  } catch (err) {
    throw isBusy(err) ? upgradedElsewhere(err) : err;
  }
}

/** False when another program has done it in the meantime. */
function applyMigration(
  db: DatabaseSync,
  { filename, sql, rebuildsTables }: { filename: string; sql: string; rebuildsTables: boolean },
): boolean {
  const insertMigration = db.prepare(
    'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
  );
  if (!rebuildsTables) {
    return withImmediateTransaction(db, () => {
      if (isApplied(db, filename)) return false;
      db.exec(sql);
      insertMigration.run(filename, Date.now());
      return true;
    });
  }

  // PRAGMA foreign_keys cannot change inside a transaction, but the rebuild itself can.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    const isNew = !isApplied(db, filename);
    if (isNew) {
      db.exec(sql);
      insertMigration.run(filename, Date.now());
    }
    db.exec('COMMIT');
    return isNew;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve original error
    }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/**
 * Triggers a SQLite WAL checkpoint (`PASSIVE` | `FULL` | `RESTART` | `TRUNCATE`)
 * and re-enforces `0600` permissions on the database, `-wal`, and `-shm` files.
 */
export function checkpointWal(
  db: DatabaseSync,
  mode: WalCheckpointMode = 'PASSIVE',
  dbPath?: string,
): WalCheckpointResult {
  if (!VALID_CHECKPOINT_MODES.has(mode)) {
    throw new Error(`Invalid WAL checkpoint mode: ${String(mode)}`);
  }

  const raw = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
    | Record<string, unknown>
    | undefined;
  const row = normalizeRow<{ busy: number; log: number; checkpointed: number }>(raw);

  const targetPath = resolveDbFilePath(db, dbPath);
  if (targetPath) {
    hardenDbFilePermissions(targetPath);
  }

  return {
    busy: Number(row?.busy ?? 0),
    log: Number(row?.log ?? 0),
    checkpointed: Number(row?.checkpointed ?? 0),
  };
}

function isMemoryPath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:');
}

function hardenDbFilePermissions(dbPath: string): void {
  if (isMemoryPath(dbPath)) return;
  safeChmod(dbPath, 0o600);
  safeChmod(`${dbPath}-wal`, 0o600);
  safeChmod(`${dbPath}-shm`, 0o600);
}

function resolveDbFilePath(db: DatabaseSync, explicitPath?: string): string | null {
  if (explicitPath && !isMemoryPath(explicitPath)) {
    return explicitPath;
  }
  const cached = dbPathMap.get(db);
  if (cached && !isMemoryPath(cached)) {
    return cached;
  }
  try {
    const rows = normalizeRows<{ name: string; file: string }>(
      db.prepare('PRAGMA database_list').all() as Record<string, unknown>[],
    );
    const main = rows.find((r) => r.name === 'main');
    if (main?.file && main.file.length > 0 && !isMemoryPath(main.file)) {
      dbPathMap.set(db, main.file);
      return main.file;
    }
  } catch {
    // Best-effort lookup
  }
  return null;
}

export class DbClient {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  /** The copy made before this client upgraded a database with conversations in it, if it did. */
  upgradeCopyPath: string | null = null;
  private closed = false;

  constructor(dbPath: string, options?: DbClientOptions) {
    this.dbPath = dbPath;
    const timeoutMs = options?.timeoutMs ?? 5000;

    if (!isMemoryPath(dbPath)) {
      const resolved = path.resolve(dbPath);
      const parentDir = path.dirname(resolved);
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      safeChmod(parentDir, 0o700);
    }

    this.db = new DatabaseSync(dbPath, { timeout: timeoutMs });
    if (!isMemoryPath(dbPath)) {
      dbPathMap.set(this.db, dbPath);
    }

    try {
      // Configure WAL & durability/security pragmas
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        PRAGMA temp_store = MEMORY;
      `);

      hardenDbFilePermissions(dbPath);

      if (options?.autoMigrate !== false) {
        this.migrate(options?.migrationsDir);
      }
    } catch (err) {
      this.close();
      throw options?.autoMigrate === false ? err : explainDamage(err);
    }

    // Re-harden after migrations so newly created -wal / -shm sidecars are 0600
    hardenDbFilePermissions(dbPath);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  transaction<T>(fn: () => T): T {
    return withImmediateTransaction(this.db, fn);
  }

  /**
   * Runs `fn` in a transaction that is on the disk when this returns, and not only handed to the
   * system. For a record that must be there after a power cut, before files are changed.
   */
  durably<T>(fn: () => T): T {
    if ((txDepthMap.get(this.db) ?? 0) > 0) {
      throw new Error('A durable write cannot be part of another transaction.');
    }
    this.db.exec('PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;');
    try {
      return withImmediateTransaction(this.db, fn);
    } finally {
      this.db.exec('PRAGMA synchronous = NORMAL; PRAGMA fullfsync = OFF;');
    }
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const raw = this.db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
    return normalizeRow<T>(raw);
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[] {
    const raw = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return normalizeRows<T>(raw);
  }

  run(sql: string, ...params: SQLInputValue[]): RunResult {
    const res = this.db.prepare(sql).run(...params);
    return {
      changes: res.changes,
      lastInsertRowid: res.lastInsertRowid,
    };
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  migrate(migrationsDir?: string): string[] {
    const applied = runMigrations(this.db, migrationsDir, {
      onCopy: (copyPath) => {
        this.upgradeCopyPath = copyPath;
      },
    });
    hardenDbFilePermissions(this.dbPath);
    return applied;
  }

  checkpoint(mode: WalCheckpointMode = 'PASSIVE'): WalCheckpointResult {
    return checkpointWal(this.db, mode, this.dbPath);
  }

  close(options?: { checkpointTruncate?: boolean }): void {
    if (this.closed) return;
    if (options?.checkpointTruncate && !isMemoryPath(this.dbPath)) {
      try {
        checkpointWal(this.db, 'TRUNCATE');
      } catch {
        // Ignore checkpoint error during shutdown
      }
    }
    this.db.close();
    this.closed = true;
  }
}
