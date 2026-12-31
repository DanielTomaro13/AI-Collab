import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { programsDirFor } from '../src/server/connections/program-files.js';
import { installProgram, openProgram, type ProgramTarget } from '../src/server/connections/program.js';
import { DbClient } from '../src/server/db/client.js';
import {
  boxParams, boxProblem, CONNECTION_PROFILE_PATH, DISK_FULL, NO_SANDBOX, NODE_IS_GONE, startInBox, started, whatIsOpen, type ProgramBox,
} from '../src/server/sandbox/connection.js';
import { SECRET_PATH_PATTERNS_ANY_CASE } from '../src/server/sandbox/secret-files.js';
import { isAllowed, readProfile, type Expr, type Params, type Subject } from './seatbelt-rules.js';

const PROFILE = readProfile(CONNECTION_PROFILE_PATH);
const HOME = path.join('/', 'Users', 'tester');
const PROGRAMS = `${HOME}/.local/state/ai-collab/programs-sandbox`;
const DATA = `${HOME}/AI-Collab/data`;
const MACHINES = `${HOME}/.ai-collab-vm`;
const HOUSE = `${HOME}/Documents/House`;
const PARAMS: Params = {
  NODE_BINARY: '/opt/homebrew/Cellar/node/24.1.0/bin/node',
  NODE_LIB_DIR: '/opt/homebrew/Cellar/node/24.1.0/lib',
  CODE_DIR: `${PROGRAMS}/c1/code`,
  STATE_DIR: `${PROGRAMS}/c1/state`,
  FOLDER: `${PROGRAMS}/c1/state/.no-folder`,
  INTERNET: 'FALSE',
  APP_DATA_DIR: DATA,
  MACHINES_DIR: MACHINES,
};
const may = (operation: string, subject: Subject, params: Params = PARAMS): boolean => isAllowed(PROFILE, params, operation, subject);
const readable = (files: string[], params?: Params): string[] => files.filter((file) => may('file-read-data', file, params));
const WRITING = ['file-write-data', 'file-write-create', 'file-write-unlink', 'file-write-mode', 'file-write-xattr', 'file-link'];
const writable = (files: string[], params?: Params): string[] => files.filter((file) => WRITING.some((act) => may(act, file, params)));

describe('what the sandbox of a program opens', () => {
  const PRIVATE = [
    HOME, `${HOME}/.ssh/id_ed25519`, `${HOME}/.zshrc`, `${HOME}/.npmrc`, `${HOME}/.claude/.credentials.json`, `${HOME}/code/app/index.js`,
    `${HOME}/Documents`, `${HOUSE}/plan.txt`, `${HOME}/Library/Keychains/login.keychain-db`, `${HOME}/Library/Messages/chat.db`,
    `${HOME}/AI-Collab/.env`, DATA, `${DATA}/ai-collab.db`, `${DATA}/connections/c1.json`, `${DATA}/cli-token`,
    `${HOME}/.local/state/ai-collab`, `${HOME}/.local/state/ai-collab/sandbox/x`, `${HOME}/.local/state/ai-collab/copies-sandbox/p/r/a.ts`,
    MACHINES, `${MACHINES}/m/sandboxes/w-1/logs/exec.log`, `${MACHINES}/program/bin/msb`,
    PROGRAMS, `${PROGRAMS}/c1`, `${PROGRAMS}/c2/state/notes.json`, `${PROGRAMS}/c2/code/package.json`,
    '/Volumes/disk/a.txt', `/System/Volumes/Data${HOUSE}/plan.txt`, '/private/tmp/x', '/private/var/folders/xy/T/x', '/opt/homebrew/var/db/x',
    '/private/etc/sudoers', '/Applications/Mail.app/Contents/Info.plist',
  ];

  it('is reading of macOS, of Node and of its own two folders', () => {
    expect(readable(PRIVATE)).toEqual([]);
    const open = [
      '/usr/lib/libSystem.B.dylib', '/System/Library/Frameworks/Security.framework/Security', '/System/Library/OpenSSL/openssl.cnf',
      '/private/etc/hosts', '/dev/urandom', PARAMS.NODE_BINARY!, '/opt/homebrew/opt/icu4c/lib/libicudata.dylib',
      '/opt/homebrew/etc/openssl@3/cert.pem', `${PARAMS.CODE_DIR}/node_modules/a/index.js`, `${PARAMS.STATE_DIR}/notes.json`,
    ];
    expect(readable(open)).toEqual(open);
    expect(may('file-map-executable', `${PARAMS.CODE_DIR}/node_modules/a/a.node`)).toBe(true);
    expect(may('file-map-executable', `${PARAMS.STATE_DIR}/a.node`)).toBe(false);
  });

  it('lets Node look up the way to its files, and nothing beside it', () => {
    for (const file of [PARAMS.NODE_BINARY!, PARAMS.CODE_DIR!, PARAMS.STATE_DIR!]) {
      for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
        expect(may('file-read-metadata', dir), dir).toBe(true);
        if (dir === '/') break;
        expect(may('file-read-data', dir), dir).toBe(dir.startsWith('/opt/homebrew/Cellar'));
      }
    }
    const beside = PRIVATE.filter((file) => !PARAMS.CODE_DIR!.startsWith(`${file}/`));
    expect(beside.filter((file) => may('file-read-metadata', file) || may('file-test-existence', file))).toEqual([]);
  });

  it('is writing in one folder, which it cannot exchange for another', () => {
    const state = PARAMS.STATE_DIR!;
    expect(writable([...PRIVATE, `${PARAMS.CODE_DIR}/node_modules/a/index.js`, PARAMS.CODE_DIR!, `${PROGRAMS}/c1/new`, '/usr/local/lib/x', '/opt/homebrew/opt/x'])).toEqual([]);
    for (const act of WRITING.slice(0, 5)) expect(may(act, `${state}/cache/x`), act).toBe(true);
    expect(may('file-write-unlink', state)).toBe(false);
    expect(may('file-write-create', state)).toBe(false);
    // A second name for a file of the owner would be a way around both lists.
    expect(may('file-link', `${state}/x`)).toBe(false);
  });

  it('is Node and no other program', () => {
    expect(may('process-exec', PARAMS.NODE_BINARY!)).toBe(true);
    expect(['/bin/sh', '/usr/bin/open', '/usr/bin/git', `${PARAMS.CODE_DIR}/run`, `${PARAMS.STATE_DIR}/run`].filter((file) => may('process-exec', file))).toEqual([]);
    expect(may('process-fork', '')).toBe(false);
    expect(may('signal', 'others')).toBe(false);
  });

  it('holds no keychain, clipboard or other apps, and no list of what runs', () => {
    const services = [
      'com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.pasteboard.1', 'com.apple.coreservices.appleevents',
      'com.apple.coreservices.launchservicesd', 'com.apple.tccd', 'com.apple.windowserver.active',
    ];
    for (const INTERNET of ['TRUE', 'FALSE']) expect(services.filter((name) => may('mach-lookup', name, { ...PARAMS, INTERNET }))).toEqual([]);
    expect(['kern.procargs2.1', 'kern.proc.all', 'kern.proc.pid.1'].filter((name) => may('sysctl-read', name))).toEqual([]);
    expect(may('sysctl-read', 'hw.memsize')).toBe(true);
  });
});

describe('the folder that the owner chose for a program', () => {
  const params = { ...PARAMS, FOLDER: HOUSE };

  it('is open for reading, and nothing next to it', () => {
    expect(readable([`${HOUSE}/plan.txt`, `${HOUSE}/a/b.pdf`, HOUSE], params)).toHaveLength(3);
    expect(readable([`${HOME}/Documents/taxes.pdf`, `${HOME}/Documents/Household/x`, `${HOME}/Documents`], params)).toEqual([]);
    expect(may('file-read-metadata', `${HOME}/Documents`, params)).toBe(true);
    expect(writable([HOUSE, `${HOUSE}/plan.txt`, `${HOUSE}/new.txt`], params)).toEqual([]);
    expect(may('process-exec', `${HOUSE}/run`, params)).toBe(false);
  });

  it('keeps files with passwords or keys closed, with the list of secret-files.ts', () => {
    const secrets = ['.env', 'api/.env.local', 'server.pem', '.ssh/id_rsa', '.git/config', 'credentials.json', '.aws/credentials', 'Passwords.csv', '.ENV', '.SSH/known_hosts'];
    expect(readable(secrets.map((name) => `${HOUSE}/${name}`), params)).toEqual([]);
    const rule = PROFILE.find((r) => Array.isArray(r) && r[0] === 'deny' && r[1] === 'file-read-data' && Array.isArray(r[3])) as Expr[];
    const any = ((rule[3] as Expr[])[2] as Expr[]).slice(1) as ['regex', { regex: string }][];
    expect(any.map(([, value]) => value.regex)).toEqual([...SECRET_PATH_PATTERNS_ANY_CASE]);
  });

  it("never opens AI-Collab's own data, also when the folder holds it", () => {
    const around = { ...PARAMS, FOLDER: `${HOME}/AI-Collab` };
    expect(readable([`${HOME}/AI-Collab/README.md`, DATA, `${DATA}/ai-collab.db`, MACHINES, `${MACHINES}/m/db/msb.db`], around)).toEqual([`${HOME}/AI-Collab/README.md`]);
  });
});

describe('the internet for a program', () => {
  const ways: Subject[] = ['93.184.216.34', '192.168.1.20', '127.0.0.1', '::1', '0.0.0.0', '100.64.0.1'].flatMap((host) =>
    [443, 80, 22, 8786, 8787, 51234].map((port): Subject => ({ proto: 'tcp', host, port })),
  );
  const open = (params: Params): Subject[] => ways.filter((way) => may('network-outbound', way, params));

  it('is closed until the owner chooses it', () => {
    expect(open(PARAMS)).toEqual([]);
    expect(may('network-outbound', '/private/var/run/mDNSResponder')).toBe(false);
  });

  it('is web addresses only, so that no other program on this Mac can be reached', () => {
    const online = { ...PARAMS, INTERNET: 'TRUE' };
    expect(new Set(open(online).map((way) => (way as { port: number }).port))).toEqual(new Set([80, 443]));
    expect(open(online).filter((way) => /^127|^::1/.test((way as { host: string }).host))).toEqual([]);
    expect(may('network-outbound', '/private/var/run/mDNSResponder', online)).toBe(true);
    expect(['/private/var/run/docker.sock', `${HOME}/.ssh/agent.sock`].filter((socket) => may('network-outbound', socket, online))).toEqual([]);
    for (const act of ['network-inbound', 'network-bind']) expect(may(act, { proto: 'tcp', host: '127.0.0.1', port: 5000 }, online), act).toBe(false);
  });
});

describe('starting a program', () => {
  let root = '';
  let box: ProgramBox;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-box-')));
    box = { codeDir: path.join(root, 'code'), stateDir: path.join(root, 'state'), internet: false, appDataDir: path.join(root, 'data'), machinesDir: path.join(root, 'vm') };
    fs.mkdirSync(box.codeDir);
    fs.mkdirSync(path.join(box.stateDir, 'tmp'), { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('hands over exactly the parameters that the profile uses', () => {
    const used = new Set(fs.readFileSync(CONNECTION_PROFILE_PATH, 'utf8').match(/(?<=\(param ")\w+/g));
    expect(Object.keys(boxParams(box)).sort()).toEqual([...used].sort());
    expect(boxParams(box)).toMatchObject({ STATE_DIR: box.stateDir, INTERNET: 'FALSE', FOLDER: path.join(box.stateDir, '.no-folder') });
    const house = path.join(root, 'house');
    fs.mkdirSync(house);
    expect(boxParams({ ...box, folder: house, internet: true })).toMatchObject({ INTERNET: 'TRUE', FOLDER: house });
  });

  it('refuses folders that are links, are missing, or hold more than they should', () => {
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'link'));
    for (const part of ['codeDir', 'stateDir', 'folder'] as const) {
      expect(() => boxParams({ ...box, [part]: path.join(root, 'link') }), part).toThrow('not a folder');
      expect(() => boxParams({ ...box, [part]: path.join(root, 'nowhere') }), part).toThrow('not a folder');
    }
    for (const stateDir of [root, '/', os.homedir(), box.codeDir]) expect(() => boxParams({ ...box, stateDir }), stateDir).toThrow('holds something else');
  });

  it('notices when nothing protects this Mac', async () => {
    const unprotected = (argv: string[]) => spawn(process.execPath, argv, { env: { TMPDIR: path.join(box.stateDir, 'tmp') } });
    expect((await whatIsOpen(unprotected, [])).sort()).toEqual([
      'linking', 'listening', 'looking into folders', 'other programs on this Mac', 'reading', 'starting programs', 'writing',
    ]);
    const silent = await whatIsOpen(() => spawn(process.execPath, ['-e', '']), []);
    expect(silent).toEqual([expect.stringContaining('no answer from inside')]);
    const missing = await whatIsOpen(() => spawn(path.join(root, 'missing')), []);
    expect(missing).toEqual([expect.stringContaining('ENOENT')]);
  });

  it('is not disturbed by what lies in the folder for temporary files, also when it looks twice at once', async () => {
    const tmp = path.join(box.stateDir, 'tmp');
    for (const name of ['try-own', 'try-link']) fs.mkdirSync(path.join(tmp, name));
    const unprotected = (argv: string[]) => spawn(process.execPath, argv, { env: { TMPDIR: tmp } });
    const looks = await Promise.all([1, 2, 3, 4].map(() => whatIsOpen(unprotected, [])));
    for (const open of looks) expect(open).toHaveLength(7);
  });

  it('says so when a program cannot start at all, instead of handing it over', async () => {
    await expect(started(spawn(path.join(root, 'missing')))).rejects.toThrow('ENOENT');
    const child = spawn(process.execPath, ['-e', '']);
    expect(await started(child)).toBe(child);
  });

  it('asks for a new start of the app when Node was replaced', async () => {
    const { execPath } = process;
    process.execPath = path.join(root, 'old-node');
    try {
      await expect(startInBox(box, ['-e', ''])).rejects.toMatchObject({ kind: 'away', message: NODE_IS_GONE });
    } finally {
      process.execPath = execPath;
    }
  });

  it('says so when the disk is too full for the check', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'mkdtempSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, mkdtemp'), { code: 'ENOSPC' });
    });
    await expect(startInBox(box, ['-e', ''])).rejects.toMatchObject({ kind: 'away', message: DISK_FULL });
  });

  it.runIf(process.platform !== 'darwin')('starts nothing where macOS does not protect it', async () => {
    const mark = path.join(root, 'started');
    expect(await boxProblem(box)).toBe('only macOS has this protection');
    const start = startInBox(box, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(mark)}, '')`]);
    await expect(start).rejects.toMatchObject({ kind: 'no_sandbox', message: NO_SANDBOX, cause: 'only macOS has this protection' });
    expect(fs.existsSync(mark)).toBe(false);
  });

  it.runIf(process.platform !== 'darwin')('installs and opens nothing there either, whatever SANDBOX_MODE says', async () => {
    const config = { dataDir: box.appDataDir, sandboxDir: path.join(root, 'sandbox'), paths: { machinesDir: box.machinesDir } };
    const bin = path.join(programsDirFor(config.sandboxDir), 'c1/code/node_modules/.bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'demo'), `require('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'started'))}, '')`);
    fs.mkdirSync(config.dataDir);
    const db = new DbClient(path.join(config.dataDir, 'test.db'));
    db.migrate();
    const target: ProgramTarget = { package: 'demo', version: '1.0.0', entry: 'node_modules/.bin/demo', args: [], internet: false, variables: [] };
    const connection = {
      id: 'c1', slug: 'demo', name: 'Demo', service: null, kind: 'program' as const, target, isOn: true, agents: [], tools: [], problem: null,
      fromPlugin: null, lookedAt: null, updatedAt: 1,
    };
    const keys = { read: () => ({}), scrub: (_id: string, text: string) => text };
    for (const mode of ['auto', 'off', 'required']) {
      vi.stubEnv('SANDBOX_MODE', mode);
      const refusal = { kind: 'no_sandbox', message: NO_SANDBOX };
      await expect(openProgram(connection, new AbortController().signal, { config, db, bootId: 'b', keys })).rejects.toMatchObject(refusal);
      await expect(installProgram('c1', target, { config, db })).rejects.toMatchObject(refusal);
    }
    vi.unstubAllEnvs();
    expect(fs.existsSync(path.join(root, 'started'))).toBe(false);
    expect(db.all('SELECT pid FROM active_processes')).toEqual([]);
    db.close();
  });

  it('is possible in one place of the code only, and always with sandbox-exec', () => {
    const connections = path.resolve('src/server/connections');
    const files = fs.readdirSync(connections).filter((name) => name.startsWith('program'));
    expect(files.length).toBeGreaterThan(2);
    for (const name of files) {
      const code = fs.readFileSync(path.join(connections, name), 'utf8');
      expect(code, name).not.toMatch(/import (?!type )[^;]*? from '(?:node:)?child_process'|import\(|require\(|SANDBOX_MODE|sandboxMode/);
    }
    const own = fs.readFileSync('src/server/sandbox/connection.ts', 'utf8');
    expect(own.match(/\bspawn\(/g)).toHaveLength(1);
    expect(own).toMatch(/return spawn\(\s*SANDBOX_EXEC_PATH,/);
  });
});
