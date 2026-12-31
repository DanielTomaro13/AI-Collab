import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { backUp, dbOf, newRoot, removeRoots, restore } from './restore-harness.js';

afterEach(removeRoots);

/** Something in the data of an app that does not run. */
function inData<T>(root: string, work: (repo: Repository, db: DbClient) => T): T {
  fs.mkdirSync(path.dirname(dbOf(root)), { recursive: true });
  const db = new DbClient(dbOf(root));
  try {
    return work(new Repository(db), db);
  } finally {
    db.close();
  }
}
const ALL = { web: true, files: true, changes: true };

/** Claude, Grok and three folders may do everything in the copy. */
async function withCopy() {
  const root = newRoot();
  const copy = path.join(root, 'copy.db');
  inData(root, (repo) => {
    for (const id of ['claude', 'grok'] as const) repo.setAccessLimit(id, ALL);
    for (const name of ['Notes', 'Shop', 'Garden']) repo.setProjectChanges(repo.createProject({ name, path: `/work/${name}` }).id, true);
    const thread = repo.createThread({ title: 'Plans' });
    repo.updateThread(thread.id, { workspaceId: repo.listProjects().find(({ name }) => name === 'Shop')!.id });
  });
  await backUp(root, copy);
  return { root, copy };
}
const now = (root: string) =>
  inData(root, (repo) => ({
    claude: repo.getAccessLimit('claude'),
    grok: repo.getAccessLimit('grok'),
    folders: repo.listProjects().map(({ name, changes }) => `${name}${changes ? '*' : ''}`),
    used: repo.listThreads().map(({ workspaceId }) => workspaceId !== null),
  }));

describe('an older backup', { timeout: 60_000 }, () => {
  it('gives no agent back what the owner has forbidden since, and no folder that was taken away', async () => {
    const { root, copy } = await withCopy();
    inData(root, (repo) => {
      repo.setAccessLimit('claude', { web: false, files: true, changes: false });
      const [, notes, shop] = repo.listProjects();
      repo.setProjectChanges(notes!.id, false);
      repo.deleteProject(shop!.id);
    });
    const said = await restore(root, copy);
    expect(said).toContain('What you have forbidden since this backup was made stays forbidden: web search and file changes for Claude, file changes in the folder “Notes” and the folder “Shop”.\n');
    expect(now(root)).toEqual({ claude: { web: false, files: true, changes: false }, grok: ALL, folders: ['Garden*', 'Notes'], used: [false] });
  });

  it('knows a folder by its path, and allows nothing new either', async () => {
    const { root, copy } = await withCopy();
    inData(root, (repo) => {
      const garden = repo.listProjects()[0]!;
      repo.deleteProject(garden.id);
      repo.setProjectChanges(repo.createProject({ name: 'Garden', path: garden.path }).id, true);
      repo.createProject({ name: 'Later', path: '/work/Later' });
      repo.setAccessLimit('antigravity', ALL);
    });
    expect(await restore(root, copy)).not.toContain('forbidden');
    expect(now(root).folders).toEqual(['Garden*', 'Notes*', 'Shop*']);
    expect(inData(root, (repo) => repo.getAccessLimit('antigravity'))).toEqual({ web: false, files: false, changes: false });
  });

  it.each(['where the app never ran', 'where it has run before'])('says so on another Mac, %s, because nobody can tell what was forbidden', async (where) => {
    const { copy } = await withCopy();
    const other = newRoot();
    if (where === 'where it has run before') inData(other, (repo) => repo.setAccessLimit('grok', { web: false, files: false, changes: false }));
    expect(await restore(other, copy)).toContain('What your agents may use, and in which folders, is as it was when this backup was made. Look at it under Your AIs.');
    expect(now(other)).toMatchObject({ claude: ALL, folders: ['Garden*', 'Notes*', 'Shop*'] });
  });

  it('is taken back with everything that was allowed before it', async () => {
    const { root, copy } = await withCopy();
    inData(root, (repo) => {
      repo.setAccessLimit('claude', { web: false, files: false, changes: false });
      repo.createProject({ name: 'Later', path: '/work/Later' });
    });
    await restore(root, copy);
    const [before] = fs.readdirSync(path.join(path.dirname(dbOf(root)), 'backups')).filter((name) => name.startsWith('pre-restore-'));
    await restore(root, path.join(path.dirname(dbOf(root)), 'backups', before!));
    expect(now(root)).toMatchObject({ claude: { web: false, files: false, changes: false }, folders: ['Garden*', 'Later', 'Notes*', 'Shop*'] });
  });

  it('may be from before there was anything to allow', async () => {
    const { root, copy } = await withCopy();
    const old = new DbClient(copy);
    old.exec('DROP TABLE provider_access');
    old.close();
    expect(await restore(root, copy)).toContain('This backup is from before agents had limits. Look at what each of them may use, under Your AIs.');
  });

  it('may be from before agents could change files', async () => {
    const { root, copy } = await withCopy();
    const old = new DbClient(copy);
    old.exec('ALTER TABLE provider_access DROP COLUMN changes; ALTER TABLE projects DROP COLUMN changes; ALTER TABLE threads DROP COLUMN change_files');
    old.close();
    inData(root, (repo) => {
      repo.setAccessLimit('grok', { web: false, files: true, changes: true });
      repo.deleteProject(repo.listProjects().find(({ name }) => name === 'Shop')!.id);
    });
    expect(await restore(root, copy)).toContain('stays forbidden: web search for Grok and the folder “Shop”.');
  });

  it('never replaces the copy of another restore, also not within the same second', async () => {
    const { root, copy } = await withCopy();
    const restores = 4;
    for (let n = 1; n <= restores; n += 1) {
      inData(root, (repo) => repo.createThread({ title: `Before ${n}` }));
      await restore(root, copy);
    }
    const folder = path.join(path.dirname(dbOf(root)), 'backups');
    const kept = fs.readdirSync(folder).filter((name) => /^pre-restore-.*\.db$/.test(name));
    expect(kept).toHaveLength(restores);
  });
});
