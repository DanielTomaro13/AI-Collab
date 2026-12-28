import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxProfileProblem } from '../scripts/check-access.js';
import { loadConfig } from '../src/server/config.js';
import { ensureIsolatedProviderDir, probeSeatbelt, wrapWithSeatbelt } from '../src/server/sandbox/seatbelt.js';
import { PROVIDER_IDS, type ProviderId } from '../src/shared/types.js';

/**
 * Runs the shipped profile through the real `sandbox-exec`. `sandbox-access.test.ts` covers every
 * rule on any system; this shows that macOS accepts the profile and applies it the same way.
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
  };
  const removeAfterwards = [base, sandboxDir, files.ssh, files.config, files.messages];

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
    provider: ProviderId,
    want: { reads?: string[]; writes?: string[]; lists?: string[] },
    projectDir?: string,
  ) {
    const wrapped = await wrapWithSeatbelt({
      mode: 'strict',
      binary: process.execPath,
      argv: [path.join(sandboxDir, 'probe.cjs'), JSON.stringify({ reads: [], writes: [], lists: [], ...want })],
      provider,
      sandboxDir,
      appDataDir: data,
      repoDir: app,
      providerWriteDir: ensureIsolatedProviderDir(path.join(data, `${provider}-home`), provider),
      projectDir,
    });
    expect(wrapped.sandboxed).toBe(true);
    const run = spawnSync(wrapped.command, wrapped.args, { cwd: sandboxDir, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout) as { reads: string[]; writes: string[]; lists: string[] };
  }

  it.each(PROVIDER_IDS)('keeps private files closed for %s', async (provider) => {
    const own = path.join(data, `${provider}-home`, 'own.txt');
    const closed = Object.values(files);
    const result = await reach(provider, {
      reads: closed,
      writes: [...closed, path.join(home, name), path.join(sandboxDir, 'new.txt'), own],
      lists: [path.join(home, '.ssh'), base, data, sandboxDir],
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
    const workspace = path.join(sandboxDir, 'antigravity-0a1b2c3d4e5f');
    fs.mkdirSync(path.join(workspace, '.agents'), { recursive: true });
    const limits = [
      path.join(home, 'ai-collab-guard.cjs'),
      path.join(home, 'ai-collab-limits-0a1b2c3d4e5f.json'),
      path.join(workspace, '.agents', 'hooks.json'),
    ];
    for (const file of limits) fs.writeFileSync(file, 'x');
    const result = await reach('antigravity', { reads: limits, writes: limits });
    expect(result.reads).toEqual(limits);
    expect(result.writes).toEqual([]);
  });
});
