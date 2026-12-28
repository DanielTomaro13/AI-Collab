import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeUnreferencedAttachments } from '../src/server/attachments.js';
import { acquirePidLock, findRunningServer } from '../src/server/boot.js';
import { backupDatabase, DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';

const MIGRATIONS = path.resolve('src/server/db/migrations');
const TITLE = 'Trip to Oslo';

let dir = '';
let dbPath = '';
let backupsDir = '';
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-server-db-'));
  dbPath = path.join(dir, 'ai-collab.db');
  backupsDir = path.join(dir, 'backups');
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The migrations before 006, plus any extra files. */
function migrationsUpTo5(extra: Record<string, string> = {}): string {
  const folder = fs.mkdtempSync(path.join(dir, 'migrations-'));
  for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name < '006')) {
    fs.copyFileSync(path.join(MIGRATIONS, file), path.join(folder, file));
  }
  for (const [name, sql] of Object.entries(extra)) fs.writeFileSync(path.join(folder, name), sql);
  return folder;
}

function createVersion5(conversations = 1): void {
  const client = new DbClient(dbPath, { migrationsDir: migrationsUpTo5() });
  const repo = new Repository(client);
  for (let i = 0; i < conversations; i += 1) {
    // As plain SQL, because the repository already knows the columns of later versions.
    client.run('INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, ?, 1, 1)', `t${i}`, TITLE);
    for (const content of ['one', 'two', 'three']) {
      repo.createMessage({ threadId: `t${i}`, role: 'user', kind: 'prompt', content });
    }
  }
  client.close();
}

const versions = (client: DbClient) =>
  client.all<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version').map((r) => r.version);
const contents = (client: DbClient) =>
  client.all<{ content: string }>('SELECT content FROM messages ORDER BY created_at, rowid').map((r) => r.content);
const modeOf = (target: string) => fs.statSync(target).mode & 0o777;
const listBackups = () => (fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).sort() : []);

function open<T>(file: string, read: (client: DbClient) => T): T {
  const client = new DbClient(file, { autoMigrate: false });
  try {
    return read(client);
  } finally {
    client.close();
  }
}

describe('a copy before the database is upgraded', () => {
  it('keeps the conversations as they were before 006 rebuilt their tables', () => {
    createVersion5();
    const client = new DbClient(dbPath);
    const copyPath = client.upgradeCopyPath!;
    expect(versions(client)).toContain('006_workload.sql');
    expect(contents(client)).toEqual(['one', 'two', 'three']);
    client.close();

    expect(listBackups()).toEqual([path.basename(copyPath)]);
    expect(path.basename(copyPath)).toMatch(/^before-upgrade-006-\d{8}-\d{6}\.db$/);
    expect(modeOf(copyPath)).toBe(0o600);
    expect(modeOf(backupsDir)).toBe(0o700);
    open(copyPath, (copy) => {
      expect(versions(copy)).not.toContain('006_workload.sql');
      expect(contents(copy)).toEqual(['one', 'two', 'three']);
      expect(copy.all('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    });
  });

  it('is not made for a new database, an empty one, or one that is up to date', () => {
    new DbClient(dbPath).close();
    new DbClient(dbPath).close();
    fs.rmSync(dbPath);
    createVersion5(0);
    const upgraded = new DbClient(dbPath);
    expect(upgraded.upgradeCopyPath).toBeNull();
    expect(versions(upgraded)).toContain('006_workload.sql');
    upgraded.close();
    expect(listBackups()).toEqual([]);
  });

  it('keeps the newest three and leaves other backups alone', () => {
    createVersion5();
    fs.mkdirSync(backupsDir);
    const older = ['20260101', '20260102', '20260103', '20260104'].map((day) => `before-upgrade-005-${day}-120000.db`);
    older.forEach((name, i) => {
      fs.writeFileSync(path.join(backupsDir, name), 'x');
      fs.utimesSync(path.join(backupsDir, name), 1000 + i, 1000 + i);
    });
    const own = ['ai-collab-20250101-120000.db', 'pre-restore-20250101-120000.db'];
    for (const name of own) fs.writeFileSync(path.join(backupsDir, name), 'x');

    const client = new DbClient(dbPath);
    const newest = path.basename(client.upgradeCopyPath!);
    client.close();
    expect(listBackups()).toEqual([...own, ...older.slice(2), newest].sort());
  });

  it('stops the upgrade and says what to do when no copy can be written', () => {
    createVersion5();
    fs.writeFileSync(backupsDir, 'a file where the folder should be');
    expect(() => new DbClient(dbPath)).toThrow(/copy.*did not work.*Nothing was changed.*start AI-Collab again/s);
    open(dbPath, (client) => {
      expect(versions(client)).not.toContain('006_workload.sql');
      expect(contents(client)).toEqual(['one', 'two', 'three']);
    });
  });

  it('stops the upgrade when the disk has no room for the copy and the rebuilt tables', () => {
    createVersion5();
    const size = open(dbPath, (client) => client.get<{ page_count: number }>('PRAGMA page_count')!.page_count) * 4096;
    const statfs = vi.spyOn(fs, 'statfsSync');
    statfs.mockReturnValue({ bavail: size * 2, bsize: 1 } as unknown as ReturnType<typeof fs.statfsSync>);
    expect(() => new DbClient(dbPath)).toThrow(/needs about \d+ MB of free space.*Nothing was changed/s);
    expect(listBackups()).toEqual([]);
    open(dbPath, (client) => expect(versions(client)).not.toContain('006_workload.sql'));

    statfs.mockReturnValue({ bavail: size * 4, bsize: 1 } as unknown as ReturnType<typeof fs.statfsSync>);
    new DbClient(dbPath).close();
    expect(listBackups()).toHaveLength(1);
  });

  it('names the backup to go back to when the database is damaged', () => {
    createVersion5();
    const bytes = fs.readFileSync(dbPath);
    bytes.fill(0xff, 4096 * 3, bytes.length);
    fs.writeFileSync(dbPath, bytes);
    expect(() => new DbClient(dbPath)).toThrow(/damaged.*db:restore/s);
    fs.writeFileSync(dbPath, 'some text');
    expect(() => new DbClient(dbPath)).toThrow(/damaged.*db:restore/s);
    expect(listBackups()).toEqual([]);
  });

  it('does not pile up copies when an upgrade fails at every start', () => {
    createVersion5();
    const failing = migrationsUpTo5({ '006_broken.sql': '-- migrate:no-transaction\nDROP TABLE messages;\nSELECT nothing;' });
    for (let i = 0; i < 2; i += 1) {
      expect(() => new DbClient(dbPath, { migrationsDir: failing })).toThrow(/006_broken\.sql/);
      expect(listBackups()).toEqual([]);
    }
    open(dbPath, (client) => expect(contents(client)).toEqual(['one', 'two', 'three']));
  });

  it('keeps the copy when only the first step of an upgrade worked', () => {
    createVersion5();
    const half = migrationsUpTo5({ '006_fine.sql': 'CREATE TABLE extra (id TEXT);', '007_broken.sql': 'SELECT nothing;' });
    let message = '';
    try {
      new DbClient(dbPath, { migrationsDir: half });
    } catch (err) {
      message = (err as Error).message;
    }
    const [copy] = listBackups();
    expect(message).toContain(copy);
    open(path.join(backupsDir, copy!), (client) => expect(versions(client)).not.toContain('006_fine.sql'));
  });
});

describe('backupDatabase()', () => {
  it('leaves an existing folder and the previous backup as they are when it fails', () => {
    createVersion5();
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared, { mode: 0o755 });
    fs.chmodSync(shared, 0o755);
    const dest = path.join(shared, 'mine.db');
    open(dbPath, (client) => expect(backupDatabase(client.db, dest)).toBeGreaterThan(0));
    expect(modeOf(shared)).toBe(0o755);
    expect(modeOf(dest)).toBe(0o600);

    const good = fs.readFileSync(dest);
    const closed = new DbClient(dbPath, { autoMigrate: false });
    closed.close();
    expect(() => backupDatabase(closed.db, dest)).toThrow();
    expect(fs.readFileSync(dest).equals(good)).toBe(true);
    expect(fs.readdirSync(shared)).toEqual(['mine.db']);
  });
});

function script(name: string, args: string[], env: Record<string, string> = {}) {
  const res = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', 'tsx', `scripts/${name}.ts`, ...args],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: dir, TMPDIR: dir, PORT: '0', AI_COLLAB_DATA_DIR: dir, ...env },
    },
  );
  return { status: res.status, out: res.stdout, err: res.stderr };
}

describe('npm run db:backup', () => {
  it('takes a path or a folder and refuses options it does not know', () => {
    createVersion5();
    const shared = path.join(dir, 'shared');
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o755);

    expect(script('backup-db', ['--output', path.join(shared, 'a.db')])).toMatchObject({ status: 1 });
    expect(listBackups()).toEqual([]);
    expect(script('backup-db', [shared]).status).toBe(0);
    expect(fs.readdirSync(shared)).toEqual([expect.stringMatching(/^ai-collab-\d{8}-\d{6}\.db$/)]);
    expect(modeOf(shared)).toBe(0o755);
  });
});

/** A process that looks like a running server, or like any other program. */
async function startProcess(asServer: boolean, entry = 'dist/src/server/index.js'): Promise<number> {
  const file = path.join(dir, asServer ? entry : 'other.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'setInterval(() => {}, 1000); console.log("up");');
  const child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'ignore'] });
  children.push(child);
  await new Promise((resolve) => child.stdout!.once('data', resolve));
  return child.pid!;
}

describe('npm run db:restore', () => {
  it('refuses while a server is running on another port, a damaged file and a foreign database', async () => {
    createVersion5();
    const good = path.join(dir, 'good.db');
    open(dbPath, (client) => backupDatabase(client.db, good));
    const before = fs.readFileSync(dbPath);

    const damaged = path.join(dir, 'damaged.db');
    const bytes = fs.readFileSync(good);
    bytes.fill(0xff, 4096 * 3, 4096 * 7);
    fs.writeFileSync(damaged, bytes);
    expect(script('restore-db', ['--from', damaged, '--yes'])).toMatchObject({
      status: 1,
      err: expect.stringContaining('damaged'),
    });

    const foreign = path.join(dir, 'foreign.db');
    open(foreign, (client) => client.exec('CREATE TABLE notes (id TEXT)'));
    expect(script('restore-db', ['--from', foreign, '--yes'])).toMatchObject({
      status: 1,
      err: expect.stringContaining('not a backup of AI-Collab'),
    });

    fs.writeFileSync(path.join(dir, 'server.pid'), `${await startProcess(true)}\n`);
    expect(script('restore-db', ['--from', good, '--yes'])).toMatchObject({
      status: 1,
      err: expect.stringContaining('still running'),
    });
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
  });

  it('replaces a database that is too damaged to open, and keeps its file', () => {
    createVersion5();
    const good = path.join(dir, 'good.db');
    open(dbPath, (client) => backupDatabase(client.db, good));
    fs.writeFileSync(dbPath, 'not a database at all, just some text');

    expect(script('restore-db', ['--from', good, '--yes'])).toMatchObject({ status: 0 });
    open(dbPath, (client) => expect(contents(client)).toEqual(['one', 'two', 'three']));
    const [kept] = listBackups();
    expect(fs.readFileSync(path.join(backupsDir, kept!), 'utf8')).toContain('just some text');
    expect(modeOf(path.join(backupsDir, kept!))).toBe(0o600);
  });

  it('does not give access back to devices and tokens that were removed after the backup', () => {
    createVersion5();
    const change = (work: (repo: Repository) => void) =>
      open(dbPath, (client) => work(new Repository(client)));
    let phone = '';
    let tablet = '';
    let shortcut = '';
    change((repo) => {
      const device = (deviceLabel: string) => {
        const { id } = repo.createSession({ tokenHash: deviceLabel, deviceLabel, tailscaleLogin: null, expiresAt: Date.now() + 1e9 });
        repo.upsertPushSubscription({ sessionId: id, endpoint: `https://push.example/${id}`, p256dh: 'k', auth: 'a' });
        return id;
      };
      [phone, tablet] = [device('phone'), device('tablet')];
      shortcut = repo.createAutomationToken({ label: 'Shortcut', tokenHash: 'hash', scopes: [] }).id;
    });
    const good = path.join(dir, 'good.db');
    open(dbPath, (client) => backupDatabase(client.db, good));
    change((repo) => {
      repo.revokeSession(phone);
      repo.revokeAutomationToken(shortcut);
    });

    const restored = script('restore-db', ['--from', good, '--yes']);
    expect(restored).toMatchObject({ status: 0, out: expect.not.stringContaining('may have access again') });
    open(dbPath, (client) => {
      const ended = (table: string) =>
        client.all<{ id: string }>(`SELECT id FROM ${table} WHERE revoked_at IS NOT NULL`).map((row) => row.id);
      expect(ended('sessions')).toEqual([phone]);
      expect(ended('automation_tokens')).toEqual([shortcut]);
      const told = client.all<{ session_id: string }>('SELECT session_id FROM push_subscriptions');
      expect(told.map((row) => row.session_id)).toEqual([tablet]);
    });

    fs.writeFileSync(dbPath, 'not a database at all, just some text');
    expect(script('restore-db', ['--from', good, '--yes']).out).toContain('may have access again');
  });

  it('gives images that the restored database does not know time to be needed again', () => {
    createVersion5();
    const good = path.join(dir, 'good.db');
    open(dbPath, (client) => backupDatabase(client.db, good));
    const images = path.join(dir, 'attachments');
    const image = path.join(images, `${crypto.randomUUID()}.png`);
    fs.mkdirSync(images);
    fs.writeFileSync(image, 'x');
    fs.utimesSync(image, 1, 1);

    expect(script('restore-db', ['--from', good, '--yes'])).toMatchObject({ status: 0 });
    const client = new DbClient(dbPath);
    const repo = new Repository(client);
    expect(removeUnreferencedAttachments(images, repo)).toBe(0);
    expect(removeUnreferencedAttachments(images, repo, Date.now() + 8 * 86_400_000)).toBe(1);
    client.close();
  });
});

describe('the lock that allows one server per data folder', () => {
  it('refuses to start next to a running server', async () => {
    const lock = path.join(dir, 'server.pid');
    const pid = await startProcess(true);
    fs.writeFileSync(lock, `${pid}\n`);
    expect(await findRunningServer(lock)).toBe(pid);
    await expect(acquirePidLock(lock)).rejects.toThrow(`PID ${pid}`);
    expect(fs.readFileSync(lock, 'utf8').trim()).toBe(String(pid));
  });

  it('refuses to start while the command for project folders writes', async () => {
    const lock = path.join(dir, 'server.pid');
    fs.writeFileSync(lock, `${await startProcess(true, 'scripts/projects.js')}\n`);
    await expect(acquirePidLock(lock)).rejects.toThrow('already running');
  });

  it('starts when the PID in a leftover lock now belongs to another program', async () => {
    const lock = path.join(dir, 'server.pid');
    fs.writeFileSync(lock, `${await startProcess(false)}\n`);
    await acquirePidLock(lock);
    expect(fs.readFileSync(lock, 'utf8').trim()).toBe(String(process.pid));
    expect(modeOf(lock)).toBe(0o600);
  });
});
