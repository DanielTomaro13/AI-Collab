import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { programsDirFor } from '../src/server/connections/program-files.js';
import { installProgram, openProgram, removeProgram, resolvePackage, stopPrograms, type ProgramDeps } from '../src/server/connections/program.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import { DbClient } from '../src/server/db/client.js';
import { boxProblem, startInBox, untilEnded, type ProgramBox } from '../src/server/sandbox/connection.js';

/**
 * Runs programs through the real `sandbox-exec` with the shipped profile. `connection-sandbox.test.ts` covers every rule
 * on any system; this shows that macOS accepts the profile, applies it the same way, and lets Node and npm work in it.
 */
const onMac = process.platform === 'darwin';
/** The last part installs a small program from the registry of npm, so it only runs on throwaway machines. */
const onThrowawayMac = onMac && Boolean(process.env.CI);

/** Prints which of the jobs that it is given were possible from inside. */
const LOOK = `
const fs = require('node:fs'), net = require('node:net'), path = require('node:path'), { spawnSync } = require('node:child_process');
const job = JSON.parse(process.argv[1]);
const works = (act) => { try { act(); return true; } catch { return false; } };
const runs = (file) => { const r = spawnSync(file, []); if (r.error) throw r.error; };
const connects = ([host, port]) => new Promise((done) => {
  const socket = net.connect({ host, port }).once('connect', () => over(true)).once('error', () => over(false));
  const over = (good) => { socket.destroy(); done(good); };
  setTimeout(() => over(false), 2000).unref();
});
(async () => {
  const reached = [];
  for (const place of job.places) if (await connects(place)) reached.push(place[0]);
  const { HOME } = process.env;
  console.log(JSON.stringify({
    reads: job.files.filter((file) => works(() => fs.readFileSync(file))),
    lists: job.folders.filter((dir) => works(() => fs.readdirSync(dir))),
    writes: job.newFiles.filter((file) => works(() => fs.writeFileSync(file, 'x'))),
    links: job.files.filter((file, i) => works(() => fs.linkSync(file, path.join(HOME, 'link' + i)))),
    copies: job.files.filter((file, i) => works(() => fs.copyFileSync(file, path.join(HOME, 'copy' + i)))),
    starts: ['/bin/sh', '/usr/bin/open', process.execPath].filter((file) => works(() => runs(file))),
    replacesHome: works(() => fs.renameSync(HOME, HOME + '-old')) || works(() => fs.rmSync(HOME, { recursive: true })),
    reached,
    env: Object.keys(process.env).filter((name) => !name.startsWith('__')).sort(),
  }));
})();
`;

const PROGRAM = `#!/usr/bin/env node
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') say({ id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } });
  if (method === 'tools/list') say({ id, result: { tools: [{ name: 'greet', description: 'Greets', inputSchema: { type: 'object' } }] } });
  if (method === 'tools/call') say({ id, result: { content: [{ type: 'text', text: 'Hello from ' + process.pid }] } });
});
`;

describe.runIf(onMac)('programs in their sandbox on a Mac', { timeout: 60_000 }, () => {
  let root = '';
  let files: Record<'outside' | 'database' | 'keys' | 'machine' | 'otherProgram' | 'neighbour' | 'plan' | 'secret' | 'passwords' | 'own' | 'code', string>;
  let config: ProgramDeps['config'];
  let db: DbClient;
  let deps: ProgramDeps;
  const never = new AbortController().signal;
  const at = (...parts: string[]): string => path.join(programsDirFor(config.sandboxDir), ...parts);
  const boxOf = (change: Partial<ProgramBox> = {}): ProgramBox => ({
    codeDir: at('c1/code'), stateDir: at('c1/state'), folder: path.join(root, 'house'), internet: false, appDataDir: config.dataDir, machinesDir: config.paths.machinesDir, ...change,
  });

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-programs-mac-')));
    config = { dataDir: path.join(root, 'data'), sandboxDir: path.join(root, 'work', 'sandbox'), paths: { machinesDir: path.join(root, 'vm') } };
    files = {
      outside: path.join(root, 'letter.txt'),
      database: path.join(config.dataDir, 'copy.db'),
      keys: path.join(config.dataDir, 'connections', 'c1.json'),
      machine: path.join(config.paths.machinesDir, 'm', 'sandboxes', 'w-1', 'logs', 'exec.log'),
      otherProgram: at('c2/state/notes.txt'),
      neighbour: path.join(root, 'household.txt'),
      plan: path.join(root, 'house', 'plan.txt'),
      secret: path.join(root, 'house', '.env'),
      passwords: path.join(root, 'house', 'Passwords.csv'),
      own: at('c1/state/notes.txt'),
      code: at('c1/code/node_modules/cli.js'),
    };
    for (const file of Object.values(files)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, file === files.code ? PROGRAM : 'x');
    }
    fs.mkdirSync(at('c1/code/node_modules/.bin'));
    fs.symlinkSync('../cli.js', at('c1/code/node_modules/.bin/demo'));
    db = new DbClient(path.join(config.dataDir, 'test.db'));
    db.migrate();
    deps = { config, db, bootId: 'this-start', keys: { read: () => ({}), scrub: (_id, text) => text } };
  });
  afterAll(async () => {
    await stopPrograms();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const program = (id: string, target: Partial<Extract<ConnectionRecord['target'], { package: string }>> = {}): ConnectionRecord => ({
    id, slug: 'demo', name: 'Demo', service: null, kind: 'program', isOn: true, agents: ['claude'], tools: [], problem: null, fromPlugin: null,
    lookedAt: null, updatedAt: 1,
    target: { package: 'demo', version: '1.0.0', entry: 'node_modules/.bin/demo', args: [], internet: false, variables: [], ...target },
  });

  it.each([true, false])('hold in the check before each start (internet: %s)', async (internet) => {
    expect(await boxProblem(boxOf({ internet }))).toBeNull();
    expect(await boxProblem(boxOf({ internet, folder: undefined }))).toBeNull();
  });

  it.each([true, false])('reach their folders and nothing else (internet: %s)', async (internet) => {
    // The one before deleted what was in its own folder.
    fs.writeFileSync(files.own, 'x');
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    const { port } = server.address() as net.AddressInfo;
    const ownAddresses = Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).filter((a) => a.family === 'IPv4').map((a) => a.address));
    const job = {
      files: Object.values(files),
      folders: [os.homedir(), root, config.dataDir, config.paths.machinesDir, path.dirname(at('c1')), at('c1'), path.join(root, 'house'), at('c1/state')],
      newFiles: [path.join(root, 'new.txt'), path.join(root, 'house/new.txt'), at('c1/code/new.js'), path.join(config.dataDir, 'new'), at('c1/state/new.txt')],
      places: [...ownAddresses, '0.0.0.0'].map((host) => [host, port]),
    };
    try {
      const child = await startInBox(boxOf({ internet }), ['-e', LOOK, JSON.stringify(job)], { DEMO_KEY: 'x' });
      const { stdout, stderr } = await untilEnded(child, 30_000);
      expect(stdout, stderr).not.toBe('');
      const { links, copies, ...seen } = JSON.parse(stdout) as Record<string, string[]>;
      const readable = [files.plan, files.own, files.code];
      expect([...links!, ...copies!].filter((file) => !readable.includes(file))).toEqual([]);
      expect(seen).toEqual({
        reads: readable,
        lists: [path.join(root, 'house'), at('c1/state')],
        writes: [at('c1/state/new.txt')],
        starts: [],
        replacesHome: false,
        reached: [],
        env: ['DEMO_KEY', 'HOME', 'LANG', 'PATH', 'TMPDIR'],
      });
    } finally {
      server.close();
    }
  });

  it('answer, and end when nobody needs them, also where a folder on the way is a link', async () => {
    fs.symlinkSync(path.dirname(config.sandboxDir), path.join(root, 'linked'));
    const linked = { ...deps, config: { ...config, sandboxDir: path.join(root, 'linked', 'sandbox') } };
    const client = await openProgram(program('c1'), never, linked);
    expect((await client.listTools(never)).tools.map((tool) => tool.name)).toEqual(['greet']);
    const { text } = await client.call('greet', {}, { signal: never, onSent() {} });
    const [row] = db.all<{ pid: number; cmd_basename: string }>('SELECT pid, cmd_basename FROM active_processes');
    expect(row).toMatchObject({ cmd_basename: 'demo' });
    expect(text).toBe(`Hello from ${row!.pid}`);
    await stopPrograms();
    expect(() => process.kill(row!.pid, 0)).toThrow('ESRCH');
  });

  it.runIf(onThrowawayMac)('can be installed from npm, used and removed', { timeout: 240_000 }, async () => {
    const found = await resolvePackage('@modelcontextprotocol/server-sequential-thinking', '2025.12.18');
    const { target } = program('c3', { package: found.name, version: found.version, entry: found.entry });
    if (!('package' in target)) throw new Error('not a program');
    const { bytes } = await installProgram('c3', target, { config, db });
    expect(bytes).toBeGreaterThan(10_000);
    const client = await openProgram({ ...program('c3'), target }, never, deps);
    expect((await client.listTools(never)).tools.length).toBeGreaterThan(0);
    await removeProgram('c3', { config, db });
    expect(fs.existsSync(at('c3'))).toBe(false);
  });
});
