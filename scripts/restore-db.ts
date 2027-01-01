import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keepAttachmentsAfterRestore } from '../src/server/attachments.js';
import { acquirePidLock, findRunningServer, releasePidLock } from '../src/server/boot.js';
import { FileChanges } from '../src/server/changes/service.js';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import { backupDatabase, backupTimestamp, ensureBackupsDir, isDamaged } from '../src/server/db/backup.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import type { LibraryCode } from '../src/shared/library-words.js';
import { nextTimes, type ProblemFacts, type ScheduledTask } from '../src/shared/schedules.js';
import { keepAisOff, readAis } from './restored-ais.js';
import { keepConnectionsLow } from './restored-connections.js';
import { keepLimitsLow, readLimits } from './restored-limits.js';
import { keepMachinesOff, keepProjectsOut, readMachines, readProjects } from './restored-machines.js';
import { keepMemory, readMemory } from './restored-memory.js';

/** What was there before an older backup was restored. */
const SAFETY_COPY = 'pre-restore-';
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

const damaged = (sourcePath: string, problem = 'unreadable'): Error =>
  new Error(`This backup is damaged and was not used: ${sourcePath} (${problem})`);

/** A file that was cut off while it was copied can often not even be opened. */
function openBackup(copyPath: string, sourcePath: string): DbClient {
  try {
    return new DbClient(copyPath, { autoMigrate: false });
  } catch (err) {
    throw isDamaged(err) ? damaged(sourcePath, (err as Error).message) : err;
  }
}

/** Refuses a damaged file, and one that is no AI-Collab database. Any older version is fine. */
function assertUsableBackup(client: DbClient, sourcePath: string): void {
  let problem: string | undefined;
  try {
    problem = client.get<{ integrity_check: string }>('PRAGMA integrity_check(1)')?.integrity_check;
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }
  if (problem !== 'ok') throw damaged(sourcePath, problem);
  const tables = new Set(
    client.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name),
  );
  if (!['schema_migrations', 'threads', 'messages'].every((name) => tables.has(name))) {
    throw new Error(`This is not a backup of AI-Collab: ${sourcePath}`);
  }
}

/** A second restore within the same second does not replace the copy of the first one. */
function freeSafetyPath(backupsDir: string): string {
  const wish = path.join(backupsDir, `${SAFETY_COPY}${backupTimestamp()}`);
  for (let n = 1; ; n += 1) {
    const safetyPath = `${wish}${n === 1 ? '' : `-${n}`}.db`;
    if (!fs.existsSync(safetyPath)) return safetyPath;
  }
}

/** Keeps what is there now, also when it is too damaged to be read. Throws when it cannot be kept. */
function keepCurrentDatabase(dbPath: string, backupsDir: string): void {
  const safetyPath = freeSafetyPath(backupsDir);
  try {
    const live = new DbClient(dbPath, { autoMigrate: false });
    try {
      backupDatabase(live.db, safetyPath);
    } finally {
      live.close({ checkpointTruncate: true });
    }
    process.stdout.write(`Safety backup of current database: ${safetyPath}\n`);
  } catch (err) {
    for (const suffix of ['', '-wal']) {
      if (!fs.existsSync(`${dbPath}${suffix}`)) continue;
      fs.copyFileSync(`${dbPath}${suffix}`, `${safetyPath}${suffix}`);
      fs.chmodSync(`${safetyPath}${suffix}`, 0o600);
    }
    process.stdout.write(
      `The current database could not be read completely (${err instanceof Error ? err.message : String(err)}). ` +
        `Its file was kept as it is: ${safetyPath}\n`,
    );
  }
}

interface EndedAccess {
  table: 'sessions' | 'automation_tokens';
  id: string;
  revoked_at: number;
}

/** What the current database says. Null when there is none, or when it cannot tell. */
function askCurrent<T>(dbPath: string, ask: (live: DbClient) => T): T | null {
  if (!fs.existsSync(dbPath)) return null;
  try {
    const live = new DbClient(dbPath, { autoMigrate: false });
    try {
      return ask(live);
    } finally {
      live.close();
    }
  } catch {
    return null;
  }
}

/** The devices and tokens that were removed. */
const readEndedAccess = (dbPath: string): EndedAccess[] | null =>
  askCurrent(dbPath, (live) =>
    (['sessions', 'automation_tokens'] as const).flatMap((table) =>
      live
        .all<Omit<EndedAccess, 'table'>>(`SELECT id, revoked_at FROM ${table} WHERE revoked_at IS NOT NULL`)
        .map((row) => ({ table, ...row })),
    ),
  );

/** Going back to older conversations does not give a device back the access it lost since. */
function keepAccessEnded(backup: DbClient, ended: readonly EndedAccess[]): void {
  for (const { table, id, revoked_at } of ended) {
    backup.run(`UPDATE ${table} SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, revoked_at, id);
  }
  backup.run(
    'DELETE FROM push_subscriptions WHERE session_id IN (SELECT id FROM sessions WHERE revoked_at IS NOT NULL)',
  );
}

const hasTable = (client: DbClient, name: string): boolean =>
  Boolean(client.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name));

/** A message that waited when the backup was made may have been sent long ago. */
function keepWaitingMessagesUnsent(backup: DbClient): void {
  if (!hasTable(backup, 'waiting_messages')) return;
  backup.run('UPDATE waiting_messages SET problem = ? WHERE problem IS NULL', 'An older backup was restored.');
}

const RESTORED: LibraryCode = 'restored';

/** A workflow that was at work when the backup was made has ended since. It only goes on when the owner says so. */
function keepWorkflowsStill(backup: DbClient, now: number): void {
  if (!hasTable(backup, 'workflow_runs')) return;
  const cutOff: LibraryCode = 'cut_off';
  backup.run("UPDATE workflow_tries SET state = 'failed', why = ? WHERE state IN ('starting', 'running')", cutOff);
  const isOfTask = "json_type(plan_json, '$.task') = 'object'";
  backup.run(
    `UPDATE workflow_runs SET state = CASE WHEN ${isOfTask} THEN 'gaps' ELSE 'stuck' END,
       finished_at = CASE WHEN ${isOfTask} THEN ? END, problem_json = json_object('code', ?) WHERE state = 'working'`,
    now,
    RESTORED,
  );
}

interface TasksNow {
  on: string[];
  allPaused: boolean;
}

/** When a restore is taken back, the current database is the older one. */
const isTakenBack = (sourcePath: string): boolean => path.basename(sourcePath).startsWith(SAFETY_COPY);

const TASKS_ON = "SELECT id, task_json FROM scheduled_tasks WHERE state = 'on'";

const readTasksNow = (dbPath: string, sourcePath: string): TasksNow | null =>
  isTakenBack(sourcePath)
    ? null
    : askCurrent(dbPath, (live) => ({
        on: live.all<{ id: string }>(TASKS_ON).map(({ id }) => id),
        allPaused: Boolean(live.get('SELECT 1 FROM schedule_state WHERE all_paused = 1')),
      }));

/** Nobody has said yes any more to what a task does in connections. Returns how many of these were on. */
function endYesOfTasks(backup: DbClient): number {
  const isConnected = "json_type(task_json, '$.connections') = 'array'";
  backup.run(`UPDATE scheduled_tasks SET on_session_id = NULL, on_device = NULL WHERE ${isConnected}`);
  const { changes } = backup.run(
    `UPDATE scheduled_tasks SET state = 'paused', why = ?, about_json = ?, next_due_at = NULL WHERE state = 'on' AND ${isConnected}`,
    RESTORED,
    JSON.stringify({ need: 'connection' } satisfies ProblemFacts),
  );
  return Number(changes);
}

/**
 * The times until now are over, also those that have not run in this copy. What the owner has paused or
 * deleted since does not begin again, nor does what takes a new yes. Returns what they have to know: that
 * some are paused, which on another Mac can be all of them, or that nobody can tell which ones were.
 */
function keepTasksPaused(backup: DbClient, tasksNow: TasksNow | null, now: number): string[] {
  if (!hasTable(backup, 'scheduled_tasks')) return [];
  backup.run(
    `UPDATE scheduled_runs SET state = 'missed', why = ?, about_json = NULL, finished_at = ?, seen_at = ?
      WHERE state IN ('waiting', 'running')`,
    RESTORED,
    now,
    now,
  );
  if (tasksNow?.allPaused) backup.run('UPDATE schedule_state SET all_paused = 1');
  const waitForYes = endYesOfTasks(backup);
  const notes =
    waitForYes > 0
      ? [`Scheduled tasks that wait for a new yes from you, because they use a connection: ${waitForYes}. Open them in the Library of the app.\n`]
      : [];
  const isPaused = Boolean(backup.get('SELECT 1 FROM schedule_state WHERE all_paused = 1'));
  const wereOn = backup.all<{ id: string; task_json: string }>(TASKS_ON);
  let paused = 0;
  for (const { id, task_json: json } of wereOn) {
    if (tasksNow && !tasksNow.on.includes(id)) {
      paused += 1;
      backup.run("UPDATE scheduled_tasks SET state = 'paused', why = ?, next_due_at = NULL WHERE id = ?", RESTORED, id);
      continue;
    }
    const { rule, zone } = JSON.parse(json) as ScheduledTask;
    const next = nextTimes(rule, zone, now, 1)[0] ?? null;
    // While all are paused, each only keeps that it was on.
    backup.run(
      'UPDATE scheduled_tasks SET state = ?, next_due_at = ? WHERE id = ?',
      next || isPaused ? 'on' : 'off',
      isPaused ? null : next,
      id,
    );
  }
  if (paused > 0) {
    return [
      ...notes,
      `Paused scheduled tasks: ${paused}. The data that was replaced did not have them switched on. ` +
        'Look through them in the Library of the app.\n',
    ];
  }
  return tasksNow || isPaused || wereOn.length === 0
    ? notes
    : [...notes, 'Scheduled tasks are on again as they were when this backup was made. Look through them in the Library of the app.\n'];
}

const readConnectionsNow = (dbPath: string, sourcePath: string): ConnectionRecord[] | null =>
  isTakenBack(sourcePath) ? null : askCurrent(dbPath, (live) => new ConnectionStore(live).list());

const hasChanges = (client: DbClient): boolean => hasTable(client, 'change_sets');

/**
 * The older data knows nothing of what the app wrote to project folders since. Files that were half
 * written when the app stopped are put back while that is still possible. Returns what the owner has
 * to know about the rest.
 */
async function endWritingToFolders(config: AppConfig, backup: DbClient): Promise<string[]> {
  if (!fs.existsSync(config.paths.dbPath)) return [];
  let live: DbClient | null = null;
  try {
    live = new DbClient(config.paths.dbPath, { autoMigrate: false });
    if (!hasChanges(live)) return [];
    const logger = { info: () => {}, warn: () => {} };
    await new FileChanges({ config, repo: new Repository(live), logger, publish: () => {} }).recover();
    const sets = live.all<{ id: string; folder_name: string; status: string; files: number }>(
      `SELECT s.id, s.folder_name, s.status, COUNT(*) AS files FROM change_sets s JOIN changed_files f ON f.set_id = s.id
       WHERE s.status IN ('applying', 'undoing') OR (s.status = 'applied' AND s.texts_removed_at IS NULL)
       GROUP BY s.id ORDER BY s.number`,
    );
    const known = new Set(
      hasChanges(backup)
        ? backup.all<{ id: string }>("SELECT id FROM change_sets WHERE status IN ('applied', 'undoing')").map((set) => set.id)
        : [],
    );
    const list = (some: typeof sets): string =>
      some.map((set) => `  ${set.folder_name}: ${set.files} ${Number(set.files) === 1 ? 'file' : 'files'}\n`).join('');
    const stuck = sets.filter((set) => set.status !== 'applied');
    const later = sets.filter((set) => set.status === 'applied' && !known.has(set.id));
    return [
      ...(stuck.length === 0
        ? []
        : [`The app stopped while it wrote to these folders, and they could not be put right. Some files may be changed and others not:\n${list(stuck)}`]),
      ...(later.length === 0
        ? []
        : [`These changes were applied after the backup was made. They stay in your folders, but the app can no longer undo them:\n${list(later)}`]),
    ];
  } catch {
    // Too damaged to say anything about it.
    return [];
  } finally {
    live?.close();
  }
}

/**
 * Changes that were being written to a project folder when the backup was made ended long ago. The
 * files stay as they are now, and what is not in them waits for the owner again.
 */
function keepProjectFiles(backup: DbClient): void {
  if (!hasChanges(backup)) return;
  backup.transaction(() => {
    backup.run("UPDATE change_sets SET status = 'applied', note_json = NULL WHERE status = 'undoing'");
    const half = backup.all<{ id: string; thread_id: string }>(
      "SELECT id, thread_id FROM change_sets WHERE status = 'applying' ORDER BY number",
    );
    for (const { id, thread_id: threadId } of half) {
      const rest = backup.get<{ id: string }>("SELECT id FROM change_sets WHERE thread_id = ? AND status = 'open'", threadId);
      if (rest) {
        backup.run('UPDATE changed_files SET set_id = ? WHERE set_id = ?', id, rest.id);
        backup.run('DELETE FROM change_sets WHERE id = ?', rest.id);
      }
      backup.run("UPDATE change_sets SET status = 'open', note_json = NULL, decided_at = NULL WHERE id = ?", id);
    }
  });
}

/** The restored data knows nothing of these texts any more, and the next yes to a project begins with new ones. */
function forgetBases(basesDir: string): void {
  try {
    fs.rmSync(basesDir, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    process.stdout.write(`These copies of project files are not needed any more and could not be deleted: ${basesDir} (${(err as Error).message})\n`);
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

  const runningPid = await findRunningServer(config.paths.pidLockPath);
  if (runningPid !== null || (await serverLooksAlive(config.port))) {
    throw new Error(
      `AI-Collab is still running${runningPid === null ? ` on 127.0.0.1:${config.port}` : ` (PID ${runningPid})`}. ` +
        'Stop the server (launchctl bootout or Ctrl+C) before restoring.',
    );
  }

  // The app must not start while this works on its data and its project folders.
  await acquirePidLock(config.paths.pidLockPath);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-restore-'));
  fs.chmodSync(workDir, 0o700);
  const sourceCopy = path.join(workDir, 'source.db');
  const restoredTmp = `${dbPath}.restore-tmp`;
  let endedAccess: EndedAccess[] | null = null;
  let notes: string[] = [];

  try {
    fs.copyFileSync(sourcePath, sourceCopy);
    fs.chmodSync(sourceCopy, 0o600);

    // Everything that can fail comes before the current database is touched.
    const sourceClient = openBackup(sourceCopy, sourcePath);
    try {
      assertUsableBackup(sourceClient, sourcePath);
      notes = await endWritingToFolders(config, sourceClient);
      const backupsDir = ensureBackupsDir(config.paths.dataDir);
      if (fs.existsSync(dbPath)) keepCurrentDatabase(dbPath, backupsDir);
      endedAccess = readEndedAccess(dbPath);
      if (endedAccess) keepAccessEnded(sourceClient, endedAccess);
      keepWaitingMessagesUnsent(sourceClient);
      const now = Date.now();
      keepWorkflowsStill(sourceClient, now);
      notes.push(...keepTasksPaused(sourceClient, readTasksNow(dbPath, sourcePath), now));
      notes.push(...keepConnectionsLow(sourceClient, config, readConnectionsNow(dbPath, sourcePath), now));
      const [limitsNow, aisNow] = isTakenBack(sourcePath) ? [null, null] : [askCurrent(dbPath, readLimits), askCurrent(dbPath, readAis)];
      notes.push(...keepLimitsLow(sourceClient, limitsNow), ...keepAisOff(sourceClient, aisNow));
      notes.push(...keepMachinesOff(sourceClient, isTakenBack(sourcePath) ? null : askCurrent(dbPath, readMachines)));
      // What is in a workspace now is there also when a restore is taken back.
      notes.push(...keepProjectsOut(sourceClient, fs.existsSync(dbPath) ? askCurrent(dbPath, readProjects) : []));
      if (!isTakenBack(sourcePath)) notes.push(...keepMemory(sourceClient, askCurrent(dbPath, readMemory)));
      keepProjectFiles(sourceClient);
      backupDatabase(sourceClient.db, restoredTmp);
    } finally {
      sourceClient.close();
    }

    keepAttachmentsAfterRestore(config.paths.attachmentsDir);
    cleanupSqliteSidecars(dbPath);
    fs.renameSync(restoredTmp, dbPath);
    forgetBases(config.paths.basesDir);

    process.stdout.write(`Database restored from ${sourcePath} -> ${dbPath} (mode 0600)\n`);
    if (!endedAccess) {
      process.stdout.write(
        'A device that you removed after this backup was made may have access again. ' +
          'Check the list of devices in Settings, or sign all of them out with: npm run auth:revoke\n',
      );
    }
    for (const note of notes) process.stdout.write(note);
  } finally {
    releasePidLock(config.paths.pidLockPath);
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
