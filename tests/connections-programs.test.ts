import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildScrubbedEnv } from '../src/server/adapters/process-runner.js';
import { reconcileOnBoot } from '../src/server/boot.js';
import { keyAmong, programProblem, programsDirFor, type ProgramTarget } from '../src/server/connections/program-files.js';
import { findNpm, lockProblem } from '../src/server/connections/program-install.js';
import { installProgram, openProgram, removeProgram, resolvePackage, stopPrograms, type ProgramDeps } from '../src/server/connections/program.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import { type ConnectionRecord } from '../src/server/connections/types.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { ThreadEventBus } from '../src/server/orchestrator/event-bus.js';
import { createLogger } from '../src/server/logger.js';
import type { ProgramBox } from '../src/server/sandbox/connection.js';

/**
 * Everything about programs but the sandbox, which exists only on a Mac: `connection-sandbox.test.ts` shows that nothing
 * starts without it. Here the one function that starts programs is replaced by a plain start of harmless files.
 */
const starts = vi.hoisted((): { box: ProgramBox; argv: readonly string[] }[] => []);
/** Stands for the time that trying the sandbox takes. */
const trying = vi.hoisted(() => ({ ms: 0 }));
/** The code of an error with which npm ends at once. */
const npmFails = vi.hoisted(() => ({ with: '' }));
vi.mock('../src/server/sandbox/connection.js', async (original) => ({
  ...(await original<object>()),
  startInBox: async (box: ProgramBox, argv: readonly string[], variables: Record<string, string> = {}): Promise<ChildProcess> => {
    starts.push({ box, argv });
    await sleep(trying.ms);
    if (npmFails.with) return spawn(process.execPath, ['-e', `console.error('npm error code ${npmFails.with}'); process.exit(1)`]);
    const tmp = path.join(box.stateDir, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const env = buildScrubbedEnv({ ...variables, HOME: box.stateDir, TMPDIR: tmp }, { PATH: process.env.PATH });
    return spawn(process.execPath, argv, { cwd: box.stateDir, env, detached: true });
  },
}));

const PROGRAM = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
if (process.argv.includes('--broken')) { console.error('The key is ' + process.env.DEMO_KEY + '\\nand it is wrong'); process.exit(3); }
if (process.argv.includes('--quotes')) {
  console.error(process.env.DEMO_KEY + '\\n    at start (cli.js:1:1)'.repeat(100) + '\\n'.repeat(50_000));
  process.exit(3);
}
if (process.argv.includes('--fails')) throw new Error('There is no database in here');
if (process.argv.includes('--deaf')) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
if (process.argv.includes('--alone')) {
  fs.writeFileSync('in-use', '', { flag: 'wx' });
  process.stdin.on('end', () => setTimeout(() => fs.rmSync('in-use'), 400));
}
fs.appendFileSync('starts.txt', process.pid + '\\n');
const extra = fs.readFileSync('starts.txt', 'utf8').split('\\n').length > 2 ? ' again' : '';
const versionOf = (file) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).version : null;
const version = versionOf(require('node:path').join(__dirname, 'package.json'));
const calls = {
  look: () => ({ version, env: process.env, cwd: process.cwd(), args: process.argv.slice(2) }),
  helper: () => ({ pid: spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid }),
  leave: () => process.exit(0),
  hang: () => { for (;;); },
  big: () => 'x'.repeat(9 * 1024 * 1024),
  half: () => { fs.writeSync(1, '{"jsonrpc":"2.0","id":'); process.exit(0); },
};
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') say({ id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } });
  if (method === 'tools/list') say({ id, result: { tools: Object.keys(calls).map((name) => ({
    name, description: name === 'leave' ? 'Leaves' + extra : name, inputSchema: { type: 'object' } })) } });
  if (method === 'tools/call') { const text = JSON.stringify(calls[params.name]()); say({ id, result: { content: [{ type: 'text', text }] } }); }
});
`;

interface Manifest {
  name: string;
  version: string;
  bin?: unknown;
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  engines?: Record<string, string>;
  bundleDependencies?: string[];
}

/** Stands in for the registry of npm on this computer. */
class Registry {
  readonly asked: string[] = [];
  private readonly packages = new Map<string, { versions: Record<string, unknown>; files: Map<string, Buffer> }>();
  private readonly server = http.createServer((req, res) => {
    const [name = '', file] = decodeURIComponent(req.url!.slice(1)).split('/-/');
    this.asked.push(req.url!);
    const known = this.packages.get(name);
    const body = file ? known?.files.get(file) : known && JSON.stringify({ name, 'dist-tags': { latest: Object.keys(known.versions).at(-1) }, versions: known.versions });
    res.writeHead(body ? 200 : 404, { 'content-type': file ? 'application/octet-stream' : 'application/json' }).end(body ?? '{}');
  });
  url = '';

  async open(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}/`;
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  publish(manifest: Manifest, files: Record<string, string>, change: { integrity?: string } = {}): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-pack-'));
    for (const [name, text] of Object.entries({ ...files, 'package.json': JSON.stringify(manifest) })) {
      fs.mkdirSync(path.dirname(path.join(dir, 'package', name)), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package', name), text);
    }
    const tarball = execFileSync('tar', ['-czf', '-', '-C', dir, 'package']);
    fs.rmSync(dir, { recursive: true });
    const file = `${manifest.name.split('/').at(-1)}-${manifest.version}.tgz`;
    const known = this.packages.get(manifest.name) ?? { versions: {}, files: new Map<string, Buffer>() };
    const integrity = change.integrity ?? `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
    known.versions[manifest.version] = { ...manifest, dist: { tarball: `${this.url}${manifest.name}/-/${file}`, integrity } };
    known.files.set(file, tarball);
    this.packages.set(manifest.name, known);
  }
}

const registry = new Registry();
const NEVER = new AbortController().signal;
const ENTRY = 'node_modules/.bin/demo';
let root = '';
let config: ProgramDeps['config'];
let db: DbClient;
let deps: ProgramDeps;
let variables: Record<string, string> = {};

beforeAll(async () => {
  await registry.open();
  registry.publish({ name: 'left', version: '1.0.0' }, { 'index.js': '' });
  registry.publish({ name: '@example/demo', version: '1.4.2', bin: { demo: 'cli.js' }, dependencies: { left: '^1.0.0' } }, { 'cli.js': PROGRAM });
  registry.publish({ name: '@example/demo', version: '1.5.0', bin: { demo: 'cli.js' } }, { 'cli.js': PROGRAM, 'big.txt': 'x'.repeat(50_000) });
});
afterAll(() => registry.close());

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-programs-')));
  config = { dataDir: path.join(root, 'data'), sandboxDir: path.join(root, 'work', 'sandbox'), paths: { machinesDir: path.join(root, 'vm') } };
  fs.mkdirSync(config.dataDir);
  db = new DbClient(path.join(config.dataDir, 'test.db'));
  db.migrate();
  variables = {};
  starts.length = 0;
  trying.ms = 0;
  npmFails.with = '';
  const keys = { read: () => ({ variables }), scrub: (_id: string, text: string) => Object.values(variables).reduce((t, v) => t.replaceAll(v, '…'), text) };
  deps = { config, db, bootId: 'this-start', keys };
});
afterEach(async () => {
  await stopPrograms();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const target = (change: Partial<ProgramTarget> = {}): ProgramTarget => ({
  package: '@example/demo', version: '1.4.2', entry: ENTRY, args: [], internet: false, variables: [], ...change,
});
const connection = (change: Partial<ProgramTarget> = {}, id = 'c1'): ConnectionRecord => ({
  id, slug: 'demo', name: 'Demo', service: null, kind: 'program', target: target(change), isOn: true, agents: ['claude'], tools: [],
  problem: null, fromPlugin: null, lookedAt: null, updatedAt: 1,
});
const folderOf = (id = 'c1'): string => path.join(programsDirFor(config.sandboxDir), id);
const install = (change: Partial<ProgramTarget> = {}, id = 'c1') => installProgram(id, target(change), { config, db, registry: registry.url });
const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const noted = () => db.all<{ pid: number; run_id: string; cmd_basename: string }>('SELECT pid, run_id, cmd_basename FROM active_processes');

/** Puts a program in its place without npm, for the tests about running it. */
function place(id = 'c1', code = PROGRAM): void {
  const bin = path.join(folderOf(id), 'code/node_modules/.bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, '../cli.js'), code);
  fs.symlinkSync('../cli.js', path.join(bin, 'demo'));
}

/** Does what happens when the app ends, for all that began to wait for it after this. Says for how many that was. */
function exitOf(): () => number {
  const before = process.listeners('exit');
  return () => {
    const added = process.listeners('exit').filter((listener) => !before.includes(listener));
    added.forEach((listener) => listener.call(process, 0));
    return added.length;
  };
}

describe('installing a program', { timeout: 90_000 }, () => {
  it('fetches the exact version and what it needs, and starts nothing of it', async () => {
    const { bytes } = await install();
    const code = path.join(folderOf(), 'code');
    expect(fs.readdirSync(folderOf()).sort()).toEqual(['code', 'state']);
    expect(JSON.parse(fs.readFileSync(path.join(code, 'node_modules/@example/demo/package.json'), 'utf8')).version).toBe('1.4.2');
    expect(fs.existsSync(path.join(code, 'node_modules/left/index.js'))).toBe(true);
    expect(bytes).toBeGreaterThan(1_000);
    expect(fs.readdirSync(path.join(folderOf(), 'state'))).toEqual([]);
  });

  it('runs npm in the box of the programs, with nothing of the owner in reach', async () => {
    await install();
    expect(starts).toHaveLength(2);
    for (const { box, argv } of starts) {
      expect(box).toEqual({
        codeDir: path.dirname(path.dirname(findNpm()!)), stateDir: expect.stringContaining(path.join(folderOf(), 'new-')), internet: true,
        appDataDir: config.dataDir, machinesDir: config.paths.machinesDir,
      });
      expect(argv[0]).toBe(findNpm());
      expect(argv).toContain('--ignore-scripts');
    }
    expect(starts[0]!.argv.slice(1, 3)).toEqual(['install', '--package-lock-only']);
    expect(starts[1]!.argv[1]).toBe('ci');
  });

  it('runs no steps that packages bring along', async () => {
    const mark = path.join(root, 'ran');
    const step = `node -e "require('node:fs').appendFileSync('${mark}', 'x')"`;
    registry.publish(
      { name: 'eager', version: '1.0.0', bin: { demo: 'cli.js' }, scripts: { preinstall: step, install: step, postinstall: step, prepare: step } },
      { 'cli.js': PROGRAM },
    );
    await install({ package: 'eager', version: '1.0.0' });
    expect(fs.existsSync(mark)).toBe(false);
  });

  it('installs nothing when a package does not come from npm', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
    const other = http.createServer((_req, res) => res.end(execFileSync('tar', ['-czf', '-', '-C', root, 'elsewhere'])));
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const places = { address: `http://127.0.0.1:${(other.address() as net.AddressInfo).port}/other.tgz`, folder: `file:${elsewhere}` };
    for (const [version, from, name] of [['1.0.0', places.address, 'other'], ['1.0.1', places.folder, 'elsewhere']] as const) {
      registry.publish({ name: 'mixed', version, bin: { demo: 'cli.js' }, dependencies: { other: from } }, { 'cli.js': PROGRAM });
      starts.length = 0;
      await expect(install({ package: 'mixed', version })).rejects.toMatchObject({
        kind: 'refused', message: `“mixed” needs “${name}”, which does not come from npm. AI-Collab cannot check it, so it was not installed.`,
      });
      expect(starts).toHaveLength(1);
      expect(fs.readdirSync(folderOf())).toEqual([]);
    }
    other.close();
  });

  it('keeps the version that runs until the new one is complete', async () => {
    await install();
    const client = await openProgram(connection(), NEVER, deps);
    const { env } = JSON.parse((await client.call('look', {}, { signal: NEVER, onSent() {} })).text) as { env: Record<string, string> };
    fs.writeFileSync(path.join(env.HOME!, 'notes.txt'), 'kept');
    const [{ pid } = { pid: 0 }] = noted();
    registry.publish({ name: '@example/demo', version: '1.4.9', bin: { demo: 'cli.js' } }, { 'cli.js': PROGRAM }, { integrity: `sha512-${'A'.repeat(86)}==` });
    await expect(install({ version: '1.4.9' })).rejects.toMatchObject({ message: 'What npm sent is not what its list says. Nothing was installed.' });
    expect(isAlive(pid)).toBe(true);

    await install({ version: '1.5.0' });
    expect(isAlive(pid)).toBe(false);
    expect(fs.existsSync(path.join(folderOf(), 'code/node_modules/@example/demo/big.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(folderOf(), 'state/notes.txt'), 'utf8')).toBe('kept');
    expect(fs.readdirSync(folderOf()).sort()).toEqual(['code', 'state']);
  });

  it('says in plain words what went wrong', async () => {
    registry.publish({ name: 'picky', version: '1.0.0', bin: { demo: 'cli.js' }, engines: { node: '>=99' } }, { 'cli.js': PROGRAM });
    await expect(install({ package: 'picky', version: '1.0.0' })).rejects.toMatchObject({
      message: `“picky” 1.0.0 needs Node >=99. This Mac has Node ${process.versions.node}.`,
    });
    await expect(install({ version: '7.7.7' })).rejects.toMatchObject({ message: 'npm could not install “@example/demo” 7.7.7 (ETARGET).' });
    await expect(install({ package: 'left', version: '1.0.0' })).rejects.toMatchObject({ message: '“left” has nothing that can be started.' });
    const stop = new AbortController();
    const stopped = installProgram('c1', target(), { config, db, registry: registry.url, signal: stop.signal });
    await expect(install()).rejects.toMatchObject({ message: 'It is being installed already.' });
    stop.abort();
    await expect(stopped).rejects.toMatchObject({ message: 'It was stopped. Nothing was installed.' });
    expect(fs.readdirSync(folderOf())).toEqual([]);
  });

  it('stays whole when another process of the app installs at the same time', async () => {
    vi.resetModules();
    const other = await import('../src/server/connections/program.js');
    const versions = ['1.4.2', '1.5.0'] as const;
    await Promise.all([
      install({ version: versions[0] }), other.installProgram('c1', target({ version: versions[1] }), { config, db, registry: registry.url }),
    ]);
    const code = path.join(folderOf(), 'code');
    const { version } = JSON.parse(fs.readFileSync(path.join(code, 'node_modules/@example/demo/package.json'), 'utf8')) as { version: string };
    expect(fs.existsSync(path.join(code, 'node_modules/left'))).toBe(version === '1.4.2');
    expect(JSON.parse(fs.readFileSync(path.join(code, 'package.json'), 'utf8'))).toMatchObject({ dependencies: { '@example/demo': version } });
    expect(fs.readdirSync(folderOf()).sort()).toEqual(['code', 'state']);
  });

  it('clears away what a crash left behind, and nothing that another process is at work on', async () => {
    const [left, busy] = ['new-left', 'new-busy'].map((name) => path.join(folderOf(), name)) as [string, string];
    for (const dir of [left, busy]) fs.mkdirSync(path.join(dir, 'code'), { recursive: true });
    const before = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    fs.utimesSync(left, before, before);
    await install();
    expect(fs.readdirSync(folderOf()).sort()).toEqual(['code', 'new-busy', 'state']);
  });

  it('leaves nothing behind when the program is removed meanwhile', async () => {
    const work = install().then(() => 'installed', (error: Error) => error.message);
    await vi.waitFor(() => expect(starts).toHaveLength(1));
    await removeProgram('c1', { config, db });
    expect(fs.existsSync(folderOf())).toBe(false);
    expect(await work).toBe('It was stopped. Nothing was installed.');
    expect(fs.existsSync(folderOf())).toBe(false);
    await install();
  });

  it.each([
    ['ENOSPC', { kind: 'away', message: 'The disk of this Mac is full.' }],
    ['ECONNRESET', { kind: 'away', message: 'npm could not be reached. Try it again later.' }],
    ['ESOMETHING', { kind: 'refused', message: 'npm could not install “@example/demo” 1.4.2 (ESOMETHING).' }],
  ])('says in plain words that npm failed with %s', async (code, words) => {
    npmFails.with = code;
    await expect(install()).rejects.toMatchObject(words);
    expect(fs.readdirSync(folderOf())).toEqual([]);
  });

  it('ends with the app', async () => {
    vi.resetModules();
    const fresh = await import('../src/server/connections/program.js');
    const exit = exitOf();
    const work = fresh.installProgram('c1', target(), { config, db, registry: registry.url });
    await vi.waitFor(() => expect(exit()).toBe(1));
    await expect(work).rejects.toMatchObject({ kind: 'refused' });
    expect(fs.readdirSync(folderOf())).toEqual([]);
  });

  it('uses the new version at once, also when the app starts the program meanwhile', async () => {
    await install();
    vi.resetModules();
    const app = await import('../src/server/connections/program.js');
    const client = await app.openProgram(connection(), NEVER, deps);
    const look = async () => JSON.parse((await client.call('look', {}, { signal: NEVER, onSent() {} })).text) as { version: string };
    let isInstalled = false;
    const others = (async () => {
      for (; !isInstalled; await sleep(10)) await look().catch(() => {});
    })();
    await install({ version: '1.5.0' });
    isInstalled = true;
    await others;
    expect(await look()).toMatchObject({ version: '1.5.0' });
    await app.stopPrograms();
  });

  it('puts the old version back when the new one cannot take its place', async () => {
    place();
    const move = fs.renameSync;
    const full = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).includes('new-') && String(to) === path.join(folderOf(), 'code') && !fs.existsSync(path.join(String(from), 'node_modules/cli.js'))) {
        throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
      }
      move(from, to);
    });
    await expect(install()).rejects.toMatchObject({ kind: 'away', message: 'The disk of this Mac is full.' });
    full.mockRestore();
    expect(fs.existsSync(path.join(folderOf(), 'code', ENTRY))).toBe(true);
    expect(fs.readdirSync(folderOf())).toEqual(['code', 'state']);
  });

  it('works where a folder on the way is a link, which the sandbox tells from the real one', async () => {
    fs.mkdirSync(path.join(root, 'real'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'linked'));
    config = { ...config, sandboxDir: path.join(root, 'linked', 'sandbox') };
    await install();
    await openProgram(connection(), NEVER, { ...deps, config });
    const words = starts.flatMap(({ box, argv }) => [box.codeDir, box.stateDir, ...argv]);
    expect(words.filter((word) => word.includes(path.join(root, 'linked')))).toEqual([]);
    expect(words.filter((word) => word.includes(path.join(root, 'real'))).length).toBeGreaterThan(5);
  });
});

describe('looking a package up', () => {
  const person = (name: string) => ({ name, email: `${name}@example.org` });
  const versions = {
    '1.4.2': { bin: { 'demo-cli': 'cli.js' }, _npmUser: person('ada'), maintainers: [person('ada')], dist: { unpackedSize: 4_321 }, deprecated: 'Use\n\u202e2.' },
    '2.0.0': {
      bin: { other: 'a.js', demo: 'b.js' }, _npmUser: { ...person('A build service'), trustedPublisher: { id: 'github' } },
      maintainers: ['ada', 'bob', 'eve', 'dan'].map(person), dist: {},
    },
    '3.0.0-beta.1': { bin: { one: 'a.js', two: 'b.js' }, dist: {} },
  };
  const time = { '1.4.2': '2026-01-02T03:04:05.000Z', '2.0.0': '2026-06-07T08:09:10.000Z', '3.0.0-beta.1': '2026-07-01T00:00:00.000Z' };
  const facts = { name: '@example/demo', 'dist-tags': { latest: '2.0.0', next: '3.0.0-beta.1' }, versions, time };
  const asked: string[] = [];
  const answer = (body: unknown, status = 200): void => {
    vi.stubGlobal('fetch', async (address: string, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      asked.push(address);
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    });
  };
  beforeEach(() => {
    asked.length = 0;
    answer(facts);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the exact version, its size, who published it and when', async () => {
    expect(await resolvePackage('@example/demo', '1.4.2')).toEqual({
      name: '@example/demo', version: '1.4.2', isNewest: false, bytes: 4_321, publisher: 'ada', publishedAt: Date.parse(time['1.4.2']),
      entry: 'node_modules/.bin/demo-cli', warning: 'Use 2.',
    });
    expect(asked).toEqual(['https://registry.npmjs.org/@example%2fdemo']);
  });

  it('takes the newest version, names the people behind a build service, and starts what npx would start', async () => {
    const newest = {
      name: '@example/demo', version: '2.0.0', isNewest: true, bytes: null, publisher: 'ada, bob, eve and 1 more',
      publishedAt: Date.parse(time['2.0.0']), entry: 'node_modules/.bin/demo',
    };
    expect(await resolvePackage('@example/demo')).toEqual(newest);
    expect(await resolvePackage('@example/demo', 'latest')).toEqual(newest);
  });

  it('refuses what is not one version of one program', async () => {
    const refusal = async (name: string, version?: string): Promise<string> =>
      resolvePackage(name, version).then(() => 'found', (error: { kind: string; message: string }) => `${error.kind}: ${error.message}`);
    expect(await refusal('../x')).toBe('refused: This is not the name of a package.');
    expect(asked).toEqual([]);
    for (const version of ['^1.0.0', 'constructor', '']) expect(await refusal('@example/demo', version)).toBe('refused: Give one exact version, such as 1.4.2.');
    expect(await refusal('@example/demo', '9.9.9')).toBe('refused: “@example/demo” has no version 9.9.9.');
    expect(await refusal('@example/demo', 'next')).toBe('refused: “@example/demo” is not a program that can be started.');
    answer({ ...facts, name: 'another' });
    expect(await refusal('@example/demo')).toContain('has no version');
    answer({}, 404);
    expect(await refusal('demo')).toBe('refused: “demo” is not on npm.');
    for (const [body, status] of [['', 500], ['<html>', 200]] as const) {
      answer(body, status);
      expect(await refusal('demo')).toBe('away: npm could not be reached. Try it again later.');
    }
  });
});

describe('the list of what npm wants to fetch', () => {
  const integrity = `sha512-${'A'.repeat(86)}==`;
  const good = { version: '1.4.2', resolved: 'https://registry.npmjs.org/@example/demo/-/demo-1.4.2.tgz', integrity };
  const lock = (extra: Record<string, unknown> = {}) => ({ packages: { '': {}, 'node_modules/@example/demo': good, ...extra } });
  const problem = (list: unknown) => lockProblem(list, { package: '@example/demo', version: '1.4.2' });

  it('may name packages of the registry with a checksum, and what came inside of them', () => {
    expect(problem(lock())).toBeNull();
    expect(problem(lock({ 'node_modules/@example/demo/node_modules/a': { version: '1.0.0', inBundle: true } }))).toBeNull();
  });

  it.each([
    ['another address', { resolved: 'https://example.org/a.tgz', integrity }],
    ['another address behind a login', { resolved: 'https://registry.npmjs.org@example.org/a.tgz', integrity }],
    ['an open connection', { resolved: 'http://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity }],
    ['a project', { resolved: 'git+ssh://git@github.com/example/a.git#0123456', integrity }],
    ['a folder', { resolved: '../a', link: true }],
    ['no address', { version: '1.0.0', integrity }],
    ['no checksum', { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz' }],
    ['a weak checksum', { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=' }],
    ['a bundle with an address', { inBundle: true, resolved: 'git+https://example.org/a.git' }],
    ['nonsense', 'a'],
  ])('may not name %s', (_what, entry) => {
    expect(problem(lock({ 'node_modules/a': entry }))).toContain('“a”');
  });

  it('has to name the package that the owner saw', () => {
    for (const list of [null, {}, { packages: {} }, { packages: { 'node_modules/@example/demo': { ...good, version: '1.4.3' } } }]) {
      expect(problem(list)).toBe('npm did not find “@example/demo” 1.4.2.');
    }
    expect(problem(lock({ '../../a': good }))).toContain('“a”');
    expect(problem(lock({ 'node_modules/../../a': good }))).toContain('“a”');
  });
});

describe('a program that runs', { timeout: 30_000 }, () => {
  const call = { signal: NEVER, onSent() {} };

  it('gets its own folder and its own variables, and nothing else of this Mac', async () => {
    place();
    variables = { DEMO_KEY: 'a-key-of-its-own', OTHER_KEY: 'not asked for' };
    const client = await openProgram(connection({ variables: ['DEMO_KEY'], args: ['--folder', 'x'], internet: true }), NEVER, deps);
    const seen = JSON.parse((await client.call('look', {}, call)).text) as { env: Record<string, string>; cwd: string; args: string[] };
    const state = path.join(folderOf(), 'state');
    expect(seen).toMatchObject({ cwd: state, args: ['--folder', 'x'] });
    expect(Object.keys(seen.env).filter((name) => !name.startsWith('__CF')).sort()).toEqual(['DEMO_KEY', 'HOME', 'LANG', 'PATH', 'TMPDIR']);
    expect(seen.env).toMatchObject({ HOME: state, TMPDIR: path.join(state, 'tmp'), DEMO_KEY: 'a-key-of-its-own' });
    expect(starts).toEqual([{
      box: { codeDir: path.join(folderOf(), 'code'), stateDir: state, internet: true, appDataDir: config.dataDir, machinesDir: config.paths.machinesDir },
      argv: [path.join(folderOf(), 'code', ENTRY), '--folder', 'x'],
    }]);
    expect((await client.listTools(NEVER)).tools.map((tool) => tool.name)).toEqual(['look', 'helper', 'leave', 'hang', 'big', 'half']);
  });

  it('is shared, and ends a while after its last call with everything it started', async () => {
    place();
    const [a, b] = await Promise.all([openProgram(connection(), NEVER, { ...deps, idleMs: 300 }), openProgram(connection(), NEVER, deps)]);
    expect(starts).toHaveLength(1);
    const { pid: helper } = JSON.parse((await a.call('helper', {}, call)).text) as { pid: number };
    const [row] = noted();
    expect(row).toMatchObject({ run_id: 'connection:c1', cmd_basename: 'demo' });
    await a.close();
    await b.call('look', {}, call);
    expect([row!.pid, helper].map(isAlive)).toEqual([true, true]);
    await vi.waitFor(() => expect([row!.pid, helper].map(isAlive)).toEqual([false, false]), 5_000);
    expect(noted()).toEqual([]);
  });

  it('ends with its last step when its connection is switched off, also by another process', async () => {
    place();
    db.run(
      "INSERT INTO connections (id, slug, name, kind, target_json, is_on, agents_json, tools_json, created_at, updated_at) VALUES ('c1', 'demo', 'Demo', 'program', ?, 1, '[]', '[]', 1, 1)",
      JSON.stringify(target()),
    );
    const client = await openProgram(connection(), NEVER, deps);
    const [{ pid } = { pid: 0 }] = noted();
    await sleep(1_500);
    expect(isAlive(pid)).toBe(true);
    const other = new DbClient(path.join(config.dataDir, 'test.db'));
    new ConnectionStore(other).lower('c1', { isOn: false });
    other.close();
    expect((await client.call('look', {}, call)).isError).toBe(false);
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), 5_000);
    expect(noted()).toEqual([]);
  });

  it('ends also when it does not listen', async () => {
    place();
    await openProgram(connection({ args: ['--deaf'] }), NEVER, deps);
    const [{ pid } = { pid: 0 }] = noted();
    await stopPrograms();
    expect(isAlive(pid)).toBe(false);
    expect(noted()).toEqual([]);
  });

  it('is started anew after it left, and does nothing when its tool is not the same any more', async () => {
    place();
    const client = await openProgram(connection(), NEVER, deps);
    await client.listTools(NEVER);
    const { pid: helper } = JSON.parse((await client.call('helper', {}, call)).text) as { pid: number };
    await expect(client.call('leave', {}, call)).rejects.toMatchObject({ kind: 'lost' });
    await vi.waitFor(() => expect(isAlive(helper)).toBe(false), 5_000);
    const onSent = vi.fn();
    // Also when it is tried again, and when another tool was called in between. A new list shows what it is now.
    for (let i = 0; i < 2; i += 1) {
      await expect(client.call('leave', {}, { signal: NEVER, onSent })).rejects.toMatchObject({ kind: 'away' });
      expect((await client.call('look', {}, call)).isError).toBe(false);
    }
    expect(onSent).not.toHaveBeenCalled();
    expect(starts).toHaveLength(2);
    await client.listTools(NEVER);
    await expect(client.call('leave', {}, { signal: NEVER, onSent })).rejects.toMatchObject({ kind: 'lost' });
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('is started anew with a new choice of the owner', async () => {
    place();
    await openProgram(connection({ internet: true }), NEVER, deps);
    const [{ pid } = { pid: 0 }] = noted();
    await openProgram(connection({ internet: false }), NEVER, deps);
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), 5_000);
    expect(starts.map(({ box }) => box.internet)).toEqual([true, false]);
  });

  it('says why it did not start, without its keys', async () => {
    place();
    variables = { DEMO_KEY: 'a-key-of-its-own' };
    await expect(openProgram(connection({ args: ['--broken'], variables: ['DEMO_KEY'] }), NEVER, deps)).rejects.toMatchObject({
      kind: 'away', message: 'Demo did not start: The key is … and it is wrong',
    });
    expect(noted()).toEqual([]);
    await expect(openProgram(connection({ args: ['--fails'] }), NEVER, deps)).rejects.toMatchObject({
      message: expect.stringMatching(/^Demo did not start: .*Error: There is no database in here$/),
    });
    variables = { DEMO_KEY: `first line of a long key\n${'Ab1+'.repeat(400)}` };
    const pauses = monitorEventLoopDelay({ resolution: 10 });
    pauses.enable();
    await expect(openProgram(connection({ args: ['--quotes'], variables: ['DEMO_KEY'] }), NEVER, deps)).rejects.toMatchObject({
      message: 'Demo did not start: …',
    });
    // A pause is noted at its end.
    await sleep(50);
    pauses.disable();
    expect(pauses.max / 1e6, 'milliseconds in which the app did nothing else').toBeLessThan(1_000);
    starts.length = 1;
    variables = {};
    await expect(openProgram(connection({ variables: ['DEMO_KEY'] }), NEVER, deps)).rejects.toMatchObject({ kind: 'sign_in' });
    await expect(openProgram(connection({}, 'c2'), NEVER, deps)).rejects.toMatchObject({ kind: 'away', message: 'Demo is not installed on this Mac any more.' });
    await expect(openProgram(connection({ folder: path.join(root, 'gone') }), NEVER, deps)).rejects.toMatchObject({ message: 'The folder does not exist.' });
    expect(starts).toHaveLength(1);
  });

  it('starts nothing outside of its installed code', async () => {
    place();
    const link = path.join(folderOf(), 'code', ENTRY);
    fs.writeFileSync(path.join(root, 'cli.js'), PROGRAM);
    fs.rmSync(link);
    fs.symlinkSync(path.join(root, 'cli.js'), link);
    await expect(openProgram(connection(), NEVER, deps)).rejects.toMatchObject({ kind: 'away' });
    expect(starts).toEqual([]);
  });

  it('lets a caller go that no longer waits, and goes on for the others', async () => {
    place();
    const stop = new AbortController();
    const [first, second] = [openProgram(connection(), stop.signal, deps), openProgram(connection(), NEVER, deps)];
    stop.abort();
    await expect(first).rejects.toMatchObject({ kind: 'away' });
    expect((await (await second).call('look', {}, call)).isError).toBe(false);
  });

  it('is ended at the next start of the app when a crash left it behind', async () => {
    place();
    const left = spawn(process.execPath, [path.join(folderOf(), 'code', ENTRY)], { cwd: root, detached: true });
    const another = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true });
    for (const { pid } of [left, another]) {
      db.run(
        `INSERT INTO active_processes (pid, pgid, run_id, provider, cmd_basename, server_boot_id, started_at) VALUES (?, ?, 'connection:c1', 'connection', 'demo', 'before', 1)`,
        pid!, pid!,
      );
    }
    const repo = new Repository(db);
    const report = await reconcileOnBoot(repo, new ThreadEventBus(repo), createLogger('error'), 'this-start');
    expect(report.reapedProcesses.map(({ process: { pid }, result }) => [pid, result.reaped])).toEqual(
      expect.arrayContaining([[left.pid, true], [another.pid, false]]),
    );
    expect([left.pid!, another.pid!].map(isAlive)).toEqual([false, true]);
    another.kill();
    expect(noted()).toEqual([]);
  });

  it('is removed with its code and everything it stored, also when another process started it', async () => {
    place();
    await openProgram(connection(), NEVER, deps);
    const own = noted()[0]!.pid;
    const other = spawn(process.execPath, [path.join(folderOf(), 'code', ENTRY)], { cwd: root, detached: true });
    db.run(
      `INSERT INTO active_processes (pid, pgid, run_id, provider, cmd_basename, server_boot_id, started_at) VALUES (?, ?, 'connection:c1', 'connection', 'demo', 'another', 1)`,
      other.pid!, other.pid!,
    );
    const closed = path.join(folderOf(), 'state/closed');
    fs.mkdirSync(path.join(closed, 'deep'), { recursive: true });
    fs.chmodSync(closed, 0);
    await removeProgram('c1', { config, db });
    expect([own, other.pid!].map(isAlive)).toEqual([false, false]);
    expect(fs.existsSync(folderOf())).toBe(false);
    await expect(removeProgram('../c1', { config, db })).rejects.toThrow('not the id');
  });

  it('is never started again with a choice that the owner took back', async () => {
    place();
    const before = await openProgram(connection({ internet: true }), NEVER, deps);
    const now = await openProgram({ ...connection({ internet: false }), updatedAt: 2 }, NEVER, deps);
    await expect(before.call('look', {}, call)).rejects.toMatchObject({ kind: 'away', message: 'Demo was changed meanwhile.' });
    await expect(openProgram(connection({ internet: true }), NEVER, deps)).rejects.toMatchObject({ kind: 'away' });
    expect((await now.call('look', {}, call)).isError).toBe(false);
    expect(starts.map(({ box }) => box.internet)).toEqual([true, false]);
    // A change of something else is no other choice.
    expect((await (await openProgram({ ...connection({ internet: false }), updatedAt: 1 }, NEVER, deps)).call('look', {}, call)).isError).toBe(false);
  });

  it('waits for the one before it, because both use the same folder', async () => {
    place();
    await openProgram(connection({ args: ['--alone'] }), NEVER, deps);
    const client = await openProgram(connection({ args: ['--alone'], internet: true }), NEVER, deps);
    expect((await client.call('look', {}, call)).isError).toBe(false);
  });

  it('is not started with a choice that was over before its turn came', async () => {
    place();
    await openProgram(connection({ args: ['--alone'] }), NEVER, deps);
    const [second, third] = [connection({ args: ['two'] }), connection({ args: ['three'] })].map((c) => openProgram(c, NEVER, deps));
    await expect(second).rejects.toMatchObject({ kind: 'away', message: 'The program was ended.' });
    await third;
    expect(starts.map(({ argv }) => argv[1])).toEqual(['--alone', 'three']);
  });

  it('leaves nothing behind when it is removed while it starts', async () => {
    place();
    trying.ms = 300;
    const opening = openProgram(connection(), NEVER, deps).then(() => 'open', (error: Error) => error.message);
    await vi.waitFor(() => expect(starts).toHaveLength(1));
    await removeProgram('c1', { config, db });
    const left = noted();
    expect(await opening).toBe('The program was ended.');
    expect(left).toEqual([]);
    expect(fs.existsSync(folderOf())).toBe(false);
  });

  it('is started anew when it does not answer any more', async () => {
    place();
    const limits = { connectMs: 5_000, listMs: 5_000, callMs: 500 };
    const client = await openProgram(connection(), NEVER, { ...deps, limits });
    const [{ pid } = { pid: 0 }] = noted();
    await expect(client.call('hang', {}, call)).rejects.toMatchObject({ kind: 'slow' });
    expect((await client.call('look', {}, call)).isError).toBe(false);
    expect(isAlive(pid)).toBe(false);
  });

  it('goes on when a caller stops waiting', async () => {
    place();
    const client = await openProgram(connection(), NEVER, deps);
    const stop = new AbortController();
    stop.abort();
    await expect(client.call('look', {}, { signal: stop.signal, onSent() {} })).rejects.toMatchObject({ kind: 'away' });
    await expect(client.listTools(stop.signal)).rejects.toMatchObject({ kind: 'away' });
    const soon = new AbortController();
    const asked = client.listTools(soon.signal).catch(() => {});
    setImmediate(() => soon.abort());
    await asked;
    await client.call('look', {}, call);
    expect(starts).toHaveLength(1);
  });

  it('may answer much, and half', async () => {
    place();
    const client = await openProgram(connection(), NEVER, deps);
    expect((await client.call('big', {}, call)).text.length).toBeGreaterThan(9 * 1024 * 1024);
    await expect(client.call('half', {}, call)).rejects.toMatchObject({ kind: 'lost' });
    expect((await client.call('look', {}, call)).isError).toBe(false);
  });

  it('ends with the app, also when it was just told to end', async () => {
    vi.resetModules();
    const fresh = await import('../src/server/connections/program.js');
    const exit = exitOf();
    place();
    await fresh.openProgram(connection({ args: ['--deaf'] }), NEVER, deps);
    const [{ pid } = { pid: 0 }] = noted();
    const ending = fresh.stopPrograms();
    exit();
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), 500);
    await ending;
  });

  it('says in plain words what this Mac did not allow, without keys and paths', async () => {
    place();
    variables = { DEMO_KEY: 'a-key-of-its-own\0' };
    const refusal = openProgram(connection({ variables: ['DEMO_KEY'] }), NEVER, deps);
    await expect(refusal).rejects.toMatchObject({ kind: 'away', message: 'Demo could not be started.' });
    place('c2');
    fs.writeFileSync(path.join(folderOf('c2'), 'state'), '');
    await expect(openProgram(connection({}, 'c2'), NEVER, deps)).rejects.toMatchObject({ kind: 'away', message: 'Demo could not be started.' });
  });
});

describe('the choices for a program', () => {
  const problem = (change: Partial<ProgramTarget>): string | null => programProblem(target(change), config);

  it('are refused when they are not what they should be', () => {
    expect(problem({})).toBeNull();
    for (const name of ['../x', '-g', 'a b', 'git+https://example.org/a.git', './x', '@a', '@a/b/c', '']) expect(problem({ package: name }), name).toContain('name of a package');
    for (const version of ['latest', '^1.0.0', '1.0', '1.0.0 || 2', '', 'https://example.org/a.tgz']) expect(problem({ version }), version).toContain('exact version');
    for (const entry of ['../x.js', 'node_modules/a/x.js', 'node_modules/.bin/../../x', '/bin/sh', '']) expect(problem({ entry }), entry).toContain('nothing that can be started');
    for (const name of ['PATH', 'HOME', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'npm_config_x', 'A-B', '']) expect(problem({ variables: [name] }), name).toContain('cannot be called');
    expect(problem({ args: ['a\nb'] })).toContain('too long');
  });

  it("keep AI-Collab's own folders and the home folder closed", () => {
    const house = path.join(root, 'house');
    for (const dir of [house, config.paths.machinesDir, folderOf('c2')]) fs.mkdirSync(dir, { recursive: true });
    expect(problem({ folder: house })).toBeNull();
    for (const folder of [root, config.dataDir, config.paths.machinesDir, folderOf('c2'), programsDirFor(config.sandboxDir), path.dirname(config.sandboxDir)]) {
      expect(problem({ folder }), folder).toContain("AI-Collab's own data");
    }
    expect(problem({ folder: os.homedir() })).toContain('not your home folder');
    fs.symlinkSync(os.homedir(), path.join(root, 'link'));
    expect(problem({ folder: path.join(root, 'link') })).toContain('link to another place');
  });

  it.each([
    [['--api-key', 'abc'], '--api-key'],
    [['--token=abc'], '--token'],
    [['--port', '1', 'PASSWORD=abc'], 'PASSWORD'],
    [['postgres://me:hidden@db.example.org/x'], 'post…'],
    [['https://example.org/hook?key=abc'], 'http…'],
    [[`https://example.org/s/${'a1b2c3d4'.repeat(3)}/x`], 'http…'],
    [['--header', `x-${'a1b2c3d4'.repeat(3)}`], 'x-a1…'],
    [['--header', 'X-Api-Key: abc'], 'X-Api-Key'],
    [['https://example.org/mcp', '--header=Authorization: Bearer abc'], '--header'],
    [['https://example.org/0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f/mcp'], 'http…'],
  ])('keep keys out of the command line: %j', (args, found) => {
    expect(keyAmong(args)).toBe(found);
    expect(problem({ args })).toContain('looks like a key');
  });

  it('take ordinary words, folders and addresses', () => {
    const args = ['--read-only', '--token-limit', '500', '/Volumes/disk/my-folder-2024/photos', 'https://example.org/mcp?lang=en', '--level=debug', '--no-key'];
    expect(keyAmong(args)).toBeNull();
    const filledIn = ['--header', 'Authorization: Bearer ${DEMO_KEY}', '--api-key', '${DEMO_KEY}', '--token=${DEMO_KEY}'];
    expect(keyAmong(filledIn)).toBeNull();
  });

  it('take the chosen folder, whatever it is called', () => {
    const folder = path.join(root, 'Holiday2024withthewholefamily');
    fs.mkdirSync(folder);
    expect(problem({ folder, args: [folder, `--root=${folder}/photos`] })).toBeNull();
    expect(problem({ folder, args: [folder, '--token', 'abc'] })).toContain('“--token” looks like a key');
  });
});
