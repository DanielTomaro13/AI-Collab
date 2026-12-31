import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowChangesCommand } from '../src/shared/access.js';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import type { ProjectRecord, Repository } from '../src/server/db/repo.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { NO_ENV_FILE } from './no-env-file.js';

type Booted = Awaited<ReturnType<typeof bootEngine>>;
let t: Booted & { repo: Repository; shop: ProjectRecord; blog: ProjectRecord };

beforeEach(async () => {
  const booted = await bootEngine();
  const { repo } = booted.server;
  const blogDir = path.join(booted.root, 'blog');
  fs.mkdirSync(blogDir);
  const shop = repo.createProject({ name: 'shop', path: booted.projectDir });
  repo.setProjectChanges(shop.id, true);
  t = { ...booted, repo, shop, blog: repo.createProject({ name: 'blog', path: blogDir }) };
});

afterEach(closeAll);

const command = async (...args: string[]) => {
  const env = {
    ...NO_ENV_FILE,
    PATH: process.env.PATH ?? '',
    HOME: t.root,
    AI_COLLAB_DATA_DIR: t.server.config.dataDir,
    AI_COLLAB_SANDBOX_DIR: t.server.config.sandboxDir,
  };
  return promisify(execFile)(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'scripts/projects.ts', ...args],
    { env },
  ).then(
    ({ stdout }) => ({ ok: true, text: stdout }),
    (err: { stderr: string }) => ({ ok: false, text: err.stderr }),
  );
};

describe('npm run projects', () => {
  it('is shown in a form that a shell takes as it is, whatever the folder is called', async () => {
    for (const name of ['shop', 'Büro-2.0', 'my shop', "it's $HOME `date` \"x\" \\"]) {
      const words = allowChangesCommand(name).replace('npm run projects --', "printf '%s|'");
      expect((await promisify(execFile)('sh', ['-c', words])).stdout).toBe(`changes|${name}|on|`);
    }
  });

  it('opens a folder for changes and closes it, also for an answer that is being written', async () => {
    t.repo.db.run("UPDATE projects SET changes = 0, name = 'my shop' WHERE id = ?", t.shop.id);
    const listed = async () => (await command()).text;
    expect(await listed()).toContain(`my shop\n  ${t.projectDir}\n  Agents can read it.\n`);

    // The name may come with or without quotes, as the app shows it.
    expect(allowChangesCommand('my shop')).toBe("npm run projects -- changes 'my shop' on");
    const opened = await command('changes', 'my', 'shop', 'on');
    expect(opened).toMatchObject({ ok: true, text: expect.stringContaining('Nothing in the folder changes until you say yes.') });
    expect(opened.text).toContain('Now switch on "Suggest file changes" for an agent under Your AIs in the app, and in the conversation.');
    expect(t.repo.getProject(t.shop.id)!.changes).toBe(true);
    expect(await listed()).toContain('Agents can read it and suggest changes.');

    expect((await command('changes', 'my shop', 'off')).text).toContain('Changes that already wait for you stay.');
    expect(t.repo.getProject(t.shop.id)!.changes).toBe(false);
  });

  it('finds a folder whose name has accents, however they are stored', async () => {
    // Finder stores the dots of "ü" as a character of their own. A keyboard sends one character.
    const folder = path.join(t.root, 'Büro'.normalize('NFD'));
    fs.mkdirSync(folder);
    expect((await command('add', folder)).ok).toBe(true);
    expect((await command('changes', 'Büro'.normalize('NFC'), 'on')).ok).toBe(true);
    expect((await command('remove', 'Büro'.normalize('NFC'))).ok).toBe(true);
  });

  it('finds a folder in upper and lower case, and of two that differ in nothing else the one that was meant', async () => {
    t.repo.setProjectChanges(t.shop.id, false);
    expect((await command('changes', 'SHOP', 'on')).text).toContain('Agents may now suggest changes in "shop".');
    t.repo.db.run("UPDATE projects SET name = 'Shop' WHERE id = ?", t.blog.id);
    expect((await command('changes', 'SHOP', 'off')).text).toContain('Several folders have that name.');
    expect((await command('changes', 'shop', 'off')).ok).toBe(true);
    expect(t.repo.getProject(t.shop.id)!.changes).toBe(false);
    expect((await command('remove', 'Shop')).ok).toBe(true);
    expect(t.repo.listProjects().map(({ id }) => id)).toEqual([t.shop.id]);
  });

  it('refuses what is not clear, and a folder that is not there', async () => {
    t.repo.setProjectChanges(t.shop.id, false);
    for (const args of [['changes'], ['changes', 'shop'], ['changes', 'on'], ['changes', 'shop', 'yes'], ['changes', 'shops', 'on']]) {
      expect((await command(...args)).ok, args.join(' ')).toBe(false);
    }
    fs.rmSync(t.projectDir, { recursive: true });
    expect(await command('changes', 'shop', 'on')).toEqual({
      ok: false,
      text: '"shop" is not available: The folder does not exist.\n',
    });
    expect(t.repo.getProject(t.shop.id)!.changes).toBe(false);
  });

  it('removes a folder together with the copies of it, and no others', async () => {
    const copies = copiesDirFor(t.server.config.sandboxDir);
    for (const { id } of [t.shop, t.blog]) {
      fs.mkdirSync(path.join(copies, id, 'run-1'), { recursive: true });
      fs.writeFileSync(path.join(copies, id, 'run-1/a.js'), 'text');
    }
    fs.writeFileSync(path.join(t.projectDir, 'a.js'), 'text');
    expect(await command('remove', 'blog')).toEqual({ ok: true, text: 'Removed "blog". Agents can no longer read it.\n' });
    expect(fs.readdirSync(copies)).toEqual([t.shop.id]);

    t.repo.db.run(
      `INSERT INTO change_sets (id, thread_id, run_id, folder_path, folder_name, status, created_at)
       VALUES ('s', ?, 'r', ?, 'shop', 'applied', 1)`,
      t.repo.createThread().id, t.shop.path,
    );
    expect((await command('remove', 'shop')).text).toContain('To apply or undo them, add the folder again.');
    expect(t.repo.listProjects()).toEqual([]);
    expect(fs.readdirSync(copies)).toEqual([]);
    expect(fs.readFileSync(path.join(t.projectDir, 'a.js'), 'utf8')).toBe('text');
  });
});
