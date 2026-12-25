import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/server/config.js';
import { DbClient, backupDatabase } from '../src/server/db/client.js';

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

function parseOutArg(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' || arg === '-o') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(`${arg} requires a destination file path.`);
      }
      return path.resolve(next);
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(
        'Usage: npm run db:backup [-- --out /path/to/backup.db]\n' +
          'Creates a WAL-safe SQLite backup with 0700 directory and 0600 file permissions.\n',
      );
      process.exit(0);
    }
  }
  return null;
}

async function main(): Promise<void> {
  const customDest = parseOutArg(process.argv.slice(2));
  const config = loadConfig();
  const dbPath = config.paths.dbPath;

  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found at ${dbPath}. Start AI-Collab once to initialize it.`);
  }

  const backupsDir = path.join(config.paths.dataDir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupsDir, 0o700);

  const destPath = customDest ?? path.join(backupsDir, `ai-collab-${formatTimestamp(new Date())}.db`);
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(destDir, 0o700);

  const client = new DbClient(dbPath, { autoMigrate: false });
  try {
    const pages = await backupDatabase(client.db, destPath);
    fs.chmodSync(destPath, 0o600);
    const stat = fs.statSync(destPath);
    const sizeKb = (stat.size / 1024).toFixed(1);
    process.stdout.write(
      `Backup created: ${destPath} (${pages} pages, ${sizeKb} KiB, mode 0600)\n`,
    );
  } finally {
    client.close();
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`db:backup error: ${msg}\n`);
  process.exit(1);
});
