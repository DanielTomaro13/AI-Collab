import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { checkFolders } from '../scripts/check-folders.js';

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-folders-')));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const configAt = (data: string) => {
  fs.mkdirSync(path.join(dir, data), { recursive: true });
  return loadConfig({ AI_COLLAB_DATA_DIR: path.join(dir, data) }, { envFilePath: null, baseEnv: {} });
};

it('says which folders agents can read, and which are open for changes', () => {
  const config = configAt('data');
  expect(checkFolders(config)).toEqual({
    name: 'Project folders', status: 'pass', summary: 'none, so agents cannot read any files',
  });
  expect(fs.existsSync(config.paths.dbPath)).toBe(false);

  const repo = new Repository(new DbClient(config.paths.dbPath));
  const [blog, shop] = ['blog', 'shop'].map((name) => {
    fs.mkdirSync(path.join(dir, name));
    return repo.createProject({ name, path: path.join(dir, name) });
  });
  repo.setProjectChanges(shop!.id, true);
  expect(checkFolders(config)).toEqual({
    name: 'Project folders',
    status: 'pass',
    summary: 'agents may suggest changes in "shop", and you decide; they can only read "blog"',
  });

  repo.setProjectChanges(shop!.id, false);
  fs.rmSync(blog!.path, { recursive: true });
  expect(checkFolders(config)).toEqual({
    name: 'Project folders',
    status: 'warn',
    summary: 'agents may not suggest changes in any folder; they can only read "blog", "shop"',
    detail: 'Not available: "blog". To see why: npm run projects',
  });
  // For a report that is shown to others.
  expect(JSON.stringify(checkFolders(config, { hideNames: true }))).not.toMatch(/blog|shop/);
  repo.db.close();
});

it('leaves a database of an older version as it is, and says so when it cannot be read', () => {
  const config = configAt('old');
  const old = new DbClient(config.paths.dbPath, { autoMigrate: false });
  old.exec('CREATE TABLE projects (id TEXT, name TEXT, path TEXT)');
  old.run('INSERT INTO projects VALUES (?, ?, ?)', 'p', 'shop', dir);
  old.close();
  expect(checkFolders(config).summary).toBe(
    'agents may not suggest changes in any folder; they can only read "shop"',
  );
  fs.writeFileSync(config.paths.dbPath, 'not a database at all, just some text');
  expect(checkFolders(config)).toMatchObject({ status: 'warn', summary: 'could not be looked up in the database' });
});
