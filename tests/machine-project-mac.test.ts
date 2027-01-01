import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { until } from './machines-holding.js';
import { read, shopGround, write, type Files } from './project-ground.js';

const SHOP: Files = { 'src/cart.ts': 'one\n', 'src/price.ts': 'cheap\n', 'old.ts': 'old\n', 'README.md': 'Shop\n' };
const KEY = ['sk', 'ant', 'api03', 'Zq8'.repeat(30)].join('-');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0xff])]);
const NOTHING = { inBase: [], others: 0 };

describe('what has changed on the Mac since', () => {
  it('stays there without a tap, and the answer says that it works with the older copy', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    write(t.mac, { 'src/price.ts': 'dear\n', 'src/tax.ts': 'new\n' });
    fs.rmSync(path.join(t.mac, 'old.ts'));
    const { begun } = await t.begin();
    expect(begun?.here.notes).toEqual(['The answer works with the older copy. 3 files changed on your Mac since then.']);
    expect(begun?.told).toMatchObject({ onMac: { inBase: ['old.ts', 'src/price.ts'], others: 1 }, broughtIn: NOTHING });
    expect(read(t.inside())).toEqual(SHOP);
    expect(t.project.of(t.threadId)?.onMac).toEqual({ changed: 3, both: [] });
  });

  it('goes in with the next question after a tap, and only once', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    write(t.mac, { 'src/price.ts': 'dear\n', 'src/tax.ts': 'new\n' });
    fs.rmSync(path.join(t.mac, 'old.ts'));
    await t.project.change(t.threadId, { bring: true });
    expect(t.project.of(t.threadId)?.wish).toEqual({ bring: true, over: [] });
    const { begun } = await t.begin();
    expect(begun?.here).toEqual({ name: 'shop', files: 4, notes: ['Brought in from your Mac: `src/price.ts`, `src/tax.ts`. Deleted: `old.ts`.'] });
    expect(begun?.told).toMatchObject({ onMac: NOTHING, broughtIn: { inBase: ['old.ts', 'src/price.ts', 'src/tax.ts'], others: 0 } });
    expect(read(t.inside())).toEqual({ 'README.md': 'Shop\n', 'src/cart.ts': 'one\n', 'src/price.ts': 'dear\n', 'src/tax.ts': 'new\n' });
    expect(t.doing.at(-1)).toBe('Bringing in 3 files');
    expect(t.project.of(t.threadId)).not.toHaveProperty('wish');
    expect(t.project.of(t.threadId)).not.toHaveProperty('onMac');
    // From now on both sides have them, so nothing of it is a change of an AI.
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
    expect(t.names()).toEqual([]);
    write(t.mac, { 'src/price.ts': 'free\n' });
    expect((await t.begin()).begun?.here.notes).toEqual(['The answer works with the older copy. 1 file changed on your Mac since then.']);
    expect(read(t.inside())['src/price.ts']).toBe('dear\n');
  });

  it('is not brought in when the owner thinks better of it', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    write(t.mac, { 'src/price.ts': 'dear\n' });
    await t.project.change(t.threadId, { bring: true });
    await t.project.change(t.threadId, { bring: false });
    await t.begin();
    expect(read(t.inside())).toEqual(SHOP);

    // A file that was chosen by itself is another wish, and stays one until that is taken back as well.
    await t.project.change(t.threadId, { over: ['src/price.ts'] });
    await t.project.change(t.threadId, { bring: true });
    await t.project.change(t.threadId, { bring: false });
    expect(t.project.of(t.threadId)?.wish).toEqual({ bring: false, over: ['src/price.ts'] });
    await t.project.change(t.threadId, { over: [] });
    expect(t.project.of(t.threadId)).not.toHaveProperty('wish');
  });

  it('does not take the place of what an AI has changed, unless the owner says so', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'by the AI\n' }));
    write(t.mac, { 'src/cart.ts': 'by the owner\n', 'src/price.ts': 'dear\n' });
    await t.project.change(t.threadId, { bring: true });
    const { begun } = await t.begin();
    expect(begun?.here.notes).toEqual([
      'Brought in from your Mac: `src/price.ts`.', 'The answer works with the older copy. 1 file changed on your Mac since then.',
    ]);
    expect(read(t.inside())).toMatchObject({ 'src/cart.ts': 'by the AI\n', 'src/price.ts': 'dear\n' });
    expect(t.project.of(t.threadId)?.onMac).toEqual({ changed: 0, both: ['src/cart.ts'] });
    expect(t.names()).toEqual(['src/cart.ts']);

    await t.project.change(t.threadId, { over: ['src/cart.ts'] });
    write(t.mac, { 'README.md': 'Not asked for\n' });
    await t.begin();
    expect(read(t.inside())).toMatchObject({ 'src/cart.ts': 'by the owner\n', 'README.md': 'Shop\n' });
    expect(t.names()).toEqual([]);
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
  });

  it('asks the workspace anew what is in it, right before', async () => {
    const t = shopGround(SHOP);
    const { answer } = await t.begin();
    write(t.mac, { 'src/cart.ts': 'by the owner\n' });
    await t.project.change(t.threadId, { bring: true });
    // Something that was started there and goes on after the answer.
    write(t.inside(), { 'src/cart.ts': 'by a program\n' });
    await t.end(answer, false);
    await t.begin();
    expect(read(t.inside())['src/cart.ts']).toBe('by a program\n');
  });

  it('only moves what both have in common when both sides did the same', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    write(t.mac, { 'src/cart.ts': 'two\n' });
    await t.project.change(t.threadId, { bring: true });
    expect((await t.begin()).begun?.here.notes).toEqual([]);
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)).not.toHaveProperty('onMac');
  });

  it('is not brought in when most of the folder is not there', async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${i}.ts`, 'x']));
    const t = shopGround({ ...SHOP, ...files });
    await t.begin();
    for (const name of Object.keys(files)) fs.rmSync(path.join(t.mac, name));
    await t.project.change(t.threadId, { bring: true });
    const most = 'Most of “shop” is not on your Mac just now, so nothing was brought in.';
    expect((await t.begin()).begun?.here.notes).toEqual([most]);
    expect(read(t.inside())).toEqual({ ...SHOP, ...files });
    fs.renameSync(t.mac, `${t.mac}-away`);
    await t.project.change(t.threadId, { bring: true });
    expect((await t.begin()).begun?.here.notes).toEqual([most]);
    expect(read(t.inside())).toEqual({ ...SHOP, ...files });
  });

  it('never brings in what may not go in', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    write(t.mac, { '.env': 'A=1\n', 'src/config.ts': `const key = '${KEY}';\n`, 'src/cart.ts': `const key = '${KEY}';\n`, 'logo.png': PNG });
    await t.project.change(t.threadId, { bring: true, over: ['.env', 'src/config.ts', 'src/cart.ts', 'logo.png'] });
    expect((await t.begin()).begun?.here.notes).toEqual([]);
    expect(read(t.inside())).toEqual(SHOP);
  });

  it('brings in what could not go in before', async () => {
    const t = shopGround({ ...SHOP, 'src/config.ts': `const key = '${KEY}';\n` });
    await t.begin();
    write(t.mac, { 'src/config.ts': 'const key = process.env.KEY;\n' });
    await t.project.change(t.threadId, { bring: true });
    expect((await t.begin()).begun?.here.notes).toEqual(['Brought in from your Mac: `src/config.ts`.']);
  });

  it('is no change when a file was only saved again', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    fs.writeFileSync(path.join(t.mac, 'src/cart.ts'), 'one\n');
    fs.utimesSync(path.join(t.mac, 'src/cart.ts'), 1, 1);
    expect((await t.begin()).begun?.here.notes).toEqual([]);
  });

  it('is found while nobody asks anything, and told to the screens', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    write(t.mac, { 'src/price.ts': 'dear\n' });
    t.clock.at += 60_000;
    const before = t.told;
    expect(t.project.of(t.threadId)).not.toHaveProperty('onMac');
    expect(await until(() => t.told > before)).toBe(true);
    expect(t.project.of(t.threadId)?.onMac).toEqual({ changed: 1, both: [] });
  });

  it('says so when it could not be brought in', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    write(t.mac, { 'src/price.ts': 'dear\n' });
    await t.project.change(t.threadId, { bring: true });
    t.lies.fill = () => async (_base, files) => files.map(({ path: name }) => ({ path: name, why: 'full' as const }));
    expect((await t.begin()).begun?.here.notes).toEqual(['The answer works with the older copy. 1 file changed on your Mac since then.']);
    expect(await t.answer(() => {})).toMatchObject({ changed: [] });
  });
});
