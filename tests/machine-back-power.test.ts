import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Talk } from './going-back.js';
import { run } from './machines-engine.js';
import { closeApps, ShopApp } from './project-whole-way.js';

/**
 * The power of the Mac goes off. What was written into the database with `durably` is there afterwards, together with all that was
 * written before it. Whatever came later may be missing, although the workspace itself is as it was at the end.
 */

afterEach(closeApps);

const SHOP = { 'src/cart.js': 'none\n', 'src/price.js': 'one\n' };
const change = (name: string, text: string): string => run(`echo '${text}' > shop/src/${name}.js`);

/** The app starts again with what is surely on the disk after `what`. */
async function powerCutAfter(app: ShopApp, what: () => Promise<unknown>): Promise<void> {
  const data = path.join(app.root, 'app/data');
  const sure = path.join(app.root, 'sure');
  const files = (folder: string, name: RegExp): string[] => fs.readdirSync(folder).filter((one) => name.test(one));
  const keep = (): void => {
    fs.rmSync(sure, { recursive: true, force: true });
    fs.mkdirSync(sure);
    for (const name of files(data, /\.db(-wal)?$/)) fs.copyFileSync(path.join(data, name), path.join(sure, name));
  };
  const { db } = app.t.server.repo;
  const durably = db.durably.bind(db);
  vi.spyOn(db, 'durably').mockImplementation((write) => {
    const value = durably(write);
    keep();
    return value;
  });
  keep();
  await what();
  await app.t.close();
  for (const name of files(data, /\.db(-wal|-shm)?$/)) fs.rmSync(path.join(data, name));
  for (const name of files(sure, /./)) fs.copyFileSync(path.join(sure, name), path.join(data, name));
  await app.boot();
  await app.t.server.machines.settled();
}
const back = async (app: ShopApp, wish: { to: string } | { undo: true }): Promise<void> => {
  expect((await new Talk(app.t, app.threadId).back(wish)).status).toBe(200);
};

describe('after a power cut', { timeout: 120_000 }, () => {
  it('right after going back, how it was before can still be reached, and what was applied counts', async () => {
    const app = await ShopApp.start(SHOP);
    expect(await app.choose()).toBe(200);
    await app.ask(change('price', 'two'));
    const next = await app.ask(change('cart', 'full'));
    expect((await app.apply()).status).toBe(200);
    await app.ask(run('echo hours of work > work.txt'));
    await powerCutAfter(app, () => back(app, { to: next.messageId }));
    expect(app.copy()).toEqual({ 'src/cart.js': 'none\n', 'src/price.js': 'two\n' });
    await app.ask(run('ls'));
    expect(await app.waiting()).toEqual([]);
    await back(app, { undo: true });
    expect(app.names()).toEqual(expect.arrayContaining(['shop', 'work.txt']));
    expect(app.copy()).toEqual({ 'src/cart.js': 'full\n', 'src/price.js': 'two\n' });
  });

  it('right after going back to a project, only those who may read files work there', async () => {
    const app = await ShopApp.start(SHOP);
    app.allow('grok', { files: false, changes: false });
    const first = await app.ask(run('echo hello > note.txt'));
    expect(await app.choose()).toBe(200);
    await app.ask(change('price', 'two'));
    expect(await app.takeOut()).toBe(200);
    await back(app, { to: first.messageId });
    expect((await app.ask(run('ls'), 'grok')).detail).not.toBeNull();
    await powerCutAfter(app, () => back(app, { undo: true }));
    expect((await app.ask(run('ls'), 'grok')).detail).toBeNull();
  });

  it('right after a project went in for the first time, only those who may read files work there', async () => {
    const app = await ShopApp.start(SHOP);
    app.allow('grok', { files: false, changes: false });
    await app.ask(run('echo hello > note.txt'));
    await powerCutAfter(app, async () => {
      expect(await app.choose()).toBe(200);
      await app.ask(change('price', 'two'));
    });
    expect(app.names()).toContain('shop');
    expect((await app.ask(run('ls'), 'grok')).detail).toBeNull();
  });
});
