import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/server/config.js';
import { backupDatabase, backupTimestamp, ensureBackupsDir } from '../src/server/db/backup.js';
import { DbClient } from '../src/server/db/client.js';

const USAGE =
  'Usage: npm run db:backup [-- --out /path/to/backup.db]\n' +
  'Copies the database, also while AI-Collab is running. The copy can be read only by you.\n' +
  'Without a path it goes to data/backups/. If the path is a folder, the copy is put inside it.\n';

function parseArgs(argv: string[]): { out: string | null; help: boolean } {
  let out: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') return { out: null, help: true };
    const isOption = arg === '--out' || arg === '-o';
    const value = isOption ? argv[(i += 1)] : arg;
    if (!value || value.startsWith('-') || out !== null) {
      throw new Error(isOption && !value ? `${arg} needs a file path.` : `Unknown argument: ${arg}\n\n${USAGE}`);
    }
    out = path.resolve(value);
  }
  return { out, help: false };
}

function main(): void {
  const { out, help } = parseArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(USAGE);
    return;
  }

  const config = loadConfig();
  const dbPath = config.paths.dbPath;
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found at ${dbPath}. Start AI-Collab once to initialize it.`);
  }

  const fileName = `ai-collab-${backupTimestamp()}.db`;
  const isFolder = out !== null && fs.statSync(out, { throwIfNoEntry: false })?.isDirectory();
  const destPath = isFolder
    ? path.join(out!, fileName)
    : (out ?? path.join(ensureBackupsDir(config.paths.dataDir), fileName));
  if (destPath === path.resolve(dbPath)) {
    throw new Error('The backup needs another path than the database itself.');
  }

  const client = new DbClient(dbPath, { autoMigrate: false });
  try {
    const pages = backupDatabase(client.db, destPath);
    const sizeKb = (fs.statSync(destPath).size / 1024).toFixed(1);
    process.stdout.write(`Backup created: ${destPath} (${pages} pages, ${sizeKb} KiB, mode 0600)\n`);
    // Not when the database is of an older version.
    const holds = (table: string, which = '1'): boolean =>
      client.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, table) !== undefined &&
      client.get(`SELECT 1 FROM ${table} WHERE ${which}`) !== undefined;
    if (holds('connections')) {
      process.stdout.write('The sign-ins of your connections are not in the backup. On another Mac you have to sign in again: npm run connections\n');
    }
    if (holds('linked_ais', 'removed_at IS NULL')) {
      process.stdout.write('The keys of AIs that you linked are not in the backup. On another Mac you have to link them again: npm run ais\n');
    }
    if (holds('machine_setup')) {
      const nor = [
        holds('machine_projects') ? ', nor what is needed to compare it' : '',
        holds('machine_states') ? ', nor the moments you can go back to' : '',
      ].join('');
      process.stdout.write(
        `What is in your workspaces is not in the backup${nor}. After you go back to it they are off, and on another Mac you make them again: npm run workspaces\n`,
      );
    }
  } finally {
    client.close();
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`db:backup error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
