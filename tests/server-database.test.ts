import { fork, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeUnreferencedAttachments } from '../src/server/attachments.js';
import { acquirePidLock, findRunningServer } from '../src/server/boot.js';
import { ensureBackupsDir } from '../src/server/db/backup.js';
import { backupDatabase, DbClient, runMigrations } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { NO_ENV_FILE } from './no-env-file.js';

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

/** The migrations before 006 or another one, plus any extra files. */
function migrationsUpTo5(extra: Record<string, string> = {}, before = '006'): string {
  const folder = fs.mkdtempSync(path.join(dir, 'migrations-'));
  for (const file of fs.readdirSync(MIGRATIONS).filter((name) => name < before)) {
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

    // The search index of three short messages needs next to nothing on top of that.
    statfs.mockReturnValue({ bavail: size * 4 + 1000, bsize: 1 } as unknown as ReturnType<typeof fs.statfsSync>);
    new DbClient(dbPath).close();
    expect(listBackups()).toHaveLength(1);
  });

  it('asks for enough room when the texts get a search index, which is larger than they are', () => {
    const folder = migrationsUpTo5({}, '009');
    const docs = fs.readdirSync('docs').filter((name) => name.endsWith('.md'));
    const text = docs.map((name) => fs.readFileSync(path.join('docs', name), 'utf8')).join('\n');
    const client = new DbClient(dbPath, { migrationsDir: folder });
    const repo = new Repository(client);
    const thread = repo.createThread();
    client.transaction(() => {
      for (let at = 0; at < 2_000_000; at += 4000) {
        const content = Buffer.from(text).subarray(at % text.length, (at % text.length) + 4000).toString();
        repo.createMessage({ threadId: thread.id, role: 'user', kind: 'prompt', content });
      }
    });
    client.close({ checkpointTruncate: true });
    const size = fs.statSync(dbPath).size;

    const statfs = vi.spyOn(fs, 'statfsSync');
    statfs.mockReturnValue({ bavail: size * 3, bsize: 1 } as unknown as ReturnType<typeof fs.statfsSync>);
    let asked = 0;
    try {
      new DbClient(dbPath);
    } catch (err) {
      asked = Number(/needs about (\d+) MB/.exec((err as Error).message)?.[1]) * 1e6;
    }
    expect(asked).toBeGreaterThan(size * 3);

    statfs.mockReturnValue({ bavail: asked, bsize: 1 } as unknown as ReturnType<typeof fs.statfsSync>);
    const upgraded = new DbClient(dbPath);
    const files = [dbPath, `${dbPath}-wal`, upgraded.upgradeCopyPath!];
    const written = files.reduce((sum, file) => sum + fs.statSync(file).size, 0) - size;
    upgraded.close();
    expect(written).toBeLessThan(asked);
    expect(written).toBeGreaterThan(size * 3);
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

  it('undoes a step that stops halfway, so that the next start can finish the upgrade', () => {
    createVersion5();
    const step = 'ALTER TABLE threads ADD COLUMN extra INTEGER NOT NULL DEFAULT 7;\n';
    const stops = migrationsUpTo5({ '006_two_parts.sql': `${step}SELECT nothing;` });
    expect(() => new DbClient(dbPath, { migrationsDir: stops })).toThrow(/006_two_parts\.sql/);
    open(dbPath, (client) => expect(client.get('SELECT * FROM threads')).not.toHaveProperty('extra'));

    const works = migrationsUpTo5({ '006_two_parts.sql': step });
    const client = new DbClient(dbPath, { migrationsDir: works });
    expect(client.all('SELECT extra FROM threads')).toEqual([{ extra: 7 }]);
    expect(versions(client)).toContain('006_two_parts.sql');
    client.close();
  });

  it('waits its turn when another program upgrades the same database', () => {
    createVersion5();
    open(dbPath, (other) => {
      other.db.exec('BEGIN IMMEDIATE');
      expect(() => new DbClient(dbPath, { timeoutMs: 20 })).toThrow(/another program.*upgrading.*Wait a minute/s);
      expect(listBackups()).toEqual([]);
      other.db.exec('ROLLBACK');
    });

    // The other program begins just when this one has made its copy, which is then of no use.
    open(dbPath, (other) => {
      open(dbPath, (late) => {
        late.db.exec('PRAGMA busy_timeout = 20');
        expect(() => runMigrations(late.db, undefined, { onCopy: () => other.db.exec('BEGIN IMMEDIATE') })).toThrow(
          /another program/,
        );
        other.db.exec('ROLLBACK');
        expect(listBackups()).toEqual([]);
      });
    });

    // The other program is done just when this one has made its copy.
    open(dbPath, (late) => {
      expect(runMigrations(late.db, undefined, { onCopy: () => new DbClient(dbPath).close() })).toEqual([]);
      expect(versions(late)).toEqual(fs.readdirSync(MIGRATIONS).sort());
      expect(contents(late)).toEqual(['one', 'two', 'three']);
    });
  });

  it('deletes what is left of a copy that was cut off, and nothing of one that is being made', () => {
    fs.mkdirSync(backupsDir);
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    const left = ['before-upgrade-008-20260101-120000.db.partial', `ai-collab-20260101-120000.db.${gone}.partial`];
    const kept = ['ai-collab-20260101-120000.db', `ai-collab-20260101-120001.db.${process.pid}.partial`, 'notes.partial'];
    for (const name of [...left.flatMap((name) => [name, `${name}-journal`]), ...kept]) {
      fs.writeFileSync(path.join(backupsDir, name), 'x');
    }
    const restore = `ai-collab.db.restore-tmp.${gone}.partial`;
    for (const name of [restore, 'ai-collab.db']) fs.writeFileSync(path.join(dir, name), 'x');
    ensureBackupsDir(dir);
    expect(listBackups()).toEqual(kept);
    expect(fs.readdirSync(dir).sort()).toEqual(['ai-collab.db', 'backups']);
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
      env: { ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: dir, TMPDIR: dir, PORT: '0', AI_COLLAB_DATA_DIR: dir, ...env },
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
  it('refuses while a server is running on another port, a damaged or cut-off file and a foreign database', async () => {
    createVersion5();
    const good = path.join(dir, 'good.db');
    open(dbPath, (client) => backupDatabase(client.db, good));
    const before = fs.readFileSync(dbPath);

    const damaged = path.join(dir, 'damaged.db');
    const bytes = fs.readFileSync(good);
    bytes.fill(0xff, 4096 * 3, 4096 * 7);
    fs.writeFileSync(damaged, bytes);
    const cutOff = path.join(dir, 'cut-off.db');
    fs.writeFileSync(cutOff, bytes.subarray(0, bytes.length / 2));
    for (const file of [damaged, cutOff]) {
      expect(script('restore-db', ['--from', file, '--yes'])).toMatchObject({
        status: 1,
        err: expect.stringContaining(`This backup is damaged and was not used: ${file} (`),
      });
    }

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
    expect(Date.now() - fs.statSync(image).mtimeMs).toBeLessThan(60_000);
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

  it('goes to one of two programs that start at the same moment', async () => {
    const entry = path.join(dir, 'scripts/projects.ts');
    fs.mkdirSync(path.dirname(entry));
    // It stays until the end of the test, because the lock of a program that is gone may be taken.
    fs.writeFileSync(entry, `
      import { acquirePidLock } from ${JSON.stringify(path.resolve('src/server/boot.ts'))};
      process.on('message', async ({ lock, start }: { lock: string; start: number }) => {
        while (Date.now() < start);
        process.send!(await acquirePidLock(lock).then(() => 'got it', () => 'refused'));
      });
      process.send!('ready');`);
    const both = [1, 2].map(() => fork(entry, { execArgv: ['--import', 'tsx'] }));
    children.push(...both);
    const said = () => Promise.all(both.map((child) => once(child, 'message').then(([value]) => value as string)));
    await said();
    for (let i = 0; i < 150; i += 1) {
      const lock = path.join(dir, `${i}.pid`);
      // Every second lock was left behind by a server that is gone.
      if (i % 2 === 0) fs.writeFileSync(lock, '999999\n');
      const got = said();
      const start = Date.now() + 3;
      for (const child of both) child.send({ lock, start });
      expect((await got).sort(), `round ${i}`).toEqual(['got it', 'refused']);
      expect(both.map((child) => `${child.pid}\n`)).toContain(fs.readFileSync(lock, 'utf8'));
    }
    expect(fs.readdirSync(dir).filter((name) => name.includes('.pid.'))).toEqual([]);
  }, 120_000);

  it('starts when the PID in a leftover lock now belongs to another program', async () => {
    const lock = path.join(dir, 'server.pid');
    fs.writeFileSync(lock, `${await startProcess(false)}\n`);
    await acquirePidLock(lock);
    expect(fs.readFileSync(lock, 'utf8').trim()).toBe(String(process.pid));
    expect(modeOf(lock)).toBe(0o600);
  });
});
