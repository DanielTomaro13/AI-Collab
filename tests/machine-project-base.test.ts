import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { ProjectMark, WalkEntry } from '../src/server/machines/project/types.js';
import { compare, groupsOf, isInPart } from '../src/server/machines/project/compare.js';
import { lookAtFolder } from '../src/server/machines/project/look-at-mac.js';
import { baseDirOf, digestOf, newPackName, PackWriter, withPack } from '../src/server/machines/project/pack.js';
import type { BaseFile } from '../src/server/machines/project/rows.js';
import { tempDir } from './machines-harness.js';
import { read, shopGround, write, type Files } from './project-ground.js';

const SHOP: Files = { 'src/cart.ts': 'one\n', 'README.md': 'Shop\n' };
const mode = (file: string): number => fs.statSync(file).mode & 0o777;

describe('the texts that are kept to compare with', () => {
  it('are found again by their place, each only once', async () => {
    const dir = path.join(tempDir(), 'bases', 't1');
    const name = newPackName();
    const [one, two] = [Buffer.from('one'), Buffer.from('two, longer')];
    const pack = await PackWriter.open(dir, name);
    const at = [pack.add(one, digestOf(one)), pack.add(two, digestOf(two)), pack.add(one, digestOf(one))];
    await pack.close();
    expect(at).toEqual([0, 3, 0]);
    expect([mode(dir), mode(path.join(dir, name))]).toEqual([0o700, 0o600]);
    const more = await PackWriter.open(dir, name, new Map([[digestOf(two), 3]]));
    expect([more.add(two, digestOf(two)), more.add(Buffer.from('three'), digestOf(Buffer.from('three')))]).toEqual([3, 14]);
    await more.close();
    const texts = await withPack(dir, name, async (get) => [
      await get({ at: 3, bytes: 11, digest: digestOf(two) }), await get({ at: 0, bytes: 3, digest: digestOf(one) }),
      await get({ at: 0, bytes: 4, digest: digestOf(one) }), await get({ at: 90, bytes: 3, digest: digestOf(one) }), await get({ at: null, bytes: 3, digest: digestOf(one) }),
    ]);
    expect(texts.map((text) => text?.toString() ?? null)).toEqual(['two, longer', 'one', null, null, null]);
  });

  it('have no place of which the file knows nothing', async () => {
    const dir = path.join(tempDir(), 't1');
    const one = Buffer.from('one');
    const pack = await PackWriter.open(dir, newPackName(), new Map([[digestOf(one), 0]]));
    expect(pack.add(Buffer.from('x'), digestOf(Buffer.from('x')))).toBe(0);
    expect(pack.add(one, digestOf(one))).toBe(1);
    await pack.close();
  });

  it('are nowhere else, whatever a name says', async () => {
    const dir = tempDir();
    expect(() => baseDirOf(dir, '../x')).toThrow();
    await expect(PackWriter.open(dir, '../x.pack')).rejects.toThrow();
    const name = newPackName();
    fs.writeFileSync(path.join(dir, 'other'), 'one');
    fs.symlinkSync(path.join(dir, 'other'), path.join(dir, name));
    await expect(PackWriter.open(dir, name)).rejects.toThrow();
    expect(await withPack(dir, name, (get) => get({ at: 0, bytes: 3, digest: digestOf(Buffer.from('one')) }))).toBeNull();
  });

  it('are not believed when the file was changed', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    const { pack } = t.rows.get(t.threadId)!;
    const file = path.join(t.basesDir, t.threadId, pack!);
    expect([mode(path.dirname(file)), mode(file)]).toEqual([0o700, 0o600]);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('one', 'two'));
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'three\n' }));
    expect(t.names()).toEqual([]);
    expect(t.project.of(t.threadId)?.look?.stays).toEqual([{ path: 'src/cart.ts', why: 'unreadable', isNew: false }]);
  });

  it('go when nothing needs them any more', async () => {
    const t = shopGround(SHOP);
    const dir = path.join(t.basesDir, t.threadId);
    await t.begin();
    expect(t.project.of(t.threadId)!.keptBytes).toBe(9);
    write(t.basesDir, { 'nobody/a.pack': 'x' });
    write(dir, { 'older.pack': 'x' });
    t.project.tidy();
    expect(fs.readdirSync(t.basesDir)).toEqual([t.threadId]);
    expect(fs.readdirSync(dir)).toEqual([t.rows.get(t.threadId)!.pack]);
    t.project.gone(t.threadId);
    expect(fs.readdirSync(t.basesDir)).toEqual([]);
    expect(t.project.of(t.threadId)).toBeNull();
    expect(t.db.all('SELECT 1 FROM machine_project_files')).toEqual([]);
    expect((await t.begin()).begun).toBeNull();
  });

  it('go with a conversation that is deleted', async () => {
    const t = shopGround(SHOP);
    await t.begin();
    t.repo.deleteThread(t.threadId);
    t.project.gone(t.threadId);
    expect(fs.readdirSync(t.basesDir)).toEqual([]);
  });

  it('go at a fresh start, and the project goes in anew because the yes still counts', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n', 'README.md': 'By the AI\n' }));
    t.changes.look(t.card()!.id, { path: 'README.md', digest: t.file('README.md')!.digest, keep: false });
    await t.lose();
    t.project.fresh(t.threadId);
    expect(fs.readdirSync(t.basesDir)).toEqual([]);
    expect(t.project.of(t.threadId)).toMatchObject({ state: 'wanted', keptBytes: 0 });
    // What waits on the card goes in as well, and what was left out does not.
    expect((await t.begin()).begun?.here.files).toBe(2);
    expect(read(t.inside())).toEqual({ 'README.md': 'Shop\n', 'src/cart.ts': 'two\n' });
  });
});

describe('what both sides have in common', () => {
  it('goes on with what the owner applies, and goes back when that is undone', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n', 'new.ts': 'new\n' }));
    const cart = () => t.rows.base(t.threadId).get('src/cart.ts')?.digest;
    expect(cart()).toBe(digestOf(Buffer.from('one\n')));
    const set = await t.apply('src/cart.ts');
    expect(cart()).toBe(digestOf(Buffer.from('two\n')));
    expect(t.rows.base(t.threadId).has('new.ts')).toBe(false);
    expect(t.names()).toEqual(['new.ts']);
    // Nothing of it counts as changed on the Mac.
    expect((await t.begin()).begun?.here.notes).toEqual([]);
    await t.changes.undo(set.id);
    expect(cart()).toBe(digestOf(Buffer.from('one\n')));
    expect((await t.begin()).begun?.here.notes).toEqual([]);
  });

  it('is kept as long as a moment needs it', async () => {
    const t = shopGround(SHOP);
    const { answer } = await t.begin();
    await t.end(answer);
    const first = t.project.mark(t.threadId) as ProjectMark;
    write(t.mac, { 'README.md': 'Two\n' });
    await t.project.change(t.threadId, { bring: true });
    await t.begin();
    const second = t.project.mark(t.threadId) as ProjectMark;
    write(t.mac, { 'README.md': 'Three\n' });
    await t.project.change(t.threadId, { bring: true });
    await t.begin();
    const at = (mark: ProjectMark): string | undefined => t.rows.base(t.threadId, mark.nr!).get('README.md')?.digest;
    expect([first, second].map(at)).toEqual(['Shop\n', 'Two\n'].map((text) => digestOf(Buffer.from(text))));
    t.project.keep(t.threadId, [second]);
    expect([first, second].map(at)).toEqual([undefined, digestOf(Buffer.from('Two\n'))]);
    expect(t.rows.base(t.threadId).get('README.md')?.digest).toBe(digestOf(Buffer.from('Three\n')));
    expect(t.rows.base(t.threadId).size).toBe(2);
  });

  it('is kept as long as it can be undone', async () => {
    const t = shopGround(SHOP);
    await t.answer((folder) => write(folder, { 'src/cart.ts': 'two\n' }));
    const set = await t.apply();
    t.project.keep(t.threadId, []);
    await t.changes.undo(set.id);
    expect(t.rows.base(t.threadId).get('src/cart.ts')?.digest).toBe(digestOf(Buffer.from('one\n')));
  });
});

describe('the list of a workspace against it', () => {
  const file = (name: string, o: Partial<BaseFile> = {}): BaseFile => ({ path: name, why: null, digest: name, bytes: 1, mode: 0o644, at: 0, stamp: null, ...o });
  const entry = (name: string, o: Partial<WalkEntry> = {}): WalkEntry => ({ path: name, kind: 'file', bytes: 1, mayRun: false, digest: name, changedAt: 1, ...o });
  const against = (base: BaseFile[], entries: WalkEntry[], o: { isAll?: boolean; part?: string[] } = {}) =>
    compare(new Map(base.map((one) => [one.path, one])), new Map(entries.map((one) => [one.path, one])), { isAll: true, part: null, ...o });
  const short = ({ found, stays, same, isMostGone }: Awaited<ReturnType<typeof compare>>) => ({
    found: found.map(({ path: name, digest }) => `${digest === '' ? '-' : '+'}${name}`), stays: stays.map(({ path: name, why }) => `${name} ${why}`), same, isMostGone,
  });

  it('tells new, changed and gone ones apart', async () => {
    expect(short(await against([file('a'), file('b'), file('c')], [entry('a'), entry('b', { digest: 'x' }), entry('d')])))
      .toEqual({ found: ['+b', '+d', '-c'], stays: [], same: ['a'], isMostGone: false });
  });

  it('calls nothing gone when not everything was looked at, or when something is in the way', async () => {
    const base = [file('a'), file('src/b'), file('lib/c')];
    expect(short(await against(base, [entry('a')], { isAll: false }))).toMatchObject({ found: [] });
    expect(short(await against(base, [entry('a'), entry('src', { kind: 'link', digest: null }), entry('lib', { kind: 'other', digest: null })])))
      .toEqual({ found: [], stays: ['src link', 'lib not_a_file'], same: ['a'], isMostGone: false });
    expect(short(await against(base, [], { part: ['src'] }))).toMatchObject({ found: ['-src/b'] });
  });

  it('knows what stayed out, and does not take something else for it', async () => {
    const base = [file('a'), file('data.csv', { why: 'too_big', digest: '' }), file('logo.png', { at: null })];
    expect(short(await against(base, [entry('a'), entry('data.csv'), entry('logo.png', { digest: 'x' }), entry('data.csv/x')])).stays)
      .toEqual(['data.csv too_big', 'logo.png not_text', 'data.csv/x too_big']);
  });

  it('takes no name that is the same one on a Mac', async () => {
    expect(short(await against([file('src/a')], [entry('src/a'), entry('SRC/a'), entry('new'), entry('New')])))
      .toEqual({ found: ['+new'], stays: ['SRC/a same_name', 'New same_name'], same: ['src/a'], isMostGone: false });
  });

  it('tells each of several files that are the same one on a Mac, also when that one is gone', async () => {
    expect(short(await against([file('README.md')], [entry('Readme.md'), entry('readme.md')])))
      .toEqual({ found: ['+README.md'], stays: ['readme.md same_name'], same: [], isMostGone: false });
  });

  it('lets others work while very many names are compared, and ends when nobody waits for it', async () => {
    const deep = Array.from({ length: 400 }, () => 'a').join('/');
    const entries = new Map(Array.from({ length: 4_000 }, (_, i) => entry(`${deep}/f${i}`)).map((one) => [one.path, one]));
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    const { found } = await compare(new Map(), entries, { isAll: true, part: null });
    delay.disable();
    expect(found).toHaveLength(4_000);
    // In one go this takes many times as long.
    expect(delay.max / 1e6).toBeLessThan(400);

    const over = new AbortController();
    setTimeout(() => over.abort(new Error('Nobody waits.')), 1);
    await expect(compare(new Map(), entries, { isAll: true, part: null, signal: over.signal })).rejects.toThrow('Nobody waits.');
  }, 60_000);

  it('calls most of it gone only when it is more than twenty and more than half', async () => {
    const base = (n: number) => Array.from({ length: n }, (_, i) => file(`f${i}`));
    const left = async (n: number, there: number) => (await against(base(n), base(there).map(({ path: name }) => entry(name)))).isMostGone;
    expect(await Promise.all([left(41, 20), left(42, 21), left(20, 0), left(21, 0), left(100, 60)])).toEqual([true, false, false, true, false]);
  });

  it('makes groups by folder, and splits one that is too large where its files part ways', () => {
    const files = (n: number, folder: string) => Array.from({ length: n }, (_, i) => ({ path: `${folder}${i}.ts`, bytes: 1 }));
    expect(groupsOf([...files(301, 'web/src/pages/'), ...files(20, 'web/src/lib/'), ...files(2, 'web/src/'), ...files(200, 'docs/a/'), ...files(3, '')])).toEqual([
      { folder: 'web/src/pages', files: 301 }, { folder: 'docs', files: 200 }, { folder: 'web/src/lib', files: 20 }, { folder: '', files: 3 }, { folder: 'web/src/', files: 2 },
    ]);
    // Those that part ways a long way up, whatever begins with the same letters.
    expect(groupsOf([...files(200, 'web/a/b/c/'), ...files(200, 'web/ab/'), ...files(1, 'web/a/b2/')]))
      .toEqual([{ folder: 'web/a', files: 201 }, { folder: 'web/ab', files: 200 }]);
    const inPart = (part: string) => ['a', 'web/src/a', 'web/src/lib/a', 'web/srcs/a'].filter((name) => isInPart(name, [part]));
    expect([inPart(''), inPart('web/src'), inPart('web/src/')]).toEqual([['a'], ['web/src/a', 'web/src/lib/a'], ['web/src/a']]);
  });
});

it('does not read a file again that nobody has written to', async () => {
  const dir = tempDir();
  write(dir, { 'a.txt': 'one', 'b.txt': 'two' });
  const signal = new AbortController().signal;
  const { texts } = await lookAtFolder(dir, signal);
  const known = new Map([...texts].map(([name, one]) => [name, { path: name, why: null, ...one, at: 0 }]));
  write(dir, { 'b.txt': 'six' });
  fs.utimesSync(path.join(dir, 'b.txt'), 5, 5);
  const read: string[] = [];
  await lookAtFolder(dir, signal, { known, text: async (name) => void read.push(name) });
  expect(read).toEqual(['b.txt']);
});
