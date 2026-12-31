import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { MachineStore } from '../src/server/machines/store.js';
import { lowerSetup, readSetup, writeSetup } from '../src/server/machines/setup.js';
import type { ProviderId } from '../src/shared/types.js';
import { configOf } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';
import { backUp, dbOf, newRoot, removeRoots, restore } from './restore-harness.js';

afterEach(removeRoots);

const LOOK = 'Workspaces are switched off. Look at them on your Mac: npm run workspaces\n';

function inData<T>(root: string, work: (db: DbClient) => T): T {
  fs.mkdirSync(path.dirname(dbOf(root)), { recursive: true });
  const db = new DbClient(dbOf(root));
  try {
    return work(db);
  } finally {
    db.close();
  }
}
const configIn = (root: string) => {
  const config = configOf(root);
  return { ...config, paths: { ...config.paths, dbPath: dbOf(root) } };
};
const setUp = (root: string, agents: ProviderId[]): string =>
  inData(root, (db) => writeSetup(db, configIn(root), { place: 'pretend', agents, size: SIZE, wall: null }, 1).tag);
const setup = (root: string) => inData(root, (db) => readSetup(db, configIn(root)));

describe('workspaces in an older backup', { timeout: 60_000 }, () => {
  it('are off, and give nobody back what the owner took away since', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    const tag = setUp(root, ['claude', 'grok']);
    inData(root, (db) => {
      db.run("INSERT INTO threads (id, title, created_at, updated_at) VALUES ('t1', 'Price list', 1, 1)");
      const store = new MachineStore(db);
      store.made(store.claim('t1', tag, 1).id, `made-${tag}`, SIZE, 1);
    });
    await backUp(root, copy);
    inData(root, (db) => lowerSetup(db, { withoutAgents: ['grok'] }));
    expect(await restore(root, copy)).toContain(LOOK);
    expect(setup(root)).toMatchObject({ tag, isOn: false, agents: ['claude'] });
    // The conversation is there again, and so is what it knows about its workspace.
    expect(inData(root, (db) => new MachineStore(db).ofThread('t1'))).toMatchObject({ ref: `made-${tag}` });
  });

  it('are none when the backup is older than they are, and the command says so', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    inData(root, () => {});
    await backUp(root, copy);
    expect(await restore(root, copy)).not.toMatch(/workspace/i);
    setUp(root, ['claude']);
    expect(await restore(root, copy)).toContain('Workspaces were not set up yet when this backup was made. Set them up again: npm run workspaces\n');
    expect(setup(root)).toBeNull();
  });
});
