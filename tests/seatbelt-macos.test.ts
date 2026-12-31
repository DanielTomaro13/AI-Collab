import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sandboxProfileProblem } from '../scripts/check-access.js';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import { copyFolder } from '../src/server/changes/copy.js';
import { readRealFile } from '../src/server/changes/read.js';
import { swapFiles, takeBack } from '../src/server/changes/swap.js';
import type { SwapJob, SwapProblem, SwapStep } from '../src/server/changes/types.js';
import { loadConfig } from '../src/server/config.js';
import { ensureIsolatedProviderDir, probeSeatbelt, wrapWithSeatbelt } from '../src/server/sandbox/seatbelt.js';
import { PROVIDER_IDS, type BuiltInId } from '../src/shared/types.js';

/**
 * Runs the shipped profile through the real `sandbox-exec`. `sandbox-access.test.ts` covers every
 * rule on any system; this shows that macOS accepts the profile and applies it the same way. The
 * last part writes to real disks of a Mac, and runs its checks there only.
 */
const onMac = process.platform === 'darwin';
/** The second part puts harmless files into the home folder, so it only runs on throwaway machines. */
const onThrowawayMac = onMac && Boolean(process.env.CI);

describe.runIf(onMac)('the sandbox profile on a Mac', () => {
  it('is accepted by macOS', async () => {
    expect(await probeSeatbelt()).toEqual({ available: true });
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-seatbelt-')));
    const config = loadConfig(
      { AI_COLLAB_DATA_DIR: path.join(root, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox') },
      { envFilePath: null, baseEnv: {} },
    );
    try {
      expect(await sandboxProfileProblem(config)).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.runIf(onThrowawayMac)('what a CLI can reach on a Mac', () => {
  const home = fs.realpathSync(os.homedir());
  const name = `ai-collab-test-${process.pid}`;
  const base = path.join(home, 'Documents', name);
  const app = path.join(base, 'app');
  const data = path.join(app, 'data');
  const sandboxDir = path.join(home, '.ai-collab', name);
  const project = path.join(base, 'work', 'shop');
  const copies = copiesDirFor(sandboxDir);
  const copy = path.join(copies, 'shop', 'run1');
  const files = {
    ssh: path.join(home, '.ssh', name),
    config: path.join(home, '.config', name),
    documents: path.join(base, 'letter.txt'),
    messages: path.join(home, 'Library', 'Application Support', 'Chromium', name),
    database: path.join(data, 'ai-collab.db'),
    code: path.join(app, 'server.js'),
    open: path.join(project, 'src', 'main.js'),
    secret: path.join(project, '.env'),
    neighbour: path.join(base, 'work', 'other', 'notes.txt'),
    link: path.join(project, 'link.txt'),
    copied: path.join(copy, 'src', 'main.js'),
    copiedSecret: path.join(copy, '.env'),
    otherRun: path.join(copies, 'shop', 'run2', 'main.js'),
    otherCopy: path.join(copies, 'blog', 'run3', 'main.js'),
    machine: path.join(home, '.ai-collab-vm', name, 'exec.log'),
  };
  const removeAfterwards = [base, sandboxDir, copies, files.ssh, files.config, files.messages, path.dirname(files.machine)];

  beforeAll(() => {
    fs.mkdirSync(sandboxDir, { recursive: true });
    for (const file of Object.values(files)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (file !== files.link) fs.writeFileSync(file, 'x');
    }
    fs.symlinkSync(files.neighbour, files.link);
    fs.writeFileSync(
      path.join(sandboxDir, 'probe.cjs'),
      `const fs = require('node:fs');
       const done = (fn) => { try { fn(); return true; } catch { return false; } };
       const { reads, writes, lists } = JSON.parse(process.argv[2]);
       console.log(JSON.stringify({
         reads: reads.filter((file) => done(() => fs.readFileSync(file))),
         writes: writes.filter((file) => done(() => fs.writeFileSync(file, 'x'))),
         lists: lists.filter((dir) => done(() => fs.readdirSync(dir))),
       }));`,
    );
  });

  afterAll(() => {
    for (const target of removeAfterwards) fs.rmSync(target, { recursive: true, force: true });
  });

  /** Which of these files and folders a program can use inside the sandbox of one CLI. */
  async function reach(
    provider: BuiltInId,
    want: { reads?: string[]; writes?: string[]; lists?: string[] },
    projectDir?: string,
  ) {
    const wrapped = await start(
      provider,
      [path.join(sandboxDir, 'probe.cjs'), JSON.stringify({ reads: [], writes: [], lists: [], ...want })],
      projectDir,
    );
    const run = spawnSync(wrapped.command, wrapped.args, { cwd: sandboxDir, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout) as { reads: string[]; writes: string[]; lists: string[] };
  }

  /** How Node.js is started inside the sandbox of one CLI. */
  async function start(provider: BuiltInId, argv: string[], projectDir?: string) {
    const wrapped = await wrapWithSeatbelt({
      mode: 'strict',
      binary: process.execPath,
      argv,
      provider,
      sandboxDir,
      appDataDir: data,
      repoDir: app,
      providerWriteDir: ensureIsolatedProviderDir(path.join(data, `${provider}-home`), provider),
      projectDir,
    });
    expect(wrapped.sandboxed).toBe(true);
    return wrapped;
  }

  it.each(PROVIDER_IDS)('keeps private files closed for %s', async (provider) => {
    const own = path.join(data, `${provider}-home`, 'own.txt');
    const closed = Object.values(files);
    const result = await reach(provider, {
      reads: closed,
      writes: [...closed, path.join(home, name), path.join(sandboxDir, 'new.txt'), own],
      lists: [path.join(home, '.ssh'), base, data, path.dirname(files.machine), sandboxDir],
    });
    expect(result.reads).toEqual([]);
    expect(result.writes).toEqual([path.join(sandboxDir, 'new.txt'), own]);
    expect(result.lists).toEqual([sandboxDir]);
  });

  it.each(PROVIDER_IDS)('opens one project folder for reading for %s', async (provider) => {
    const result = await reach(
      provider,
      { reads: Object.values(files), writes: Object.values(files), lists: [project, path.dirname(project), base] },
      project,
    );
    expect(result.reads).toEqual([files.open]);
    expect(result.writes).toEqual([]);
    expect(result.lists).toEqual([project]);
  });

  it.each(PROVIDER_IDS)('opens one copy of a project folder for reading for %s, and no other', async (provider) => {
    const everything = Object.values(files);
    const result = await reach(
      provider,
      {
        reads: everything,
        writes: [...everything, path.join(copy, 'new.js'), path.join(copies, 'new.js'), path.join(copies, 'shop', 'new.js')],
        lists: [copy, path.dirname(copy), copies, project, sandboxDir],
      },
      copy,
    );
    expect(result).toEqual({ reads: [files.copied], writes: [], lists: [copy, sandboxDir] });
  });

  it.each(PROVIDER_IDS)('leaves the own folder of %s open when the project is next to AI-Collab', async (provider) => {
    const own = path.join(ensureIsolatedProviderDir(path.join(data, `${provider}-home`), provider), 'login.json');
    fs.writeFileSync(own, 'x');
    const nextToApp = path.join(base, 'shop');
    const page = path.join(nextToApp, 'index.html');
    fs.mkdirSync(nextToApp, { recursive: true });
    fs.writeFileSync(page, 'x');
    const result = await reach(provider, { reads: [own, page, files.documents, files.database, files.code] }, nextToApp);
    expect(result.reads).toEqual([own, page]);
  });

  it('keeps the data folder closed when AI-Collab itself is the project', async () => {
    const result = await reach('claude', { reads: [files.code, files.database, files.documents], lists: [app, data] }, app);
    expect(result).toEqual({ reads: [files.code], writes: [], lists: [app] });
  });

  it('keeps the files that limit a CLI closed for writing', async () => {
    const home = ensureIsolatedProviderDir(path.join(data, 'antigravity-home'), 'antigravity');
    const agents = path.join(sandboxDir, 'antigravity-0a1b2c3d4e5f', '.agents');
    const grokTools = path.join(ensureIsolatedProviderDir(path.join(data, 'grok-home'), 'grok'), 'tools');
    const limits = {
      antigravity: [
        path.join(home, 'ai-collab-guard.cjs'),
        path.join(home, 'ai-collab-guard-tools.cjs'),
        path.join(home, 'ai-collab-limits-0a1b2c3d4e5f.json'),
        path.join(agents, 'hooks.json'),
        path.join(agents, 'plugins', 'ai-collab', 'mcp_config.json'),
      ],
      grok: [path.join(grokTools, 'config.toml'), path.join(grokTools, 'guard.cjs')],
    };
    for (const provider of ['antigravity', 'grok'] as const) {
      for (const file of limits[provider]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'x');
      }
      const result = await reach(provider, { reads: limits[provider], writes: limits[provider] });
      expect(result.reads).toEqual(limits[provider]);
      expect(result.writes).toEqual([]);
    }
  });

  it.each(PROVIDER_IDS)('lets %s reach the tools of its turn on this Mac', async (provider) => {
    const tools = http.createServer((_req, res) => res.end('hello')).listen(0, '127.0.0.1');
    try {
      await once(tools, 'listening');
      const asks = `require('node:http').get(process.argv[1], (res) => res.pipe(process.stdout)).on('error', (err) => { console.log(err.code); });`;
      const run = await start(provider, ['-e', asks, `http://127.0.0.1:${(tools.address() as AddressInfo).port}/`]);
      // Not `spawnSync`: the server of this test has to answer in the meantime.
      const { stdout } = await promisify(execFile)(run.command, run.args, { cwd: sandboxDir });
      expect(stdout).toBe('hello');
    } finally {
      tools.close();
    }
  });
});

/** What the disk of a Mac does with names, and whether file changes get along with it. */
describe.runIf(onMac)('file changes on the disk of a Mac', () => {
  let root = '';
  let shop = '';
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-disk-')));
    shop = path.join(root, 'shop');
    fs.mkdirSync(shop);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const put = (name: string, text: string, mode = 0o644): void => {
    const file = path.join(shop, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.chmodSync(file, mode);
  };
  const steps: SwapStep[] = [
    { path: 'src/Cart.js', before: 'old\r\n', after: 'new\r\n', mode: 0o644 },
    { path: 'start.sh', before: 'echo 1\n', after: 'echo 2\n', mode: 0o755 },
    { path: 'Caf\u00e9.txt', before: 'old\n', after: 'new\n', mode: 0o600 },
    { path: 'gone.html', before: 'old\n', after: null, mode: 0o644 },
    { path: 'neu/Stra\u00dfe \u00fc.js', before: null, after: 'new\n', mode: null },
  ];
  const fill = (): void => steps.forEach((step) => void (step.before !== null && put(step.path, step.before, step.mode!)));
  const job = (extra: Partial<SwapJob> = {}): SwapJob => ({
    folder: shop, setId: 's1', direction: 'apply', steps, madeFolders: ['neu'], plainDisk: false, ...extra,
  });
  /** Names in one spelling of accents. macOS adds files of its own on disks that are not its own. */
  const contents = (withModes: boolean): string[] =>
    (fs.readdirSync(shop, { recursive: true }) as string[])
      .filter((name) => !name.split('/').some((part) => part.startsWith('._') || part === '.fseventsd' || part === '.Trashes'))
      .flatMap((name) => {
        const stat = fs.lstatSync(path.join(shop, name));
        if (!stat.isFile()) return [];
        const mode = withModes ? ` ${(stat.mode & 0o777).toString(8)}` : '';
        return [`${name.normalize('NFC')}${mode} ${JSON.stringify(fs.readFileSync(path.join(shop, name), 'utf8'))}`];
      })
      .sort();

  it('writes a set with accents, letter case and permissions, and gives the same folder back', async () => {
    fill();
    const before = contents(true);
    await swapFiles(job(), () => expect.unreachable('this disk has hard links'));
    expect(contents(true)).toEqual([
      'Caf\u00e9.txt 600 "new\\n"',
      'neu/Stra\u00dfe \u00fc.js 644 "new\\n"',
      'src/Cart.js 644 "new\\r\\n"',
      'start.sh 755 "echo 2\\n"',
    ]);
    await swapFiles(job({ direction: 'undo' }), () => expect.unreachable('this disk has hard links'));
    expect(contents(true)).toEqual(before);
    expect(fs.existsSync(path.join(shop, 'neu'))).toBe(false);
  });

  it('finds a file in any spelling of its accents, but not under a name with other letter case', async () => {
    put('Read.me', 'x');
    put('src/a.js', 'x');
    put('Caf\u00e9.txt', 'x');
    expect(await readRealFile(shop, 'Cafe\u0301.txt')).toMatchObject({ found: 'text', text: 'x' });
    for (const name of ['READ.ME', 'Src/a.js', 'SRC/new.js']) {
      expect(await readRealFile(shop, name), name).toEqual({ found: 'refused', why: 'same_name' });
    }
    expect(await readRealFile(shop, 'src/new.js')).toEqual({ found: 'nothing' });
  });

  it('puts nothing back over a file that was renamed after it was applied', async () => {
    fill();
    await swapFiles(job(), () => {});
    fs.renameSync(path.join(shop, 'src/Cart.js'), path.join(shop, 'src/cart.js'));
    const before = contents(true);
    const problem = await swapFiles(job({ direction: 'undo' }), () => {}).then(() => null, (err: SwapProblem) => err);
    expect(problem).toMatchObject({ putBack: true, files: [{ path: 'src/Cart.js', why: 'same_name' }] });
    expect(contents(true)).toEqual(before);
  });

  it('copies files with accents and writes 300 files in a time that somebody can wait for', async () => {
    const many = Array.from({ length: 300 }, (_, i): SwapStep => ({
      path: `Bl\u00e4tter/${i % 20}/${i}.js`, before: 'old\n'.repeat(500), after: 'new\n'.repeat(500), mode: 0o644,
    }));
    for (const step of many) put(step.path, step.before!);
    const result = await copyFolder({ from: shop, to: path.join(root, 'copies', 'p', 'r'), signal: new AbortController().signal });
    expect(result).toMatchObject({ problem: null, notCopied: [], files: { size: 300 } });
    const started = performance.now();
    await swapFiles(job({ steps: many, madeFolders: [] }), () => expect.unreachable('this disk has hard links'));
    const took = performance.now() - started;
    console.log(`300 files were written in ${Math.round(took)} ms`);
    expect(took).toBeLessThan(30_000);
  }, 90_000);

  it('writes to a disk without hard links, puts back, and removes the beginning of a new file', async () => {
    const image = path.join(root, 'stick.dmg');
    shop = path.join(root, 'stick');
    fs.mkdirSync(shop);
    execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '40m', '-fs', 'ExFAT', '-volname', 'STICK', image]);
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', shop, image]);
    try {
      fill();
      const before = contents(false);
      let noted = 0;
      await swapFiles(job(), () => (noted += 1));
      expect(noted).toBe(1);
      expect(contents(false)).toEqual([
        'Caf\u00e9.txt "new\\n"', 'neu/Stra\u00dfe \u00fc.js "new\\n"', 'src/Cart.js "new\\r\\n"', 'start.sh "echo 2\\n"',
      ]);
      fs.writeFileSync(path.join(shop, 'neu/Stra\u00dfe \u00fc.js'), 'ne');
      expect(await takeBack(job({ plainDisk: true }))).toEqual([]);
      expect(contents(false)).toEqual(before);
      await swapFiles(job({ plainDisk: true }), () => expect.unreachable('noted already'));
      await swapFiles(job({ plainDisk: true, direction: 'undo' }), () => expect.unreachable('noted already'));
      expect(contents(false)).toEqual(before);
    } finally {
      execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', shop]);
    }
  }, 60_000);
});
