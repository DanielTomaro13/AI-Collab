import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { openLink } from '../src/server/linked/link.js';
import { permitsOf } from '../src/server/linked/permit.js';
import { LinkedStore } from '../src/server/linked/store.js';
import { LinkedWiden } from '../src/server/linked/widen.js';
import { addLinked, CLOUD, GARAGE, STUDY } from './linked-harness.js';
import { backUp, dbOf, newRoot, removeRoots, restore } from './restore-harness.js';

afterEach(removeRoots);

const KEY = 'made-up-key-of-a-company';
const LOOK = 'AIs that you linked are switched off. Look through them: npm run ais\n';
const dataOf = (root: string): string => path.dirname(dbOf(root));

/** Something in the data of an app that does not run. */
function inData<T>(root: string, work: (db: DbClient) => T): T {
  fs.mkdirSync(dataOf(root), { recursive: true });
  const db = new DbClient(dbOf(root));
  try {
    return work(db);
  } finally {
    db.close();
  }
}
const link = (root: string, ...ais: (typeof STUDY)[]): void =>
  inData(root, (db) => {
    for (const input of ais) {
      const { id, address, place } = addLinked(db, input);
      permitsOf(dataOf(root)).write(id, { address: address!, place, ...(place === 'company' ? { key: KEY } : {}) });
    }
  });
const there = (root: string) => inData(root, (db) => new LinkedStore(db).there());
const way = (root: string, id: string) => inData(root, (db) => openLink({ db, dataDir: dataOf(root) }, id as 'own:x'));

async function withCopy() {
  const root = newRoot();
  const copy = path.join(root, 'copy.db');
  link(root, STUDY, { ...GARAGE, settings: { ...GARAGE.settings, staysHome: true } }, CLOUD);
  return { root, copy, said: await backUp(root, copy) };
}

describe('linked AIs in an older backup', { timeout: 60_000 }, () => {
  it('are off on this Mac, and need no new key when the owner switches them on', async () => {
    const { root, copy } = await withCopy();
    expect(way(root, CLOUD.id!)).toMatchObject({ permit: { key: KEY } });
    expect(await restore(root, copy)).toContain(LOOK);
    expect(there(root).map(({ name, isOn, byItself, settings }) => [name, isOn, byItself, settings.staysHome])).toEqual([
      ['Study', false, false, false],
      ['Garage', false, false, false],
      ['Cloud Example', false, false, false],
    ]);
    expect(way(root, CLOUD.id!)).toEqual({ why: 'off' });
    inData(root, (db) => new LinkedStore(db).setOn(CLOUD.id as 'own:x', true));
    expect(way(root, CLOUD.id!)).toMatchObject({ permit: { key: KEY } });
  });

  it('lead nowhere on another Mac, also when somebody switches them on', async () => {
    const { copy, said } = await withCopy();
    expect(said).toContain('On another Mac you have to link them again: npm run ais\n');
    expect(fs.readFileSync(copy).includes(KEY)).toBe(false);
    const other = newRoot();
    expect(await restore(other, copy)).toContain(LOOK);
    expect(there(other).map(({ isOn }) => isOn)).toEqual([false, false, false]);
    inData(other, (db) => new LinkedStore(db).setOn(STUDY.id as 'own:x', true));
    expect(way(other, STUDY.id!)).toEqual({ why: 'not_here' });
  });

  it('do not come back when they were removed since', async () => {
    const { root, copy } = await withCopy();
    inData(root, (db) => new LinkedWiden(db).remove(CLOUD.id as 'own:x'));
    permitsOf(dataOf(root)).remove(CLOUD.id as 'own:x');
    await restore(root, copy);
    expect(there(root).map(({ name }) => name)).toEqual(['Study', 'Garage']);
    const removed = inData(root, (db) => new LinkedStore(db).get(CLOUD.id as 'own:x'));
    expect(removed).toMatchObject({ address: null, isOn: false });
  });

  it('do not come back either when they never answered and were removed', async () => {
    const root = newRoot();
    const copy = path.join(root, 'copy.db');
    link(root, STUDY, { ...CLOUD, isOn: false, settings: { ...CLOUD.settings, testedAt: null } });
    await backUp(root, copy);
    inData(root, (db) => new LinkedWiden(db).remove(CLOUD.id as 'own:x'));
    await restore(root, copy);
    expect(there(root).map(({ name }) => name)).toEqual(['Study']);
  });

  it('are named when they were linked later, also in a copy from before there were any', async () => {
    const { root, copy } = await withCopy();
    link(root, { ...STUDY, id: 'own:later00001', name: 'Later' });
    expect(await restore(root, copy)).toContain('Not in this backup, because you linked them later: Later. Link them again: npm run ais\n');
    const old = new DbClient(copy);
    old.exec("DROP TABLE linked_ais; DELETE FROM schema_migrations WHERE version LIKE '%linked%'");
    old.close();
    const said = await restore(root, copy);
    expect(said).toContain('because you linked them later: Study, Garage and Cloud Example.');
    expect(said).not.toContain(LOOK);
  });

  it('come back from a newer copy after an older one that did not have them yet', async () => {
    const root = newRoot();
    const [before, after] = [path.join(root, 'before.db'), path.join(root, 'after.db')];
    inData(root, () => {});
    await backUp(root, before);
    link(root, STUDY);
    await backUp(root, after);
    await restore(root, before);
    expect(there(root)).toEqual([]);
    expect(await restore(root, after)).toContain(LOOK);
    expect(there(root).map(({ name, isOn }) => [name, isOn])).toEqual([['Study', false]]);
  });

  it('are not mentioned when nothing was ever linked', async () => {
    const root = newRoot();
    inData(root, () => {});
    expect(await backUp(root, path.join(root, 'copy.db'))).not.toContain('npm run ais');
    expect(await restore(root, path.join(root, 'copy.db'))).not.toMatch(/linked|npm run ais|forbidden/);
  });
});
