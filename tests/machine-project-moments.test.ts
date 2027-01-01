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

describe('a version of a file that is there again', () => {
  const CART = 'src/cart.ts';
  const cart = (text: string) => (folder: string) => write(folder, { [CART]: text });
  /** Two answers write one after the other, and the workspace can go back to before the second. */
  async function twice(t: ShopGround, first: string, second: string, between: () => Promise<unknown> = async () => {}): Promise<Moment> {
    await t.answer(cart(first));
    await between();
    const before = save(t);
    await t.answer(cart(second));
    return before;
  }
  const textOnCard = (t: ShopGround): string | null | undefined =>
    t.db.get<{ text: string | null }>("SELECT f.after_text AS text FROM changed_files f JOIN change_sets s ON s.id = f.set_id WHERE s.status = 'open' AND f.path = ?", CART)?.text;

  it.each([true, false])('does not replace the newer one on the card (the owner wants that one: %s)', async (keep) => {
    const t = shopGround(SHOP);
    const before = await twice(t, 'two\n', 'three\n');
    t.changes.look(t.card()!.id, { path: CART, digest: t.file(CART)!.digest, keep });
    const card = t.card();
    await goBack(t, before);
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
    expect([textOnCard(t), t.card()]).toEqual(['three\n', card]);
    // What an answer writes now is newer than that.
    expect(await t.answer(cart('four\n'))).toMatchObject({ changed: [CART] });
    expect([textOnCard(t), t.file(CART)!.leftOut]).toEqual(['four\n', false]);
  });

  it('is not suggested when a later one was applied, until the owner wants to see it', async () => {
    const t = shopGround(SHOP);
    const before = await twice(t, 'debug\none\n', 'one\ntwo\n');
    await t.apply();
    await goBack(t, before);
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)).toMatchObject({ look: { notTaken: 1 } });
    await t.project.change(t.threadId, { again: true });
    await t.find();
    expect(textOnCard(t)).toBe('debug\none\n');
  });

  it('is suggested when an AI writes it once more, although a later one was applied', async () => {
    const t = shopGround(SHOP);
    await twice(t, 'two\n', 'three\n');
    await t.apply();
    expect(await t.answer(cart('two\n'))).toMatchObject({ changed: [CART] });
    expect(t.file(CART)).toMatchObject({ state: 'ok', by: [{ agent: 'claude', messageId: 'message-3' }] });
  });

  it.each<[string, (t: ShopGround) => Promise<unknown>]>([
    ['thrown away', async (t) => t.changes.discard(t.card()!.id)],
    ['applied and undone', async (t) => t.changes.undo((await t.apply()).id)],
  ])('stays %s, also when there was another one since', async (_, decide) => {
    const t = shopGround(SHOP);
    const before = await twice(t, 'two\n', 'three\n', () => decide(t));
    await decide(t);
    const later = save(t);
    for (const moment of [before, later]) {
      await goBack(t, moment);
      await t.answer(() => {});
      expect([t.names(), t.project.of(t.threadId)!.look]).toMatchObject([[], { notTaken: 1 }]);
    }
  });

  it.each(['in this project', 'in another one'])('stays on the card when the same change was applied once before, %s', async (where) => {
    const t = shopGround(SHOP);
    await t.answer(cart('two\n'));
    await t.apply();
    if (where === 'in this project') {
      await t.answer(cart('one\n'));
      await t.apply();
    } else {
      const blog = t.addProject('blog', { [CART]: 'one\n' });
      await t.project.choose(t.threadId, { project: blog.id, media: false, suggests: true });
    }
    await t.answer(cart('two\n'));
    const card = t.card();
    expect(textOnCard(t)).toBe('two\n');
    const before = save(t);
    await t.answer(() => {});
    await goBack(t, before);
    await t.answer(() => {});
    expect(t.card()).toEqual(card);
    await t.answer(cart('three\n'));
    expect([textOnCard(t), t.file(CART)]).toMatchObject(['three\n', { state: 'ok', added: 1, removed: 1 }]);
  });

  it.each(['before', 'after'])('is no clash with the next change when it was undone on the Mac %s going back', async (when) => {
    const t = shopGround(SHOP);
    await t.answer(() => {});
    const empty = save(t);
    await t.answer(cart('two\n'));
    if (when === 'before') {
      const { id } = await t.apply();
      const applied = save(t);
      await t.changes.undo(id);
      await goBack(t, applied);
    } else {
      const now = save(t);
      await goBack(t, empty);
      const { id } = await t.apply();
      await goBack(t, now);
      await t.changes.undo(id);
    }
    await t.answer(() => {});
    expect([t.names(), t.project.of(t.threadId)!.look]).toMatchObject([[], { notTaken: 1 }]);
    await t.answer(cart('three\n'));
    expect([read(t.mac)[CART], t.file(CART)]).toMatchObject(['one\n', { state: 'ok', added: 1, removed: 1 }]);
  });

  it.each(['applied', 'thrown away'])('is known when it was %s while the project had not gone in yet', async (how) => {
    const t = shopGround(SHOP, { isChosen: false });
    await t.begin();
    const empty = save(t);
    await t.project.choose(t.threadId, { project: t.shop.id, media: false, suggests: true });
    const second = await twice(t, 'two\n', 'three\n');
    const now = save(t);
    await goBack(t, empty);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'wanted' });
    if (how === 'applied') await t.apply();
    else t.changes.discard(t.card()!.id);
    for (const moment of how === 'applied' ? [now, second] : [now]) {
      await goBack(t, moment);
      await t.answer(() => {});
      expect(t.names()).toEqual([]);
    }
  });

  it.each([true, false])('is known when it came from a stopped answer that nobody had looked at then (thrown away: %s)', async (isOver) => {
    const t = shopGround(SHOP);
    await t.answer(cart('two\n'), { isStopped: true });
    const before = save(t);
    if (isOver) {
      await t.answer(() => {});
      expect(textOnCard(t)).toBe('two\n');
      t.changes.discard(t.card()!.id);
    }
    await t.answer(cart('three\n'));
    t.project.keep(t.threadId, [before.mark!]);
    if (isOver) t.changes.discard(t.card()!.id);
    await goBack(t, before);
    await t.answer(() => {});
    expect(textOnCard(t)).toBe(isOver ? undefined : 'three\n');
  });

  it('leaves the newer one on the card when the Mac has the same by chance', async () => {
    const t = shopGround(SHOP);
    const before = await twice(t, 'two\n', 'three\n');
    await goBack(t, before);
    write(t.mac, { [CART]: 'two\n' });
    await t.answer(() => {});
    expect(textOnCard(t)).toBe('three\n');
  });

  it('is what both sides have in common when it was applied, before or after going back', async () => {
    for (const isBefore of [true, false]) {
      const t = shopGround(SHOP);
      await t.answer(cart('two\n'));
      const before = save(t);
      if (isBefore) await t.apply();
      await goBack(t, before);
      if (!isBefore) await t.apply();
      const { begun } = await t.begin();
      expect(begun?.here.notes).toEqual([]);
      await t.answer(cart('three\n'));
      expect([textOnCard(t), t.file(CART)]).toMatchObject(['three\n', { state: 'ok', added: 1, removed: 1 }]);
    }
  });

  it('is no new suggestion when it is undone after going back', async () => {
    const t = shopGround(SHOP);
    await t.answer(cart('two\n'));
    const before = save(t);
    const { id } = await t.apply();
    await goBack(t, before);
    await t.changes.undo(id);
    await t.answer(() => {});
    expect([t.names(), read(t.mac)[CART]]).toEqual([[], 'one\n']);
  });

  it.each(['applied', 'thrown away'])('is known when it was %s while it was not there', async (how) => {
    const t = shopGround(SHOP);
    await t.answer(() => {});
    const before = save(t);
    await t.answer(cart('two\n'));
    const now = save(t);
    await goBack(t, before);
    if (how === 'applied') await t.apply();
    else t.changes.discard(t.card()!.id);
    await goBack(t, now);
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
    await t.answer(cart('three\n'));
    expect(t.file(CART)).toMatchObject({ state: 'ok', removed: 1 });
  });

  it('stands under the names of those who made it, and is held back as it was then', async () => {
    const t = shopGround(SHOP);
    t.allow('grok', { changes: false });
    await t.answer(cart('two\n'), { agent: 'grok' });
    const before = save(t);
    await t.answer(cart('three\n'));
    await goBack(t, before);
    await t.answer(() => {});
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)).toMatchObject({ look: { held: [{ agent: 'grok', why: 'agent', files: 1 }] } });
    t.allow('grok', { changes: true });
    await t.answer(() => {});
    expect(t.file(CART)?.by.map(({ agent }) => agent)).toEqual(['grok']);
  });

  it('stands under the answer that made the same once more', async () => {
    const t = shopGround(SHOP);
    await t.answer(() => {});
    const before = save(t);
    await t.answer(cart('two\n'));
    expect(t.card()!.runId).toBe('run-2');
    await goBack(t, before);
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
    expect(t.card()!.runId).toBe('run-2');
    expect(await t.answer(cart('two\n'))).toMatchObject({ changed: [CART] });
    expect(t.card()!.runId).toBe('run-4');
  });

  it('is kept only as long as the workspace can go back to it', async () => {
    const t = shopGround(SHOP);
    const before = await twice(t, 'two\n', 'three\n', async () => t.changes.discard(t.card()!.id));
    const kept = () => t.db.all('SELECT fate, seen_at < 0 AS isOver FROM machine_project_versions ORDER BY seen_at');
    t.project.keep(t.threadId, [before.mark!]);
    expect(kept()).toEqual([{ fate: 'no', isOver: 1 }, { fate: 'offered', isOver: 0 }]);
    t.project.keep(t.threadId, []);
    expect(kept()).toEqual([{ fate: 'offered', isOver: 0 }]);
  });

  it('stays undone, also when what nobody needs has been tidied away', async () => {
    const t = shopGround(SHOP);
    await t.answer((shop) => write(shop, { 'README.md': 'by grok\n' }), { agent: 'grok' });
    const { id } = await t.apply();
    const then = save(t);
    await t.changes.undo(id);
    await t.answer((shop) => write(shop, { 'README.md': 'by claude\n' }));
    await t.answer(() => {});
    t.project.keep(t.threadId, [then.mark!]);
    await goBack(t, then);
    t.changes.discard(t.card()!.id);
    await t.find();
    expect(t.names()).toEqual([]);
  });

  it('stays undone when that was done while the workspace was as it was before', async () => {
    const t = shopGround(SHOP);
    await t.answer((shop) => write(shop, { 'src/price.ts': 'dear\n' }));
    const before = save(t);
    await t.answer((shop) => write(shop, { 'README.md': 'two\n' }));
    const then = save(t);
    const { id } = await t.apply('README.md');
    await goBack(t, before);
    await t.changes.undo(id);
    await goBack(t, then);
    await t.find();
    expect(t.names()).toEqual(['src/price.ts']);
  });
});
