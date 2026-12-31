import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProjectMark } from '../src/server/machines/project/types.js';
import { holds, read, shopGround, write, type Files, type ShopGround } from './project-ground.js';

const SHOP: Files = { 'src/cart.ts': 'one\n', 'src/price.ts': 'cheap\n', 'README.md': 'Shop\n' };

interface Moment { mark: ProjectMark | null; madeAt: number; files: string; lastAnswer: string | null }

/** How the workspace and what the app knows of it are now. A copy of its folder stands for the disk. */
function save(t: ShopGround): Moment {
  const { madeAt } = t.store.ofThread(t.threadId)!;
  const files = path.join(t.root, `moment-${Math.random().toString(16).slice(2)}`);
  fs.cpSync(t.work(), files, { recursive: true });
  const { last } = t.db.get<{ last: string | null }>('SELECT last_answer AS last FROM machines WHERE thread_id = ?', t.threadId)!;
  return { mark: t.project.mark(t.threadId), madeAt, files, lastAnswer: last };
}
async function goBack(t: ShopGround, { mark, madeAt, files, lastAnswer }: Moment): Promise<void> {
  fs.rmSync(t.work(), { recursive: true });
  fs.cpSync(files, t.work(), { recursive: true });
  t.db.transaction(() => {
    t.db.run('UPDATE machines SET made_at = ?, last_answer = ? WHERE thread_id = ?', madeAt, lastAnswer, t.threadId);
    t.project.backTo(t.threadId, mark, madeAt);
  });
}

describe('going back', () => {
  it('brings back what both had in common then, and what waits on the card stays there', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/price.ts': 'dear\n' }));
    const before = save(t);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    expect(t.names()).toEqual(['src/cart.ts', 'src/price.ts']);
    await goBack(t, before);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'in', inside: 'shop', isUnseen: false });
    expect(t.names()).toEqual(['src/cart.ts', 'src/price.ts']);
    // The next look does not take a change off the card only because it is not in the workspace any more.
    await t.answer(() => {});
    expect(t.names()).toEqual(['src/cart.ts', 'src/price.ts']);
    expect(read(t.inside())).toMatchObject({ 'src/cart.ts': 'one\n', 'src/price.ts': 'dear\n' });
  });

  it('suggests nothing backwards after something was applied', async () => {
    const t = shopGround(SHOP);
    const { answer } = await t.begin();
    await t.end(answer);
    const before = save(t);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n', 'new.ts': 'new\n' }));
    await goBack(t, before);
    await t.apply();
    expect(read(t.mac)).toMatchObject({ 'src/cart.ts': 'two\n', 'new.ts': 'new\n' });
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)).not.toHaveProperty('look');
    // It is newer on the Mac, and goes in only after a tap.
    t.clock.at += 60_000;
    const { begun } = await t.begin();
    expect(begun?.here.notes).toEqual(['The answer works with the older copy. 2 files changed on your Mac since then.']);
    expect(read(t.inside())).toEqual(SHOP);
  });

  it('suggests nothing backwards when it was applied before', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    const before = save(t);
    await t.apply();
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'three\n' }));
    await t.apply();
    await goBack(t, before);
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
    expect(read(t.mac)['src/cart.ts']).toBe('three\n');
  });

  it('knows whose work was not looked at then', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }), { agent: 'grok', isStopped: true });
    const before = save(t);
    expect(before.mark?.unseen.map(({ agent }) => agent)).toEqual(['grok']);
    await t.begin('claude');
    t.changes.discard(t.card()!.id);
    await goBack(t, before);
    expect(t.project.of(t.threadId)).toMatchObject({ isUnseen: true });
    await t.project.change(t.threadId, { again: true });
    await t.find();
    expect(t.file('src/cart.ts')?.by.map(({ agent }) => agent)).toEqual(['grok']);
  });

  it('knows which files were on their way from the Mac then', async () => {
    const t = shopGround(SHOP);
    await t.answer(() => {});
    write(t.mac, { 'src/price.ts': 'dear\n' });
    await t.project.change(t.threadId, { bring: true });
    const stop = new AbortController();
    t.lies.fill = (line) => async (...asked) => {
      await line.fill(...asked);
      stop.abort(new Error('Stopped by the owner'));
      throw stop.signal.reason;
    };
    await expect(t.begin('claude', { signal: stop.signal })).rejects.toThrow('Stopped by the owner');
    t.lies = {};
    // It is there, and nobody has found that out yet.
    const before = save(t);
    expect(before.mark).toMatchObject({ onTheWay: [{ path: 'src/price.ts', bytes: 5 }] });
    await t.project.change(t.threadId, { bring: false });
    await t.answer(() => {});
    expect(t.project.mark(t.threadId)).not.toHaveProperty('onTheWay');

    await goBack(t, before);
    write(t.mac, { 'src/price.ts': 'cheap again\n' });
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    // No AI has written that one, so it is no change of an AI.
    expect(t.names()).toEqual(['src/cart.ts']);
    expect(read(t.inside())['src/price.ts']).toBe('dear\n');
  });

  it('deletes the project of then when another one is chosen now, and that one goes in', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    const withShop = save(t);
    const blog = t.addProject('blog', { 'post.md': 'Hello\n' });
    await t.project.choose(t.threadId, { project: blog.id, media: false, suggests: true });
    await t.begin();
    const withBlog = save(t);
    await goBack(t, withShop);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'wanted', name: 'blog' });
    expect((await t.begin()).begun?.here).toMatchObject({ name: 'blog', files: 1 });
    expect(fs.readdirSync(t.work()).sort()).toEqual(['blog', 'from-you', 'results']);
    await goBack(t, withBlog);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'in', name: 'blog' });
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
  });

  it('deletes a project that was taken out since, and lets nobody in who may not read files', async () => {
    const t = shopGround(SHOP);
    t.allow('grok', { files: false });
    await t.begin();
    const before = save(t);
    await t.project.takeOut(t.threadId);
    await t.begin();
    await goBack(t, before);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'out' });
    expect(t.project.mayWorkThere(t.threadId, 'grok')).toBe(false);
    expect((await t.begin()).begun).toBeNull();
    expect(holds(t.work(), 'cart.ts')).toBe(false);
  });

  it('puts the project in anew where it was not in there yet', async () => {
    const t = shopGround(SHOP, { isChosen: false });
    await t.begin();
    const before = save(t);
    expect(before.mark).toBeNull();
    await t.project.choose(t.threadId, { project: t.shop.id, media: false, suggests: true });
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    await goBack(t, before);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'wanted' });
    expect((await t.begin()).begun?.here.files).toBe(3);
    expect(read(t.inside())['src/cart.ts']).toBe('two\n');
  });

  it('does not take the base of another time for that of then', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    const before = save(t);
    await t.project.takeOut(t.threadId);
    write(t.mac, { 'src/cart.ts': 'by the owner\n' });
    await t.project.choose(t.threadId, { project: t.shop.id, media: false, suggests: true });
    await t.begin();
    await goBack(t, before);
    // Nothing is known about the copy of then, so there is a new one.
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'wanted' });
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
    expect(read(t.inside())['src/cart.ts']).toBe('by the owner\n');
  });

  it('knows of a project of which nothing is written down any more', async () => {
    const t = shopGround(SHOP);
    t.allow('grok', { files: false });
    await t.begin();
    const before = save(t);
    t.project.gone(t.threadId);
    await goBack(t, before);
    expect(t.project.mayWorkThere(t.threadId, 'grok')).toBe(false);
    expect((await t.begin()).begun).toBeNull();
    expect(holds(t.work(), 'cart.ts')).toBe(false);
  });

  it('marks nothing where no project ever was', async () => {
    const t = shopGround(SHOP);
    expect(t.project.mark(t.threadId)).toBeNull();
    await t.machine();
    expect(t.project.mark(t.threadId)).toBeNull();
    await t.begin();
    expect(t.project.mark(t.threadId)).toMatchObject({ project: t.shop.id, name: 'shop', path: t.mac, inside: 'shop', leaves: [], unseen: [] });
    await t.project.takeOut(t.threadId);
    expect(t.project.mark(t.threadId)).toMatchObject({ nr: null, inside: null, leaves: ['shop'] });
  });
});
