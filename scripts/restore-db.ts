import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/server/config.js';
import { backupDatabase, DbClient } from '../src/server/db/client.js';

const SQLITE_HEADER = 'SQLite format 3\0';

interface RestoreArgs {
  fromPath: string | null;
  confirmed: boolean;
  help: boolean;
}

function usage(): string {
  return (
    'Usage: npm run db:restore -- --from /path/to/backup.db --yes\n' +
    'Restores data/ai-collab.db from a WAL-safe backup created by npm run db:backup.\n' +
    'Stop the AI-Collab server first. A safety backup of the current database is written before replacement.\n'
  );
}

function parseArgs(argv: string[]): RestoreArgs {
  const parsed: RestoreArgs = { fromPath: null, confirmed: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
      continue;
    }
    if (arg === '--yes' || arg === '-y') {
      parsed.confirmed = true;
      continue;
    }
    if (arg === '--from' || arg === '-f') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(`${arg} requires a source backup file path.`);
      }
      parsed.fromPath = path.resolve(next);
      i += 1;
      continue;
    }
    if (arg && !arg.startsWith('-') && parsed.fromPath === null) {
      parsed.fromPath = path.resolve(arg);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

function formatTimestamp(date: Date): string {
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

function assertSqliteFile(filePath: string): void {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Backup path must be a regular file: ${filePath}`);
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 16 || header.toString('utf8') !== SQLITE_HEADER) {
      throw new Error(`File is not a SQLite database: ${filePath}`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function unlinkIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
}

function cleanupSqliteSidecars(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    unlinkIfExists(`${dbPath}${suffix}`);
  }
}

async function serverLooksAlive(port: number): Promise<boolean> {
  if (!port || port <= 0) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    return;
  }
  if (!args.fromPath) {
    throw new Error('Missing backup path. Pass --from /path/to/backup.db');
  }
  if (!args.confirmed) {
    throw new Error('Refusing to restore without --yes. Stop AI-Collab, then re-run with --yes.');
  }

  const sourcePath = args.fromPath;
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Backup file not found: ${sourcePath}`);
  }
  assertSqliteFile(sourcePath);

  const config = loadConfig();
  const dbPath = path.resolve(config.paths.dbPath);
  if (path.resolve(sourcePath) === dbPath) {
    throw new Error('Refusing to restore a database onto itself.');
  }

  if (await serverLooksAlive(config.port)) {
    throw new Error(
      `AI-Collab is still running on 127.0.0.1:${config.port}. Stop the server (launchctl bootout or Ctrl+C) before restoring.`,
    );
  }

  const backupsDir = path.join(config.paths.dataDir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupsDir, 0o700);

  if (fs.existsSync(dbPath)) {
    const safetyPath = path.join(backupsDir, `pre-restore-${formatTimestamp(new Date())}.db`);
    const live = new DbClient(dbPath, { autoMigrate: false });
    try {
      await backupDatabase(live.db, safetyPath);
      fs.chmodSync(safetyPath, 0o600);
      process.stdout.write(`Safety backup of current database: ${safetyPath}\n`);
    } finally {
      live.close({ checkpointTruncate: true });
    }
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-restore-'));
  fs.chmodSync(workDir, 0o700);
  const sourceCopy = path.join(workDir, 'source.db');
  const restoredTmp = `${dbPath}.restore-tmp`;

  try {
    fs.copyFileSync(sourcePath, sourceCopy);
    fs.chmodSync(sourceCopy, 0o600);

    const sourceClient = new DbClient(sourceCopy, { autoMigrate: false });
    try {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      await backupDatabase(sourceClient.db, restoredTmp);
    } finally {
      sourceClient.close();
    }

    cleanupSqliteSidecars(dbPath);
    unlinkIfExists(restoredTmp + '-wal');
    unlinkIfExists(restoredTmp + '-shm');
    fs.renameSync(restoredTmp, dbPath);
    fs.chmodSync(dbPath, 0o600);

    const verify = new DbClient(dbPath, { autoMigrate: false });
    try {
      verify.db.prepare('SELECT 1 AS ok').get();
    } finally {
      verify.close();
    }

    process.stdout.write(`Database restored from ${sourcePath} -> ${dbPath} (mode 0600)\n`);
  } finally {
    cleanupSqliteSidecars(sourceCopy);
    cleanupSqliteSidecars(restoredTmp);
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`db:restore error: ${msg}\n`);
  process.exit(1);
});
